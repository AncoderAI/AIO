import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { RootTicket } from '../headless/root-admission'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { isContinuationId } from '../contracts/continuation-id'

import type { BotDispatchAgent, BotDispatchModel, BotDispatchSummary, BotDispatchTask, HeadlessProvider, TerminalAgent, TerminalExitEvent } from '../../../src/types/api'
import { codingCliAdapter, isTerminalAgent } from '../cli-plugins/adapters'
import { BotTaskQueue, type BotQueueDispatch } from './bot-task-queue'
import { dispatchFeatures, NamedBotTaskConflict, type NamedBotTaskService, type NamedBotTaskSummary } from './named-bot-tasks'
import { CapacityLeaseYieldConflict, type CapacityLease } from '../platform/adaptive-capacity'
import { isProjectBotCommand, isProjectSessionId, projectBotQuery, type ProjectBotCommand } from '../project-bot/commands'
import { projectAgentPath, projectTaskOwner, validateProjectTaskBody } from '../project-bot/agent-access'
import { assertReplacements } from '../project-bot/handoff'
import type { ProjectAttachments } from '../project-bot/attachments'
import { manageProjectExecutor, projectAttachmentIds, type ProjectBotManagement, type ProjectTaskManagement } from '../project-bot/management'
import { checkProjectCredentials, checkProjectDependencies } from '../project-bot/context'
import { assertTakeoverGeneration, projectControlInput, type ProjectBotControl, type ProjectControlTarget } from '../project-bot/control'
import { defaultBotModel } from '../contracts/bot-model'
import { WorkflowEngine, type WorkflowProvision } from '../workflows/workflow-engine'
import type { WorkflowResumeInput, WorkflowRun, WorkflowStartInput } from '../../../src/types/workflow'

const MAX_BODY_BYTES = 128 * 1024
const MAX_QUEUE_BODY_BYTES = 32 * 1024 * 1024
const CODEX_STATE_DB_FAILURE = 'Codex could not open its local state database (SQLite). Check access to the Codex home directory and state database.'

interface PairingCode {
  cwd: string
  projectId: string
  ownerId?: string
  expires: number
  timer: NodeJS.Timeout
}

type InputNotice = { inputPending: true; nativeSteered?: true }

interface BotSession {
  budgetRoot?: RootTicket
  attachments?: ProjectAttachments
  id: string
  ownerId: string
  token: string
  cwd: string
  projectId?: string
  terminalId?: string
  workers: Set<string>
  events: Record<string, unknown>[]
  waiters: Set<() => void>
  pairing?: { rootId: string; expires: number; signal: AbortSignal }
  closed: AbortController
  eventReaderActive: boolean
  inputs?: { offered: Map<string, string>; native: Map<string, string>; decided: Map<string, string>; waiters: Set<(notice: InputNotice) => void>; onHandled(id: string, deferred?: boolean): void }
  onDispatchSummary?(summary: BotDispatchSummary): void
  withYieldedCapacity?<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T>
}

interface BotAuthorization {
  session: BotSession
  workerId?: string
  delegatedNamedTasks?: true
  projectDelegate?: boolean
  assistant?: boolean
  /** Ordinary headless turns may only read and decide their follow-up inputs. */
  inputsOnly?: true
  workspaceAgent?: true
  projectBot?: true
}

export interface BotTerminalCreate {
  agent: TerminalAgent
  cwd: string
  projectId?: string
  fresh?: boolean
  environment?: Record<string, string>
  model?: string
  initialPrompt?: string
}

export interface BotControlOperations {
  create(options: BotTerminalCreate): Promise<{ terminalId: string; shell: string }>
  submit(terminalId: string, data: string): Promise<void> | void
  kill(terminalId: string): Promise<boolean>
}

export interface BotQueueOptions {
  discoveryFile?: string
  directory: string
  createWorkspace(cwd: string): Promise<{ cwd: string; projectId: string }>
  checkAttempt?(projectId: string, attemptId: string): void
  workflowDatabase?: string
  workflowIdentity?(cwd: string, projectId: string): Promise<unknown>
  workflowProvision?: WorkflowProvision
  workflowAuthorize?(scope: { projectId: string; cwd: string }): Promise<unknown>
  runGrok?: HeadlessQueueRunner
  runClaude?: HeadlessQueueRunner
  runOmp?: HeadlessQueueRunner
  runCodex?: HeadlessQueueRunner
  namedTasks?: Pick<NamedBotTaskService, 'list' | 'get' | 'wait' | 'start' | 'continue' | 'close'>
    & Partial<Pick<NamedBotTaskService, 'findDispatch'>> & Partial<ProjectTaskManagement>
  manageProjectBot?(scope: { projectId: string; cwd: string; ownerId: string; attachments?: ProjectAttachments }, input: ProjectBotManagement, signal: AbortSignal): Promise<unknown>
  projectControl?: Pick<ProjectBotControl, 'run' | 'manage' | 'assertDispatch' | 'assertManagement'>
  projectAdmission?(scope: { projectId: string; cwd: string; dispatchId?: string }, tasks: string[], signal: AbortSignal, refs?: unknown): Promise<void>
  sendProjectBot?(scope: { projectId: string; cwd: string; attachments?: ProjectAttachments }, id: string, prompt: string, signal: AbortSignal, attachments?: string[]): Promise<unknown>
  projectReceipts?(scope: { projectId: string; cwd: string }): Promise<import('../../../src/types/api').BotRecoveryResult[]>
  projectMemory?(scope: { projectId: string; cwd: string }, data: Record<string, unknown>): Promise<unknown>
  executorDefaults?(projectId: string, cwd: string, agent: HeadlessProvider, model: string | undefined, signal: AbortSignal, catalogProjectId?: string): Promise<{ model?: string; reasoningEffort?: string }>
  recoveryPrompt?(rows: NamedBotTaskSummary[], task: string, cwd: string, signal: AbortSignal, projectId: string, ownerId: string): Promise<string>
  projectRepository?(scope: { projectId: string; cwd: string }, value: unknown, signal: AbortSignal, task?: string): Promise<{ cwd: string; projectId: string } | undefined>
  projectTool?(scope: { projectId: string; cwd: string; ownerId: string }, data: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  acceptProject?(scope: { projectId: string; cwd: string }, data: Record<string, unknown>): Promise<unknown>
  readProject?(scope: { projectId: string; cwd: string }, command: ProjectBotCommand, query: ReturnType<typeof projectBotQuery>): Promise<unknown>
  acquireCapacity?(request: { projectId: string; ownerProjectId?: string; signal?: AbortSignal }): Promise<CapacityLease>
  catalog?: {
    listAgents(): Promise<BotDispatchAgent[]>
    listModels(agent: HeadlessProvider, cwd: string, projectId?: string): Promise<BotDispatchModel[]>
  }
}

type HeadlessQueueRunner = (task: {
  cwd: string; projectId?: string; prompt: string; model?: string; environment: Record<string, string>; signal: AbortSignal
  checkAttempt?: () => void
  beforeDispatch?: () => Promise<void>
}) => Promise<string>

interface QueueWorker {
  queue: BotTaskQueue
  task: BotQueueDispatch
  abort?: AbortController
}

class QueueConflict extends Error {}
class BotScopeClosed extends Error {}

async function waitInScope<T>(
  session: BotSession,
  response: ServerResponse,
  wait: (signal: AbortSignal) => Promise<T>,
  yieldCapacity = false,
): Promise<T> {
  const connection = new AbortController()
  const disconnected = () => connection.abort()
  response.once('close', disconnected)
  if (response.destroyed) disconnected()
  const signal = AbortSignal.any([session.closed.signal, connection.signal])
  try {
    signal.throwIfAborted()
    const result = yieldCapacity && session.withYieldedCapacity
      ? await session.withYieldedCapacity(() => wait(signal), signal)
      : await wait(signal)
    signal.throwIfAborted()
    return result
  } finally {
    response.off('close', disconnected)
  }
}

async function waitAtInputCheckpoint<T>(
  session: BotSession, response: ServerResponse, wait: (signal: AbortSignal) => Promise<T>, snapshot: () => Promise<T>,
): Promise<{ value: T; notice?: InputNotice }> {
  const inbox = session.inputs
  if (!inbox) return { value: await waitInScope(session, response, wait, true) }
  if (inbox.offered.size) {
    return { value: await waitInScope(session, response, snapshot), notice: { inputPending: true } }
  }
  const input = new AbortController()
  const reason = new Error('A Bot input arrived')
  let notice: InputNotice | undefined
  const wake = (next: InputNotice) => {
    if (!notice || next.nativeSteered) notice = next
    input.abort(reason)
  }
  inbox.waiters.add(wake)
  try {
    const value = await waitInScope(session, response, (signal) => wait(AbortSignal.any([signal, input.signal])), true)
    return { value, notice }
  } catch (error) {
    if (error !== reason) throw error
    return { value: await waitInScope(session, response, snapshot), notice }
  } finally {
    inbox.waiters.delete(wake)
  }
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  response.end(body)
}

async function body(request: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const value of request) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
    size += chunk.length
    if (size > maxBytes) throw new TypeError('Request body is too large')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('Request body must be an object')
  return parsed as Record<string, unknown>
}

function message(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127
  })
}

