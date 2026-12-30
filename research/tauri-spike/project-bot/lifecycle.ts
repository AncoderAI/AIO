import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import type { HeadlessJob, HeadlessProvider, HeadlessSessionSummary, HeadlessStartOptions } from '../../../src/types/api'
import type { ProjectBotManagement } from './management'

interface ProjectBotRecord {
  id: string
  conversationId: string
  projectId: string
  ownerId: string
  scopeCwd: string
  cwd: string
  name: string
  agent: HeadlessProvider
  model: string
  reason: string
  position: number
  state: 'open' | 'stopping' | 'closing' | 'closed' | 'failed'
  generation: string
  createdAt: string
  updatedAt: string
  lastJobId?: string
  error?: string
  lastAction?: { action: string; reason: string; actor: string; at: string; result: 'confirmed' | 'pending' | 'failed' }
}

interface ProjectBotLifecycleState { version: 1; bots: ProjectBotRecord[] }

export interface ProjectBotLifecycleScope { projectId: string; cwd: string; ownerId: string; forwarded?: Pick<HeadlessStartOptions, 'images' | 'projectFiles'> }

export interface ProjectBotLifecycleDependencies {
  start(options: HeadlessStartOptions, signal: AbortSignal, name: string, reason: string, workspace?: 'worktree'): Promise<HeadlessJob>
  waitForSession(job: HeadlessJob, signal: AbortSignal): Promise<HeadlessJob & { resume: string }>
  cancel(jobId: string): Promise<boolean>
  active(projectId: string): HeadlessJob[]
  sessions(scope: ProjectBotLifecycleScope): Promise<HeadlessSessionSummary[]>
  sessionId(job: Pick<HeadlessJob, 'pluginId'> & { resume: string }): string
}

export interface ProjectBotLifecycleSummary extends Omit<ProjectBotRecord, 'ownerId' | 'scopeCwd' | 'cwd' | 'position'> {
  order: number
  status: 'running' | 'open' | 'stopping' | 'closing' | 'closed' | 'failed'
  generation: string
}

export function validProvider(value: unknown): value is HeadlessProvider {
  return value === 'omp' || value === 'claude' || value === 'codex' || value === 'grok-build' || value === 'pi'
}

function record(value: unknown): ProjectBotRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const item = value as Partial<ProjectBotRecord>
  if (typeof item.id !== 'string' || !/^[A-Za-z0-9_.:@-]{1,256}$/.test(item.id)
    || typeof item.conversationId !== 'string' || !/^[A-Za-z0-9_.:@-]{1,256}$/.test(item.conversationId)
    || typeof item.projectId !== 'string' || !item.projectId
    || typeof item.ownerId !== 'string' || !item.ownerId
    || typeof item.scopeCwd !== 'string' || !item.scopeCwd
    || typeof item.cwd !== 'string' || !item.cwd
    || typeof item.name !== 'string' || !item.name
    || !validProvider(item.agent)
    || typeof item.model !== 'string' || !item.model
    || typeof item.reason !== 'string' || !item.reason
    || !Number.isSafeInteger(item.position) || (item.position ?? 0) < 1
    || !['open', 'stopping', 'closing', 'closed', 'failed'].includes(item.state ?? '')
    || typeof item.generation !== 'string' || !item.generation
    || typeof item.createdAt !== 'string' || !Number.isFinite(Date.parse(item.createdAt))
    || typeof item.updatedAt !== 'string' || !Number.isFinite(Date.parse(item.updatedAt))
    || (item.lastJobId !== undefined && typeof item.lastJobId !== 'string')
    || (item.error !== undefined && typeof item.error !== 'string')) return
  return { ...item, scopeCwd: resolve(item.scopeCwd), cwd: resolve(item.cwd) } as ProjectBotRecord
}

function sameScope(item: ProjectBotRecord, scope: ProjectBotLifecycleScope) {
  return item.projectId === scope.projectId && item.ownerId === scope.ownerId && item.scopeCwd === resolve(scope.cwd)
}

