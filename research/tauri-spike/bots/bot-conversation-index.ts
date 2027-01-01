import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { HeadlessProvider, HeadlessSessionSummary } from '../../../src/types/api'
import { isRecord } from '../../../electron/main/validation'
import { botConversationOwnerId, PROJECT_BOT_PREFIX } from '../contracts/bot-conversation'

interface BotConversationBinding {
  pluginId: HeadlessProvider
  resume: string
  projectId: string
  cwd: string
  conversationId: string
  updatedAt: string
}

interface BotConversationState { version: 1; bindings: BotConversationBinding[]; projectBots?: string[] }

export function nativeKey(pluginId: HeadlessProvider, resume: string): string {
  if (pluginId !== 'omp') return resume
  const path = resolve(resume)
  return process.platform === 'win32' ? path.toLowerCase() : path
}

function binding(value: unknown): BotConversationBinding | undefined {
  if (!isRecord(value)
    || (value.pluginId !== 'omp' && value.pluginId !== 'claude' && value.pluginId !== 'codex' && value.pluginId !== 'grok-build' && value.pluginId !== 'pi')
    || typeof value.resume !== 'string' || !value.resume
    || typeof value.projectId !== 'string' || !value.projectId
    || typeof value.cwd !== 'string' || !value.cwd
    || typeof value.conversationId !== 'string' || !/^[A-Za-z0-9_.:@-]{1,256}$/.test(value.conversationId)
    || typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))) return undefined
  return {
    pluginId: value.pluginId,
    resume: value.resume,
    projectId: value.projectId,
    cwd: resolve(value.cwd),
    conversationId: value.conversationId,
    updatedAt: value.updatedAt,
  }
}

export class BotConversationIndex {
  private state: BotConversationState = { version: 1, bindings: [] }
  private loaded?: Promise<void>
  private writes = Promise.resolve()

  constructor(private readonly statePath: string) {}