function dispatchTask(value: unknown): BotDispatchTask {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid named task')
  const { task, agent, prompt, model, reason, replaces } = value as Record<string, unknown>
  if (typeof task !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(task)) throw new TypeError('Invalid named task')
  if (!isTerminalAgent(agent) && agent !== 'grok-build') throw new TypeError('Invalid named task agent')
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 64 * 1024 || prompt.includes('\0')) throw new TypeError('Invalid task prompt')
  if (model !== undefined && (typeof model !== 'string' || !model.trim() || model.length > 256 || hasControlCharacter(model))) throw new TypeError('Invalid model')
  if (reason !== undefined && (typeof reason !== 'string' || !reason.trim() || reason.length > 240 || hasControlCharacter(reason))) {
    throw new TypeError('Invalid dispatch reason')
  }
  if (replaces !== undefined && (typeof replaces !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(replaces))) {
    throw new TypeError('Invalid previous dispatch task')
  }
  return { task, agent, prompt, model, reason: reason?.trim(), replaces }
}

function dispatchFingerprint(tasks: BotDispatchTask[]) {
  const canonical = tasks.map(({ task, agent, model, prompt, reason, replaces }) =>
    [task, agent, model?.trim() ?? null, prompt, reason ?? null, replaces ?? null])
  return createHash('sha256').update(JSON.stringify(canonical), 'utf16le').digest('hex')
}

export class BotControlService {
  private readonly codes = new Map<string, PairingCode>()
  private readonly pendingPairings = new Map<string, PairingCode & { pairedUntil: number }>()
  private published?: string

  // Only desktop-issued root IDs are recorded. Legacy UUIDs cannot be
  // distinguished from ordinary Bot conversations, so never infer ownership.
  private ownerRegistry(cwd: string, projectId: string) {
    const file = this.queueOptions?.discoveryFile
    if (!file) throw new Error('CLI pairing is unavailable')
    const scope = createHash('sha256').update(JSON.stringify([projectId, cwd])).digest('hex')
    return resolve(dirname(file), 'cli-owners-' + scope + '.txt')
  }

