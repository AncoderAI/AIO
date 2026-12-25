import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { HeadlessProvider, HeadlessSessionSummary } from '../../src/types/api'
import { isRecord } from '../../electron/main/validation'
import { PROJECT_BOT_PREFIX } from './bot-conversation'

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

  async find(pluginId: HeadlessProvider, resume: string, cwd: string): Promise<string | undefined> {
    const entry = await this.findNative(pluginId, resume)
    return entry?.cwd === resolve(cwd) ? entry.conversationId : undefined
  }

  async findNative(pluginId: HeadlessProvider, resume: string): Promise<BotConversationBinding | undefined> {
    await this.load()
    const canonical = pluginId === 'omp' ? await realpath(resume).catch(() => resume) : resume
    await this.writes.catch(() => undefined)
    return this.state.bindings.find((item) => item.pluginId === pluginId
      && (nativeKey(pluginId, item.resume) === nativeKey(pluginId, canonical) || nativeKey(pluginId, item.resume) === nativeKey(pluginId, resume)))
  }

  async claimProjectBot(conversationId: string): Promise<void> {
    if (!conversationId.startsWith(PROJECT_BOT_PREFIX)) throw new TypeError('Invalid Project Bot identity')
    await this.update((state) => state.projectBots?.includes(conversationId) ? state : {
      ...state, projectBots: [...(state.projectBots ?? []), conversationId],
    })
  }

  async findConversation(pluginId: HeadlessProvider, conversationId: string, cwd: string): Promise<string | undefined> {
    await this.load()
    await this.writes.catch(() => undefined)
    const path = resolve(cwd)
    return this.state.bindings.some((item) => item.pluginId === pluginId && item.conversationId === conversationId && item.cwd === path)
      ? conversationId
      : undefined
  }

  async bind(pluginId: HeadlessProvider, resume: string, projectId: string, cwd: string, conversationId: string): Promise<void> {
    const path = resolve(cwd)
    await this.update(async (state) => {
      const canonical = pluginId === 'omp' ? await realpath(resume).catch(() => resume) : resume
      const existing = state.bindings.find((item) => item.pluginId === pluginId && nativeKey(pluginId, item.resume) === nativeKey(pluginId, canonical))
      if (existing) {
        if (existing.cwd !== path || existing.projectId !== projectId || existing.conversationId !== conversationId) {
          throw new Error('Bot conversation binding conflicts with an existing native session')
        }
        return state
      }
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

export async function restoreIndexedBotSession<T extends HeadlessSessionSummary>(index: BotConversationIndex, session: T): Promise<T> {
  const stored = session.resume ? await index.findNative(session.pluginId, session.resume) : undefined
  if (stored && stored.cwd === resolve(session.cwd)
    && (!stored.conversationId.startsWith(PROJECT_BOT_PREFIX) || stored.projectId === session.projectId)) {
    return { ...session, role: 'bot', botConversationId: stored.conversationId }
  }
  return session.botConversationId?.startsWith(PROJECT_BOT_PREFIX) ? { ...session, botConversationId: undefined } : session
}