  private async load(): Promise<void> {
    this.loaded ??= readFile(this.statePath, 'utf8').then((text) => {
      const parsed: unknown = JSON.parse(text)
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.bindings)) throw new Error('Invalid Bot conversation index')
      const bindings = parsed.bindings.map(binding)
      if (bindings.some((item) => !item)) throw new Error('Invalid Bot conversation binding')
      const projectBots = parsed.projectBots
      if (projectBots !== undefined && (!Array.isArray(projectBots) || projectBots.some((id) => typeof id !== 'string' || !id.startsWith(PROJECT_BOT_PREFIX)))) {
        throw new Error('Invalid Project Bot identity index')
      }
      this.state = { version: 1, bindings: bindings as BotConversationBinding[], projectBots }
    }, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    }).catch((error) => {
      this.loaded = undefined
      throw error
    })
    await this.loaded
  }

  async find(pluginId: HeadlessProvider, resume: string, cwd: string, projectId?: string): Promise<string | undefined> {
    const matches = await this.nativeBindings(pluginId, resume)
    const [first] = matches
    const path = resolve(cwd)
    if (!first || first.cwd !== path || (projectId !== undefined && first.projectId !== projectId)
      || (projectId === undefined && first.conversationId.startsWith(PROJECT_BOT_PREFIX))
      || matches.some((item) => item.projectId !== first.projectId || item.cwd !== path || item.conversationId !== first.conversationId)) {
      return undefined
    }
    return this.conversationConflicts(first.conversationId, path, first.projectId) ? undefined : first.conversationId
  }

  async activeBindings(owners: ReadonlySet<string>) {
    const bindings = new Map<string, BotConversationBinding>()
    if (!owners.size) return []
    await this.load()
    await this.writes
    for (const binding of this.state.bindings) {
      const { projectId, cwd, conversationId } = binding
      const owner = botConversationOwnerId(projectId, cwd, conversationId)
      if (!owners.has(owner) || this.conversationConflicts(conversationId, cwd, projectId)) continue
      // A handoff can leave multiple bindings. Show the conversation only once.
      bindings.set(owner, binding)
    }
    return [...bindings.values()]
  }

  async findNative(pluginId: HeadlessProvider, resume: string): Promise<BotConversationBinding | undefined> {
    const matches = await this.nativeBindings(pluginId, resume)
    const [first] = matches
    if (first && matches.some((item) => item.projectId !== first.projectId || item.cwd !== first.cwd || item.conversationId !== first.conversationId)) {
      throw new Error('Conflicting native session bindings in Bot conversation index')
    }
    return first
  }

  private async nativeBindings(pluginId: HeadlessProvider, resume: string): Promise<BotConversationBinding[]> {
    await this.load()
    const canonical = pluginId === 'omp' ? await realpath(resume).catch(() => resume) : resume
    await this.writes.catch(() => undefined)
    return this.state.bindings.filter((item) => item.pluginId === pluginId
      && (nativeKey(pluginId, item.resume) === nativeKey(pluginId, canonical) || nativeKey(pluginId, item.resume) === nativeKey(pluginId, resume)))
  }

  async claimProjectBot(conversationId: string): Promise<void> {
    if (!conversationId.startsWith(PROJECT_BOT_PREFIX)) throw new TypeError('Invalid Project Bot identity')
    await this.update((state) => state.projectBots?.includes(conversationId) ? state : {
      ...state, projectBots: [...(state.projectBots ?? []), conversationId],
    })
  }

  async findConversation(pluginId: HeadlessProvider, conversationId: string, cwd: string, projectId: string): Promise<string | undefined> {
    await this.load()
    await this.writes.catch(() => undefined)
    const path = resolve(cwd)
    const bindings = this.state.bindings
    if (this.conversationConflicts(conversationId, path, projectId)) return undefined
    // A source must have at least one native session that resolves unambiguously.
    const sources = new Set<string>()
    const otherOwners = new Set<string>()
    for (const item of bindings) {
      if (item.pluginId !== pluginId) continue
      const key = nativeKey(pluginId, pluginId === 'omp' ? await realpath(item.resume).catch(() => item.resume) : item.resume)
      if (item.conversationId === conversationId) sources.add(key)
      else otherOwners.add(key)
    }
    for (const resume of sources) {
      if (!otherOwners.has(resume)) return conversationId
    }
    return undefined
  }

  private conversationConflicts(conversationId: string, cwd: string, projectId: string): boolean {
    return this.state.bindings.some((item) => item.conversationId === conversationId && (item.projectId !== projectId || item.cwd !== cwd))
  }

  async bind(pluginId: HeadlessProvider, resume: string, projectId: string, cwd: string, conversationId: string): Promise<void> {
    const path = resolve(cwd)
    await this.update(async (state) => {
      const canonical = pluginId === 'omp' ? await realpath(resume).catch(() => resume) : resume
      const existing = state.bindings.filter((item) => item.pluginId === pluginId
        && (nativeKey(pluginId, item.resume) === nativeKey(pluginId, canonical) || nativeKey(pluginId, item.resume) === nativeKey(pluginId, resume)))
      if (existing.some((item) => item.cwd !== path || item.projectId !== projectId || item.conversationId !== conversationId)) {
        throw new Error('Bot conversation binding conflicts with an existing native session')
      }
      if (this.conversationConflicts(conversationId, path, projectId)) {
        throw new Error('Bot conversation binding conflicts with an existing project or directory')
      }
      if (existing.length) return state
      return { ...state, bindings: [...state.bindings,
        { pluginId, resume: canonical, projectId, cwd: path, conversationId, updatedAt: new Date().toISOString() }] }
    })
  }

  private async update(change: (state: BotConversationState) => BotConversationState | Promise<BotConversationState>): Promise<void> {
    this.writes = this.writes.catch(() => undefined).then(async () => {
      await this.load()
      const next = await change(this.state)
      if (this.state === next) return
      await mkdir(dirname(this.statePath), { recursive: true })
      const temporary = `${this.statePath}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, `${JSON.stringify(next)}\n`, { encoding: 'utf8', mode: 0o600 })
        await rename(temporary, this.statePath)
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined)
        throw error
      }
      this.state = next
    })
    await this.writes
  }

  async flush(): Promise<void> {
    await this.writes
  }
}

/** A null grant is for authorized history whose worktree grant is no longer available. */
export async function restoreIndexedBotSession<T extends HeadlessSessionSummary>(
  index: BotConversationIndex, session: T, bindingProjectId: string | null | undefined = session.projectId,
): Promise<T> {
  const { pluginId, resume, cwd, projectId } = session
  if (resume && projectId) {
    const botConversationId = await index.find(pluginId, resume, cwd, bindingProjectId ?? projectId)
      ?? (bindingProjectId === null ? await index.find(pluginId, resume, cwd) : undefined)
    if (botConversationId && (!botConversationId.startsWith(PROJECT_BOT_PREFIX) || (bindingProjectId ?? projectId) === projectId)) {
      return { ...session, role: 'bot', botConversationId }
    }
  }
  return session.botConversationId?.startsWith(PROJECT_BOT_PREFIX) ? { ...session, botConversationId: undefined } : session
}