  async listPairingOwners(cwd: string, projectId: string) {
    const tasks = this.queueOptions?.namedTasks
    if (!tasks) return []
    let registry: string
    try {
      registry = readFileSync(this.ownerRegistry(cwd, projectId), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const owners = []
    for (const ownerId of new Set(registry.split('\n'))) {
      if (!/^cli:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(ownerId)) continue
      const rows = await tasks.list(ownerId)
      if (!rows.length || rows.some(row => row.projectId !== projectId || row.cwd !== cwd)) continue
      owners.push({ ownerId, tasks: rows.map(row => row.task) })
    }
    return owners.reverse()
  }

  async issuePairingCode(cwd: string, projectId: string, ownerId?: string) {
    if (ownerId !== undefined && !(await this.listPairingOwners(cwd, projectId)).some(owner => owner.ownerId === ownerId)) {
      throw new Error('CLI task owner is unavailable')
    }
    const file = this.queueOptions?.discoveryFile
    if (!file || this.stopping) throw new Error('CLI pairing is unavailable')
    await this.start()
    if (!this.baseUrl || this.stopping) throw new Error('CLI pairing is unavailable')
    const discovery = JSON.stringify({ url: this.baseUrl })
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const temporary = `${file}.${randomUUID()}`
    try {
      writeFileSync(temporary, discovery, { flag: 'wx', mode: 0o600 })
      renameSync(temporary, file)
      this.published = discovery
    } finally {
      rmSync(temporary, { force: true })
    }
    this.cancelCodes(projectId)
    const code = randomBytes(24).toString('base64url')
    const key = createHash('sha256').update(code).digest('hex')
    const lifetime = 5 * 60_000
    const expires = Date.now() + lifetime
    const timer = setTimeout(() => this.codes.delete(key), lifetime).unref()
    this.codes.set(key, { cwd, projectId, ownerId, expires, timer })
    return { code, expiresAt: new Date(expires).toISOString() }
  }

  private cancelCodes(projectId?: string, ownerId?: string) {
    for (const entries of [this.codes, this.pendingPairings]) {
      for (const [key, pending] of entries) {
        if (projectId !== undefined && pending.projectId !== projectId) continue
        if (ownerId !== undefined && pending.ownerId !== ownerId) continue
        clearTimeout(pending.timer)
        entries.delete(key)
      }
    }
  }

  revokePairings(projectId: string) {
    this.cancelCodes(projectId)
    for (const session of this.sessions.values()) {
      if (session.pairing && session.projectId === projectId) this.discard(session.id)
    }
  }

  private async pair(request: IncomingMessage, response: ServerResponse) {
    response.setHeader('cache-control', 'no-store')
    let input: Record<string, unknown>
    try { input = await body(request, 1024) }
    catch { return json(response, 400, { error: 'Invalid pairing request' }) }
    const { code, staged, expectedProjectId } = input
    const key = createHash('sha256').update(typeof code === 'string' ? code : '').digest('hex')
    const pending = this.codes.get(key)
    if (!pending || pending.expires <= Date.now() || this.stopping) {
      return json(response, 401, { error: 'Invalid or expired pairing code' })
    }
    if (expectedProjectId !== undefined && expectedProjectId !== pending.projectId) {
      return json(response, 409, { error: 'Pairing code belongs to a different project' })
    }
    if (pending.ownerId && staged !== true) {
      return json(response, 409, { error: 'Upgrade the CLI to transfer task history using staged pairing' })
    }
    this.codes.delete(key)
    clearTimeout(pending.timer)
    const token = randomBytes(32).toString('hex')
    const pairedUntil = Date.now() + 24 * 60 * 60_000
    const credentials = { token, projectId: pending.projectId, expiresAt: new Date(pairedUntil).toISOString() }
    if (staged === true) {
      const lifetime = 2 * 60_000
      const timer = setTimeout(() => this.pendingPairings.delete(token), lifetime).unref()
      this.pendingPairings.set(token, { ...pending, pairedUntil, expires: Date.now() + lifetime, timer })
      return json(response, 200, { ...credentials, pending: true })
    }
    this.activatePairing(token, pending, pairedUntil)
    return json(response, 200, credentials)
  }

  private confirmPairing(request: IncomingMessage, response: ServerResponse) {
    response.setHeader('cache-control', 'no-store')
    const header = request.headers.authorization
    const token = header?.startsWith('Bearer ') ? header.slice(7) : ''
    const pending = this.pendingPairings.get(token)
    if (pending) {
      this.pendingPairings.delete(token)
      clearTimeout(pending.timer)
      if (!this.stopping && pending.expires > Date.now()) {
        this.activatePairing(token, pending, pending.pairedUntil)
      }
    }
    const session = this.tokens.get(token)?.session
    if (!session?.pairing || session.id !== session.pairing.rootId) {
      return json(response, 401, { error: 'Invalid or expired pairing token' })
    }
    this.checkPairing(session.pairing)
    return json(response, 200, { confirmed: true })
  }

  private activatePairing(token: string, pending: PairingCode, pairedUntil: number) {
    const id = randomUUID()
    const ownerId = pending.ownerId ?? 'cli:' + randomUUID()
    if (!pending.ownerId) {
      appendFileSync(this.ownerRegistry(pending.cwd, pending.projectId), ownerId + '\n', { mode: 0o600 })
    }
    // Recovering an owner transfers access, including any nested capabilities.
    for (const previous of this.sessions.values()) {
      if (previous.pairing && previous.ownerId === ownerId) this.discard(previous.id)
    }
    const session: BotSession = {
      id, token, ownerId, cwd: pending.cwd, projectId: pending.projectId,
      workers: new Set(), events: [], waiters: new Set(), closed: new AbortController(), eventReaderActive: false,
    }
    const timer = setTimeout(() => this.discard(id), pairedUntil - Date.now()).unref()
    session.closed.signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
    this.sessions.set(id, session)
    session.pairing = { rootId: id, expires: pairedUntil, signal: session.closed.signal }
    this.tokens.set(token, { session })
  }

  private readonly sessions = new Map<string, BotSession>()
  private readonly tokens = new Map<string, BotAuthorization>()
  private readonly workerOwners = new Map<string, BotSession>()
  private readonly queues = new Map<string, Promise<BotTaskQueue>>()
  private readonly queueWorkers = new Map<string, QueueWorker>()
  private readonly workerClosures = new Map<BotTaskQueue, Set<Promise<void>>>()
  private readonly dispatchAdmissions = new Map<string, Promise<void>>()
  private workspaceCreation = Promise.resolve()
  private server?: Server
  private baseUrl?: string
  private startPromise?: Promise<void>
  private stopping = false
  workflows?: WorkflowEngine
  private workflowFailure?: Error

  constructor(_legacyTerminalOperations?: BotControlOperations, private readonly queueOptions?: BotQueueOptions) {}

  async start(): Promise<void> {
    if (this.baseUrl) return
    if (this.startPromise) return this.startPromise
    this.startPromise = this.listen()
    try { await this.startPromise }
    finally { this.startPromise = undefined }
  }

  async prepare(
    cwd: string,
    projectId?: string,
    ownerId?: string,
    inputHandled?: (id: string, deferred?: boolean) => void,
    onDispatchSummary?: (summary: BotDispatchSummary) => void,
    options?: {
      budgetRoot?: RootTicket
      inputsOnly?: boolean
      workspaceAgent?: boolean
      projectBot?: boolean
      attachments?: ProjectAttachments
      withYieldedCapacity?: <T>(task: () => Promise<T>, signal?: AbortSignal) => Promise<T>
    },
    withYieldedCapacity = options?.withYieldedCapacity,
  ): Promise<{ id: string; env: Record<string, string> }> {
    if (this.stopping) throw new Error('Bot control service is stopping')
    if (options?.workspaceAgent && (options.inputsOnly || options.projectBot || !projectId || !ownerId)) throw new TypeError('Invalid workspace Agent scope')
    if (options?.projectBot && (options.inputsOnly || !projectId)) throw new TypeError('Invalid Project Bot scope')
    const budgetRoot = options?.budgetRoot && Object.freeze({ ...options.budgetRoot })
    await this.start()
    if (this.stopping) throw new Error('Bot control service is stopping')
    const baseUrl = this.baseUrl
    if (!baseUrl) throw new Error('Bot control service is not running')
    const id = randomUUID()
    const inputsOnly = options?.inputsOnly === true
    const session: BotSession = {
      budgetRoot,
      attachments: options?.attachments,
      id, ownerId: options?.projectBot && projectId ? projectTaskOwner(projectId, cwd, ownerId ?? id) : ownerId ?? id, token: randomBytes(32).toString('hex'), cwd, projectId,
      workers: new Set(), events: [], waiters: new Set(), closed: new AbortController(), eventReaderActive: false,
      ...(inputHandled ? { inputs: { offered: new Map(), native: new Map(), decided: new Map(), waiters: new Set(), onHandled: inputHandled } } : {}),
      onDispatchSummary,
      withYieldedCapacity,
    }
    this.sessions.set(session.id, session)
    this.tokens.set(session.token, {
      session,
      ...(inputsOnly ? { inputsOnly: true } : {}),
      ...(options?.workspaceAgent ? { workspaceAgent: true } : {}),
      ...(options?.projectBot ? { projectBot: true } : {}),
    })
    return { id: session.id, env: {
      AIO_BOT_API_URL: baseUrl,
      AIO_BOT_SESSION_ID: session.id,
      // A follow-up inbox has no conversation or delegation scope. Do not hand
      // its process tree the Bot conversation id or the full control surface.
      ...(inputsOnly ? {} : { AIO_BOT_CONVERSATION_ID: session.ownerId }),
      AIO_BOT_CAPABILITY: session.token,
    } }
  }

  offerInput(sessionId: string, id: string, text: string): boolean {
    const session = this.sessions.get(sessionId)
    const inputs = session?.inputs
    if (!session || !inputs || session.closed.signal.aborted) return false
    if (inputs.offered.has(id) || inputs.native.has(id) || inputs.decided.has(id)) return true
    if (inputs.offered.size + inputs.native.size + inputs.decided.size >= 32) return false
    inputs.offered.set(id, text)
    for (const wake of inputs.waiters) wake({ inputPending: true })
    return true
  }

  notifySteered(sessionId: string, id?: string, text?: string): void {
    const session = this.sessions.get(sessionId)
    if (!session?.inputs || session.closed.signal.aborted) return
    // Track delivery separately so an undecided receipt cannot repeatedly interrupt waits.
    const { offered, native, decided } = session.inputs
    if (id && text && !decided.has(id) && !offered.has(id) && native.size + offered.size + decided.size < 32) {
      native.set(id, text.slice(0, 256))
    }
    for (const wake of session.inputs.waiters) wake({ inputPending: true, nativeSteered: true })
  }

  attach(id: string, terminalId: string): void {
    const session = this.sessions.get(id)
    if (!session) throw new Error('Bot session was not found')
    session.terminalId = terminalId
  }

  discard(id: string): void {
    const session = this.sessions.get(id)
    if (!session) return
    this.sessions.delete(id)
    session.closed.abort(new BotScopeClosed('Bot session closed'))
    this.tokens.delete(session.token)
    if (session.pairing) {
      for (const [token, child] of this.tokens) {
        if (child.session.pairing !== session.pairing) continue
        this.tokens.delete(token)
        child.session.closed.abort(new BotScopeClosed('CLI pairing closed'))
      }
    }
    for (const terminalId of session.workers) this.workerOwners.delete(terminalId)
    for (const [token, authorization] of this.tokens) if (authorization.session === session) this.tokens.delete(token)
    for (const wake of session.waiters) wake()
  }

  async close(id: string): Promise<void> {
    const session = this.sessions.get(id)
    if (!session) return
    const workers = [...session.workers]
    this.discard(id)
    await Promise.all(workers.map((id) => this.closeQueueWorker(id)))
  }

  onTerminalExit(event: TerminalExitEvent): void {
    const queued = this.queueWorkers.get(event.terminalId)
    if (queued) {
      this.forgetWorker(event.terminalId)
      if (!this.stopping) {
        const { queue, task } = queued
        const outcome = task.agent === 'codex' && event.diagnostic === 'codex-state-db-unavailable'
          ? queue.report(task.id, task.attemptId, 'failed', CODEX_STATE_DB_FAILURE)
          : queue.exit(task.id, task.attemptId, event.exitCode)
        void outcome.catch(() => undefined)
      }
      return
    }
    const session = this.workerOwners.get(event.terminalId)
    if (session) {
      session.workers.delete(event.terminalId)
      this.workerOwners.delete(event.terminalId)
      for (const [token, authorization] of this.tokens) if (authorization.workerId === event.terminalId) this.tokens.delete(token)
      this.enqueue(session, { type: 'terminal_exit', ...event })
      return
    }
    for (const bot of this.sessions.values()) {
      if (bot.terminalId === event.terminalId) {
        void this.close(bot.id)
        return
      }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true
    this.cancelCodes()
    for (const session of this.sessions.values()) if (session.pairing) this.discard(session.id)
    const file = this.queueOptions?.discoveryFile
    if (file && this.published) {
      try {
        if (readFileSync(file, 'utf8') === this.published) rmSync(file)
      } catch { /* Discovery may have already been removed. */ }
      this.published = undefined
    }
    await this.startPromise?.catch(() => undefined)
    this.workflows?.close()
    this.workflows = undefined
    if (!this.server) return
    const server = this.server
    this.server = undefined
    const closed = new Promise<void>((resolve) => server.close(() => resolve()))
    await Promise.allSettled([...this.queues.values()].map(async (loading) => (await loading).pause()))
    await Promise.allSettled([...this.queueWorkers.keys()].map((id) => this.closeQueueWorker(id)))
    await this.queueOptions?.namedTasks?.close()
    for (const session of this.sessions.values()) for (const wake of session.waiters) wake()
    await new Promise<void>((resolve) => setImmediate(resolve))
    server.closeIdleConnections()
    server.closeAllConnections()
    await closed
    this.sessions.clear()
    this.tokens.clear()
    this.workerOwners.clear()
    this.queues.clear()
    this.baseUrl = undefined
  }

  private async listen(): Promise<void> {
    const server = createServer((request, response) => { void this.handle(request, response) })
    try {
      await new Promise<void>((resolve, reject) => {
        const failed = (error: Error) => { server.off('listening', listening); reject(error) }
        const listening = () => { server.off('error', failed); resolve() }
        server.once('error', failed)
        server.once('listening', listening)
        server.listen(0, '127.0.0.1')
      })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Bot control address is unavailable')
      this.server = server
      this.baseUrl = `http://127.0.0.1:${address.port}`
    } catch (error) {
      if (server.listening) server.close()
      throw error
    }
  }

  private authorization(request: IncomingMessage): BotAuthorization | undefined {
    const authorization = request.headers.authorization
    return authorization?.startsWith('Bearer ') ? this.tokens.get(authorization.slice(7)) : undefined
  }

  private workerEnvironment(token: string): Record<string, string> {
    return { AIO_BOT_API_URL: this.baseUrl!, AIO_BOT_CAPABILITY: token }
  }

  restoreNamedTaskEnvironment(parent: { ownerId: string; cwd: string; projectId?: string; task: string; budgetRoot?: RootTicket }): {
    environment: Record<string, string>
    release(): void
  } {
    if (this.stopping || !this.baseUrl) throw new Error('Bot control service is not running')
    if (parent.ownerId.startsWith('cli:')) throw new Error('CLI tasks require pairing')
    return this.delegatedNamedTaskEnvironment(parent, parent.task)
  }

  private checkPairing(pairing: BotSession['pairing']) {
    pairing?.signal.throwIfAborted()
    if (pairing && Date.now() >= pairing.expires) {
      this.discard(pairing.rootId)
      throw new BotScopeClosed('Expired pairing')
    }
  }

  private delegatedNamedTaskEnvironment(
    parent: Pick<BotSession, 'ownerId' | 'cwd' | 'projectId' | 'onDispatchSummary' | 'pairing' | 'budgetRoot'>,
    task: string,
  ): {
    environment: Record<string, string>
    release(): void
    bindCapacity(lease: CapacityLease): void
  } {
    // Body reads and catalog checks may have crossed the deadline.
    this.checkPairing(parent.pairing)
    const hash = createHash('sha256').update(JSON.stringify([parent.ownerId, task])).digest('hex')
    const ownerId = parent.pairing ? 'cli:child:' + hash : hash
    const token = randomBytes(32).toString('hex')
    const session: BotSession = {
      id: randomUUID(), ownerId, token, cwd: parent.cwd, projectId: parent.projectId,
      workers: new Set(), events: [], waiters: new Set(), closed: new AbortController(), eventReaderActive: false,
      pairing: parent.pairing, onDispatchSummary: parent.onDispatchSummary,
      budgetRoot: parent.budgetRoot,
    }
    const authorization: BotAuthorization = {
      session, delegatedNamedTasks: true, projectDelegate: parent.ownerId.startsWith('project:'), assistant: parent.ownerId.startsWith('agent:'),
    }
    this.tokens.set(token, authorization)
    return {
      environment: {
        AIO_BOT_API_URL: this.baseUrl!,
        AIO_BOT_SESSION_ID: session.id,
        AIO_BOT_CONVERSATION_ID: ownerId,
        AIO_BOT_CAPABILITY: token,
        AIO_BOT_PARENT_TASK: task,
        AIO_BOT_CLI: resolve(__dirname, 'aio-bot-cli.cjs'),
        AIO_BOT_NODE: process.execPath,
      },
      bindCapacity: (lease) => {
        session.withYieldedCapacity = (operation, signal) => lease.runYielded(operation, signal)
      },
      release: () => {
        session.closed.abort(new BotScopeClosed('Bot task scope closed'))
        if (this.tokens.get(token) === authorization) this.tokens.delete(token)
      },
    }
  }

  private registerWorker(session: BotSession, id: string, token: string): void {
    session.workers.add(id)
    this.workerOwners.set(id, session)
    this.tokens.set(token, { session, workerId: id })
  }

  private forgetWorker(id: string): void {
    this.queueWorkers.delete(id)
    this.workerOwners.get(id)?.workers.delete(id)
    this.workerOwners.delete(id)
    for (const [token, owner] of this.tokens) if (owner.workerId === id) this.tokens.delete(token)
  }

  private async closeQueueWorker(id: string): Promise<void> {
    const worker = this.queueWorkers.get(id)
    if (!worker) return
    this.forgetWorker(id)
    if (worker.abort) worker.abort.abort()
  }

  private async dispatchQueueWorker(session: BotSession, queue: BotTaskQueue, task: BotQueueDispatch): Promise<void> {
    if (this.stopping) throw new Error('Bot control service is stopping')
    const runHeadless = {
      'grok-build': this.queueOptions?.runGrok,
      claude: this.queueOptions?.runClaude,
      omp: this.queueOptions?.runOmp,
      codex: this.queueOptions?.runCodex,
    }[task.agent]
    if (!runHeadless) {
      await queue.report(task.id, task.attemptId, 'failed', `Headless queue runner is unavailable for ${task.agent}`)
      return
    }
    const id = randomUUID()
    const token = randomBytes(32).toString('hex')
    const abort = new AbortController()
    this.registerWorker(session, id, token)
    this.trackQueueWorker(id, queue, task, abort)
    let capacityLease: CapacityLease | undefined
    const provider = task.agent === 'grok-build' ? 'Grok Build' : codingCliAdapter(task.agent).label
    try {
      const checkAttempt = () => {
        abort.signal.throwIfAborted()
        if (this.stopping || !task.isActive()) throw new Error('Queue attempt is no longer active')
        this.queueOptions?.checkAttempt?.(session.projectId ?? session.ownerId, task.attemptId)
      }
      checkAttempt()
      capacityLease = await this.queueOptions?.acquireCapacity?.({
        projectId: task.workspace?.projectId ?? session.projectId ?? session.ownerId,
        ...(session.projectId ? { ownerProjectId: session.projectId } : {}),
        signal: abort.signal,
      })
      if (this.stopping || !task.isActive()) return
      const workspace = task.workspace ?? await this.createQueueWorkspace(session.cwd)
      if (!task.workspace) await task.saveWorkspace(workspace)
      const closing = this.workerClosures.get(queue)
      if (closing) await Promise.all(closing)
      if (this.stopping || !task.isActive()) return
      const model = defaultBotModel(task.agent)
      session.onDispatchSummary?.({
        id: task.attemptId, assignments: [{ task: task.id, agent: task.agent, model, phase: task.phase }],
      })
      const outcomes = task.phase === 'review' ? 'approved, changes_requested, or failed' : 'completed or failed'
      const prompt = [
        'Perform this task in the assigned worktree. Keep any file changes within that worktree.',
        task.workflow === 'single' ? task.originalPrompt : task.prompt,
        `Deliver your report in your final response. Put the outcome on the first line as AIO status: <status>, using ${outcomes}. Start the next line with your findings or the reason for failure.`,
        'AIO records this response automatically. Use the final response for the report even if the task mentions the AIO Bot CLI. Avoid a shell command for report delivery.',
      ].join('\n\n')
      checkAttempt()
      const result = await runHeadless({ ...workspace, checkAttempt, prompt, model, environment: this.workerEnvironment(token), signal: abort.signal })
      if (!this.queueWorkers.has(id)) return
      await this.recordHeadlessOutcome(queue, task, result, provider)
    } catch (error) {
      if (!abort.signal.aborted) {
        const detail = error instanceof Error ? error.message : ''
        const ompDatabaseUnavailable = task.agent === 'omp' && /SQLITE_CANTOPEN|unable to open database file/i.test(detail)
        const codexDatabaseUnavailable = task.agent === 'codex'
          && /failed to open state DB\b|failed to initialize sqlite (?:local db|state runtime)\b|could not open its local state database|unable to open database file/i.test(detail)
        const summary = ompDatabaseUnavailable
          ? 'OMP could not open its local agent database (SQLITE_CANTOPEN). Check access to the OMP agent directory and agent.db.'
          : codexDatabaseUnavailable ? CODEX_STATE_DB_FAILURE
          : `${provider} headless execution failed before producing a result.`
        await queue.report(task.id, task.attemptId, 'failed', summary)
      }
    } finally {
      capacityLease?.release()
      this.forgetWorker(id)
    }
  }

  private async recordHeadlessOutcome(queue: BotTaskQueue, task: BotQueueDispatch, result: string, provider: string): Promise<void> {
    const text = result.trim()
    if (!text) {
      await queue.report(task.id, task.attemptId, 'failed', `${provider} completed without a final response.`)
      return
    }
    const statusLine = /^AIO status:[ \t]+([a-z_]+)[ \t]*(?:\r?\n|$)/i.exec(text)
    const status = statusLine?.[1]?.toLowerCase()
    const summary = statusLine ? text.slice(statusLine[0].length).trim() : text
    if (summary && (status || task.workflow === 'single')) {
      if (await queue.report(task.id, task.attemptId, status ?? 'completed', summary)) return
    }
    await queue.report(task.id, task.attemptId, 'failed', `${provider} returned without a valid task outcome and summary.`)
  }

  private trackQueueWorker(terminalId: string, queue: BotTaskQueue, task: BotQueueDispatch, abort?: AbortController): void {
    this.queueWorkers.set(terminalId, { queue, task, abort })
  }

  private async receiveQueueReport(response: ServerResponse, id: string, worker: QueueWorker, status: string, summary: string): Promise<void> {
    const closures = this.workerClosures.get(worker.queue) ?? new Set<Promise<void>>()
    this.workerClosures.set(worker.queue, closures)
    let release!: () => void
    const closing = new Promise<void>((resolve) => { release = resolve })
    closures.add(closing)
    const finish = () => {
      closures.delete(closing)
      if (!closures.size) this.workerClosures.delete(worker.queue)
      release()
    }
    try {
      const accepted = await worker.queue.report(worker.task.id, worker.task.attemptId, status, summary)
      if (accepted) {
        let closingStarted = false
        const close = () => {
          if (closingStarted) return
          closingStarted = true
          void this.closeQueueWorker(id).finally(finish)
        }
        if (response.destroyed) close()
        else {
          response.once('finish', close)
          response.once('close', close)
        }
      } else finish()
      json(response, 202, { accepted })
    } catch (error) {
      finish()
      throw error
    }
  }

  private createQueueWorkspace(cwd: string): Promise<{ cwd: string; projectId: string }> {
    const workspace = this.workspaceCreation.then(() => {
      if (this.stopping) throw new Error('Bot control service is stopping')
      return this.queueOptions!.createWorkspace(cwd)
    })
    this.workspaceCreation = workspace.then(() => undefined, () => undefined)
    return workspace
  }

  private workflowEngine(): WorkflowEngine {
    const options = this.queueOptions
    if (!options?.workflowDatabase || this.stopping) throw new TypeError('Workflows require an open Git project')
    if (this.workflowFailure) throw this.workflowFailure
    if (this.workflows) return this.workflows
    try {
      this.workflows = new WorkflowEngine(options.workflowDatabase, async (task) => {
        const runner = {
          'grok-build': options.runGrok,
          claude: options.runClaude,
          omp: options.runOmp,
          codex: options.runCodex,
        }[task.agent]
        if (!runner) throw new Error(`Headless workflow runner is unavailable for ${task.agent}`)
        let lease: CapacityLease | undefined
        try {
          const checkAttempt = () => {
            task.signal.throwIfAborted()
            options.checkAttempt?.(task.ownerProjectId, task.attemptId)
          }
          checkAttempt()
          lease = await options.acquireCapacity?.({
            projectId: task.projectId,
            ownerProjectId: task.ownerProjectId,
            signal: task.signal,
          })
          task.signal.throwIfAborted()
          if (!options.workflowProvision) await task.beforeDispatch()
          task.signal.throwIfAborted()
          return await runner({
            checkAttempt,
            cwd: task.cwd,
            projectId: task.projectId,
            prompt: task.prompt,
            environment: {},
            signal: task.signal,
            ...(options.workflowProvision ? { beforeDispatch: task.beforeDispatch } : {}),
          })
        } finally {
          lease?.release()
        }
      }, (cwd) => this.createQueueWorkspace(cwd), options.workflowIdentity,
      options.workflowProvision, true, options.workflowAuthorize)
      return this.workflows
    } catch (error) {
      this.workflowFailure = new Error('工作流存储不可用，请检查数据库并重启。', { cause: error })
      throw this.workflowFailure
    }
  }

  workflowPage(scope: { projectId: string; cwd: string }, query: import('../../../src/types/workflow').WorkflowPageQuery) {
    return this.workflowEngine().page(scope, query)
  }

  workflowReport(scope: { projectId: string; cwd: string }, attemptId: string) {
    return this.workflowEngine().report(scope, attemptId)
  }

  workflowResolveIssue(scope: { projectId: string; cwd: string }, id: string, action: 'retry' | 'acknowledge') {
    return this.workflowEngine().resolveIssue(scope, id, action)
  }

  workflowList(scope: { projectId: string; cwd: string }): WorkflowRun[] {
    return this.workflowEngine().list(scope)
  }

  initializeWorkflows(): void {
    try { this.workflowEngine() } catch { /* The rest of the workbench remains available. */ }
  }

  workflowStart(scope: { projectId: string; cwd: string }, input: WorkflowStartInput): Promise<WorkflowRun> {
    return this.workflowEngine().start(scope, input)
  }

  workflowResume(
    scope: { projectId: string; cwd: string }, id: string, input: WorkflowResumeInput, allowUncertainResolution = true,
  ): Promise<WorkflowRun> {
    return this.workflowEngine().resume(scope, id, input, allowUncertainResolution)
  }

  private queue(session: BotSession, id: string, manifest?: unknown): Promise<BotTaskQueue> {
    const options = this.queueOptions
    if (!options || !session.projectId || this.stopping) throw new TypeError('Task queues require an open Git project')
    const cwd = process.platform === 'win32' ? session.cwd.toLowerCase() : session.cwd
    const owner = createHash('sha256').update(JSON.stringify([session.projectId, cwd])).digest('hex')
    const file = resolve(options.directory, owner, id.toLowerCase() + '.json')
    const existing = this.queues.get(file)
    if (existing) {
      if (manifest !== undefined) return existing.then(() => { throw new QueueConflict('Batch already exists. Use queue-status.') })
      return existing
    }
    const loading = (async () => {
      let queue: BotTaskQueue
      // A queue owns its workers independently of the submitting Claude turn.
      let queueSession: Promise<BotSession> | undefined
      const dispatch = async (task: BotQueueDispatch) => {
        queueSession ??= this.prepare(session.cwd, session.projectId, undefined, undefined, session.onDispatchSummary)
          .then(({ id }) => this.sessions.get(id)!)
        await this.dispatchQueueWorker(await queueSession, queue, task)
      }
      try {
        queue = await BotTaskQueue.load(file, dispatch)
        if (manifest !== undefined) throw new QueueConflict('Batch already exists. Use queue-status.')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || manifest === undefined) throw error
        queue = await BotTaskQueue.create(file, manifest, dispatch)
      }
      return queue
    })()
    this.queues.set(file, loading)
    void loading.catch(() => { if (this.queues.get(file) === loading) this.queues.delete(file) })
    return loading
  }

  private dispatchTasks(session: BotSession, tasks: BotDispatchTask[], requestId?: string, project = false, repository?: unknown, refs?: unknown) {
    const catalog = this.queueOptions?.catalog
    const namedTasks = this.queueOptions?.namedTasks
    if (!catalog || !namedTasks) throw new TypeError('Bot dispatch catalog is unavailable')
    if (!tasks.length || tasks.length > 16 || new Set(tasks.map(({ task }) => task)).size !== tasks.length) {
      throw new TypeError('A dispatch plan requires one to sixteen uniquely named tasks')
    }
    if (requestId !== undefined && !isContinuationId(requestId)) throw new TypeError('Invalid dispatch request ID')
    const id = requestId ?? randomUUID()
    const planHash = repository === undefined ? dispatchFingerprint(tasks)
      : createHash('sha256').update(JSON.stringify([dispatchFingerprint(tasks), repository])).digest('hex')
    // Dependency receipts are validated by checkDispatchContext before project admission.
    const fingerprint = project && Array.isArray(refs)
      ? createHash('sha256').update(JSON.stringify([planHash, refs.map(({ id, generation }) => [id, generation])])).digest('hex')
      : planHash
    const previous = this.dispatchAdmissions.get(session.ownerId) ?? Promise.resolve()
    const admission = previous.then(async () => {
      session.closed.signal.throwIfAborted()
      const prior = requestId && namedTasks.findDispatch
        ? await namedTasks.findDispatch(session.ownerId, requestId)
        : undefined
      if (prior && prior.hash !== fingerprint) {
        throw new NamedBotTaskConflict('Dispatch request ID already used for a different task plan')
      }
      const priorRows = prior?.tasks ?? []
      const priorNames = new Set(priorRows.map(({ task }) => task))
      const pending = tasks.filter(({ task }) => !priorNames.has(task))
      const started: NamedBotTaskSummary[] = []
      const accepted = () => tasks.flatMap(({ task }) =>
        priorRows.find((row) => row.task === task) ?? started.find((row) => row.task === task) ?? [])
      if (!pending.length) return { id, status: 'started', tasks: accepted(), replayed: true }
      const [agents, existing] = await Promise.all([catalog.listAgents(), namedTasks.list(session.ownerId)])
      const known = new Map(existing.map((row) => [row.task, row]))
      if (project) assertReplacements(existing, pending)
      const ready = new Map(agents.filter(({ ready }) => ready).map((agent) => [agent.id, agent]))
      for (const { task, agent, replaces } of pending) {
        if (known.has(task)) throw new NamedBotTaskConflict(`Task ${task} already exists in this conversation`)
        if (!ready.has(agent)) {
          const reason = agents.find(({ id }) => id === agent)?.reason?.trim()
          throw new TypeError(`Agent ${agent} is unavailable${reason ? `: ${reason}` : ''}`)
        }
        if (replaces && !known.has(replaces)) throw new TypeError(`Previous task ${replaces} was not found in this conversation`)
        if (replaces && known.get(replaces)?.status === 'running') {
          throw new NamedBotTaskConflict(`Previous task ${replaces} is still running`)
        }
      }
      const target = project && repository !== undefined && session.projectId
        ? await this.queueOptions?.projectRepository?.({ cwd: session.cwd, projectId: session.projectId }, repository, session.closed.signal)
        : undefined
      if (repository !== undefined && !target) throw new Error('Repository admission unavailable')
      const workspace = target ?? session
      const agentIds = [...new Set(pending.filter(({ model }) => model).map(({ agent }) => agent))]
      const catalogs = new Map(await Promise.all(agentIds.map(async (agent) =>
        [agent, await catalog.listModels(agent, workspace.cwd, workspace.projectId)] as const)))
      for (const { agent, model } of pending) {
        if (model && !catalogs.get(agent)?.some(({ id }) => id === model)) {
          throw new TypeError(`Model ${model} is unavailable for ${agent}`)
        }
      }
      session.closed.signal.throwIfAborted()
      const resolved = await Promise.all(pending.map(async choice => {
        const defaults = project && session.projectId
          ? await this.queueOptions?.executorDefaults?.(session.projectId, workspace.cwd, choice.agent, choice.model,
            session.closed.signal, workspace.projectId)
          : undefined
        return { ...choice, codexReasoningEffort: defaults?.reasoningEffort,
          model: choice.model?.trim() ?? defaults?.model ?? ready.get(choice.agent)?.defaultModel ?? defaultBotModel(choice.agent) }
      }))
      // Bind pending choices to the original plan, even across a restart after partial admission.
      const selectionHash = project && tasks.length > 1
        ? createHash('sha256').update(JSON.stringify(tasks.map(({ task }) => {
          const choice = priorRows.find(row => row.task === task) ?? resolved.find(row => row.task === task)
          return [task, choice?.model, choice?.codexReasoningEffort]
        }))).digest('hex')
        : undefined
      if (prior && selectionHash && prior.selectionHash !== selectionHash) {
        throw new NamedBotTaskConflict('Cannot confirm original model selection for remaining tasks. Review the partial plan.')
      }
      if (project && session.projectId) {
        await this.queueOptions?.projectAdmission?.({ projectId: session.projectId, cwd: session.cwd, dispatchId: id },
          pending.map(task => task.task), session.closed.signal, refs)
      }
      const replayed = prior ? { replayed: true } : {}
      try {
        for (const { task, agent, model, prompt, replaces, codexReasoningEffort } of resolved) {
          if (session.closed.signal.aborted) {
            return { id, status: 'failed', tasks: accepted(), ...replayed, error: 'Bot session closed during dispatch' }
          }
          const delegated = this.delegatedNamedTaskEnvironment({ ...session, cwd: workspace.cwd, projectId: workspace.projectId }, task)
          try {
            if (target && session.projectId) {
              const current = await this.queueOptions?.projectRepository?.(
                { cwd: session.cwd, projectId: session.projectId }, repository, session.closed.signal)
              if (current?.cwd !== target.cwd || current.projectId !== target.projectId) throw new Error('Repository changed')
            }
            let input = prompt
            if (project && replaces && known.get(replaces)?.status === 'failed') {
              const recover = this.queueOptions?.recoveryPrompt
              if (!recover || !session.projectId || known.get(replaces)?.cwd !== (target?.cwd ?? session.cwd)) {
                throw new Error('Recovery scope unavailable')
              }
              input = await recover(existing, replaces, session.cwd, session.closed.signal, session.projectId, session.ownerId)
            }
            session.closed.signal.throwIfAborted()
            started.push(await namedTasks.start(session.ownerId, target?.cwd ?? session.cwd, target?.projectId ?? session.projectId, {
              budgetRoot: session.budgetRoot,
              task, agent, model, prompt: input, replaces, environment: {},
              ...(project && replaces ? { replacesGeneration: known.get(replaces)?.generation } : {}), ...(codexReasoningEffort ? { codexReasoningEffort } : {}),
              dispatchId: id, dispatchHash: fingerprint, selectionHash,
              trustedEnvironment: delegated.environment, onSettled: delegated.release,
              onCapacityLease: delegated.bindCapacity,
              ...(session.pairing ? { admissionSignal: session.pairing.signal } : {}),
            }))
          } catch (error) {
            delegated.release()
            return { id, status: 'failed', tasks: accepted(), ...replayed, error: message(error) }
          }
        }
      } finally {
        if (started.length) session.onDispatchSummary?.({
          id,
          assignments: resolved.slice(0, started.length).map(({ task, agent, model, prompt, reason, replaces }) => {
            const prior = replaces ? known.get(replaces) : undefined
            const features = dispatchFeatures(prompt)
            return { task, agent, model, reason, ...(features.length ? { features } : {}), ...(prior ? { previous: { task: prior.task, agent: prior.agent, model: prior.model } } : {}) }
          }),
        })
      }
      return { id, status: 'started', tasks: accepted(), ...replayed }
    })
    const barrier = admission.then(() => undefined, () => undefined)
    this.dispatchAdmissions.set(session.ownerId, barrier)
    void barrier.then(() => {
      if (this.dispatchAdmissions.get(session.ownerId) === barrier) this.dispatchAdmissions.delete(session.ownerId)
    })
    return admission
  }

  private checkDispatchContext(scope: { projectId: string; cwd: string }, data: Record<string, unknown>) {
    checkProjectCredentials(data, this.tokens.keys())
    const read = this.queueOptions?.projectReceipts
    return checkProjectDependencies(data.dependsOn, read && (() => read(scope)))
  }

  private projectDispatch<T>(session: BotSession, target: ProjectControlTarget | undefined,
    start: (workspace?: { cwd: string; projectId: string }) => Promise<T>, data: Record<string, unknown>) {
    const control = this.queueOptions?.projectControl
    if (!session.projectId || !control) throw new TypeError('Project control unavailable')
    const scope = { projectId: session.projectId, cwd: session.cwd, ownerId: session.ownerId }
    return control.run(scope, async () => {
      await control.assertDispatch(scope, target)
      if (target?.kind === 'task' && this.queueOptions?.namedTasks) {
        const rows = await this.queueOptions.namedTasks.list(scope.ownerId)
        if (rows.some(row => row.replaces === target.task)) throw new NamedBotTaskConflict('Task already replaced')
      }
      await this.checkDispatchContext(scope, data)
      const workspace = target?.kind === 'task'
        ? await this.queueOptions?.projectRepository?.(scope, data.repository, session.closed.signal, target.task)
        : undefined
      if (target?.kind === 'task' && data.repository !== undefined && !workspace) throw new Error('Repository admission unavailable')
      session.closed.signal.throwIfAborted()
      if (target?.kind === 'bot') await this.queueOptions?.projectAdmission?.(scope, [], session.closed.signal)
      return start(workspace)
    })
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? '/', this.baseUrl)
      if (url.pathname === '/v1/pair' || url.pathname === '/v1/pair/confirm') {
        if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined) {
          return json(response, 403, { error: 'Browser pairing is unavailable' })
        }
        if (request.method === 'POST') {
          if (url.pathname === '/v1/pair/confirm') return this.confirmPairing(request, response)
          return await this.pair(request, response)
        }
      }
      const authorization = this.authorization(request)
      if (!authorization) return json(response, 401, {
        error: 'Invalid Bot token (HTTP 401). Use a fresh authorized Bot turn or renew CLI pairing. Do not reuse credentials from a closed turn.',
      })
      const { session } = authorization
      if (authorization.workspaceAgent) {
        const allowed = request.method === 'GET'
          ? /^\/v1\/(?:inputs|agents(?:\/[a-z-]+\/models)?|tasks(?:\/[A-Za-z0-9_-]+)?)$/.test(url.pathname)
          : request.method === 'POST' && /^\/v1\/(?:inputs\/(?:handled|next-turn)|task-plans|tasks(?:\/[A-Za-z0-9_-]+\/input)?)$/.test(url.pathname)
        if (!allowed) return json(response, 403, { error: 'Outside workspace Agent scope' })
      }
      if (authorization.workerId && !(request.method === 'POST' && url.pathname === '/v1/events')) {
        return json(response, 403, { error: 'Worker token can only report events' })
      }
      if (url.pathname === '/v1/project-tool') {
        const tool = this.queueOptions?.projectTool
        if (!authorization.projectBot || !session.projectId || !tool || request.method !== 'POST') {
          return json(response, 403, { error: 'Project tools require a Project Bot token' })
        }
        if (url.search) throw new TypeError('Expected JSON body only')
        const data = await body(request)
        checkProjectCredentials(data, this.tokens.keys())
        const scope = { projectId: session.projectId, cwd: session.cwd, ownerId: session.ownerId }
        const review = data.tool === 'review' && data.action === 'run'
        return json(response, 200, await waitInScope(session, response, signal => tool(scope, data, signal), review))
      }
      if (url.pathname === '/v1/project-accept') {
        const accept = this.queueOptions?.acceptProject
        if (!authorization.projectBot || !session.projectId || !accept || request.method !== 'POST') {
          return json(response, 403, { error: 'Acceptance requires a Project Bot token' })
        }
        if (url.search) throw new TypeError('Expected JSON body only')
        const data = await body(request)
        const scope = { projectId: session.projectId, cwd: session.cwd }
        return json(response, 200, await waitInScope(session, response, () => accept(scope, data)))
      }
      if (url.pathname === '/v1/project-memory') {
        const projectMemory = this.queueOptions?.projectMemory
        if (!authorization.projectBot || !session.projectId || !projectMemory || request.method !== 'POST') {
          return json(response, 403, { error: 'Project memory requires a Project Bot token' })
        }
        if (url.search) throw new TypeError('Project memory accepts JSON body parameters only')
        const data = await body(request)
        const scope = { projectId: session.projectId, cwd: session.cwd }
        checkProjectCredentials(data, this.tokens.keys())
        return json(response, 200, await waitInScope(session, response, () => projectMemory(scope, data)))
      }
      if (url.pathname === '/v1/project-control') {
        const control = this.queueOptions?.projectControl
        if (!authorization.projectBot || !session.projectId || !control || request.method !== 'POST') {
          return json(response, 403, { error: 'Project control requires a Project Bot token' })
        }
        if (url.search) throw new TypeError('Project control accepts JSON body parameters only')
        const input = projectControlInput(await body(request))
        const scope = { projectId: session.projectId, cwd: session.cwd, ownerId: session.ownerId }
        return json(response, 200, await waitInScope(session, response, (signal) => control.run(scope, async () => {
          signal.throwIfAborted()
          await assertTakeoverGeneration(this.queueOptions, scope, input, signal)
          return control.manage(scope, input)
        })))
      }
      if (url.pathname === '/v1/project-bot-manage' || url.pathname === '/v1/project-task-manage') {
        if (!authorization.projectBot || !session.projectId || request.method !== 'POST') {
          return json(response, 403, { error: 'Executor management requires a Project Bot token' })
        }
        if (url.search) throw new TypeError('Expected JSON body only')
        const data = await body(request)
        const scope = { projectId: session.projectId, cwd: session.cwd, ownerId: session.ownerId }
        const bot = url.pathname === '/v1/project-bot-manage'
        const control = this.queueOptions?.projectControl
        if (!control) return json(response, 403, { error: 'Project control unavailable' })
        return json(response, 200, await waitInScope(session, response, (signal) => control.run(scope, async () => {
          signal.throwIfAborted()
          if (bot && data.action === 'create') {
            await control.assertDispatch(scope)
            await this.checkDispatchContext(scope, data)
            await this.queueOptions?.projectAdmission?.(scope, [], signal)
          } else if (data.action !== 'list') {
            const target = bot ? { kind: 'bot' as const, id: data.id as string }
              : { kind: 'task' as const, task: data.task as string }
            await control.assertManagement(scope, target, data.generation as string | number)
          }
          const source = session.attachments && bot && data.action === 'create' ? { ...scope, attachments: session.attachments } : scope
          return manageProjectExecutor(this.queueOptions, source, bot, data, signal)
        }), bot && data.action === 'create'))
      }
      if (url.pathname === '/v1/project-send') {
        const send = this.queueOptions?.sendProjectBot
        if (!authorization.projectBot || !session.projectId || !send || request.method !== 'POST') {
          return json(response, 403, { error: 'Sending to another Bot requires a Project Bot token' })
        }
        const data = await body(request)
        const { id, prompt } = data
        const attachments = projectAttachmentIds(data.attachments)
        if (url.search || Object.keys(data).some(key => !['id', 'prompt', 'dependsOn', 'attachments'].includes(key)) || !isProjectSessionId(id)
          || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 64 * 1024) {
          throw new TypeError('Expected a Bot session id and a non-empty prompt')
        }
        const scope = { projectId: session.projectId, cwd: session.cwd, ...(session.attachments ? { attachments: session.attachments } : {}) }
        if (!this.queueOptions?.projectControl) return json(response, 403, { error: 'Project control unavailable' })
        return json(response, 202, await waitInScope(session, response, (signal) =>
          this.projectDispatch(session, { kind: 'bot', id }, () => attachments === undefined
            ? send(scope, id, prompt, signal)
            : send(scope, id, prompt, signal, attachments), data), true))
      }
      const projectCommand = url.pathname.slice('/v1/'.length)
      if (url.pathname.startsWith('/v1/project-') && isProjectBotCommand(projectCommand)) {
        const readProject = this.queueOptions?.readProject
        if (!authorization.projectBot || !session.projectId || !readProject || request.method !== 'GET') {
          return json(response, 403, { error: 'Project queries require a Project Bot token' })
        }
        const scope = { projectId: session.projectId, cwd: session.cwd }
        return json(response, 200, await waitInScope(session, response,
          () => readProject(scope, projectCommand, projectBotQuery(projectCommand, url.searchParams))))
      }
      const agentPath = projectAgentPath(url, request.method)
      if (agentPath && (!authorization.projectBot || !session.projectId)) {
        return json(response, 403, { error: 'Project tasks require a Project Bot token' })
      }
      if (authorization.inputsOnly || (authorization.projectBot && !agentPath)) {
        const allowed = (request.method === 'GET' && url.pathname === '/v1/inputs')
          || (request.method === 'POST' && (url.pathname === '/v1/inputs/handled' || url.pathname === '/v1/inputs/next-turn'))
        if (!allowed) return json(response, 403, { error: authorization.projectBot
          ? 'Project Bot token can only query its project, manage project Bots and Agent tasks, project memory and its own follow-up inputs'
          : 'This token can only manage follow-up inputs' })
      }
      const taskPath = agentPath ?? url.pathname
      const taskRoute = /^\/v1\/tasks(?:\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})(?:\/(input))?)?$/.exec(taskPath)
      const planRoute = taskPath === '/v1/task-plans'
      // Descendants use a separate owner and cannot be counted against project receipts.
      if (authorization.assistant && request.method === 'POST') return json(response, 403, { error: 'Assistant tasks cannot delegate further' })
      if (authorization.projectDelegate && request.method === 'POST' && (taskRoute || planRoute)) {
        return json(response, 403, { error: 'Project tasks cannot delegate further' })
      }
      const modelsRoute = /^\/v1\/agents\/([a-z-]+)\/models$/.exec(taskPath)
      const workflowRoute = /^\/v1\/workflows(?:\/([\da-f-]{36})\/resume)?$/i.exec(url.pathname)
      this.checkPairing(session.pairing)
      if (session.pairing && !authorization.delegatedNamedTasks) {
        if (request.method === 'DELETE' && url.pathname === '/v1/pair') {
          this.cancelCodes(session.projectId, session.ownerId)
          this.discard(session.id)
          return json(response, 200, { revoked: true })
        }
        const allowed = request.method === 'GET'
          ? url.pathname === '/v1/agents' || modelsRoute || (taskRoute && !taskRoute[2]) || (workflowRoute && !workflowRoute[1])
          : request.method === 'POST' && ((taskRoute && (!taskRoute[1] || taskRoute[2] === 'input')) || workflowRoute)
        if (!allowed) return json(response, 403, { error: 'Outside paired task scope' })
      }
      const catalog = this.queueOptions?.catalog
      if (authorization.delegatedNamedTasks && !taskRoute && !planRoute && !modelsRoute && url.pathname !== '/v1/agents') {
        return json(response, 403, { error: 'Delegated token can only manage named child tasks' })
      }
      if (catalog && request.method === 'GET' && taskPath === '/v1/agents') {
        return json(response, 200, { agents: await catalog.listAgents() })
      }
      if (catalog && request.method === 'GET' && modelsRoute) {
        const agent = modelsRoute[1]
        if (!isTerminalAgent(agent) && agent !== 'grok-build') throw new TypeError('Invalid named task agent')
        return json(response, 200, { models: await catalog.listModels(agent, session.cwd, session.projectId) })
      }
      if (catalog && planRoute && request.method === 'POST') {
        const plan = await body(request)
        if (agentPath) validateProjectTaskBody(plan, 'plan')
        const { tasks, requestId } = plan
        if (!Array.isArray(tasks) || tasks.length > 16) throw new TypeError('Invalid dispatch plan')
        if (requestId !== undefined && !isContinuationId(requestId)) throw new TypeError('Invalid dispatch request ID')
        const start = () => this.dispatchTasks(session, tasks.map(dispatchTask),
          typeof requestId === 'string' ? requestId : undefined, Boolean(agentPath), agentPath ? plan.repository : undefined, plan.dependsOn)
        return json(response, 202, await (agentPath ? this.projectDispatch(session, undefined, start, plan) : start()))
      }
      if (workflowRoute) {
        if (!session.projectId) throw new TypeError('Workflows require an open Git project')
        const scope = { projectId: session.projectId, cwd: session.cwd }
        if (request.method === 'GET' && !workflowRoute[1]) {
          return json(response, 200, { workflows: this.workflowList(scope) })
        }
        const input = await body(request)
        if (request.method === 'POST' && !workflowRoute[1]) {
          return json(response, 201, await this.workflowStart(scope, input as unknown as WorkflowStartInput))
        }
        if (request.method === 'POST' && workflowRoute[1]) {
          if (input.action === 'confirm' || input.verified !== undefined || input.summary !== undefined) {
            return json(response, 403, { error: 'Uncertain workflow results can only be resolved in the AIO desktop app' })
          }
          return json(response, 200, await this.workflowResume(scope, workflowRoute[1], input as unknown as WorkflowResumeInput, false))
        }
        return json(response, 405, { error: 'Method not allowed' })
      }
      if (url.pathname === '/v1/inputs' && request.method === 'GET') {
        const inputs = [
          ...[...(session.inputs?.offered ?? [])].map(([id, text]) => ({ id, text })),
          ...[...(session.inputs?.native ?? [])].map(([id, preview]) => ({ id, preview, nativeSteered: true })),
        ]
        return json(response, 200, { inputs })
      }
      if ((url.pathname === '/v1/inputs/handled' || url.pathname === '/v1/inputs/next-turn') && request.method === 'POST') {
        const { id } = await body(request)
        const inputs = session.inputs
        if (typeof id !== 'string' || !inputs || session.closed.signal.aborted) return json(response, 404, { error: 'Bot input was not offered in this turn' })
        const decision = inputs.decided.get(id)
        if (decision === url.pathname) return json(response, 200, { ok: true })
        if (decision) return json(response, 409, { error: 'Bot input already has a decision' })
        const native = inputs.native.delete(id)
        if (!native && !inputs.offered.delete(id)) return json(response, 404, { error: 'Bot input was not offered in this turn' })
        inputs.decided.set(id, url.pathname)
        if (url.pathname === '/v1/inputs/handled') inputs.onHandled(id)
        else if (native) inputs.onHandled(id, true)
        return json(response, 200, { ok: true })
      }
      if (taskRoute) {
        const namedTasks = this.queueOptions?.namedTasks
        if (!namedTasks) throw new TypeError('Named Bot tasks are unavailable')
        if (request.method === 'GET' && !taskRoute[1]) {
          return json(response, 200, { tasks: await namedTasks.list(session.ownerId) })
        }
        if (request.method === 'GET' && taskRoute[1] && !taskRoute[2]) {
          response.setHeader('AIO-Continuation-Idempotency', '1')
          const generationText = url.searchParams.get('generation')
          const waitText = url.searchParams.get('waitMs')
          let task: NamedBotTaskSummary | undefined
          let notice: InputNotice | undefined
          if (generationText !== null || waitText !== null) {
            if (!generationText || !/^\d+$/.test(generationText) || waitText === null || !/^\d+$/.test(waitText)) {
              throw new TypeError('Named Bot task wait requires generation and waitMs')
            }
            const requested = Number(waitText)
            if (!Number.isSafeInteger(requested) || requested > 86_400_000) throw new TypeError('Invalid named task wait')
            const taskName = taskRoute[1]
            const generation = Number(generationText)
            const checkpoint = await waitAtInputCheckpoint(session, response,
              (signal) => namedTasks.wait(session.ownerId, taskName, generation, requested, signal),
              async () => {
                const current = await namedTasks.get(session.ownerId, taskName)
                if (current && current.generation !== generation) throw new NamedBotTaskConflict('Named Bot task changed while waiting for this turn')
                return current
              })
            task = checkpoint.value
            notice = checkpoint.notice
          } else task = await namedTasks.get(session.ownerId, taskRoute[1])
          return json(response, task ? 200 : 404, task
            ? { ...task, ...notice }
            : { error: 'Named Bot task was not found' })
        }
        if (request.method === 'POST' && !taskRoute[1]) {
          const data = await body(request)
          const requestId = data.requestId
          if (requestId !== undefined && !isContinuationId(requestId)) throw new TypeError('Invalid dispatch request ID')
          const input = dispatchTask(data)
          session.closed.signal.throwIfAborted()
          if (catalog) {
            const result = await this.dispatchTasks(session, [input], typeof requestId === 'string' ? requestId : undefined)
            return result.tasks.length
              ? json(response, 202, result.replayed ? { ...result.tasks[0], replayed: true } : result.tasks[0])
              : json(response, 400, { error: 'error' in result ? result.error : 'Task could not be started' })
          }
          const { task, agent, prompt, model = defaultBotModel(agent), replaces } = input
          const fingerprint = dispatchFingerprint([input])
          if (requestId && namedTasks.findDispatch) {
            const prior = await namedTasks.findDispatch(session.ownerId, requestId)
            if (prior) {
              if (prior.hash !== fingerprint) throw new NamedBotTaskConflict('Dispatch request ID already used for a different task plan')
              return json(response, 202, { ...prior.tasks[0], replayed: true })
            }
          }
          const delegated = this.delegatedNamedTaskEnvironment(session, task)
          const result = await namedTasks.start(session.ownerId, session.cwd, session.projectId, {
            budgetRoot: session.budgetRoot,
            task, agent, prompt, ...(typeof model === 'string' ? { model } : {}), replaces, environment: {},
            ...(requestId ? { dispatchId: requestId, dispatchHash: fingerprint } : {}),
            trustedEnvironment: delegated.environment, onSettled: delegated.release,
            onCapacityLease: delegated.bindCapacity,
            ...(session.pairing ? { admissionSignal: session.pairing.signal } : {}),
          })
          session.onDispatchSummary?.({ id: randomUUID(), assignments: [{ task, agent, model: result.model, features: dispatchFeatures(prompt) }] })
          return json(response, 202, result)
        }
        if (request.method === 'POST' && taskRoute[1] && taskRoute[2] === 'input') {
          const data = await body(request)
          if (agentPath) validateProjectTaskBody(data, 'input')
          session.closed.signal.throwIfAborted()
          const prompt = data.prompt
          if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 64 * 1024 || prompt.includes('\0')) throw new TypeError('Invalid task prompt')
          const requestId = data.requestId
          if (requestId !== undefined && !isContinuationId(requestId)) throw new TypeError('Invalid task request ID')
          const task = taskRoute[1]
          const start = (workspace?: { cwd: string; projectId: string }) => {
            const delegated = this.delegatedNamedTaskEnvironment({ ...session, ...workspace }, task)
            return namedTasks.continue(session.ownerId, task, prompt, {
              budgetRoot: session.budgetRoot,
              requestId,
              beforeStart: agentPath && session.projectId && this.queueOptions?.projectAdmission
                ? () => this.queueOptions!.projectAdmission!({ projectId: session.projectId!, cwd: session.cwd }, [task], session.closed.signal)
                : undefined,
              environment: {}, trustedEnvironment: delegated.environment, onSettled: delegated.release,
              onCapacityLease: delegated.bindCapacity,
              ...(session.pairing ? { admissionSignal: session.pairing.signal } : {}),
            })
          }
          const result = await (agentPath ? this.projectDispatch(session, { kind: 'task', task }, start, data) : start())
          const features = dispatchFeatures(prompt)
          if (!result.replayed && features.length) session.onDispatchSummary?.({
            id: randomUUID(), assignments: [{ task: result.task, agent: result.agent, model: result.model, continued: true, features }],
          })
          return json(response, 202, result)
        }
      }
      const queueRoute = /^\/v1\/queues\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})(\/(?:resume|pause))?$/.exec(url.pathname)
      if (queueRoute && (request.method === 'POST' || (request.method === 'GET' && !queueRoute[2]))) {
        const manifest = request.method === 'POST' && !queueRoute[2] ? await body(request, MAX_QUEUE_BODY_BYTES) : undefined
        let queue: BotTaskQueue
        try { queue = await this.queue(session, queueRoute[1], manifest) }
        catch (error) {
          if (error instanceof QueueConflict) return json(response, 409, { error: error.message })
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return json(response, 404, { error: 'Bot task queue not found' })
          throw error
        }
        if (manifest !== undefined) await queue.start()
        if (queueRoute[2] === '/resume') await queue.resume()
        if (queueRoute[2] === '/pause') await queue.hold()
        const terminalWait = url.searchParams.get('waitUntil') === 'terminal'
        const timeoutValue = url.searchParams.get('timeoutMs')
        const timeoutMs = timeoutValue === null ? undefined : Number(timeoutValue)
        if (terminalWait && (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 86_400_000))) {
          throw new TypeError('Invalid queue wait timeout')
        }
        const waitMs = Math.min(Math.max(Number(url.searchParams.get('waitMs') ?? 0) || 0, 0), 25_000)
        const checkpoint = terminalWait
          ? await waitAtInputCheckpoint(session, response, (signal) => queue.waitForTerminal(timeoutMs, signal),
            async () => queue.summary())
          : { value: waitMs ? await queue.wait(waitMs) : queue.summary() }
        const result = checkpoint.value
        const { tasks, ...summary } = result
        const taskId = url.searchParams.get('taskId')
        if (taskId !== null) {
          const task = tasks.find(({ id }) => id === taskId)
          return json(response, task ? 200 : 404, task ? { ...task, ...checkpoint.notice } : { error: 'Queue task not found' })
        }
        const exceptions = tasks.filter(({ status }) => status === 'failed' || status === 'blocked')
        return json(response, 200, {
          batchId: queueRoute[1], ...summary, total: tasks.length,
          ...checkpoint.notice,
          exceptions: exceptions.slice(0, 10).map((task) => ({ ...task, summary: task.summary?.slice(0, 500) })),
          omittedExceptions: Math.max(0, exceptions.length - 10),
        })
      }
      if (request.method === 'GET' && url.pathname === '/v1/terminals') {
        return json(response, 200, { terminals: [...session.workers] })
      }
      if (request.method === 'GET' && url.pathname === '/v1/events') {
        const waitMode = url.searchParams.get('wait')
        if (waitMode !== null && waitMode !== 'next') throw new TypeError('Invalid Bot event wait mode')
        if (session.eventReaderActive) {
          return json(response, 409, { error: 'Another Bot event reader is already active' })
        }
        session.eventReaderActive = true
        const waitForNext = waitMode === 'next'
        let notice: InputNotice | undefined
        const waitMs = Math.min(Math.max(Number(url.searchParams.get('waitMs') ?? 0) || 0, 0), 25_000)
        try {
          if (!session.events.length && !session.inputs?.offered.size && (waitForNext || waitMs)) await new Promise<void>((resolve) => {
            let timer: ReturnType<typeof setTimeout> | undefined
            const done = () => {
              if (timer) clearTimeout(timer)
              response.off('close', done)
              session.waiters.delete(done)
              session.inputs?.waiters.delete(onInput)
              resolve()
            }
            const onInput = (next: InputNotice) => {
              notice = next
              done()
            }
            if (!waitForNext) timer = setTimeout(done, waitMs)
            response.once('close', done)
            session.waiters.add(done)
            session.inputs?.waiters.add(onInput)
          })
          if (response.destroyed) return
          session.closed.signal.throwIfAborted()
          return json(response, 200, { events: session.events.splice(0),
            ...(notice ?? (session.inputs?.offered.size ? { inputPending: true } : {})) })
        } finally {
          session.eventReaderActive = false
        }
      }
      if ((request.method === 'POST' || request.method === 'DELETE') && /^\/v1\/terminals(?:\/|$)/.test(url.pathname)) {
        return json(response, 400, { error: 'Bot delegation is headless only. Use task-start or task-continue' })
      }
      if (request.method === 'POST' && url.pathname === '/v1/events') {
        const data = await body(request)
        const queued = authorization.workerId ? this.queueWorkers.get(authorization.workerId) : undefined
        if (queued && authorization.workerId) {
          if (typeof data.status !== 'string' || typeof data.summary !== 'string') throw new TypeError('Invalid queue worker report')
          return await this.receiveQueueReport(response, authorization.workerId, queued, data.status, data.summary)
        }
        this.enqueue(session, { type: 'agent_event', ...(authorization.workerId ? { terminalId: authorization.workerId } : {}), event: data })
        return json(response, 202, { accepted: true })
      }
      return json(response, 404, { error: 'Unknown Bot control route' })
    } catch (error) {
      if (response.destroyed) return
      if (error instanceof BotScopeClosed) return json(response, 401, { error: error.message })
      if (error instanceof CapacityLeaseYieldConflict) {
        return json(response, 409, {
          code: error.code,
          error: `${error.message}. Let the current wait finish, then retry waits serially without redispatching tasks.`,
        })
      }
      if (error instanceof NamedBotTaskConflict) return json(response, 409, { error: message(error) })
      return json(response, error instanceof SyntaxError || error instanceof TypeError ? 400 : 500, { error: message(error) })
    }
  }

  private enqueue(session: BotSession, event: Record<string, unknown>): void {
    session.events.push(event)
    if (session.events.length > 256) session.events.splice(0, session.events.length - 256)
    for (const wake of session.waiters) wake()
    session.waiters.clear()
  }
}
