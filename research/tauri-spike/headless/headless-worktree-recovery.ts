import type { RootTicket } from './root-admission'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'

import type { AgentWorktreeRecord, HeadlessStartOptions, PromptImage, HeadlessProvider } from '../../../src/types/api'
import { isHeadlessProvider } from '../contracts/plugins/providers'
import { isRecord } from '../../../electron/main/validation'
import { validatePromptImages } from '../../../electron/main/agent-rpc/command-schema'

export interface PendingHeadlessWorktreeTurn {
  root?: RootTicket
  worktreeId: string
  projectId: string
  cwd: string
  pluginId: HeadlessProvider
  role?: 'bot'
  botConversationId?: string
  prompt: string
  model?: string
  codexReasoningEffort?: string
  images?: PromptImage[]
  resume?: string
  createdAt: string
  updatedAt: string
  lastError?: string
  completed?: boolean
  deliveryCommit?: string
}

interface RecoveryState { version: 1; pending: PendingHeadlessWorktreeTurn[] }

function recoveryImages(value: unknown): PromptImage[] | undefined | null {
  try { return validatePromptImages(value) }
  catch { return null }
}

export function recoveryRoot(turn: PendingHeadlessWorktreeTurn): RootTicket {
  // v1 checkpoints predate root tickets. Resume tokens and updatedAt can change.
  return turn.root ?? { scope: turn.projectId, id: JSON.stringify([turn.worktreeId, turn.createdAt]), generation: 1 }
}

function parsePending(value: unknown): PendingHeadlessWorktreeTurn | undefined {
  const images = isRecord(value) ? recoveryImages(value.images) : null
  if (!isRecord(value)
    || images === null
    || typeof value.worktreeId !== 'string'
    || typeof value.projectId !== 'string'
    || typeof value.cwd !== 'string' || !isAbsolute(value.cwd)
    || !isHeadlessProvider(value.pluginId)
    || (value.role !== undefined && value.role !== 'bot')
    || typeof value.prompt !== 'string' || !value.prompt
    || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))
    || typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))) return undefined
  const root = value.root
  if (root !== undefined && (!isRecord(root) || root.scope !== value.projectId
    || typeof root.id !== 'string' || !root.id || root.generation !== 1)) return undefined
  return {
    ...(root ? { root: { scope: value.projectId, id: String(root.id), generation: 1 } } : {}),
    worktreeId: value.worktreeId,
    projectId: value.projectId,
    cwd: value.cwd,
    pluginId: value.pluginId,
    role: value.role,
    botConversationId: typeof value.botConversationId === 'string' ? value.botConversationId : undefined,
    prompt: value.prompt,
    model: typeof value.model === 'string' ? value.model : undefined,
    codexReasoningEffort: value.pluginId === 'codex' && typeof value.codexReasoningEffort === 'string' ? value.codexReasoningEffort : undefined,
    images,
    resume: typeof value.resume === 'string' ? value.resume : undefined,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    completed: value.completed === true || undefined,
    deliveryCommit: typeof value.deliveryCommit === 'string' ? value.deliveryCommit : undefined,
    lastError: typeof value.lastError === 'string' ? value.lastError.slice(0, 500) : undefined,
  }
}

export class HeadlessWorktreeRecovery {
  private state: RecoveryState = { version: 1, pending: [] }
  private readonly interruptedBots = new Set<string>()
  private loaded?: Promise<void>
  private writes = Promise.resolve()

  constructor(private readonly statePath: string) {}

