import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { taskGeneration, type TaskGenerationReader } from './task-receipts'
import type { ProjectBotManagement } from './management'
import { writeProjectState } from './state'
import { ProjectDirectoryBusy } from './isolation'

export type ProjectControlScope = { projectId: string; cwd: string; ownerId: string }
export type ProjectControlTarget = { kind: 'bot'; id: string } | { kind: 'task'; task: string }
export type ProjectControlInput =
  | { action: 'status' }
  | { action: 'pause' | 'resume'; reason: string }
  | ({ action: 'takeover' | 'release'; generation: string | number; reason: string } & ProjectControlTarget)

interface TakeoverRecord {
  kind: 'bot' | 'task'
  target: string
  generation: string | number
  reason: string
  actor: string
  at: string
}

interface ScopeRecord {
  projectId: string
  cwd: string
  ownerId: string
  paused: boolean
  pauseReason?: string
  updatedAt: string
  takeovers: TakeoverRecord[]
}

interface ControlState { version: 1; scopes: ScopeRecord[] }

function key(scope: ProjectControlScope) {
  return `${scope.projectId}\0${scope.ownerId}\0${resolve(scope.cwd)}`
}

function targetKey(target: ProjectControlTarget) {
  return target.kind === 'bot' ? target.id : target.task
}

function validGeneration(value: unknown): value is string | number {
  return (typeof value === 'string' && value.length > 0 && value.length <= 256 && !value.includes('\0'))
    || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
}

function validRecord(value: unknown): value is ScopeRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Partial<ScopeRecord>
  return typeof item.projectId === 'string' && !!item.projectId
    && typeof item.cwd === 'string' && !!item.cwd
    && typeof item.ownerId === 'string' && !!item.ownerId
    && typeof item.paused === 'boolean'
    && typeof item.updatedAt === 'string' && Number.isFinite(Date.parse(item.updatedAt))
    && Array.isArray(item.takeovers) && item.takeovers.every((entry) => entry && typeof entry === 'object'
      && (entry.kind === 'bot' || entry.kind === 'task') && typeof entry.target === 'string' && !!entry.target
      && validGeneration(entry.generation) && typeof entry.reason === 'string'
      && typeof entry.actor === 'string' && typeof entry.at === 'string' && Number.isFinite(Date.parse(entry.at)))
}

export class ProjectBotControl {
  private state: ControlState = { version: 1, scopes: [] }
  private loaded?: Promise<void>
  private writes = Promise.resolve()
  private admissions = new Map<string, Promise<void>>()

  // Serialize host admission with control changes, never the executor's lifetime.
  async run<T>(scope: ProjectControlScope, operation: () => Promise<T>): Promise<T> {
    const id = key(scope)
    for (;;) {
      const previous = this.admissions.get(id) ?? Promise.resolve()
      const result = previous.then(operation)
      const tail = result.then(() => undefined, () => undefined)
      this.admissions.set(id, tail)
      try {
        return await result
      } catch (error) {
        if (!(error instanceof ProjectDirectoryBusy)) throw error
        await error.wait()
      } finally {
        if (this.admissions.get(id) === tail) this.admissions.delete(id)
      }
    }
  }

  constructor(private readonly statePath: string) {}

  async manage(scope: ProjectControlScope, input: ProjectControlInput) {
    await this.load()
    if (input.action === 'status') {
      await this.writes
      return this.summary(this.find(scope) ?? this.newScope(scope))
    }
    const changeInput = input
    const change = this.writes.catch(() => undefined).then(async () => {
      const next = structuredClone(this.state)
      const current = this.scope(scope, next)
      const now = new Date().toISOString()
      if (!('kind' in changeInput)) {
        current.paused = changeInput.action === 'pause'
        current.pauseReason = changeInput.action === 'pause' ? changeInput.reason : undefined
        current.updatedAt = now
      } else {
        const target = targetKey(changeInput)
        const index = current.takeovers.findIndex((entry) => entry.kind === changeInput.kind && entry.target === target)
        if (changeInput.action === 'takeover') {
          const takeover = { kind: changeInput.kind, target, generation: changeInput.generation, reason: changeInput.reason,
            actor: scope.ownerId, at: now }
          if (index < 0) current.takeovers.push(takeover)
          else current.takeovers[index] = takeover
        } else {
          if (index < 0 || current.takeovers[index].generation !== changeInput.generation) {
            throw new Error('Project executor generation is stale')
          }
          current.takeovers.splice(index, 1)
        }
        current.updatedAt = now
      }
      await writeProjectState(this.statePath, next)
      this.state = next
      return this.summary(current)
    })
    this.writes = change.then(() => undefined, () => undefined)
    return change
  }

