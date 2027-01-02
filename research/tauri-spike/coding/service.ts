import { predictionRequestId, visibleAnswer, visiblePrompt } from '../../../src/lib/prediction-protocol'
import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { access, appendFile, mkdir, readFile, readdir, realpath, rename, stat, statfs, unlink, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import type { CodingActivityDelta, CodingActivityUpdate, CodingAvailability, CodingDelta, CodingProvider, CodingSessionProvider, CodingSession, CodingSessionSummary } from '../../../src/types/coding'
import type { HeadlessSession, HeadlessSessionSummary, TerminalAgent } from '../../../src/types/api'
import { isPathWithin, isRecord, requireString } from '../../../electron/main/validation'
import { validatePromptImages } from '../../../electron/main/agent-rpc/command-schema'
import { headlessTaskPrompt } from '../../../src/lib/headlessPrompt'
import { agentHandoffRequest } from '../../../src/lib/bot-handoff'
import { summarizeCodingTask } from '../../../src/lib/coding-task-summary'
import { applyCodingActivityUpdate, finalizeCodingActivities, isCodingActivity, MAX_CODING_ACTIVITIES } from '../../../src/lib/coding-activities'
import { runProcess } from '../../../electron/main/process-utils'
import { CODING_CLI_IDS, codingServiceAdapter, isCodingServiceProvider } from '../cli-plugins/adapters'
import type { CodingCliExecutableDetection, CodingCliExecutableOptions, CodingHeadlessRunnerPool } from '../cli-plugins/adapter'
import type { CodingCliLaunchObserver, CodingReceipt, CodingTurn } from './types'
import { recoverNativeHistory, transcriptUnchanged, type TranscriptStamp } from './native-recovery'
import { aioBotConversationId, offsetHeadlessCursor, paginateHeadlessMessages, visibleHeadlessPrompt } from '../headless/headless-history'

const MAX_SESSIONS = 200
const MAX_MESSAGES_PER_SESSION = 10_000
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024
const MAX_PROMPT_CHARS = 1024 * 1024
// Leaves headroom for the transport envelope under the 32 MiB desktop frame limit.
const MAX_PROFILE_BYTES = 24 * 1024 * 1024
// The persisted profile is normally compacted below MAX_PROFILE_BYTES. A larger
// read ceiling lets AIO recover profiles written while several large turns were
// active without making the retention target a lifetime failure threshold.
const MAX_PROFILE_LOAD_BYTES = 256 * 1024 * 1024
const MAX_SESSION_HISTORY_BYTES = 16 * 1024 * 1024
const MAX_MESSAGE_ARCHIVE_LOAD_BYTES = 256 * 1024 * 1024
const MAX_HISTORY_CACHE_BYTES = 2 * 1024 * 1024
const MAX_HISTORY_CACHE_PAGES = 64
const MAX_ARCHIVE_PAGE_BYTES = 24 * 1024 * 1024
const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024
const DELTA_COALESCE_MS = 16
const IMAGE_MIME = /^image\/(png|jpeg|gif|webp)$/i

interface StoredSession extends CodingSession {
  nativeId?: string
  updatedAt?: string
  archivedMessageCount?: number
  messages: StoredMessage[]
}

interface StoredImageReference {
  sha256: string
  mimeType: string
}

interface StoredMessage extends Omit<CodingSession['messages'][number], 'images'> {
  headlessJobId?: string
  /** Content-addressed attachments stored outside the bounded profile JSON. */
  imageRefs?: StoredImageReference[]
}

interface PendingMessageArchive {
  offset: number
  messages: StoredMessage[]
}

const liveMessageImages = new WeakMap<StoredMessage, NonNullable<CodingSession['messages'][number]['images']>>()

interface ActiveTurn {
  stopRoot?: () => void
  controller: AbortController
  done: Promise<void>
  cwd: string
  steer?: (text: string) => Promise<boolean>
  steerPending?: Promise<boolean>
  pendingLength?: number
  deferredSteers?: Map<StoredMessage, number>
}

interface PendingDelta {
  session: StoredSession
  messageIndex: number
  offset: number
  chunk: string
  timer?: ReturnType<typeof setTimeout>
}

interface PendingActivity {
  session: StoredSession
  messageIndex: number
  updates: CodingActivityUpdate[]
  timer?: ReturnType<typeof setTimeout>
}

export type CodingRunner = (turn: CodingTurn) => Promise<CodingReceipt>
export interface TrustedCodingOptions { checkRoot?: () => void; stopRoot?: () => void; onFinalAnswer?: (text: string, nativeId: string, model?: string) => void; environment?: NodeJS.ProcessEnv; role?: 'bot'; headlessJobId?: string; run?: CodingRunner; codexReasoningEffort?: string }
export type IsolatedCodingRunnerFactory = (provider: CodingProvider) => Promise<CodingHeadlessRunnerPool>

function isProvider(value: unknown): value is CodingSessionProvider {
  return value === 'pi' || value === 'grok-build' || isCodingServiceProvider(value)
}

function attachmentDigest(mimeType: string, bytes: Uint8Array): string {
  return createHash('sha256').update(mimeType.toLowerCase()).update('\0').update(bytes).digest('hex')
}

async function findExecutable(provider: CodingProvider): Promise<string | undefined> {
  const candidates = codingServiceAdapter(provider).headless.executableCandidates(process.env, process.platform)
  for (const candidate of candidates) {
    if (!isAbsolute(candidate) || (process.platform === 'win32' && !candidate.toLowerCase().endsWith('.exe'))) continue
    try {
      const path = await realpath(candidate)
      if (process.platform === 'win32' && !path.toLowerCase().endsWith('.exe')) continue
      if (!(await stat(path)).isFile()) continue
      await access(path, constants.X_OK)
      return path
    } catch { /* Continue looking for an installed binary. */ }
  }
  return undefined
}

export async function detectCodingExecutable(
  provider: CodingProvider,
  options: CodingCliExecutableOptions = {},
): Promise<CodingCliExecutableDetection | undefined> {
  if (!options.explicitPath) {
    const path = await findExecutable(provider)
    return path ? { path } : undefined
  }
  if (!isAbsolute(options.explicitPath)) return { issue: 'invalid-path' }
  let path: string
  try {
    path = await realpath(options.explicitPath)
    if (!(await stat(path)).isFile()) return { issue: 'invalid-path' }
    await access(path, constants.X_OK)
  } catch {
    return { issue: 'invalid-path' }
  }
  try {
    const result = await runProcess(path, ['--version'], {
      timeoutMs: 5_000,
      maxBytes: 64 * 1024,
    })
    if (result.code !== 0 || result.timedOut || result.outputExceeded) return { issue: 'cannot-run' }
    const version = /\bv?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/.exec(result.stdout + '\n' + result.stderr)?.[1]
    if (!version) return { issue: 'cannot-run' }
    return { path, version, source: 'configured' }
  } catch {
    return { issue: 'cannot-run' }
  }
}

function snapshot(session: StoredSession): CodingSession {
  const { nativeId: _nativeId, updatedAt: _updatedAt, archivedMessageCount: _archivedMessageCount, ...publicSession } = session
  return {
    ...publicSession,
    messages: session.messages.map((storedMessage) => {
      const { activities, imageRefs: _imageRefs, ...message } = storedMessage
      const images = liveMessageImages.get(storedMessage)
      return {
        ...message,
        ...(images?.length ? { images } : {}),
        ...(activities?.length ? { activities: activities.map((activity) => ({ ...activity })) } : {}),
      }
    }),
  }
}

function storedSession(value: unknown): value is StoredSession {
  return isRecord(value)
    && typeof value.id === 'string'
    && isProvider(value.provider)
    && typeof value.cwd === 'string' && isAbsolute(value.cwd)
    && typeof value.revision === 'number' && Number.isSafeInteger(value.revision)
    && ['running', 'idle', 'failed', 'cancelled'].includes(String(value.status))
    && (value.error === undefined || typeof value.error === 'string')
    && (value.nativeId === undefined || typeof value.nativeId === 'string')
    && (value.updatedAt === undefined || typeof value.updatedAt === 'string')
    && (value.archivedMessageCount === undefined || typeof value.archivedMessageCount === 'number'
      && Number.isSafeInteger(value.archivedMessageCount) && value.archivedMessageCount >= 0)
    && (value.role === undefined || value.role === 'bot')
    && Array.isArray(value.messages)
    && value.messages.every((message) => isRecord(message)
      && (message.role === 'user' || message.role === 'assistant')
      && (message.headlessJobId === undefined || typeof message.headlessJobId === 'string')
      && typeof message.text === 'string' && Buffer.byteLength(message.text) <= MAX_MESSAGE_BYTES
      && (message.timestamp === undefined || typeof message.timestamp === 'number' && Number.isFinite(message.timestamp))
      && (message.durationMs === undefined || typeof message.durationMs === 'number' && Number.isFinite(message.durationMs) && message.durationMs >= 0)
      && (message.assistantOffset === undefined || typeof message.assistantOffset === 'number'
        && Number.isSafeInteger(message.assistantOffset) && message.assistantOffset >= 0)
      && (message.imageRefs === undefined || Array.isArray(message.imageRefs) && message.imageRefs.length <= 8
        && message.imageRefs.every((image) => isRecord(image)
          && typeof image.sha256 === 'string' && /^[a-f0-9]{64}$/.test(image.sha256)
          && typeof image.mimeType === 'string' && IMAGE_MIME.test(image.mimeType)))
      && (message.activities === undefined || (Array.isArray(message.activities)
        && message.activities.length <= MAX_CODING_ACTIVITIES
        && message.activities.every(isCodingActivity))))
}

// Only the last nonblank line can be a frame. Keep its raw text for final
// reconciliation, but inspect each incoming character just once.
class PredictionStream {
  pending = ''
  private readonly marker: string
  private lineStart = 0
  private lastContent = 0
  private phase: 'marker' | 'payload' | 'null' | 'object' | 'closed' | 'ordinary' = 'marker'
  private matched = 0
  private depth = 0
  private quoted = false
  private escaped = false

  constructor(private readonly id: string) {
    this.marker = `[AIO prediction ${id}]`
  }

  push(delta: string): string {
    const offset = this.pending.length
    let release = 0
    for (let i = 0; i < delta.length; i++) {
      const char = delta[i]
      const end = offset + i + 1
      if (char === '\n') {
        this.lineStart = end
        this.phase = 'marker'
        this.matched = 0
        continue
      }
      const space = /\s/.test(char)
      if (!space) {
        // A new nonblank line makes any earlier candidate ordinary output.
        if (this.lastContent <= this.lineStart) release = this.lastContent
        this.lastContent = end
      }
      switch (this.phase) {
        case 'marker':
          if (char !== this.marker[this.matched++]) this.phase = 'ordinary'
          else if (this.matched === this.marker.length) this.phase = 'payload'
          break
        case 'payload':
          if (space) break
          if (char === '{') {
            this.phase = 'object'
            this.depth = 1
            this.quoted = this.escaped = false
          } else if (char === 'n') {
            this.phase = 'null'
            this.matched = 1
          } else this.phase = 'ordinary'
          break
        case 'null':
          if (char !== 'null'[this.matched++]) this.phase = 'ordinary'
          break
        case 'object':
          if (this.escaped) this.escaped = false
          else if (this.quoted && char === '\\') this.escaped = true
          else if (char === '"') this.quoted = !this.quoted
          else if (!this.quoted && char === '{') this.depth++
          else if (!this.quoted && char === '}' && --this.depth === 0) {
            // Only a complete outer object can expose an unrecognized type.
            const line = this.lineStart < offset
              ? this.pending.slice(this.lineStart) + delta.slice(0, i + 1)
              : delta.slice(this.lineStart - offset, i + 1)
            const rest = delta.slice(i + 1)
            this.phase = (/^[^\S\n]*(?:\n|$)/.test(rest) && visibleAnswer(line, true, this.id)) ? 'ordinary' : 'closed'
          }
          break
      }
      if (!space && this.phase === 'ordinary') release = end
    }
    this.pending += delta
    if (!release) return ''
    const visible = this.pending.slice(0, release)
    this.pending = this.pending.slice(release)
    this.lastContent -= release
    this.lineStart = Math.max(0, this.lineStart - release)
    return visible
  }
}

export class CodingCliService {
  private readonly sessions = new Map<string, StoredSession>()
  private readonly active = new Map<string, ActiveTurn>()
  private readonly admitting = new Set<string>()
  private readonly repairs = new Map<string, Promise<void>>()
  private readonly historyChecks = new Map<string, { revision: number; stamp: TranscriptStamp }>()
  private readonly deltas = new Map<string, PendingDelta>()
  private readonly activityDeltas = new Map<string, PendingActivity>()
  private readonly streamed = new Set<string>()
  private readonly pendingMessageArchives = new Map<string, PendingMessageArchive[]>()
  private readonly run: Record<CodingProvider, CodingRunner>
  private readonly pools: CodingHeadlessRunnerPool[] = []
  private writeQueue = Promise.resolve()
  private checkpointTimer?: ReturnType<typeof setTimeout>
  private checkpointPending = false
  private dirty = false
  private restoreRequest?: Promise<void>
  private closing = false

  constructor(
    private readonly file: string,
    private readonly authorizeCwd: (path: string) => Promise<string>,
    private readonly publish: (session: CodingSession) => void,
    readonly resolveExecutable = findExecutable,
    run?: Record<CodingProvider, CodingRunner>,
    private readonly publishDelta: (delta: CodingDelta) => void = () => undefined,
    private readonly onCliLaunch?: CodingCliLaunchObserver,
    private readonly createIsolatedRunner: IsolatedCodingRunnerFactory = (provider) => codingServiceAdapter(provider).headless.createRunner(this.onCliLaunch),
    private readonly publishActivity: (delta: CodingActivityDelta) => void = () => undefined,
    private readonly historyRetentionSessions: () => number = () => MAX_SESSIONS,
  ) {
    const lazyRunner = (load: () => Promise<CodingHeadlessRunnerPool>): CodingRunner => {
      let loading: Promise<CodingHeadlessRunnerPool> | undefined
      return async (turn) => {
        loading ??= load().then((pool) => {
          this.pools.push(pool)
          return pool
        }).catch((error) => { loading = undefined; throw error })
        const pool = await loading
        turn.signal.throwIfAborted()
        return pool.run(turn)
      }
    }
    this.run = run ?? Object.fromEntries(CODING_CLI_IDS.filter(isCodingServiceProvider).map((provider) => [
      provider,
      lazyRunner(() => codingServiceAdapter(provider).headless.createRunner(this.onCliLaunch)),
    ])) as Record<CodingProvider, CodingRunner>
  }

  async restore(): Promise<void> {
    this.restoreRequest ??= this.loadStoredSessions()
    return this.restoreRequest
  }

  private async loadStoredSessions(): Promise<void> {
    let raw: string
    try {
      const info = await stat(this.file)
      if (info.size > MAX_PROFILE_LOAD_BYTES) throw new Error('Coding CLI history exceeds its safe load limit')
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const stored: unknown = JSON.parse(raw)
    if (!Array.isArray(stored)) {
      throw new Error('Coding CLI history has an unsupported format')
    }
    const valid = stored.filter(storedSession)
    if (valid.length !== stored.length) {
      if (!valid.length) throw new Error('Coding CLI history has an unsupported format')
      // Preserve unsupported records outside the active profile before any rewrite.
      const rejected = JSON.stringify(stored.filter((entry) => !storedSession(entry)))
      const digest = createHash('sha256').update(rejected).digest('hex')
      const backup = this.file + '.rejected-' + digest + '.json'
      try {
        await writeFile(backup, rejected, { flag: 'wx', mode: 0o600, flush: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || await readFile(backup, 'utf8') !== rejected) throw error
      }
    }
    let normalized = false
    for (const session of valid) {
      if (session.status === 'running') {
        await recoverNativeHistory(session).catch(() => false)
        session.status = 'failed'
        session.error = 'The previous AIO process closed before the turn completed.'
        session.revision += 1
        normalized = true
      }
      this.trimMessages(session)
      this.trimSessionBytes(session)
      this.sessions.set(session.id, session)
    }
    if (normalized || this.pendingMessageArchives.size || this.sessions.size > this.retentionSessionLimit() || Buffer.byteLength(raw) > MAX_PROFILE_BYTES) await this.persist()
  }

  async status(): Promise<CodingAvailability> {
    const [codex, claude] = await Promise.all([this.resolveExecutable('codex'), this.resolveExecutable('claude')])
    return { codex: { available: !!codex }, claude: { available: !!claude } }
  }

  taskSummaries(): Map<number, { agent: TerminalAgent; summary: string }> {
    const summaries = new Map<number, { agent: TerminalAgent; summary: string }>()
    for (const pool of this.pools) {
      for (const [pid, task] of pool.taskSummaries()) summaries.set(pid, task)
    }
    return summaries
  }

  async list(path: unknown): Promise<CodingSession[]> {
    const cwd = await this.requireCwd(path)
    await this.restore()
    const sessions = [...this.sessions.values()].filter((session) => session.cwd === cwd && session.role !== 'bot').reverse()
    return sessions.map(snapshot)
  }

  async listSummaries(path: unknown, providerValue: unknown): Promise<CodingSessionSummary[]> {
    const cwd = await this.requireCwd(path)
    if (!isProvider(providerValue)) throw new TypeError('Invalid coding CLI provider')
    await this.restore()
    const archived = await this.readArchivedSessions()
    return [...archived.filter((session) => !this.sessions.has(session.id)), ...this.sessions.values()]
      .filter((session) => session.cwd === cwd && session.provider === providerValue && session.role !== 'bot')
      .reverse()
      .map((session) => {
        const firstPrompt = session.messages.find((message) => message.role === 'user')?.text ?? ''
        return {
          id: session.id,
          provider: session.provider,
          cwd: session.cwd,
          status: session.status,
          ...(session.error === undefined ? {} : { error: session.error }),
          ...(session.progress === undefined ? {} : { progress: session.progress }),
          revision: session.revision,
          title: summarizeCodingTask(agentHandoffRequest(firstPrompt) ?? firstPrompt) || 'Conversation',
        }
      })
  }

  async read(path: unknown, idValue: unknown, before?: string): Promise<CodingSession & { olderCursor?: string }> {
    const cwd = await this.requireCwd(path)
    const id = requireString(idValue, 'coding session id', { min: 1, max: 128 })
    await this.restore()
    const session = await this.findSession(id)
    if (!session || session.cwd !== cwd || session.role === 'bot') throw new Error('Coding session was not found')
    await this.recoverMissingReplies(session)
    if (session.status === 'running') {
      return snapshot(session)
    }
    const page = await this.historyPage(session, before, false)
    return { ...snapshot({ ...session, messages: page.messages }), olderCursor: page.olderCursor }
  }

  private async recoverMissingReplies(session: StoredSession): Promise<void> {
    if (session.status === 'running' || !session.nativeId
      || !session.messages.some((message) => message.role === 'assistant' && (!message.timestamp || !message.text))) return
    // Existing profiles may contain an unfinished turn followed by successful turns.
    // A missing or unreadable provider log must never prevent opening AIO history.
    const pending = this.repairs.get(session.id)
    if (pending) {
      await pending
      const latest = await this.findSession(session.id)
      if (latest && latest.revision > session.revision && latest.status !== 'running') Object.assign(session, latest)
      return
    }
    const repair = this.repairHistory(session)
    this.repairs.set(session.id, repair)
    try { await repair } finally { this.repairs.delete(session.id) }
  }

  private async repairHistory(session: StoredSession): Promise<void> {
    const cached = this.historyChecks.get(session.id)
    if (cached?.revision === session.revision && await transcriptUnchanged(cached.stamp)) return
    let checked: TranscriptStamp | undefined
    const remember = (revision: number) => {
      if (!checked) return
      this.historyChecks.delete(session.id)
      if (this.historyChecks.size >= MAX_SESSIONS) {
        const oldest = this.historyChecks.keys().next()
        if (!oldest.done) this.historyChecks.delete(oldest.value)
      }
      this.historyChecks.set(session.id, { revision, stamp: checked })
    }
    const copy = { ...session, messages: session.messages.map((message) => ({ ...message })) }
    // The provider may still be writing its transcript. Coalesce concurrent
    // reads, but allow the next open to repair remaining gaps.
    if (!await recoverNativeHistory(copy, { onChecked: stamp => { checked = stamp } }).catch(() => false)) {
      remember(copy.revision)
      return
    }
    const revision = copy.revision
    copy.revision++
    let applied = false
    // Recheck identity under the same write queue as profile eviction. An old
    // archive read must never replace a newer turn admitted during log discovery.
    await this.enqueueWrite(async () => {
      const latest = await this.findSession(session.id)
      if (!latest || latest.revision !== revision || latest.status === 'running') return
      if (!this.sessions.has(session.id)) await this.archiveSessions([copy])
      else if (latest !== session) return
      Object.assign(session, copy)
      applied = true
    })
    if (applied && this.sessions.get(session.id) === session) await this.persist()
    if (applied) remember(copy.revision)
  }

  private historySummary(projectId: string, session: StoredSession): HeadlessSessionSummary {
    const prompt = session.messages.find((message) => message.role === 'user')?.text ?? ''
    // The profile mtime changes for every conversation whenever any one is saved.
    let updatedAt = session.updatedAt && Number.isFinite(Date.parse(session.updatedAt)) ? session.updatedAt : ''
    let lastUserInput = ''
    for (let index = session.messages.length - 1; index >= 0 && (!updatedAt || !lastUserInput); index--) {
      const { timestamp, role, text } = session.messages[index]
      if (!updatedAt && timestamp && timestamp > 0 && timestamp <= 8.64e15) updatedAt = new Date(timestamp).toISOString()
      if (!lastUserInput && role === 'user') lastUserInput = visibleHeadlessPrompt(text).trim().slice(0, 512)
    }
    return {
      id: 'coding:' + session.id,
      projectId,
      cwd: session.cwd,
      pluginId: session.provider,
      ...(session.role ? { role: session.role } : {}),
      ...(session.role === 'bot' && aioBotConversationId(prompt) ? { botConversationId: aioBotConversationId(prompt) } : {}),
      title: summarizeCodingTask(visibleHeadlessPrompt(prompt)) || 'Conversation',
      ...(lastUserInput ? { lastUserInput } : {}),
      updatedAt,
      ...(session.nativeId ? { resume: session.id } : {}),
    }
  }

  // Presentation only. Never use a source resume token or Bot capability in a worktree.
  async worktreeHistoryLinks(folders: readonly string[], trees: readonly { cwd: string; createdAt: string }[]) {
    const links = new Map<string, string>()
    if (!trees.length) return links
    await this.restore()
    const sessions = [...this.sessions.values()].filter(s => s.role === 'bot' && s.nativeId && !s.archivedMessageCount)
    const sources = sessions.filter(s => folders.includes(s.cwd) && s.status === 'idle'
      && s.messages.at(-2)?.role === 'user' && s.messages.at(-1)?.role === 'assistant'
      && /^AIO_REQUEST_WORKTREE(?: \S+)?$/u.test(s.messages.at(-1)!.text.trim()))
    if (!sources.length) return links
    const used = new Set<string>()
    for (const tree of trees) {
      const created = Date.parse(tree.createdAt)
      const candidates = sessions.filter(s => s.cwd === tree.cwd && s.status !== 'failed' && s.status !== 'cancelled'
        && s.messages[0]?.role === 'user' && s.messages[0].text.split('\n\nUser task:\n', 1)[0].includes('AIO_REPLACE_WORKTREE')
        && (s.messages[0].timestamp ?? 0) >= created && (s.messages[0].timestamp ?? 0) <= created + 120_000)
      for (const target of candidates) {
        const prompt = visibleHeadlessPrompt(target.messages[0].text).trim()
        if (!prompt) continue
        const matches = sources.filter(source => {
          const ended = source.messages.at(-1)?.timestamp ?? Date.parse(source.updatedAt ?? '')
          const input = source.messages.at(-2)!
          return input.text.split('\n\nUser task:\n', 1)[0].includes('AIO_REQUEST_WORKTREE')
            && JSON.stringify(input.imageRefs ?? []) === JSON.stringify(target.messages[0].imageRefs ?? [])
            && source.provider === target.provider && created >= ended && created - ended <= 120_000
            && visibleHeadlessPrompt(input.text).trim() === prompt
        })
        if (matches.length !== 1) continue
        const source = matches[0]
        // Similar concurrent replays are ambiguous. Leave every original visible.
        if (used.has(source.id)) links.delete(source.id)
        else links.set(source.id, target.id)
        used.add(source.id)
      }
    }
    return links
  }

  async listHeadlessHistory(projectId: string, ownsCwd: (cwd: string) => Promise<boolean>, recentOnly = false): Promise<HeadlessSessionSummary[]> {
    await this.restore()
    const archived = new Map<string, HeadlessSessionSummary>()
    if (!recentOnly) {
      const pages = await this.archiveFiles()
      const files = new Set(pages)
      for (const file of this.historyPages.keys()) if (!files.has(file)) this.dropHistoryPage(file)
      for (const file of pages) {
        for (const row of await this.historyPageSummaries(file)) {
          archived.delete(row.id)
          archived.set(row.id, row)
        }
      }
    }
    // Cache neither grants nor live transcripts. Filter before computing live titles.
    const live = [...this.sessions.values()].reverse()
    for (const session of live) archived.delete('coding:' + session.id)
    const older = [...archived.values()].reverse()
    const [allowed, allowedOlder] = await Promise.all([
      Promise.all(live.map(session => ownsCwd(session.cwd))),
      Promise.all(older.map(row => ownsCwd(row.cwd))),
    ])
    return [
      ...live.flatMap((session, index) => allowed[index] ? [this.historySummary(projectId, session)] : []),
      ...older.flatMap((row, index) => allowedOlder[index] ? [{ ...row, projectId }] : []),
    ]
  }

  // Cache compact UTF-8 metadata only. A short JS substring can otherwise retain a multi-MiB prompt.
  private readonly historyPages = new Map<string, { stamp: string; data: Buffer }>()
  private readonly loadingHistory = new Map<string, { stamp: string; rows: Promise<HeadlessSessionSummary[]> }>()
  private historyBytes = 0

  private dropHistoryPage(file: string): void {
    const page = this.historyPages.get(file)
    if (page) {
      this.historyBytes -= page.data.length
      this.historyPages.delete(file)
    }
  }

  private async historyPageSummaries(file: string): Promise<HeadlessSessionSummary[]> {
    const info = await stat(file, { bigint: true })
    const stamp = [info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
    const cached = this.historyPages.get(file)
    if (cached?.stamp === stamp) return JSON.parse(cached.data.toString('utf8'))
    this.dropHistoryPage(file)
    const pending = this.loadingHistory.get(file)
    if (pending?.stamp === stamp) return pending.rows
    const rows = this.scanHistoryPage(file)
    this.loadingHistory.set(file, { stamp, rows })
    try {
      const summaries = await rows
      if (this.loadingHistory.get(file)?.rows === rows && this.historyPages.size < MAX_HISTORY_CACHE_PAGES) {
        const json = JSON.stringify(summaries)
        if (this.historyBytes + Buffer.byteLength(json) <= MAX_HISTORY_CACHE_BYTES) {
          const data = Buffer.from(json)
          this.historyBytes += data.length
          this.historyPages.set(file, { stamp, data })
        }
      }
      return summaries
    } finally {
      if (this.loadingHistory.get(file)?.rows === rows) this.loadingHistory.delete(file)
    }
  }

  private async scanHistoryPage(file: string): Promise<HeadlessSessionSummary[]> {
    const input = createReadStream(file, { encoding: 'utf8', highWaterMark: 256 * 1024 })
    const rows: HeadlessSessionSummary[] = []
    try {
      for await (const line of createInterface({ input, crlfDelay: Infinity })) {
        if (!line) continue
        let session: unknown
        try { session = JSON.parse(line) } catch { continue }
        if (storedSession(session)) {
          const row = this.historySummary('', { ...session, messages: session.messages.slice(0, 1) })
          // Detach all sliced strings before advancing to the next full transcript.
          rows.push(JSON.parse(JSON.stringify(row)))
        }
      }
      return rows
    } finally { input.destroy() }
  }

  async readHeadlessHistory(projectId: string, id: string, ownsCwd: (cwd: string) => Promise<boolean>, before?: string, compactLimit?: number): Promise<HeadlessSession | null> {
    await this.restore()
    const session = await this.findSession(id)
    if (!session || !await ownsCwd(session.cwd)) return null
    if (compactLimit === undefined) await this.recoverMissingReplies(session)
    return { ...this.historySummary(projectId, session), ...await this.historyPage(session, before, true, compactLimit) }
  }

  private async historyPage(session: StoredSession, before: string | undefined, headless: boolean, compactLimit?: number) {
    const segment = await this.historySegment(session, before)
    const parts = segment.localCursor?.match(/^(\d+)(:\d+)?$/)
    if (segment.localCursor !== undefined && !parts) throw new TypeError('Invalid history cursor')
    const index = parts ? Number(parts[1]) : segment.messages.length
    const end = index + (parts?.[2] ? 1 : 0)
    if (!Number.isSafeInteger(end) || end > segment.messages.length) throw new TypeError('Invalid history cursor')
    // Decode attachments newest first. Avoid retaining all earlier image bytes
    // in the live profile, even after reading hundreds of pages.
    const messages: HeadlessSession['messages'] = []
    let start = end
    let imageBytes = 0
    while (start > 0 && messages.length < (compactLimit ?? 200) && imageBytes < 30 * 1024 * 1024) {
      const source = segment.messages[--start]
      const { imageRefs, ...content } = source
      const images = compactLimit === undefined && imageRefs?.length ? await this.readImages(imageRefs) : undefined
      for (const image of images ?? []) imageBytes += image.data.length
      messages.unshift({
        ...content,
        text: headless && content.role === 'user' ? headlessTaskPrompt(content.text) : content.text,
        ...(images?.length ? { images } : {}),
      })
    }
    const page = paginateHeadlessMessages(messages, String(index - start) + (parts?.[2] ?? ''), compactLimit)
    const base = segment.cursorBase + start
    return {
      messages: page.messages,
      olderCursor: page.olderCursor ? offsetHeadlessCursor(page.olderCursor, base)
        : start ? 'g' + base : segment.olderCursor,
    }
  }

  async send(
    request: unknown,
    onAdmitted?: (session: CodingSession) => void,
    resolvedExecutable?: string,
    trusted?: TrustedCodingOptions,
  ): Promise<CodingSession> {
    const id = isRecord(request) && typeof request.sessionId === 'string' ? request.sessionId : undefined
    if (!id) return this.admit(request, onAdmitted, resolvedExecutable, trusted)
    // Reserve before the first await, including the asynchronous archive lookup.
    if (this.admitting.has(id) || this.active.has(id)) throw new Error('A turn is already running for this session')
    this.admitting.add(id)
    try {
      await this.repairs.get(id)
      return await this.admit(request, onAdmitted, resolvedExecutable, trusted)
    } finally {
      this.admitting.delete(id)
    }
  }

  private async admit(
    request: unknown,
    onAdmitted?: (session: CodingSession) => void,
    resolvedExecutable?: string,
    trusted?: TrustedCodingOptions,
  ): Promise<CodingSession> {
    if (this.closing) throw new Error('Coding CLI service is shutting down')
    if (!isRecord(request) || !isProvider(request.provider)) throw new TypeError('Invalid coding CLI provider')
    const provider = request.provider
    const prompt = requireString(request.prompt, 'prompt', { min: 1, max: MAX_PROMPT_CHARS, trim: true })
    const images = validatePromptImages(request.images)
    const model = request.model === undefined ? undefined : requireString(request.model, 'model', { min: 1, max: 256, trim: true })
    if (Buffer.byteLength(prompt) > MAX_MESSAGE_BYTES) throw new TypeError('Prompt exceeds the 8 MiB message limit')
    const cwd = await this.requireCwd(request.cwd)
    if (provider === 'pi' && !trusted?.run) throw new TypeError('PI requires the headless workspace')
    if (provider === 'grok-build' && !trusted?.run) throw new TypeError('Grok Build sessions must start through the Bot workspace')
    const executable = provider === 'grok-build' ? process.execPath : resolvedExecutable ?? (provider === 'pi' ? undefined : await this.resolveExecutable(provider))
    if (!executable && provider === 'pi') throw new Error('PI CLI is unavailable')
    if (!executable) throw new Error(provider === 'grok-build' ? 'Grok Build is unavailable' : codingServiceAdapter(provider).headless.unavailableMessage)
    await this.restore()
    const id = request.sessionId === undefined || request.sessionId === null
      ? randomUUID()
      : requireString(request.sessionId, 'session id', { min: 1, max: 128 })
    const previous = request.sessionId == null ? undefined : await this.findSession(id)
    if (this.closing) throw new Error('Coding CLI service is shutting down')
    const role = trusted?.role
    if (request.sessionId != null && (!previous || previous.cwd !== cwd || previous.provider !== provider || previous.role !== role)) {
      throw new Error('This coding session belongs to a different project or provider')
    }
    if (this.active.has(id) || previous?.status === 'running') throw new Error('A turn is already running for this session')
    if (previous && !previous.nativeId) throw new Error('This session has no native resume point. Start a new session.')
    trusted?.checkRoot?.()
    if (previous) await this.recoverMissingReplies(previous)
    if (previous) this.trimMessages(previous, 2)
    const imageRefs = images?.length ? await this.storeImageAttachments(images) : undefined
    const userMessage: StoredMessage = {
      role: 'user', text: visiblePrompt(prompt), timestamp: Date.now(),
      ...(imageRefs?.length ? { imageRefs } : {}),
    }
    if (images?.length) liveMessageImages.set(userMessage, images)
    const session: StoredSession = {
      id, provider, cwd, ...(role ? { role } : {}),
      status: 'running',
      nativeId: previous?.nativeId,
      archivedMessageCount: previous?.archivedMessageCount,
      revision: (previous?.revision ?? 0) + 1,
      updatedAt: new Date().toISOString(),
      messages: [
        ...(previous?.messages ?? []),
        userMessage,
        { role: 'assistant', text: '', activities: [],
          ...(role === 'bot' && trusted?.headlessJobId ? { headlessJobId: trusted.headlessJobId } : {}),
        },
      ],
    }
    trusted?.checkRoot?.()
    this.sessions.set(id, session)
    try {
      await this.persist()
    } catch (error) {
      if (previous) this.sessions.set(id, previous)
      else this.sessions.delete(id)
      throw error
    }
    const controller = new AbortController()
    if (this.closing) {
      session.status = 'cancelled'
      await this.persist()
      throw new Error('Coding CLI service is shutting down')
    }
    try { onAdmitted?.(snapshot(session)) } catch { /* Admission observers cannot break an accepted turn. */ }
    this.publish(snapshot(session))
    const done = Promise.resolve().then(() => this.execute(session, executable, prompt, images, model, controller.signal, trusted))
    this.active.set(id, { controller, done, cwd, stopRoot: trusted?.stopRoot })
    return snapshot(session)
  }

  cancel(id: unknown, stopRoot = true): boolean {
    const active = this.active.get(requireString(id, 'session id', { min: 1, max: 128 }))
    if (!active) return false
    if (stopRoot) active.stopRoot?.()
    active.controller.abort()
    return true
  }

  async steer(id: string, prompt: string): Promise<boolean> {
    const sessionId = requireString(id, 'session id', { min: 1, max: 128 })
    const text = requireString(prompt, 'supplemental input', { min: 1, max: MAX_PROMPT_CHARS, trim: true })
    const active = this.active.get(sessionId)
    const session = this.sessions.get(sessionId)
    if (!active?.steer || active.steerPending || active.controller.signal.aborted || session?.status !== 'running') return false
    this.trimMessages(session, 1)
    const answer = session.messages.at(-1)
    if (!answer || answer.role !== 'assistant') return false
    // Capture the stream boundary before awaiting acceptance. A possible prediction
    // prefix may become ordinary text while the steer is in flight.
    const boundary = answer.text.length + (active.pendingLength ?? 0)
    const request = active.steer(text).then((accepted) => {
      if (!accepted) return false
      this.flushDelta(sessionId)
      // Keep the active assistant object intact so arriving text deltas
      // continue to append to it after inserting the supplementary input.
      const input: StoredMessage = { role: 'user', text: visiblePrompt(text), assistantOffset: Math.min(boundary, answer.text.length) }
      if (answer.headlessJobId) input.headlessJobId = answer.headlessJobId
      if (boundary > answer.text.length) {
        active.deferredSteers ??= new Map()
        active.deferredSteers.set(input, boundary)
      }
      session.messages.splice(session.messages.length - 1, 0, input)
      this.scheduleCheckpoint()
      if (session.status === 'running') {
        session.revision += 1
        this.publish(snapshot(session))
      }
      return true
    })
    active.steerPending = request
    try { return await request }
    finally { delete active.steerPending }
  }

  async stopForProject(roots: readonly string[]): Promise<void> {
    const turns = [...this.active.values()].filter(({ cwd }) => roots.some((root) => root === cwd || isPathWithin(root, cwd)))
    for (const turn of turns) turn.controller.abort()
    await Promise.all(turns.map(({ done }) => done))
    await Promise.all(this.pools.map((pool) => pool.closeProject(roots)))
  }

  async stopProvider(provider: CodingSessionProvider): Promise<void> {
    const turns = [...this.active].filter(([id]) => this.sessions.get(id)?.provider === provider).map(([, turn]) => turn)
    for (const turn of turns) turn.controller.abort()
    await Promise.all(turns.map(({ done }) => done))
  }

  private scheduleCheckpoint(): void {
    this.dirty = true
    if (this.checkpointTimer || this.checkpointPending || this.closing) return
    // One bounded write for all streaming sessions. Never queue a write per token.
    this.checkpointTimer = setTimeout(async () => {
      this.checkpointTimer = undefined
      if (!this.active.size) return
      this.checkpointPending = true
      this.dirty = false
      try { await this.persist() }
      catch { this.dirty = true }
      finally {
        this.checkpointPending = false
        if (this.dirty && this.active.size) this.scheduleCheckpoint()
      }
    }, 2_000)
    this.checkpointTimer.unref()
  }

  async checkpointBeforeShutdown(): Promise<void> {
    this.closing = true
    clearTimeout(this.checkpointTimer)
    if (this.active.size) await this.persist()
    await this.writeQueue
  }

  async stopAll(): Promise<void> {
    const checkpoint = this.checkpointBeforeShutdown().catch(() => undefined)
    const turns = [...this.active.values()]
    for (const turn of turns) turn.controller.abort()
    await Promise.all([checkpoint, ...turns.map(({ done }) => done)])
    await this.writeQueue
    await Promise.all(this.pools.map((pool) => pool.close()))
  }

  private async requireCwd(value: unknown): Promise<string> {
    const path = requireString(value, 'project directory', { min: 1, max: 4096 })
    if (!isAbsolute(path)) throw new TypeError('Project directory must be absolute')
    return this.authorizeCwd(path)
  }

  private async execute(session: StoredSession, executable: string, prompt: string, images: import('../../../src/types/api').PromptImage[] | undefined, model: string | undefined, signal: AbortSignal, trusted?: TrustedCodingOptions): Promise<void> {
    const environment = trusted?.environment
    const turn = this.active.get(session.id)
    const answer = session.messages[session.messages.length - 1]
    const startedAt = session.messages[session.messages.length - 2].timestamp
    let answerBytes = Buffer.byteLength(answer.text)
    const predictionId = predictionRequestId(prompt)
    // Keep a possible final frame outside the session. Every checkpoint, including
    // first output and shutdown, serializes the same visible text as live snapshots.
    const prediction = predictionId ? new PredictionStream(predictionId) : undefined
    const revealSteerOffsets = () => {
      if (!turn?.deferredSteers) return
      for (const [input, boundary] of turn.deferredSteers) {
        input.assistantOffset = Math.min(boundary, answer.text.length)
        if (boundary <= answer.text.length) turn.deferredSteers.delete(input)
      }
    }
    let isolatedPool: CodingHeadlessRunnerPool | undefined
    const rememberNativeId = (nativeId: string): boolean => {
      if (!nativeId || nativeId.length > 128 || (session.nativeId && session.nativeId !== nativeId)) {
        throw new Error('The CLI returned an unexpected session identity')
      }
      if (session.nativeId === nativeId) return false
      session.nativeId = nativeId
      return true
    }
    try {
      if (environment && !trusted?.run && session.provider !== 'grok-build' && session.provider !== 'pi') isolatedPool = await this.createIsolatedRunner(session.provider)
      const runner = trusted?.run ?? isolatedPool?.run ?? (session.provider === 'grok-build' || session.provider === 'pi' ? undefined : this.run[session.provider])
      if (!runner) throw new Error('Grok Build runner is unavailable')
      signal.throwIfAborted()
      trusted?.checkRoot?.()
      const receipt = await runner({
        executable, cwd: session.cwd, prompt, images, model, nativeId: session.nativeId, role: session.role, signal, environment,
        onNativeSession: (nativeId) => {
          // The final save retries a failed checkpoint and records the turn outcome.
          if (rememberNativeId(nativeId)) void this.persist().catch(() => undefined)
        },
        codexReasoningEffort: trusted?.codexReasoningEffort,
        onSteerReady: (send) => { if (turn) turn.steer = send },
        onProgress: (phase) => {
          if (signal.aborted || session.progress === phase) return
          this.flushDelta(session.id)
          this.flushActivity(session.id)
          session.progress = phase
          session.revision += 1
          this.publish(snapshot(session))
        },
        onDelta: (delta) => {
          if (!delta || signal.aborted) return
          delete session.progress
          const offset = answer.text.length
          const deltaBytes = Buffer.byteLength(delta)
          if (answerBytes + deltaBytes > MAX_MESSAGE_BYTES) throw new Error('Assistant reply exceeds the 8 MiB message limit')
          answerBytes += deltaBytes
          if (prediction) {
            delta = prediction.push(delta)
            if (turn) turn.pendingLength = prediction.pending.length
            if (!delta) return
          }
          const firstOutput = !answer.text
          answer.text += delta
          revealSteerOffsets()
          if (firstOutput) void this.persist().catch(() => this.scheduleCheckpoint())
          this.scheduleCheckpoint()
          this.queueDelta(session, session.messages.length - 1, offset, delta)
        },
        onActivity: (update) => {
          if (signal.aborted) return
          const messageIndex = session.messages.length - 1
          const message = session.messages[messageIndex]
          if (message?.role !== 'assistant') return
          if (update.type === 'upsert') {
            const activity = update.activity
            const previous = message.activities?.find(({ id }) => id === activity.id)
            const textOffset = previous ? previous.textOffset : message.text.length
            if (textOffset) update = { ...update, activity: { ...activity, textOffset } }
          }
          message.activities = applyCodingActivityUpdate(message.activities ?? [], update)
          this.scheduleCheckpoint()
          this.queueActivity(session, messageIndex, update)
        },
      })
      rememberNativeId(receipt.nativeId)
      if (receipt.text && Buffer.byteLength(receipt.text) > MAX_MESSAGE_BYTES) {
        throw new Error('Assistant reply exceeds the 8 MiB message limit')
      }
      if (!signal.aborted) trusted?.onFinalAnswer?.(receipt.finalText ?? '', receipt.nativeId, receipt.actualModel)
      answer.text = visibleAnswer(receipt.text || answer.text + (prediction?.pending ?? ''), signal.aborted, predictionId)
      session.status = signal.aborted ? 'cancelled' : 'idle'
    } catch (error) {
      answer.text = visibleAnswer(answer.text + (prediction?.pending ?? ''), true, predictionId)
      session.status = signal.aborted ? 'cancelled' : 'failed'
      if (!signal.aborted) session.error = (error instanceof Error ? error.message : String(error)).slice(0, 400)
    } finally {
      await turn?.steerPending?.catch(() => false)
      revealSteerOffsets()
      await isolatedPool?.close().catch(() => undefined)
      this.flushDelta(session.id)
      this.flushActivity(session.id)
      if (answer.activities?.length) {
        const terminal = session.status === 'cancelled' ? 'interrupted'
          : session.status === 'failed' ? 'failed'
            : session.status === 'idle' ? 'completed'
              : undefined
        if (terminal) answer.activities = finalizeCodingActivities(answer.activities, terminal)
      }
      this.streamed.delete(session.id)
      answer.timestamp = Date.now()
      if (startedAt !== undefined) answer.durationMs = Math.max(0, answer.timestamp - startedAt)
      delete session.progress
      session.revision += 1
      session.updatedAt = new Date().toISOString()
      try { await this.persist() }
      catch (error) {
        session.error = (error as NodeJS.ErrnoException).code === 'ENOSPC'
          ? 'AIO could not save this session because the disk is full. Check delivery before retrying.'
          : 'AIO could not save this coding CLI session.'
        session.status = 'failed'
      }
      this.active.delete(session.id)
      // While streaming, delta indexes address the complete live snapshot.
      // Once finished, expose the same tail and archive cursor as coding:read.
      const finished = snapshot(session)
      if (session.archivedMessageCount) {
        finished.messages = finished.messages.slice(1)
        Object.assign(finished, { olderCursor: `g${session.archivedMessageCount + 1}` })
      }
      this.publish(finished)
    }
  }

  private queueDelta(session: StoredSession, messageIndex: number, offset: number, chunk: string): void {
    const pending = this.deltas.get(session.id)
    if (!pending) {
      this.deltas.set(session.id, { session, messageIndex, offset, chunk })
      if (!this.streamed.has(session.id)) {
        this.streamed.add(session.id)
        this.flushDelta(session.id)
      } else {
        const current = this.deltas.get(session.id)
        if (current) {
          current.timer = setTimeout(() => this.flushDelta(session.id), DELTA_COALESCE_MS)
          current.timer.unref?.()
        }
      }
      return
    }
    pending.chunk += chunk
    if (!pending.timer) {
      pending.timer = setTimeout(() => this.flushDelta(session.id), DELTA_COALESCE_MS)
      pending.timer.unref?.()
    }
  }

  private queueActivity(session: StoredSession, messageIndex: number, update: CodingActivityUpdate): void {
    const pending = this.activityDeltas.get(session.id)
    if (pending && pending.messageIndex === messageIndex) {
      pending.updates.push(update)
      if (!pending.timer) {
        pending.timer = setTimeout(() => this.flushActivity(session.id), DELTA_COALESCE_MS)
        pending.timer.unref?.()
      }
      return
    }
    if (pending) this.flushActivity(session.id)
    const created: PendingActivity = { session, messageIndex, updates: [update] }
    created.timer = setTimeout(() => this.flushActivity(session.id), DELTA_COALESCE_MS)
    created.timer.unref?.()
    this.activityDeltas.set(session.id, created)
  }

  private flushActivity(id: string): void {
    const pending = this.activityDeltas.get(id)
    if (!pending) return
    this.activityDeltas.delete(id)
    if (pending.timer) clearTimeout(pending.timer)
    pending.session.revision += 1
    this.publishActivity({
      id,
      provider: pending.session.provider,
      cwd: pending.session.cwd,
      revision: pending.session.revision,
      messageIndex: pending.messageIndex,
      updates: pending.updates,
      ...(pending.session.role ? { role: pending.session.role } : {}),
    })
  }

  private flushDelta(id: string): void {
    const pending = this.deltas.get(id)
    if (!pending) return
    this.deltas.delete(id)
    if (pending.timer) clearTimeout(pending.timer)
    pending.session.revision += 1
    this.publishDelta({
      id,
      provider: pending.session.provider,
      cwd: pending.session.cwd,
      revision: pending.session.revision,
      messageIndex: pending.messageIndex,
      offset: pending.offset,
      chunk: pending.chunk,
      ...(pending.session.role ? { role: pending.session.role } : {}),
    })
  }

  private trimMessages(session: StoredSession, reserve = 0): void {
    if (this.active.has(session.id)) return
    const overflow = session.messages.length + reserve - MAX_MESSAGES_PER_SESSION
    if (overflow <= 0) return
    const removable = Math.min(session.messages.length - 1, overflow)
    this.queueMessageArchive(session, session.messages.splice(1, removable))
  }

  private trimSessionBytes(session: StoredSession): void {
    if (this.active.has(session.id)) return
    let bytes = Buffer.byteLength(JSON.stringify(session))
    while (bytes > MAX_SESSION_HISTORY_BYTES && session.messages.length > 2) {
      const removed = session.messages.splice(1, 1)[0]
      this.queueMessageArchive(session, [removed])
      bytes -= Buffer.byteLength(JSON.stringify(removed)) + 1
    }
  }

  private queueMessageArchive(session: StoredSession, messages: StoredMessage[]): void {
    if (!messages.length) return
    const offset = session.archivedMessageCount ?? 0
    session.archivedMessageCount = offset + messages.length
    const pending = this.pendingMessageArchives.get(session.id) ?? []
    pending.push({ offset, messages })
    this.pendingMessageArchives.set(session.id, pending)
  }

  private persistenceSnapshot(): { data: string; displaced: StoredSession[] } {
    const sessions = [...this.sessions.values()]
    for (const session of sessions) {
      this.trimMessages(session)
      this.trimSessionBytes(session)
    }
    const serialized = sessions.map((session) => JSON.stringify(session))
    let bytes = 2 + serialized.reduce((total, value) => total + Buffer.byteLength(value), 0) + Math.max(0, serialized.length - 1)
    let retainedCount = sessions.length
    const displaced: StoredSession[] = []
    const retentionSessions = this.retentionSessionLimit()
    for (let index = 0; index < sessions.length && (retainedCount > retentionSessions || bytes > MAX_PROFILE_BYTES); index += 1) {
      const session = sessions[index]
      if (session.status === 'running' || this.active.has(session.id)) continue
      displaced.push(session)
      retainedCount -= 1
      bytes -= Buffer.byteLength(serialized[index]) + (retainedCount ? 1 : 0)
    }
    const displacedIds = new Set(displaced.map(({ id }) => id))
    return { data: `[${serialized.filter((_, index) => !displacedIds.has(sessions[index].id)).join(',')}]`, displaced }
  }

  private retentionSessionLimit(): number {
    const value = this.historyRetentionSessions()
    return Number.isSafeInteger(value) ? Math.min(5_000, Math.max(20, value)) : MAX_SESSIONS
  }

  private archiveDirectory(): string {
    return this.file + '.archive'
  }

  private attachmentDirectory(): string {
    return this.file + '.attachments'
  }

  private async storeImageAttachments(images: NonNullable<CodingSession['messages'][number]['images']>): Promise<StoredImageReference[]> {
    const directory = this.attachmentDirectory()
    await mkdir(directory, { recursive: true })
    const refs: StoredImageReference[] = []
    for (const image of images) {
      const mimeType = image.mimeType.toLowerCase()
      const bytes = Buffer.from(image.data, 'base64')
      const sha256 = attachmentDigest(mimeType, bytes)
      const file = join(directory, sha256)
      let existing: Buffer | undefined
      try { existing = await readFile(file) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (existing) {
        if (attachmentDigest(mimeType, existing) !== sha256) throw new Error('Coding image attachment failed integrity validation')
      } else {
        const temp = file + '.' + randomUUID() + '.tmp'
        try {
          await writeFile(temp, bytes, { flag: 'wx', mode: 0o600, flush: true })
          try { await rename(temp, file) }
          catch (error) {
            if (!['EEXIST', 'EPERM'].includes(String((error as NodeJS.ErrnoException).code))) throw error
            const raced = await readFile(file)
            if (attachmentDigest(mimeType, raced) !== sha256) throw error
            await unlink(temp).catch(() => undefined)
          }
        } catch (error) {
          await unlink(temp).catch(() => undefined)
          throw error
        }
      }
      refs.push({ sha256, mimeType })
    }
    return refs
  }

  private async readImages(refs: StoredImageReference[]) {
    const images: NonNullable<CodingSession['messages'][number]['images']> = []
    for (const ref of refs) {
      try {
        const file = join(this.attachmentDirectory(), ref.sha256)
        const info = await stat(file)
        if (!info.isFile() || info.size <= 0 || info.size > MAX_ATTACHMENT_BYTES) continue
        const bytes = await readFile(file)
        if (attachmentDigest(ref.mimeType, bytes) !== ref.sha256) continue
        images.push({ type: 'image', mimeType: ref.mimeType, data: bytes.toString('base64') })
      } catch { /* A missing/corrupt attachment must not hide the transcript. */ }
    }
    return images
  }

  private messageArchiveFile(id: string): string {
    const hash = createHash('sha256').update(id).digest('hex')
    return join(this.archiveDirectory(), `messages-${hash}.json`)
  }

  private async readMessageArchive(file: string): Promise<StoredMessage[]> {
    const info = await stat(file)
    if (info.size > MAX_MESSAGE_ARCHIVE_LOAD_BYTES) throw new Error('Coding CLI message archive exceeds its safe load limit')
    const value: unknown = JSON.parse(await readFile(file, 'utf8'))
    return Array.isArray(value) ? value as StoredMessage[] : []
  }

  // Each immutable chunk is addressed by its exclusive end offset. Walking
  // backwards only needs the current chunk and the count in the main profile.
  private async historySegment(session: StoredSession, before?: string) {
    const count = session.archivedMessageCount ?? 0
    const tail = count ? session.messages.slice(1) : session.messages
    const tailBase = count ? count + 1 : 0
    const global = before?.match(/^g(\d+)(?::(\d+))?$/)
    if (!global) return {
      messages: tail,
      localCursor: before,
      cursorBase: tailBase,
      olderCursor: count ? `g${tailBase}` : undefined,
    }
    const absolute = Number(global[1])
    const charEnd = global[2]
    const total = tailBase + tail.length
    if (!Number.isSafeInteger(absolute) || absolute < 0 || absolute > total) throw new TypeError('Invalid archive cursor')
    if (absolute > tailBase || charEnd !== undefined && absolute >= tailBase) return {
      messages: tail,
      localCursor: `${absolute - tailBase}${charEnd === undefined ? '' : ':' + charEnd}`,
      cursorBase: tailBase,
      olderCursor: count ? `g${tailBase}` : undefined,
    }
    if (!count || absolute <= 1) return {
      messages: session.messages.slice(0, 1),
      localCursor: absolute ? '1' : '0',
      cursorBase: 0,
      olderCursor: undefined,
    }
    const requestedArchiveEnd = charEnd === undefined ? absolute - 1 : absolute
    const base = this.messageArchiveFile(session.id)
    const chunkEnds = (await readdir(this.archiveDirectory()))
      .flatMap((name) => name.startsWith(basename(base) + '.')
        && /^\d+$/.test(name.slice(name.lastIndexOf('.') + 1)) ? [Number(name.slice(name.lastIndexOf('.') + 1))] : [])
      .filter((end) => end >= requestedArchiveEnd)
      .sort((left, right) => left - right)
    const end = chunkEnds[0] ?? requestedArchiveEnd
    if (!Number.isSafeInteger(end) || end < 1 || end > count) throw new TypeError('Invalid archive cursor')
    let messages: StoredMessage[]
    try {
      messages = await this.readMessageArchive(base + '.' + end)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      // Profiles written by the first trial used a single per-session file.
      const legacy = await this.readMessageArchive(base)
      messages = legacy.slice(Math.max(0, end - 200), end)
      if (!messages.length || legacy.length < end) throw new Error('Incomplete coding history archive')
    }
    if (!messages.length || messages.length > end || !storedSession({ ...session, messages })) {
      throw new Error('Invalid coding history archive')
    }
    const start = end - messages.length
    const cursorBase = start + 1
    const localIndex = absolute - cursorBase
    if (localIndex < 0 || localIndex > messages.length) throw new TypeError('Invalid archive cursor')
    return {
      messages,
      localCursor: `${localIndex}${charEnd === undefined ? '' : ':' + charEnd}`,
      cursorBase,
      olderCursor: `g${cursorBase}`,
    }
  }

  private async archivePendingMessages(pendingArchives: ReadonlyMap<string, readonly PendingMessageArchive[]>): Promise<void> {
    if (!pendingArchives.size) return
    await mkdir(this.archiveDirectory(), { recursive: true })
    for (const [id, batches] of pendingArchives) {
      let end = batches[0].offset
      let chunk: string[] = []
      let bytes = 0
      const flush = async () => {
        if (!chunk.length) return
        const file = this.messageArchiveFile(id) + '.' + end
        const temp = file + '.' + randomUUID() + '.tmp'
        try {
          await writeFile(temp, '[' + chunk.join(',') + ']', { flag: 'wx', mode: 0o600, flush: true })
          await rename(temp, file)
        } catch (error) {
          await unlink(temp).catch(() => undefined)
          throw error
        }
        chunk = []
        bytes = 0
      }
      for (const batch of batches) {
        if (batch.offset !== end) throw new Error('Inconsistent coding history archive offsets')
        for (const message of batch.messages) {
          const encoded = JSON.stringify(message)
          const size = Buffer.byteLength(encoded) + 1
          if (chunk.length >= 200 || bytes + size > MAX_SESSION_HISTORY_BYTES) await flush()
          chunk.push(encoded)
          bytes += size
          end++
        }
      }
      await flush()
    }
  }

  private async archiveFiles(): Promise<string[]> {
    try {
      return (await readdir(this.archiveDirectory()))
        .filter((name) => /^page-\d{6}\.jsonl$/.test(name))
        .sort()
        .map((name) => join(this.archiveDirectory(), name))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  private async archiveSessions(sessions: readonly StoredSession[]): Promise<void> {
    if (!sessions.length) return
    await mkdir(this.archiveDirectory(), { recursive: true })
    const files = await this.archiveFiles()
    let page = files.at(-1)
    let pageNumber = page ? Number(/page-(\d{6})\.jsonl$/.exec(page)?.[1]) : 0
    if (page) await this.separateArchiveTail(page)
    let pageBytes = page ? (await stat(page)).size : 0
    const written = new Map<string, string[]>()
    for (const session of sessions) {
      const line = JSON.stringify(session) + '\n'
      const lineBytes = Buffer.byteLength(line)
      if (!page || pageBytes + lineBytes > MAX_ARCHIVE_PAGE_BYTES) {
        pageNumber += 1
        page = join(this.archiveDirectory(), `page-${String(pageNumber).padStart(6, '0')}.jsonl`)
        pageBytes = 0
      }
      await appendFile(page, line, { encoding: 'utf8', flush: true })
      pageBytes += lineBytes
      const pageSessions = written.get(page) ?? []
      pageSessions.push(line)
      written.set(page, pageSessions)
    }
    for (const [file, expected] of written) {
      const archived = await readFile(file, 'utf8')
      if (!archived.endsWith(expected.join(''))) throw new Error('Coding CLI session archive verification failed')
    }
  }

  private async separateArchiveTail(file: string): Promise<void> {
    const raw = await readFile(file, 'utf8')
    if (!raw || raw.endsWith('\n')) return
    // Keep any existing bytes for forensic recovery. The separator prevents a
    // retry from merging a crash fragment with the replacement JSON record.
    await appendFile(file, '\n', { encoding: 'utf8', flush: true })
  }

  private async readArchivePage(file: string): Promise<StoredSession[]> {
    const raw = await readFile(file, 'utf8')
    return raw.split('\n').filter(Boolean).flatMap((line) => {
      try {
        const session: unknown = JSON.parse(line)
        return storedSession(session) ? [session] : []
      } catch { return [] }
    })
  }

  private async readArchivedSessions(): Promise<StoredSession[]> {
    const files = await this.archiveFiles()
    const sessions = new Map<string, StoredSession>()
    for (const file of files) {
      for (const session of await this.readArchivePage(file)) {
        sessions.delete(session.id)
        sessions.set(session.id, { ...session, messages: session.messages.slice(0, 1) })
      }
    }
    return [...sessions.values()]
  }

  private async findSession(id: string): Promise<StoredSession | undefined> {
    const current = this.sessions.get(id)
    if (current) return current
    const files = (await this.archiveFiles()).reverse()
    for (const file of files) {
      const sessions = await this.readArchivePage(file)
      const archived = sessions.reverse().find((session) => session.id === id)
      if (!archived) continue
      // Archived snapshots are immutable. Only queue overflow on resume,
      // when the updated archive count will also be written to the profile.
      return archived
    }
    return undefined
  }

  private enqueueWrite(write: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(write)
    this.writeQueue = next.catch(() => undefined)
    return next
  }

  private persist(): Promise<void> {
    return this.enqueueWrite(async () => {
      const { data, displaced } = this.persistenceSnapshot()
      // Do not start a second full snapshot if the volume cannot hold it.
      const disk = await statfs(this.file).catch(() => undefined)
      if (disk && disk.bsize > 0 && disk.bavail * disk.bsize < Buffer.byteLength(data)) {
        throw Object.assign(new Error('AIO cannot save session history: insufficient free disk space. Free space and check delivery before retrying.'), { code: 'ENOSPC' })
      }
      const pendingArchives = new Map([...this.pendingMessageArchives].map(([id, batches]) => [id, batches.slice()]))
      await this.archivePendingMessages(pendingArchives)
      await this.archiveSessions(displaced)
      const temp = this.file + '.' + randomUUID() + '.tmp'
      try {
        await writeFile(temp, data, { flag: 'wx', mode: 0o600, flush: true })
        await rename(temp, this.file)
        for (const [id, flushed] of pendingArchives) {
          const pending = this.pendingMessageArchives.get(id)
          if (!pending || !flushed.every((batch, index) => pending[index] === batch)) continue
          pending.splice(0, flushed.length)
          if (!pending.length) this.pendingMessageArchives.delete(id)
        }
        for (const session of displaced) {
          if (this.sessions.get(session.id) === session) this.sessions.delete(session.id)
        }
      } catch (error) {
        await unlink(temp).catch(() => undefined)
        throw error
      }
    })
  }
}