export class ProjectBotLifecycle {
  private state: ProjectBotLifecycleState = { version: 1, bots: [] }
  private loaded?: Promise<void>
  private writes = Promise.resolve()

  constructor(
    private readonly statePath: string,
    private readonly dependencies: ProjectBotLifecycleDependencies,
  ) {}

  async manage(scope: ProjectBotLifecycleScope, input: ProjectBotManagement, signal: AbortSignal): Promise<unknown> {
    await this.load()
    await this.writes
    signal.throwIfAborted()
    await this.reconcile(scope)
    await this.confirmPending(scope)
    if (input.action === 'list') return { bots: this.summaries(scope) }
    if (input.action === 'create') return this.create(scope, input, signal)
    const target = this.state.bots.find((item) => sameScope(item, scope) && item.id === input.id)
    if (!target) throw new Error('Project Bot target was not found in this coordinator')
    if (input.action === 'stop') return this.stop(scope, target, input.generation, input.reason)
    if (input.action === 'close') return this.close(scope, target, input.generation, input.reason)
    if (input.action === 'restore') return this.restore(scope, target, input.generation, input.reason)
    return this.reorder(scope, target, input.generation, input.position, input.reason)
  }

  private async create(scope: ProjectBotLifecycleScope, input: Extract<ProjectBotManagement, { action: 'create' }>, signal: AbortSignal) {
    const path = resolve(scope.cwd)
    const scoped = this.state.bots.filter((item) => sameScope(item, { ...scope, cwd: path }))
    if (scoped.some((item) => item.name.localeCompare(input.name, undefined, { sensitivity: 'accent' }) === 0)) {
      throw new Error('A Project Bot with this name already exists')
    }
    const now = new Date().toISOString()
    const conversationId = randomUUID()
    const started = await this.dependencies.start({
      ...scope.forwarded,
      pluginId: input.agent, projectId: scope.projectId, cwd: path, prompt: input.prompt,
      model: input.model, role: 'bot', botConversationId: conversationId,
    }, signal, input.name, input.reason, input.workspace)
    const job = await this.dependencies.waitForSession(started, signal).catch(async (error) => {
      await this.dependencies.cancel(started.id).catch(() => false)
      throw error
    })
    const created: ProjectBotRecord = {
      id: this.dependencies.sessionId(job), conversationId,
      projectId: scope.projectId, ownerId: scope.ownerId, scopeCwd: path, cwd: resolve(job.cwd ?? path),
      name: input.name, agent: input.agent, model: input.model, reason: input.reason,
      position: scoped.length + 1, state: 'open', generation: randomUUID(), createdAt: now, updatedAt: now,
      lastJobId: started.id,
      lastAction: { action: 'create', reason: input.reason, actor: scope.ownerId, at: now, result: 'confirmed' },
    }
    try {
      await this.update((state) => ({ ...state, bots: [...state.bots, created] }))
      return this.summary(created, scope)
    } catch (error) {
      await this.dependencies.cancel(started.id).catch(() => false)
      throw error
    }
  }

  private async stop(scope: ProjectBotLifecycleScope, target: ProjectBotRecord, generation: string, reason: string) {
    const active = this.activeJob(scope, target)
    if (!active || active.id !== generation) throw new Error('Project Bot run generation is no longer active')
    const cancelled = await this.dependencies.cancel(active.id)
    if (!cancelled) throw new Error('Project Bot run could not be stopped')
    const next = { ...target }
    next.lastJobId = active.id
    next.state = 'stopping'
    next.generation = randomUUID()
    next.updatedAt = new Date().toISOString()
    next.lastAction = { action: 'stop', reason, actor: scope.ownerId, at: next.updatedAt, result: 'pending' }
    await this.replace(new Map([[target, next]]))
    return { ...this.summary(next, scope), status: 'stopping' as const, stoppedGeneration: active.id }
  }

