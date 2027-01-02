import { automaticApproval } from '../../platform/agent-review'
import { agentEnvironment } from '../../platform/agent-safety'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import { appendDiagnosticTail } from '../diagnostic-tail'

import { MAX_CODING_ACTIVITIES, MAX_CODING_ACTIVITY_CHARS } from '../../../../src/lib/coding-activities'
import { summarizeCodingTask } from '../../../../src/lib/coding-task-summary'
import { systemProxyEnvironment } from '../../platform/system-proxy'
import type { CodingActivityStatus, CodingActivityUpdate } from '../../../../src/types/coding'
import type { CodexHeadlessModel } from '../../../../src/types/api'
import type { CodingCliLaunchObserver, CodingReceipt, CodingTurn } from '../../coding/types'

type CodexErrorCode = 'aborted' | 'invalid-input' | 'process-exit' | 'protocol' | 'startup' | 'turn-failed'

export class CodexAdapterError extends Error {
  constructor(readonly code: CodexErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'CodexAdapterError'
  }
}

class CodexRequestRejected extends CodexAdapterError {}

interface RpcMessage {
  id?: number | string
  method?: string
  params?: unknown
  result?: unknown
  error?: unknown
}

interface PendingRequest {
  method: string
  resolve(value: unknown): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

const MAX_PROMPT_BYTES = 4 * 1024 * 1024
const MAX_FRAME_BYTES = 16 * 1024 * 1024
const MAX_STDERR_BYTES = 8 * 1024
const STARTUP_TIMEOUT_MS = 30_000
const REQUEST_TIMEOUT_MS = 30_000
const HOT_RUNTIME_IDLE_MS = 2 * 60_000
const MAX_HOT_RUNTIMES = 4

export async function listCodexHeadlessModels(executable: string, cwd: string): Promise<CodexHeadlessModel[]> {
  await Promise.all([requireFile(executable), requireDirectory(cwd)])
  const client = await spawnClient(executable, cwd, MAX_STDERR_BYTES)
  try {
    const turn = { signal: new AbortController().signal }
    await client.initialize(turn)
    return await client.listModels(turn)
  } finally {
    await client.dispose()
  }
}

export async function runCodex(turn: CodingTurn): Promise<CodingReceipt> {
  return runOnce(turn)
}

type SessionCommand = 'thread/read' | 'skills/list' | 'model/list' | 'experimentalFeature/list' | 'account/rateLimits/read'

export async function runCodexCommand(
  turn: CodingTurn, command: string, decorate?: (prompt: string) => string,
): Promise<CodingReceipt> {
  if (turn.nativeId !== undefined && !/^[\w-]{1,256}$/.test(turn.nativeId)) {
    throw new CodexAdapterError('invalid-input', 'Codex commands require an existing session')
  }
  const think = /^think\s+(none|minimal|low|medium|high|xhigh)\s+(\S[\s\S]*)$/.exec(command)
  if (think) {
    const [, codexReasoningEffort, body] = think
    return runOnce({ ...turn, codexReasoningEffort, prompt: decorate ? decorate(body) : body }, turn.nativeId ? 'think' : undefined)
  }
  if (!turn.nativeId) throw new CodexAdapterError('invalid-input', 'Codex queries require an existing session')
  if (command === 'thread/read' || command === 'skills/list' || command === 'model/list'
    || command === 'experimentalFeature/list' || command === 'account/rateLimits/read') {
    return runOnce({ ...turn, prompt: command }, command)
  }
  throw new CodexAdapterError('invalid-input', 'Use /codex think <level> <prompt> or a supported Codex query')
}

function rateWindow(value?: { usedPercent?: number; windowDurationMins?: number; resetsAt?: number } | null) {
  if (!value || !Number.isFinite(value.usedPercent)) return null
  return {
    usedPercent: value.usedPercent,
    windowDurationMins: Number.isFinite(value.windowDurationMins) ? value.windowDurationMins : null,
    resetsAt: Number.isFinite(value.resetsAt) ? value.resetsAt : null,
  }
}

async function runOnce(turn: CodingTurn, command?: SessionCommand | 'think'): Promise<CodingReceipt> {
  validateTurn(turn)
  if (turn.signal.aborted) throw new CodexAdapterError('aborted', abortMessage(turn.signal))
  await Promise.all([requireFile(turn.executable), requireDirectory(turn.cwd)])
  const client = await spawnClient(turn.executable, turn.cwd, MAX_STDERR_BYTES, turn.environment)
  try {
    await client.initialize(turn)
    if (command === 'think') {
      if (!turn.nativeId) throw new CodexAdapterError('invalid-input', 'Codex thinking requires an existing session')
      await client.sessionSummary(turn, turn.nativeId, 'thread/read')
    } else if (command && turn.nativeId) {
      const text = JSON.stringify(await client.sessionSummary(turn, turn.nativeId, command))
      turn.onDelta(text)
      return { nativeId: turn.nativeId, text, finalText: text }
    }
    const nativeId = await client.openThread(turn)
    return await client.runTurn(turn, nativeId)
  } catch (error) {
    const failure = normalizeError(error, turn)
    // Server diagnostics can contain private session data.
    if (command && failure.code !== 'invalid-input') throw new CodexAdapterError(failure.code, 'Codex ' + command + ' failed')
    throw failure
  } finally {
    await client.dispose()
  }
}

export interface CodexRunner {
  run(turn: CodingTurn): Promise<CodingReceipt>
  close(): Promise<void>
  closeProject(roots: readonly string[]): Promise<void>
  taskSummaries(): Map<number, { agent: 'codex'; summary: string }>
}

interface HotRuntime {
  client: CodexRpcClient
  executable: string
  cwd: string
  threadId: string
  busy: boolean
  taskSummary?: string
  touchedAt: number
  idleTimer?: ReturnType<typeof setTimeout>
}

export function createCodexRunner(options: {
  maxRuntimes?: number | (() => number)
  maxStderrBytes?: number | (() => number)
  idleMs?: number
  onLaunch?: CodingCliLaunchObserver
} = {}): CodexRunner {
  const runtimes = new Map<string, HotRuntime>()
  const activeRuntimes = new Set<HotRuntime>()
  const idleMs = options.idleMs ?? HOT_RUNTIME_IDLE_MS
  let closed = false

  const disposeRuntime = async (threadId: string): Promise<void> => {
    const runtime = runtimes.get(threadId)
    if (!runtime) return
    runtimes.delete(threadId)
    if (runtime.idleTimer) clearTimeout(runtime.idleTimer)
    await runtime.client.dispose()
  }
  const scheduleExpiry = (runtime: HotRuntime): void => {
    if (runtime.idleTimer) clearTimeout(runtime.idleTimer)
    runtime.idleTimer = setTimeout(() => {
      if (!runtime.busy) void disposeRuntime(runtime.threadId).catch(() => undefined)
    }, idleMs)
    runtime.idleTimer.unref()
  }
  const sweep = async (): Promise<void> => {
    const now = Date.now()
    const configured = options.maxRuntimes
    const limit = typeof configured === 'function' ? configured() : configured
    const maxIdle = Math.min(limit ?? MAX_HOT_RUNTIMES, MAX_HOT_RUNTIMES)
    const idle = [...runtimes.values()].filter((runtime) => !runtime.busy)
    const overflow = idle.filter((runtime, index) =>
      index < idle.length - maxIdle || now - runtime.touchedAt >= idleMs)
    await Promise.all(overflow.map((runtime) => disposeRuntime(runtime.threadId)))
  }

  return {
    async run(turn) {
      validateTurn(turn)
      if (closed) throw new CodexAdapterError('process-exit', 'Codex runner is closed')
      if (turn.signal.aborted) throw new CodexAdapterError('aborted', abortMessage(turn.signal))
      await sweep()
      let runtime = turn.nativeId ? runtimes.get(turn.nativeId) : undefined
      if (runtime && !runtime.client.isUsable()) {
        await disposeRuntime(runtime.threadId)
        runtime = undefined
      }
      if (runtime && (runtime.cwd !== turn.cwd || runtime.executable !== turn.executable)) {
        throw new CodexAdapterError('invalid-input', 'Codex thread belongs to a different executable or project')
      }
      if (runtime?.busy) throw new CodexAdapterError('invalid-input', 'A Codex turn is already running for this thread')
      if (runtime?.idleTimer) clearTimeout(runtime.idleTimer)
      if (!runtime) {
        await Promise.all([requireFile(turn.executable), requireDirectory(turn.cwd)])
        const stderr = options.maxStderrBytes
        const maxStderrBytes = (typeof stderr === 'function' ? stderr() : stderr) ?? MAX_STDERR_BYTES
        const client = await spawnClient(turn.executable, turn.cwd, maxStderrBytes, turn.environment)
        try {
          await options.onLaunch?.({ agent: 'codex', cwd: turn.cwd })
          await client.initialize(turn)
          const threadId = await client.openThread(turn)
          runtime = { client, executable: turn.executable, cwd: turn.cwd, threadId, busy: false, touchedAt: Date.now() }
        } catch (error) {
          await client.dispose()
          throw normalizeError(error, turn)
        }
      }
      runtime.busy = true
      runtime.taskSummary = summarizeCodingTask(turn.prompt)
      activeRuntimes.add(runtime)
      try {
        const receipt = await runtime.client.runTurn(turn, runtime.threadId)
        runtime.touchedAt = Date.now()
        // Map insertion order tracks completion order, even within one millisecond.
        runtimes.delete(runtime.threadId)
        runtimes.set(runtime.threadId, runtime)
        return receipt
      } catch (error) {
        runtimes.delete(runtime.threadId)
        await runtime.client.dispose()
        throw normalizeError(error, turn)
      } finally {
        activeRuntimes.delete(runtime)
        runtime.busy = false
        runtime.taskSummary = undefined
        if (runtimes.get(runtime.threadId) === runtime) {
          scheduleExpiry(runtime)
          await sweep()
        }
      }
    },
    async close() {
      closed = true
      await Promise.all([...runtimes.keys()].map(disposeRuntime))
    },
    async closeProject(roots) {
      const matching = [...runtimes.values()].filter((runtime) =>
        roots.some((root) => pathContains(root, runtime.cwd)))
      await Promise.all(matching.map((runtime) => disposeRuntime(runtime.threadId)))
    },
    taskSummaries() {
      const summaries = new Map<number, { agent: 'codex'; summary: string }>()
      for (const runtime of activeRuntimes) {
        const pid = runtime.client.pid
        if (runtime.busy && runtime.taskSummary && pid !== undefined) {
          summaries.set(pid, { agent: 'codex', summary: runtime.taskSummary })
        }
      }
      return summaries
    },
  }
}

async function spawnClient(executable: string, cwd: string, maxStderrBytes: number, environment?: NodeJS.ProcessEnv): Promise<CodexRpcClient> {
  const child = spawn(executable, ['app-server', '--disable', 'unbounded_connection_retries', '--listen', 'stdio://'], {
    cwd,
    env: sanitizedEnvironment({ ...(systemProxyEnvironment() ?? {}), ...environment }),
    shell: false,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  await new Promise<void>((resolveSpawn, reject) => {
    const onSpawn = (): void => { child.removeListener('error', onError); resolveSpawn() }
    const onError = (error: Error): void => {
      child.removeListener('spawn', onSpawn)
      reject(new CodexAdapterError('startup', error.message, { cause: error }))
    }
    child.once('spawn', onSpawn)
    child.once('error', onError)
  })
  return new CodexRpcClient(child, maxStderrBytes)
}

class CodexRpcClient {
  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private readonly decoder = new StringDecoder('utf8')
  private stdoutText = ''
  private stderrTail: Buffer = Buffer.alloc(0)
  private deliveredText = ''
  private finalText: string | undefined
  private hasMessagePhases = false
  private readonly itemText = new Map<string, string>()
  private readonly activityText = new Map<string, string>()
  private readonly commandOutput = new Map<string, string>()
  private readonly earlyCompletions = new Map<string, Record<string, unknown>>()
  private threadId?: string
  private actualModel?: string
  private turnId?: string
  private phase: 'initialize' | 'thread' | 'turn' = 'initialize'
  private turnCompletion?: {
    resolve(value: CodingReceipt): void
    reject(error: Error): void
  }
  private terminalError?: Error
  private disposed = false
  private initialized = false
  private activeTurn?: CodingTurn
  // Keep settled IDs until turn teardown so replay cannot reopen a decision.
  private readonly approvalCleanup = new Map<number | string, (() => void) | undefined>()
  private readonly earlyApprovals = new Map<number | string, RpcMessage>()
  private abortListener?: () => void

  constructor(private readonly child: ChildProcessWithoutNullStreams, maxStderrBytes: number) {
    child.stdout.on('data', (chunk: Buffer) => this.handleStdout(chunk))
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = appendDiagnosticTail(this.stderrTail, chunk, maxStderrBytes)
    })
    child.once('error', (error) => this.fail(new CodexAdapterError('startup', error.message, { cause: error })))
    child.stdin.on('error', (error) => this.fail(new CodexAdapterError('process-exit', error.message, { cause: error })))
    child.once('close', (code, signal) => {
      if (!this.disposed) {
        const detail = this.stderrTail.length ? ': ' + sanitize(this.stderrTail.toString('utf8')) : ''
        this.fail(new CodexAdapterError('process-exit', 'Codex app-server exited (' + (code ?? signal ?? 'unknown') + ')' + detail))
      }
    })
  }

  get pid(): number | undefined { return this.child.pid }

  isUsable(): boolean {
    return !this.disposed && !this.terminalError && this.child.exitCode === null && this.child.signalCode === null
  }

  async initialize(turn: Pick<CodingTurn, 'signal' | 'onProgress'>): Promise<void> {
    if (this.initialized) return
    turn.onProgress?.('connecting')
    this.phase = 'initialize'
    await this.startupRequest(turn, 'initialize', {
        clientInfo: { name: 'aio', title: 'AIO', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      }, STARTUP_TIMEOUT_MS)
    this.notify('initialized', {})
    this.initialized = true
  }

  async sessionSummary(turn: CodingTurn, threadId: string, command: SessionCommand) {
    this.phase = 'thread'
    const result = await this.startupRequest(turn, 'thread/read', { threadId, includeTurns: false }, REQUEST_TIMEOUT_MS) as {
      thread?: { id?: string; cwd?: string; createdAt?: number; updatedAt?: number }
    }
    const thread = result?.thread
    if (thread?.id !== threadId || !sameDirectory(thread.cwd, turn.cwd)) {
      throw new CodexAdapterError('invalid-input', 'Codex thread or project does not match the session')
    }
    if (command === 'thread/read') {
      return {
        id: threadId, cwd: turn.cwd, status: readString(thread, ['status', 'type']),
        createdAt: typeof thread.createdAt === 'number' ? thread.createdAt : undefined,
        updatedAt: typeof thread.updatedAt === 'number' ? thread.updatedAt : undefined,
      }
    }
    if (command === 'model/list') {
      return (await this.listModels(turn)).map(({ model, isDefault, defaultReasoningEffort }) =>
        ({ model, isDefault, defaultReasoningEffort }))
    }
    if (command === 'account/rateLimits/read') {
      type Window = Parameters<typeof rateWindow>[0]
      const result = await this.startupRequest(turn, command, { excludeResetCreditDetails: true }, REQUEST_TIMEOUT_MS) as {
        rateLimits?: { primary?: Window; secondary?: Window }
      }
      if (!result?.rateLimits) throw new CodexAdapterError('protocol', 'Invalid Codex rate limits')
      return { primary: rateWindow(result.rateLimits.primary), secondary: rateWindow(result.rateLimits.secondary) }
    }
    if (command === 'experimentalFeature/list') {
      const features: { name: string; enabled: boolean }[] = []
      const cursors = new Set<string>()
      let cursor: string | undefined
      do {
        const page = await this.startupRequest(turn, command, { limit: 100, cursor }, REQUEST_TIMEOUT_MS) as {
          data?: { name: string; enabled: boolean }[]; nextCursor?: string | null
        }
        if (!Array.isArray(page?.data)) throw new CodexAdapterError('protocol', 'Invalid Codex features')
        for (const feature of page.data) {
          if (typeof feature?.name === 'string' && /^[\w.-]{1,128}$/.test(feature.name) && typeof feature.enabled === 'boolean') {
            features.push({ name: feature.name, enabled: feature.enabled })
          }
        }
        cursor = page.nextCursor ?? undefined
        if (cursor && (typeof cursor !== 'string' || cursors.has(cursor) || cursors.size >= 100)) {
          throw new CodexAdapterError('protocol', 'Invalid Codex feature cursor')
        }
        if (cursor) cursors.add(cursor)
      } while (cursor)
      return features
    }
    const catalog = await this.startupRequest(turn, 'skills/list', { cwds: [turn.cwd] }, REQUEST_TIMEOUT_MS) as {
      data?: { cwd?: string; skills?: { name: string; enabled: boolean }[] }[]
    }
    const entry = Array.isArray(catalog?.data) && catalog.data.find((item) => sameDirectory(item?.cwd, turn.cwd))
    if (!entry || !Array.isArray(entry.skills)) throw new CodexAdapterError('protocol', 'Invalid Codex skills catalog')
    return entry.skills.filter((skill) => typeof skill?.name === 'string' && typeof skill.enabled === 'boolean')
      .map(({ name, enabled }) => ({ name, enabled }))
  }

  async listModels(turn: Pick<CodingTurn, 'signal'>): Promise<CodexHeadlessModel[]> {
    const models = new Map<string, CodexHeadlessModel>()
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      const result = await this.startupRequest(turn, 'model/list', { limit: 100, includeHidden: false, cursor }, 10_000) as {
        data?: Array<{
          model?: unknown; displayName?: unknown; description?: unknown; isDefault?: unknown; hidden?: unknown
          defaultReasoningEffort?: unknown
          supportedReasoningEfforts?: { reasoningEffort?: unknown; description?: unknown }[]
        }>
        nextCursor?: unknown
      }
      if (!Array.isArray(result?.data)) throw new CodexAdapterError('protocol', 'Codex returned an invalid model catalog')
      for (const entry of result.data) {
        if (!entry || entry.hidden === true || typeof entry.model !== 'string' || !entry.model.trim()) continue
        const supported = Array.isArray(entry.supportedReasoningEfforts) ? entry.supportedReasoningEfforts.flatMap((option) => {
          const effort = option?.reasoningEffort
          return typeof effort === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(effort)
            ? [{ reasoningEffort: effort, ...(typeof option.description === 'string' ? { description: option.description } : {}) }]
            : []
        }) : []
        const defaultEffort = supported.find((option) => option.reasoningEffort === entry.defaultReasoningEffort)?.reasoningEffort
        models.set(entry.model, {
          model: entry.model,
          displayName: typeof entry.displayName === 'string' && entry.displayName.trim() ? entry.displayName : entry.model,
          description: typeof entry.description === 'string' ? entry.description : undefined,
          isDefault: entry.isDefault === true,
          ...(supported.length ? { supportedReasoningEfforts: supported } : {}),
          ...(defaultEffort ? { defaultReasoningEffort: defaultEffort } : {}),
        })
      }
      cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined
      if (cursor) {
        if (cursors.has(cursor) || cursors.size >= 4) throw new CodexAdapterError('protocol', 'Codex model catalog pagination did not finish')
        cursors.add(cursor)
      }
    } while (cursor)
    return [...models.values()]
  }

  async openThread(turn: CodingTurn): Promise<string> {
    this.phase = 'thread'
    const result = await this.startupRequest(turn,
      turn.nativeId ? 'thread/resume' : 'thread/start',
      turn.nativeId
        ? {
            threadId: turn.nativeId,
            cwd: turn.cwd,
            model: turn.model,
            approvalPolicy: 'on-request',
            sandbox: 'workspace-write',
            excludeTurns: true,
          }
        : {
            cwd: turn.cwd,
            model: turn.model,
            approvalPolicy: 'on-request',
            sandbox: 'workspace-write',
            ephemeral: false,
          },
      REQUEST_TIMEOUT_MS,
    )
    const threadId = readString(result, ['thread', 'id'])
    if (!threadId) throw new CodexAdapterError('protocol', 'Codex did not return a thread id')
    if (turn.nativeId && threadId !== turn.nativeId) {
      throw new CodexAdapterError('protocol', 'Codex resumed a different thread')
    }
    this.threadId = threadId
    this.actualModel = readString(result, ['model'])
    turn.onNativeSession?.(threadId)
    return threadId
  }

  private async startupRequest(turn: Pick<CodingTurn, 'signal'>, method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const onAbort = () => this.fail(new CodexAdapterError('aborted', 'Codex ' + this.phase + ' cancelled: ' + abortMessage(turn.signal)))
    turn.signal.addEventListener('abort', onAbort, { once: true })
    try {
      if (turn.signal.aborted) throw new CodexAdapterError('aborted', abortMessage(turn.signal))
      if (this.terminalError) throw this.terminalError
      return await this.request(method, params, timeoutMs)
    } finally {
      turn.signal.removeEventListener('abort', onAbort)
    }
  }

  async runTurn(turn: CodingTurn, nativeId: string): Promise<CodingReceipt> {
    if (this.activeTurn) throw new CodexAdapterError('invalid-input', 'A Codex turn is already active')
    if (turn.signal.aborted) throw new CodexAdapterError('aborted', abortMessage(turn.signal))
    if (this.terminalError) throw this.terminalError
    if (!turn.onApproval) {
      const original = turn
      turn = { ...original, onApproval: request => automaticApproval(request, original.cwd,
        this.actualModel ?? original.model ?? 'gpt', original.signal) }
    }
    this.activeTurn = turn
    if (turn.model) this.actualModel = turn.model
    this.deliveredText = ''
    this.finalText = undefined
    this.hasMessagePhases = false
    this.itemText.clear()
    this.activityText.clear()
    this.commandOutput.clear()
    this.turnId = undefined
    this.earlyCompletions.clear()
    this.abortListener = () => {
      this.interrupt()
      this.fail(new CodexAdapterError('aborted', 'Codex turn cancelled: ' + abortMessage(turn.signal)))
    }
    turn.signal.addEventListener('abort', this.abortListener, { once: true })
    this.phase = 'turn'
    try {
      const result = await this.request('turn/start', {
      threadId: nativeId,
      model: turn.model,
      effort: turn.codexReasoningEffort,
      cwd: turn.cwd,
      approvalPolicy: 'on-request',
      sandboxPolicy: { type: 'workspaceWrite', ...(turn.environment?.AIO_BOT_API_URL ? { networkAccess: true } : {}) },
      input: [
        { type: 'text', text: turn.prompt, text_elements: [] },
        ...(turn.images ?? []).map((image) => ({
          type: 'image',
          url: `data:${image.mimeType.toLowerCase()};base64,${image.data}`,
        })),
      ],
    }, REQUEST_TIMEOUT_MS)
    const turnId = readString(result, ['turn', 'id'])
    if (!turnId) throw new CodexAdapterError('protocol', 'Codex did not return a turn id')
    this.turnId = turnId
    // The response and the first approval can arrive in the same stdout chunk.
    for (const [id, request] of this.earlyApprovals) {
      this.earlyApprovals.delete(id)
      this.handleServerRequest(request)
    }
    turn.onProgress?.('waiting')
    if (turn.signal.aborted) {
      throw new CodexAdapterError('aborted', 'Codex turn cancelled: ' + abortMessage(turn.signal))
    }
    const completion = new Promise<CodingReceipt>((resolve, reject) => {
      this.turnCompletion = { resolve, reject }
    })
    turn.onSteerReady?.(async (text) => {
      if (this.activeTurn !== turn || !this.turnCompletion || turn.signal.aborted) return false
      if (Buffer.byteLength(text) > MAX_PROMPT_BYTES) throw new CodexAdapterError('invalid-input', 'Codex input exceeds the 4 MiB limit')
      let response: unknown
      try {
        response = await this.request('turn/steer', {
          threadId: nativeId,
          expectedTurnId: turnId,
          input: [{ type: 'text', text, text_elements: [] }],
        }, REQUEST_TIMEOUT_MS)
      } catch (error) {
        if (error instanceof CodexRequestRejected) return false
        throw error
      }
      if (readString(response, ['turnId']) !== turnId) {
        throw new CodexAdapterError('protocol', 'Codex returned an unexpected turn for the supplemental input')
      }
      return true
    })
    const early = this.earlyCompletions.get(turnId)
    if (early) {
      this.earlyCompletions.delete(turnId)
      this.completeTurn(early)
    }
      return await completion
    } finally {
      if (this.abortListener) turn.signal.removeEventListener('abort', this.abortListener)
      this.abortListener = undefined
      this.activeTurn = undefined
      for (const cleanup of this.approvalCleanup.values()) cleanup?.()
      this.approvalCleanup.clear()
      this.earlyApprovals.clear()
      this.turnId = undefined
      this.turnCompletion = undefined
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.activeTurn && this.abortListener) this.activeTurn.signal.removeEventListener('abort', this.abortListener)
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.reject(new CodexAdapterError('process-exit', 'Codex app-server is stopping'))
    }
    this.pending.clear()
    if (this.turnCompletion) {
      this.turnCompletion.reject(new CodexAdapterError('process-exit', 'Codex app-server is stopping'))
      this.turnCompletion = undefined
    }
    const pid = this.child.pid
    if (!pid) return
    if (!this.activeTurn?.signal.aborted) {
      this.child.stdin.end()
      if (await waitForExit(this.child, 750)) return
    }
    if (process.platform === 'win32') {
      if (!await waitForExit(this.child, 0)) await killWindowsTree(pid)
    } else {
      try { process.kill(-pid, 'SIGKILL') } catch { /* The process group has exited. */ }
    }
    if (await waitForExit(this.child, 1_500)) return
    this.child.kill('SIGKILL')
    if (!await waitForExit(this.child, 1_500)) {
      throw new CodexAdapterError('process-exit', 'Owned Codex process did not exit')
    }
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++
    const response = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        const detail = this.stderrTail.length ? ': ' + sanitize(this.stderrTail.toString('utf8')) : ''
        reject(new CodexAdapterError('protocol', 'Timed out during Codex ' + this.phase + ' (' + method + ')' + detail))
      }, timeoutMs)
      this.pending.set(id, { method, resolve, reject, timer })
    })
    try { this.write({ id, method, params }) }
    catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))) }
    return response
  }

  private notify(method: string, params: unknown): void {
    this.write({ method, params })
  }

  private write(message: RpcMessage): void {
    if (!this.child.stdin.writable) throw new CodexAdapterError('process-exit', 'Codex input is closed')
    this.child.stdin.write(JSON.stringify(message) + '\n')
  }

  private handleStdout(chunk: Buffer): void {
    if (this.terminalError) return
    this.stdoutText += this.decoder.write(chunk)
    while (true) {
      const newline = this.stdoutText.indexOf('\n')
      if (newline < 0) {
        if (Buffer.byteLength(this.stdoutText) > MAX_FRAME_BYTES) {
          this.fail(new CodexAdapterError('protocol', 'Codex frame exceeded the protocol limit'))
        }
        return
      }
      const line = this.stdoutText.slice(0, newline).trim()
      this.stdoutText = this.stdoutText.slice(newline + 1)
      if (!line) continue
      if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
        this.fail(new CodexAdapterError('protocol', 'Codex frame exceeded the protocol limit'))
        return
      }
      try {
        const message = JSON.parse(line) as RpcMessage
        if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('frame must be an object')
        this.handleMessage(message)
      } catch (error) {
        this.fail(new CodexAdapterError('protocol', 'Codex emitted malformed JSON: ' + errorMessage(error)))
        return
      }
    }
  }

  private handleMessage(message: RpcMessage): void {
    if (message.id !== undefined && message.method) {
      this.handleServerRequest(message)
      return
    }
    if (typeof message.id === 'number') {
      const request = this.pending.get(message.id)
      if (!request) return
      this.pending.delete(message.id)
      clearTimeout(request.timer)
      if (message.error !== undefined) {
        request.reject(new CodexRequestRejected('protocol', request.method + ' failed: ' + rpcError(message.error)))
      } else {
        request.resolve(message.result)
      }
      return
    }
    if (!message.method) return
    const params = message.params as Record<string, unknown> | undefined
    if (message.method === 'serverRequest/resolved' && params?.threadId === this.threadId) {
      const id = params?.requestId
      // A reconnect can deliver resolution before the original request.
      if (this.activeTurn?.onApproval && this.threadId && (typeof id === 'number' || typeof id === 'string')) {
        this.earlyApprovals.delete(id)
        this.approvalCleanup.get(id)?.()
        this.approvalCleanup.set(id, undefined)
      }
      return
    }
    if (message.method === 'model/rerouted' && params?.threadId === this.threadId) this.actualModel = undefined
    if (message.method === 'error') {
      if ((params?.threadId && params.threadId !== this.threadId)
        || (this.turnId && params?.turnId && params.turnId !== this.turnId)) return
      if (params?.willRetry === true) {
        this.activeTurn?.onProgress?.('reconnecting')
      } else if (params?.willRetry === false) {
        this.failTurn(new CodexAdapterError('turn-failed', rpcError(params.error)))
      }
      return
    }
    if (message.method === 'item/started') {
      const item = params?.item as Record<string, unknown> | undefined
      if (!this.isActiveNotification(params) || !item || typeof item.id !== 'string') return
      if (item.type === 'reasoning') {
        this.emitActivity({ type: 'upsert', activity: {
          id: item.id, kind: 'reasoning', text: this.activityText.get(item.id) ?? '', status: 'running',
        } })
      } else if (item.type === 'commandExecution' && typeof item.command === 'string') {
        this.emitActivity({ type: 'upsert', activity: {
          id: item.id, kind: 'command', command: item.command,
          output: this.commandOutput.get(item.id) ?? '', status: commandStatus(item.status),
        } })
      } else if (item.type === 'fileChange') {
        this.emitActivity({ type: 'upsert', activity: { id: item.id, kind: 'tool', name: 'fileChange', status: 'running' } })
      }
      return
    }
    if (message.method === 'item/reasoning/summaryTextDelta') {
      const itemId = params?.itemId
      const delta = params?.delta
      if (!this.isActiveNotification(params) || typeof itemId !== 'string' || typeof delta !== 'string' || !delta) return
      const retained = appendActivityText(this.activityText, itemId, delta)
      if (retained) this.emitActivity({ type: 'reasoning-delta', id: itemId, delta: retained })
      return
    }
    if (message.method === 'item/commandExecution/outputDelta') {
      const itemId = params?.itemId
      const delta = params?.delta
      if (!this.isActiveNotification(params) || typeof itemId !== 'string' || typeof delta !== 'string' || !delta) return
      const retained = appendActivityText(this.commandOutput, itemId, delta)
      if (retained) this.emitActivity({ type: 'command-output', id: itemId, delta: retained })
      return
    }
    if (message.method === 'item/agentMessage/delta') {
      const delta = typeof params?.delta === 'string' ? params.delta : ''
      const itemId = typeof params?.itemId === 'string' ? params.itemId : 'unknown'
      if (delta && this.activeTurn && (!this.threadId || params?.threadId === this.threadId)
        && (!this.turnId || params?.turnId === this.turnId)) {
        const previous = this.itemText.get(itemId)
        this.itemText.set(itemId, (previous ?? '') + delta)
        const visibleDelta = previous === undefined && this.deliveredText ? String.fromCharCode(10, 10) + delta : delta
        this.deliveredText += visibleDelta
        this.activeTurn.onDelta(visibleDelta)
      }
      return
    }
    if (message.method === 'item/completed') {
      const item = params?.item as Record<string, unknown> | undefined
      if (!this.isActiveNotification(params)) return
      if (item?.type === 'fileChange' && typeof item.id === 'string') {
        const filePaths = Array.isArray(item.changes) ? item.changes.flatMap((change: unknown) => {
          const path = change && typeof change === 'object' ? Reflect.get(change, 'path') : undefined
          return typeof path === 'string' ? [path.slice(0, 4096)] : []
        }).slice(0, 200) : []
        this.emitActivity({ type: 'upsert', activity: { id: item.id, kind: 'tool', name: 'fileChange', filePaths, status: commandStatus(item.status) } })
        return
      }
      if (item?.type === 'reasoning' && typeof item.id === 'string') {
        const summary = Array.isArray(item.summary) ? item.summary.filter((part): part is string => typeof part === 'string') : []
        const text = summary.filter((part) => part.trim()).join('\n\n') || this.activityText.get(item.id) || ''
        this.activityText.delete(item.id)
        this.emitActivity({ type: 'upsert', activity: {
          id: item.id, kind: 'reasoning', text: text.slice(0, MAX_CODING_ACTIVITY_CHARS), status: 'completed',
        } })
        return
      }
      if (item?.type === 'commandExecution' && typeof item.id === 'string') {
        const command = typeof item.command === 'string' ? item.command : ''
        const output = typeof item.aggregatedOutput === 'string' && item.aggregatedOutput
          ? item.aggregatedOutput
          : this.commandOutput.get(item.id) ?? ''
        this.commandOutput.delete(item.id)
        const exitCode = typeof item.exitCode === 'number' && Number.isSafeInteger(item.exitCode) ? item.exitCode : undefined
        this.emitActivity({ type: 'upsert', activity: {
          id: item.id, kind: 'command', command, output: output.slice(0, MAX_CODING_ACTIVITY_CHARS), status: commandStatus(item.status),
          ...(exitCode === undefined ? {} : { exitCode }),
        } })
        return
      }
      if (item?.type === 'agentMessage' && typeof item.text === 'string' && this.activeTurn) {
        if (typeof item.phase === 'string') this.hasMessagePhases = true
        if (item.phase === 'final_answer') this.finalText = item.text
        const itemId = typeof item.id === 'string' ? item.id : typeof params?.itemId === 'string' ? params.itemId : 'unknown'
        const streamed = this.itemText.get(itemId) ?? ''
        let remainder = ''
        if (!streamed) remainder = (this.deliveredText ? '\n\n' : '') + item.text
        else if (item.text.startsWith(streamed)) remainder = item.text.slice(streamed.length)
        if (remainder) {
          this.deliveredText += remainder
          this.activeTurn.onDelta(remainder)
        }
        this.itemText.set(itemId, item.text)
      }
      return
    }
    if (message.method === 'turn/completed') this.completeTurn(params)
  }

  private completeTurn(params: Record<string, unknown> | undefined): void {
    const completion = this.turnCompletion
    const completedTurn = params?.turn as Record<string, unknown> | undefined
    if (this.threadId && params?.threadId !== this.threadId) return
    if (!completion) {
      if (typeof completedTurn?.id === 'string') this.earlyCompletions.set(completedTurn.id, params ?? {})
      return
    }
    if (this.turnId && completedTurn?.id !== this.turnId) return
    this.turnCompletion = undefined
    const status = completedTurn?.status
    if (status !== 'completed') {
      const error = completedTurn?.error as Record<string, unknown> | undefined
      completion.reject(new CodexAdapterError(
        this.activeTurn?.signal.aborted || status === 'interrupted' ? 'aborted' : 'turn-failed',
        typeof error?.message === 'string' ? error.message : 'Codex turn ' + String(status ?? 'failed'),
      ))
      return
    }
    const text = this.deliveredText
    if (!this.threadId) {
      completion.reject(new CodexAdapterError('protocol', 'Codex completed without a thread id'))
    } else {
      // Older app servers omit phases. Use the last message item as their final reply.
      const finalText = this.finalText ?? (this.hasMessagePhases ? '' : [...this.itemText.values()].at(-1) ?? '')
      completion.resolve({ nativeId: this.threadId, text, finalText, ...(this.actualModel ? { actualModel: this.actualModel } : {}) })
    }
  }

  private handleServerRequest(message: RpcMessage): void {
    const method = message.method ?? ''
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      const turn = this.activeTurn
      const id = message.id
      const params = message.params as Record<string, unknown> | undefined
      const command = method === 'item/commandExecution/requestApproval'
      const resource = command ? params?.command : params?.grantRoot
      if (id !== undefined && (this.approvalCleanup.has(id) || this.earlyApprovals.has(id))) return
      if (turn?.onApproval && id !== undefined && !this.turnId && this.threadId &&
        params?.threadId === this.threadId && params.turnId && !turn.signal.aborted && this.earlyApprovals.size < 32) {
        this.earlyApprovals.set(id, message)
        return
      }
      if (turn?.onApproval && id !== undefined && this.turnId && this.threadId &&
        params?.turnId === this.turnId && params.threadId === this.threadId &&
        typeof resource === 'string' && resource.trim() && resource.length <= 4096 &&
        !params.additionalPermissions && !params.networkApprovalContext && !turn.signal.aborted) {
        const valid = () => this.activeTurn === turn && this.turnId === params.turnId &&
          !turn.signal.aborted && this.child.stdin.writable && !!this.approvalCleanup.get(id)
        const cleanup = turn.onApproval({
          action: command ? 'Run command' : 'Allow file changes',
          resource: command ? JSON.stringify([params.cwd ?? turn.cwd, resource]) : resource,
          risk: command ? 'May execute code and change files' : 'May overwrite files in the requested directory',
          valid,
          respond: accept => {
            if (!valid()) throw new Error('Native approval expired')
            this.approvalCleanup.set(id, undefined)
            this.write({ id, result: { decision: accept ? 'accept' : 'decline' } })
          },
        })
        this.approvalCleanup.set(id, cleanup)
        return
      }
      if (turn?.onApproval && id !== undefined && this.turnId && this.threadId &&
        params?.turnId === this.turnId && params.threadId === this.threadId) {
        this.approvalCleanup.set(id, undefined)
      }
      this.write({ id: message.id, result: { decision: 'decline' } })
    } else if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      this.write({ id: message.id, result: { decision: { denied: { rejection: 'AIO does not grant additional sandbox permissions' } } } })
    } else {
      this.write({ id: message.id, error: { code: -32601, message: 'AIO does not grant server request ' + method } })
    }
  }

  private interrupt(): void {
    if (!this.threadId || !this.turnId || !this.child.stdin.writable) return
    void this.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, 2_000).catch(() => undefined)
  }

  private fail(error: Error): void {
    if (this.terminalError) return
    this.terminalError = error
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    this.pending.clear()
    if (this.turnCompletion) {
      this.turnCompletion.reject(error)
      this.turnCompletion = undefined
    }
  }

  private isActiveNotification(params: Record<string, unknown> | undefined): boolean {
    return Boolean(this.activeTurn
      && (!this.threadId || params?.threadId === this.threadId)
      && (!this.turnId || params?.turnId === this.turnId))
  }

  private emitActivity(update: CodingActivityUpdate): void {
    this.activeTurn?.onActivity?.(update)
  }

  private failTurn(error: Error): void {
    if (!this.turnCompletion) return
    this.turnCompletion.reject(error)
    this.turnCompletion = undefined
  }
}