  private async load(): Promise<void> {
    this.loaded ??= readFile(this.statePath, 'utf8').then((text) => {
      const parsed: unknown = JSON.parse(text)
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.pending)) return
      this.state = { version: 1, pending: parsed.pending.map(parsePending).filter((item): item is PendingHeadlessWorktreeTurn => Boolean(item)) }
      for (const turn of this.state.pending) {
        if (turn.role !== 'bot' || turn.completed) continue
        this.interruptedBots.add(turn.worktreeId)
        turn.lastError ??= 'AIO stopped before confirming this Bot turn. Review the session and its named tasks before continuing.'
      }
    }, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    await this.loaded
  }

  private async persist(): Promise<void> {
    const text = `${JSON.stringify(this.state, null, 2)}\n`
    this.writes = this.writes.catch(() => undefined).then(async () => {
      await mkdir(dirname(this.statePath), { recursive: true })
      const temporary = `${this.statePath}.${randomUUID()}.tmp`
      await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.statePath)
    })
    await this.writes
  }

  async checkpoint(record: AgentWorktreeRecord, options: HeadlessStartOptions, root?: RootTicket): Promise<PendingHeadlessWorktreeTurn> {
    if (root && (root.scope !== record.projectId || root.generation !== 1 || !root.id)) throw new Error('Invalid checkpoint root')
    await this.load()
    const existing = this.state.pending.find((item) => item.worktreeId === record.id)
    const replacingInterrupted = existing && options.role === 'bot' && options.pluginId === existing.pluginId
      && this.interruptedBots.has(record.id) && (options.resume && options.resume === existing.resume
        || options.botConversationId && options.botConversationId === existing.botConversationId)
    // A checkpoint whose ordinary restart recovery failed would otherwise
    // block every future turn in this worktree with no way to clear it. A new
    // explicit user turn deliberately supersedes that failed attempt.
    const replacingFailedRestart = Boolean(existing && existing.role !== 'bot'
      && existing.completed !== true && existing.lastError)
    // A completed turn may still be publishing its commit. Its delivery is pinned in the
    // worktree automation state, so a new foreground turn can safely take over the checkpoint.
    if (existing && existing.completed !== true && !replacingInterrupted && !replacingFailedRestart) {
      throw new Error('This session worktree already has a pending background turn')
    }
    const now = new Date().toISOString()
    const pending: PendingHeadlessWorktreeTurn = {
      ...(root ? { root: { ...root } } : {}),
      worktreeId: record.id,
      projectId: record.projectId,
      cwd: record.cwd,
      pluginId: options.pluginId,
      role: options.role,
      botConversationId: options.botConversationId,
      prompt: options.prompt,
      model: options.model,
      codexReasoningEffort: options.codexReasoningEffort,
      images: options.images,
      resume: options.resume,
      createdAt: now,
      updatedAt: now,
    }
    this.interruptedBots.delete(record.id)
    if (existing) this.state.pending.splice(this.state.pending.indexOf(existing), 1, pending)
    else this.state.pending.push(pending)
    try { await this.persist() }
    catch (error) {
      const index = this.state.pending.indexOf(pending)
      if (existing) {
        this.state.pending.splice(index, 1, existing)
        this.interruptedBots.add(record.id)
      } else this.state.pending.splice(index, 1)
      throw error
    }
    return { ...pending }
  }

  async updateResume(projectId: string, resume?: string): Promise<void> {
    if (!resume) return
    await this.load()
    const pending = this.state.pending.find((item) => item.projectId === projectId)
    if (!pending || pending.resume === resume) return
    pending.resume = resume
    pending.updatedAt = new Date().toISOString()
    delete pending.lastError
    await this.persist()
  }

  async markCompleted(projectId: string, deliveryCommit?: string): Promise<void> {
    await this.load()
    const pending = this.state.pending.find((item) => item.projectId === projectId)
    if (!pending) return
    if (pending.completed && (deliveryCommit === undefined || pending.deliveryCommit === deliveryCommit)) return
    pending.completed = true
    if (deliveryCommit) pending.deliveryCommit = deliveryCommit
    pending.updatedAt = new Date().toISOString()
    await this.persist()
  }

  async clearCompleted(projectId: string, deliveryCommit: string): Promise<void> {
    await this.load()
    const pending = this.state.pending.find((item) => item.projectId === projectId && item.completed && item.deliveryCommit === deliveryCommit)
    if (!pending) return
    this.state.pending.splice(this.state.pending.indexOf(pending), 1)
    await this.persist()
  }

  async recordRestartFailure(worktreeId: string, error: unknown): Promise<void> {
    await this.load()
    const pending = this.state.pending.find((item) => item.worktreeId === worktreeId)
    if (!pending) return
    pending.lastError = (error instanceof Error ? error.message : String(error)).slice(0, 500)
    pending.updatedAt = new Date().toISOString()
    await this.persist()
  }

  async pauseInterruptedBot(projectId: string): Promise<void> {
    await this.load()
    const pending = this.state.pending.find(item => item.projectId === projectId && item.role === 'bot' && !item.completed)
    if (!pending) return
    if (!pending.resume && !pending.botConversationId) return this.clearProject(projectId)
    this.interruptedBots.add(pending.worktreeId)
    await this.recordRestartFailure(pending.worktreeId, 'Bot connection interrupted. Check the previous turn before continuing.')
  }

  async clearProject(projectId: string): Promise<void> {
    await this.load()
    const previous = this.state.pending.length
    this.state.pending = this.state.pending.filter((item) => item.projectId !== projectId)
    if (this.state.pending.length !== previous) await this.persist()
  }

  async flush(): Promise<void> {
    await this.writes
  }

  async list(): Promise<PendingHeadlessWorktreeTurn[]> {
    await this.load()
    return this.state.pending.map((item) => ({ ...item }))
  }
}