  private async close(scope: ProjectBotLifecycleScope, target: ProjectBotRecord, generation: string, reason: string) {
    if (target.state === 'closed' || target.state === 'closing') return this.summary(target, scope)
    const active = this.activeJob(scope, target)
    if (generation !== (active?.id ?? target.generation)) throw new Error('Project Bot generation is stale')
    if (active && !await this.dependencies.cancel(active.id)) throw new Error('Project Bot run could not be stopped before closing')
    const next = { ...target }
    next.state = active ? 'closing' : 'closed'
    next.lastJobId = active?.id ?? next.lastJobId
    next.generation = randomUUID()
    next.updatedAt = new Date().toISOString()
    next.lastAction = { action: 'close', reason, actor: scope.ownerId, at: next.updatedAt,
      result: active ? 'pending' : 'confirmed' }
    await this.replace(new Map([[target, next]]))
    return this.summary(next, scope)
  }

  private async restore(scope: ProjectBotLifecycleScope, target: ProjectBotRecord, generation: string, reason: string) {
    if (target.state !== 'closed') throw new Error('Project Bot is not closed')
    this.requireGeneration(target, generation)
    const next = { ...target }
    next.state = 'open'
    next.generation = randomUUID()
    next.updatedAt = new Date().toISOString()
    next.lastAction = { action: 'restore', reason, actor: scope.ownerId, at: next.updatedAt, result: 'confirmed' }
    await this.replace(new Map([[target, next]]))
    return this.summary(next, scope)
  }

  private async reorder(scope: ProjectBotLifecycleScope, target: ProjectBotRecord, generation: string, position: number | undefined, reason: string) {
    if ((this.activeJob(scope, target)?.id ?? target.generation) !== generation) throw new Error('Project Bot generation is stale')
    if (!position || position < 1) throw new TypeError('Project Bot position must be a positive integer')
    const scoped = this.state.bots.filter((item) => sameScope(item, scope)).sort((left, right) => left.position - right.position)
    const without = scoped.filter((item) => item !== target)
    without.splice(Math.min(position - 1, without.length), 0, target)
    const now = new Date().toISOString()
    const changes = new Map(without.map((item, index) => [item, { ...item, position: index + 1 }]))
    const next = changes.get(target) as ProjectBotRecord
    next.generation = randomUUID()
    next.updatedAt = now
    next.lastAction = { action: 'reorder', reason, actor: scope.ownerId, at: now, result: 'confirmed' }
    await this.replace(changes)
    return this.summary(next, scope)
  }

  private requireGeneration(target: ProjectBotRecord, generation: string) {
    if (target.generation !== generation) throw new Error('Project Bot generation is stale')
  }

  private activeJob(scope: ProjectBotLifecycleScope, target: ProjectBotRecord) {
    return this.dependencies.active(scope.projectId).find((job) => job.role === 'bot'
      && job.botConversationId === target.conversationId && typeof job.cwd === 'string' && resolve(job.cwd) === target.cwd)
  }

  private summaries(scope: ProjectBotLifecycleScope) {
    return this.state.bots.filter((item) => sameScope(item, scope))
      .sort((left, right) => left.position - right.position)
      .map((item) => this.summary(item, scope))
  }

  private summary(item: ProjectBotRecord, scope: ProjectBotLifecycleScope): ProjectBotLifecycleSummary {
    const active = this.activeJob(scope, item)
    return {
      id: item.id, conversationId: item.conversationId, projectId: item.projectId,
      name: item.name, agent: item.agent, model: item.model,
      lastAction: item.lastAction, reason: item.reason, order: item.position, state: item.state, generation: active?.id ?? item.generation,
      createdAt: item.createdAt, updatedAt: item.updatedAt, lastJobId: active?.id ?? item.lastJobId,
      ...(item.error ? { error: item.error } : {}),
      status: item.state === 'stopping' || item.state === 'closing' ? item.state : active ? 'running' : item.state,
    }
  }