  async assertDispatch(scope: ProjectControlScope, target?: ProjectControlTarget) {
    await this.load()
    await this.writes
    const current = this.find(scope)
    if (current?.paused) throw new Error('Project dispatch is paused')
    if (target && current?.takeovers.some((entry) => entry.kind === target.kind && entry.target === targetKey(target))) {
      throw new Error('Project executor is controlled from its original session')
    }
  }

  async assertManagement(scope: ProjectControlScope, target: ProjectControlTarget, generation: string | number) {
    await this.load()
    await this.writes
    const current = this.find(scope)
    const takeover = current?.takeovers.find((entry) => entry.kind === target.kind && entry.target === targetKey(target))
    if (takeover) throw new Error(`Project executor is controlled from its original session at generation ${takeover.generation}; requested ${generation}`)
  }

  private find(scope: ProjectControlScope, state = this.state) {
    const wanted = key(scope)
    return state.scopes.find((entry) => key(entry) === wanted)
  }

  private newScope(scope: ProjectControlScope): ScopeRecord {
    return { ...scope, cwd: resolve(scope.cwd), paused: false,
      updatedAt: new Date().toISOString(), takeovers: [] }
  }

  private scope(scope: ProjectControlScope, state = this.state) {
    const existing = this.find(scope, state)
    if (existing) return existing
    const created = this.newScope(scope)
    state.scopes.push(created)
    return created
  }

  private summary(scope: ScopeRecord) {
    return { paused: scope.paused, ...(scope.pauseReason ? { reason: scope.pauseReason } : {}),
      updatedAt: scope.updatedAt, takeovers: scope.takeovers.map((entry) => ({ ...entry })) }
  }

  private async load() {
    this.loaded ??= readFile(this.statePath, 'utf8').then((text) => {
      const parsed: unknown = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (parsed as ControlState).version !== 1
        || !Array.isArray((parsed as ControlState).scopes) || !(parsed as ControlState).scopes.every(validRecord)) {
        throw new Error('Invalid Project Bot control state')
      }
      const scopes = (parsed as ControlState).scopes
      if (new Set(scopes.map(key)).size !== scopes.length) {
        throw new Error('Invalid Project Bot control state')
      }
      this.state = { version: 1, scopes: scopes.map((entry) => ({ ...entry, cwd: resolve(entry.cwd) })) }
    }, (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error }).catch((error) => {
      this.loaded = undefined
      throw error
    })
    await this.loaded
  }
}

export function projectControlInput(data: Record<string, unknown>): ProjectControlInput {
  const { action } = data
  if (action === 'status') {
    if (Object.keys(data).length !== 1) throw new TypeError('Unexpected project control field')
    return { action }
  }
  if (action === 'pause' || action === 'resume') {
    if (Object.keys(data).some((field) => !['action', 'reason'].includes(field))) throw new TypeError('Unexpected project control field')
    if (typeof data.reason !== 'string' || !data.reason.trim() || data.reason.length > 512) throw new TypeError('Invalid control reason')
    return { action, reason: data.reason }
  }
  if (action !== 'takeover' && action !== 'release') throw new TypeError('Invalid project control action')
  if (Object.keys(data).some((field) => !['action', 'kind', 'id', 'task', 'generation', 'reason'].includes(field))
    || (data.kind !== 'bot' && data.kind !== 'task') || !validGeneration(data.generation)
    || typeof data.reason !== 'string' || !data.reason.trim() || data.reason.length > 512) {
    throw new TypeError('Invalid project control request')
  }
  if (data.kind === 'bot') {
    if (typeof data.id !== 'string' || !data.id || data.task !== undefined) throw new TypeError('Invalid Project Bot target')
    return { action, kind: 'bot', id: data.id, generation: data.generation, reason: data.reason }
  }
  if (typeof data.task !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(data.task) || data.id !== undefined) {
    throw new TypeError('Invalid project task target')
  }
  return { action, kind: 'task', task: data.task, generation: data.generation, reason: data.reason }
}

export async function assertTakeoverGeneration(services: {
  namedTasks?: TaskGenerationReader
  manageProjectBot?(scope: ProjectControlScope, input: ProjectBotManagement, signal: AbortSignal): Promise<unknown>
} | undefined, scope: ProjectControlScope, input: ProjectControlInput, signal: AbortSignal) {
  if (input.action !== 'takeover') return
  if (input.kind === 'task') {
    const generation = await taskGeneration(services?.namedTasks, scope.ownerId, input.task)
    if (generation === undefined || generation !== input.generation) throw new Error('Project task generation is stale')
    return
  }
  const result = await services?.manageProjectBot?.(scope, { action: 'list' }, signal)
  const bots = result && typeof result === 'object' && Array.isArray((result as { bots?: unknown }).bots)
    ? (result as { bots: Array<{ id?: unknown; generation?: unknown }> }).bots : []
  const current = bots.find((item) => item.id === input.id)
  if (!current || current.generation !== input.generation) throw new Error('Project Bot generation is stale')
}