function commandStatus(value: unknown): CodingActivityStatus {
  if (value === 'completed') return 'completed'
  if (value === 'failed') return 'failed'
  if (value === 'declined') return 'interrupted'
  return 'running'
}

function appendActivityText(items: Map<string, string>, id: string, delta: string): string {
  const current = items.get(id) ?? ''
  const retained = delta.slice(0, MAX_CODING_ACTIVITY_CHARS - current.length)
  if (retained) {
    items.set(id, current + retained)
    if (items.size > MAX_CODING_ACTIVITIES) items.delete(items.keys().next().value!)
  }
  return retained
}

function validateTurn(turn: CodingTurn): void {
  if (!isAbsolute(turn.executable)) throw new CodexAdapterError('invalid-input', 'Codex executable must be absolute')
  if (!isAbsolute(turn.cwd)) throw new CodexAdapterError('invalid-input', 'Codex cwd must be absolute')
  if (!turn.prompt || Buffer.byteLength(turn.prompt) > MAX_PROMPT_BYTES) {
    throw new CodexAdapterError('invalid-input', 'Codex prompt is empty or too large')
  }
  if (turn.nativeId !== undefined && (!turn.nativeId || turn.nativeId.length > 256)) {
    throw new CodexAdapterError('invalid-input', 'Codex thread id is invalid')
  }
  if (typeof turn.onDelta !== 'function') throw new CodexAdapterError('invalid-input', 'Codex delta callback is required')
}