  private async reconcile(scope: ProjectBotLifecycleScope) {
    const sessions = await this.dependencies.sessions(scope)
    const existing = new Set(this.state.bots.filter((item) => sameScope(item, scope)).map((item) => item.id))
    const ordinary = sessions.filter((session) => session.role === 'bot' && session.resume && session.botConversationId
      && !session.botConversationId.startsWith('project-bot-') && !existing.has(session.id))
    if (!ordinary.length) return
    const scopedCount = this.state.bots.filter((item) => sameScope(item, scope)).length
    const additions = ordinary.map((session, index): ProjectBotRecord => ({
      id: session.id,
      conversationId: session.botConversationId as string,
      projectId: scope.projectId,
      ownerId: scope.ownerId,
      scopeCwd: resolve(scope.cwd),
      cwd: resolve(session.cwd),
      name: session.title || session.id,
      agent: session.pluginId,
      model: 'unknown',
      reason: 'Existing project Bot session',
      position: scopedCount + index + 1,
      state: 'open',
      generation: randomUUID(),
      createdAt: session.updatedAt,
      updatedAt: session.updatedAt,
      lastAction: { action: 'adopt', reason: 'Existing project Bot session', actor: scope.ownerId,
        at: session.updatedAt, result: 'confirmed' },
    }))
    await this.update((state) => ({ ...state, bots: [...state.bots, ...additions] }))
  }

  private async confirmPending(scope: ProjectBotLifecycleScope) {
    const pending = this.state.bots.filter((item) => sameScope(item, scope)
      && (item.state === 'stopping' || item.state === 'closing') && !this.activeJob(scope, item))
    if (!pending.length) return
    const now = new Date().toISOString()
    const changes = new Map<ProjectBotRecord, ProjectBotRecord>()
    for (const original of pending) {
      const item = { ...original }
      changes.set(original, item)
      item.state = item.state === 'closing' ? 'closed' : 'open'
      item.generation = randomUUID()
      item.updatedAt = now
      if (item.lastAction) item.lastAction = { ...item.lastAction, at: now, result: 'confirmed' }
    }
    await this.replace(changes)
  }

  async delivery(scope: Pick<ProjectBotLifecycleScope, 'projectId' | 'cwd'>, id: string) {
    await this.load()
    await this.writes
    const target = this.state.bots.find((item) => item.projectId === scope.projectId && item.scopeCwd === resolve(scope.cwd) && item.id === id)
    if (!target) return {}
    if (target.state !== 'open') throw new Error('Project Bot is closed or stopping')
    return target.model === 'unknown' ? {} : { model: target.model }
  }

  private async load() {
    this.loaded ??= readFile(this.statePath, 'utf8').then((text) => {
      const parsed: unknown = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (parsed as ProjectBotLifecycleState).version !== 1
        || !Array.isArray((parsed as ProjectBotLifecycleState).bots)) throw new Error('Invalid Project Bot lifecycle state')
      const bots = (parsed as ProjectBotLifecycleState).bots.map(record)
      if (bots.some((item) => !item)) throw new Error('Invalid Project Bot lifecycle record')
      this.state = { version: 1, bots: bots as ProjectBotRecord[] }
    }, (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error }).catch((error) => {
      this.loaded = undefined
      throw error
    })
    await this.loaded
  }

  private replace(changes: Map<ProjectBotRecord, ProjectBotRecord>) {
    return this.update((state) => ({ ...state, bots: state.bots.map((item) => changes.get(item) ?? item) }))
  }

  private async update(change: (state: ProjectBotLifecycleState) => ProjectBotLifecycleState) {
    const write = this.writes.then(async () => {
      const next = change(this.state)
      await writeProjectState(this.statePath, next)
      this.state = next
    })
    this.writes = write.catch(() => undefined)
    await write
  }
}

export async function writeProjectState(path: string, next: unknown) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(next)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}
