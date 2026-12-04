import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { HeadlessProvider, HeadlessSessionSummary } from '../../src/types/api'
import { isRecord } from '../../electron/main/validation'

interface BotConversationBinding {
  pluginId: HeadlessProvider
  resume: string
  projectId: string
  cwd: string
  conversationId: string
  updatedAt: string
}

interface BotConversationState { version: 1; bindings: BotConversationBinding[] }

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
      this.state = { version: 1, bindings: bindings as BotConversationBinding[] }
    }, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    await this.loaded
  }

  async find(pluginId: HeadlessProvider, resume: string, cwd: string): Promise<string | undefined> {
    await this.load()
    await this.writes.catch(() => undefined)
    const path = resolve(cwd)
    return this.state.bindings.find((item) => item.pluginId === pluginId && item.resume === resume && item.cwd === path)?.conversationId
  }

  async findConversation(pluginId: HeadlessProvider, conversationId: string, cwd: string): Promise<string | undefined> {
    await this.load()
    const path = resolve(cwd)
    return this.state.bindings.some((item) => item.pluginId === pluginId && item.conversationId === conversationId && item.cwd === path)
      ? conversationId
      : undefined
  }

  async bind(pluginId: HeadlessProvider, resume: string, projectId: string, cwd: string, conversationId: string): Promise<void> {
    await this.load()
    const path = resolve(cwd)
    this.writes = this.writes.catch(() => undefined).then(async () => {
      const existing = this.state.bindings.find((item) => item.pluginId === pluginId && item.resume === resume)
      if (existing) {
        if (existing.cwd !== path || existing.projectId !== projectId || existing.conversationId !== conversationId) {
          throw new Error('Bot conversation binding conflicts with an existing native session')
        }
        return
      }
      const next: BotConversationState = { version: 1, bindings: [...this.state.bindings,
        { pluginId, resume, projectId, cwd: path, conversationId, updatedAt: new Date().toISOString() }] }
      await mkdir(dirname(this.statePath), { recursive: true })
      const temporary = `${this.statePath}.${randomUUID()}.tmp`
      await writeFile(temporary, JSON.stringify(next) + '\n', { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.statePath)
      this.state = next
    })
    await this.writes
  }

  async flush(): Promise<void> {
    await this.writes
  }
}

export async function restoreIndexedBotSession<T extends HeadlessSessionSummary>(index: BotConversationIndex, session: T): Promise<T> {
  if (!session.resume) return session
  const botConversationId = await index.find(session.pluginId, session.resume, session.cwd)
  return botConversationId ? { ...session, role: 'bot', botConversationId } : session
}