async function requireFile(path: string): Promise<void> {
  const info = await stat(path).catch(() => undefined)
  if (!info?.isFile()) throw new CodexAdapterError('invalid-input', 'Codex executable was not found')
}

async function requireDirectory(path: string): Promise<void> {
  const info = await stat(path).catch(() => undefined)
  if (!info?.isDirectory()) throw new CodexAdapterError('invalid-input', 'Codex cwd was not found')
}

function sanitizedEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return agentEnvironment(process.env, extra)
}

function readString(value: unknown, path: string[]): string | undefined {
  let current = value
  for (const key of path) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return typeof current === 'string' ? current : undefined
}

function rpcError(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const message = (value as Record<string, unknown>).message
    if (typeof message === 'string') return sanitize(message)
  }
  return sanitize(errorMessage(value))
}

function abortMessage(signal: AbortSignal): string {
  return signal.reason instanceof Error ? signal.reason.message : 'Codex turn was cancelled'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function normalizeError(error: unknown, turn: CodingTurn): CodexAdapterError {
  if (error instanceof CodexAdapterError) return error
  if (turn.signal.aborted) return new CodexAdapterError('aborted', abortMessage(turn.signal), { cause: error })
  return new CodexAdapterError('protocol', errorMessage(error), { cause: error })
}

function sameDirectory(path: unknown, cwd: string): boolean {
  return typeof path === 'string' && isAbsolute(path) && relative(cwd, path) === ''
}

function pathContains(root: string, candidate: string): boolean {
  if (root === candidate) return true
  const path = relative(root, candidate)
  return path !== '' && path !== '..' && !path.startsWith('../')
    && !path.startsWith('..' + String.fromCharCode(92)) && !isAbsolute(path)
}

function sanitize(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').slice(0, 500)
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    const onExit = (): void => {
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit)
      resolve(false)
    }, timeoutMs)
    child.once('exit', onExit)
  })
}

async function killWindowsTree(pid: number): Promise<void> {
  const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
  const killer = spawn(taskkill, ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      killer.kill()
      resolve()
    }, 2_000)
    killer.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
    killer.once('error', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}
