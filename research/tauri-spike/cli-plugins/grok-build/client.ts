import { agentEnvironment } from '../../platform/agent-safety'
import { fork, type ChildProcess, type ForkOptions } from 'node:child_process'
import { appendFileSync, mkdirSync, statSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import type { GrokBuildModel } from '../../../../src/types/api'
import type { CodingActivityUpdate } from '../../../../src/types/coding'
import type { CodingReceipt, CodingTurn } from '../../coding/types'
import { diagnosticLine, isGrokBuildLoginUrl, type GrokBuildStatus, type WorkerRequest } from './protocol'
import { grokBuildConcurrency } from './concurrency'

export type { GrokBuildStatus } from './protocol'

type WithoutRequestId<T> = T extends unknown ? Omit<T, 'id'> : never
type Request = WithoutRequestId<WorkerRequest>
class WorkerFailure extends Error {}
class WorkerLost extends Error {}

function captureStderr(child: ChildProcess, directory: string, capability?: string) {
  const file = join(directory, 'grok-build-worker.log')
  const limit = 1024 * 1024
  let pending = ''
  let warned = false
  function log(raw: string) {
    const line = diagnosticLine(raw, capability)
    if (!line || /^\s*at\s/.test(line)) return
    try {
      mkdirSync(directory, { recursive: true })
      const entry = new Date().toISOString() + ' ' + line + '\n'
      if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) + Buffer.byteLength(entry) > limit) truncateSync(file)
      appendFileSync(file, entry, { mode: 0o600 })
    } catch {
      if (!warned) console.warn('Could not write the Grok Build worker log.')
      warned = true
    }
  }
  // Buffer across pipe chunks so split tokens are sanitized as a unit.
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    const lines = chunk.split(/\r?\n/)
    for (const [index, part] of lines.entries()) {
      pending += part.slice(0, 8192 - pending.length)
      if (index < lines.length - 1) {
        log(pending)
        pending = ''
      }
    }
  })
  child.stderr?.once('end', () => log(pending))
  child.stderr?.once('error', () => log('Failed to read Grok Build worker stderr.'))
}

interface ScheduledRun {
  turn: CodingTurn
  nativeId?: string
  resolve(receipt: CodingReceipt): void
  reject(error: unknown): void
  abort(): void
}

interface Pending {
  child: ChildProcess
  resolve(value: unknown): void
  reject(error: Error): void
  onEvent?(event: string, value: unknown): void
}

const BOT_ENVIRONMENT_KEYS = ['AIO_BOT_API_URL', 'AIO_BOT_SESSION_ID', 'AIO_BOT_CAPABILITY', 'AIO_BOT_CLI', 'AIO_BOT_NODE'] as const
const EXCLUDED_ENVIRONMENT = new Set<string>(['CURSOR_API_KEY', 'CURSOR_BACKEND_URL', 'CURSOR_WEBSITE_URL', 'NODE_OPTIONS', 'NODE_PATH'])

export class GrokBuildProvider {
  private child?: ChildProcess
  private sequence = 0
  private readonly pending = new Map<number, Pending>()
  private readonly scopedWorkers = new Set<ChildProcess>()
  private closed = false
  private signingOut = false
  private readonly queue = new Set<ScheduledRun>()
  private readonly active = new Set<ScheduledRun>()
  private readonly concurrency = grokBuildConcurrency()
  private readonly stopping = new WeakMap<ChildProcess, Promise<void>>()

  constructor(private readonly profileDir: string) {}

  status(): Promise<GrokBuildStatus> {
    return this.request<GrokBuildStatus>({ method: 'status' }).catch((error) => ({
      status: 'failed' as const,
      error: error instanceof WorkerFailure ? error.message : 'The Grok Build worker is unavailable.',
    }))
  }

  listModels(): Promise<GrokBuildModel[]> {
    return this.request({ method: 'listModels' })
  }

  login(onUrl: (url: string) => void): Promise<GrokBuildStatus> {
    return this.request<GrokBuildStatus>({ method: 'login' }, (event, value) => {
      if (event === 'url' && typeof value === 'string' && isGrokBuildLoginUrl(value)) onUrl(value)
    })
  }

  cancelLogin(): Promise<GrokBuildStatus> {
    return this.request({ method: 'cancelLogin' })
  }

  async logout(): Promise<GrokBuildStatus> {
    this.signingOut = true
    this.rejectQueue()
    try {
      await Promise.all([...this.scopedWorkers].map((worker) => this.stopWorker(worker)))
      return await this.request<GrokBuildStatus>({ method: 'logout' })
    } finally {
      this.signingOut = false
    }
  }

  // All workbench, headless and named Bot turns share this provider.
  async run(turn: CodingTurn): Promise<CodingReceipt> {
    turn.signal.throwIfAborted()
    if (this.closed || this.signingOut) throw new WorkerFailure('Grok Build is stopping.')
    return new Promise((resolve, reject) => {
      const job: ScheduledRun = {
        turn, nativeId: turn.nativeId, resolve, reject,
        abort: () => {
          if (this.queue.delete(job)) reject(turn.signal.reason)
        },
      }
      this.queue.add(job)
      turn.signal.addEventListener('abort', job.abort, { once: true })
      this.drain()
    })
  }

  private rejectQueue() {
    for (const job of this.queue) {
      job.turn.signal.removeEventListener('abort', job.abort)
      job.reject(new WorkerFailure('Grok Build is stopping.'))
    }
    this.queue.clear()
  }

  private drain() {
    for (const job of this.queue) {
      if (this.active.size >= this.concurrency || this.closed || this.signingOut) break
      if (job.nativeId && [...this.active].some(active => active.nativeId === job.nativeId)) continue
      this.queue.delete(job)
      job.turn.signal.removeEventListener('abort', job.abort)
      this.active.add(job)
      void this.execute(job).finally(() => {
        this.active.delete(job)
        this.drain()
      }).then(job.resolve, job.reject)
    }
  }

  private async execute(job: ScheduledRun): Promise<CodingReceipt> {
    const { turn } = job
    const id = ++this.sequence
    const environment = Object.fromEntries(BOT_ENVIRONMENT_KEYS.flatMap((key) => {
      const value = turn.environment?.[key]
      return typeof value === 'string' && value ? [[key, value]] : []
    }))
    // A cancelled turn can be terminated without killing unrelated sessions.
    const worker = this.spawnWorker(environment)
    let runId: string | undefined
    try {
      turn.onProgress?.(turn.nativeId ? 'reconnecting' : 'connecting')
      const { cwd, prompt, model, nativeId, images } = turn
      return await this.request<CodingReceipt>({ method: 'run', turn: { cwd, prompt, model, nativeId, images } }, (event, value) => {
        if (event === 'native' && typeof value === 'string') {
          job.nativeId = value
          turn.onNativeSession?.(value)
        }
        if (turn.signal.aborted) return
        if (event === 'delta' && typeof value === 'string') turn.onDelta(value)
        if (event === 'activity') turn.onActivity?.(value as CodingActivityUpdate)
        if (event === 'progress') turn.onProgress?.('waiting')
        if (event === 'reconnecting') turn.onProgress?.('reconnecting')
        if (event === 'ready') {
          runId = typeof value === 'string' ? value : undefined
          turn.onProgress?.('waiting')
          turn.onSteerReady?.((text) => this.request<boolean>({ method: 'steer', runId: id, text }, undefined, undefined, worker, turn.signal))
        }
      }, id, worker, turn.signal)
    } catch (error) {
      if (!(error instanceof WorkerLost) || !job.nativeId || !runId || turn.signal.aborted || this.closed || this.signingOut) throw error
      // No prompt is sent to a replacement worker. Only the exact completed run can settle this turn.
      turn.onProgress?.('reconnecting')
      const receiptWorker = this.spawnWorker({})
      try {
        return await this.request<CodingReceipt>({
          method: 'receipt', nativeId: job.nativeId, runId, cwd: turn.cwd, model: turn.model,
        }, undefined, undefined, receiptWorker, turn.signal)
      } finally { await this.stopWorker(receiptWorker) }
    } finally {
      await this.stopWorker(worker)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.rejectQueue()
    const workers = [...this.scopedWorkers]
    if (this.child) workers.push(this.child)
    await Promise.all(workers.map((worker) => this.stopWorker(worker)))
  }

  private stopWorker(worker: ChildProcess): Promise<void> {
    const pending = this.stopping.get(worker)
    if (pending) return pending
    const done = this.shutdownWorker(worker)
    this.stopping.set(worker, done)
    return done
  }

  private async shutdownWorker(worker: ChildProcess): Promise<void> {
    if (!worker.connected) return
    try {
      await this.request({ method: 'close' }, undefined, undefined, worker).catch(() => undefined)
    } finally {
      if (worker.connected) worker.kill()
    }
  }

  private worker(): ChildProcess {
    if (this.closed) throw new Error('The Grok Build worker is closed.')
    if (this.child?.connected) return this.child
    return this.spawnWorker()
  }

  private spawnWorker(scopedEnvironment?: Record<string, string>): ChildProcess {
    if (this.closed) throw new Error('The Grok Build worker is closed.')
    const env = Object.fromEntries(Object.entries(agentEnvironment(process.env)).filter(([name]) => {
      const key = name.toUpperCase()
      return !EXCLUDED_ENVIRONMENT.has(key) && !key.startsWith('AIO_BOT_')
    }))
    Object.assign(env, scopedEnvironment)
    const options: ForkOptions & { windowsHide: boolean } = {
      execArgv: [], env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    }
    const child = fork(join(__dirname, 'grok-build-runtime', 'grok-build-worker.cjs'), [this.profileDir], options)
    captureStderr(child, this.profileDir, scopedEnvironment?.AIO_BOT_CAPABILITY)
    if (scopedEnvironment) this.scopedWorkers.add(child)
    else this.child = child
    const lost = () => {
      if (this.child === child) this.child = undefined
      this.scopedWorkers.delete(child)
      for (const [id, entry] of this.pending) {
        if (entry.child !== child) continue
        this.pending.delete(id)
        entry.reject(new WorkerLost('The Grok Build worker stopped.'))
      }
    }
    child.once('error', lost)
    child.once('disconnect', lost)
    child.once('exit', lost)
    child.on('message', (raw) => {
      if (!raw || typeof raw !== 'object') return
      const { id, event, value } = raw as { id: number; event: string; value: unknown }
      const entry = this.pending.get(id)
      if (entry?.child !== child) return
      if (event === 'result' || event === 'error') {
        this.pending.delete(id)
        if (event === 'result') entry.resolve(value)
        else entry.reject(new WorkerFailure(typeof value === 'string' ? value : 'Grok Build worker request failed.'))
      } else {
        try { entry.onEvent?.(event, value) } catch (error) {
          this.pending.delete(id)
          entry.reject(error instanceof Error ? error : new Error('Could not process a Grok Build activity.'))
          if (child.connected) child.send({ id: ++this.sequence, method: 'cancel', runId: id }, () => undefined)
        }
      }
    })
    return child
  }

  private async request<T>(request: Request, onEvent?: Pending['onEvent'], id = ++this.sequence, child = this.worker(), signal?: AbortSignal): Promise<T> {
    if (!child.connected) throw new Error('The Grok Build worker is unavailable.')
    signal?.throwIfAborted()
    const abort = () => {
      const entry = this.pending.get(id)
      if (!entry) return
      this.pending.delete(id)
      if (request.method === 'run') {
        void this.request({ method: 'cancel', runId: id }, undefined, undefined, child).catch(() => undefined)
      }
      entry.reject(signal?.reason ?? new Error('Grok Build run cancelled.'))
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await new Promise<T>((resolve, reject) => {
        this.pending.set(id, { child, resolve: (value) => resolve(value as T), reject, onEvent })
        signal?.addEventListener('abort', abort, { once: true })
        // Interactive login allows ten minutes. Other controls allow a minute
        // for DPAPI/network calls. Runs have no deadline beyond caller abort.
        if (request.method !== 'run') {
          const ms = request.method === 'close' ? 2_000 : request.method === 'login' ? 600_000 : 60_000
          timer = setTimeout(() => {
            reject(new WorkerFailure('Grok Build ' + request.method + ' timed out.'))
            if (request.method === 'login') void this.request({ method: 'cancelLogin' }, undefined, undefined, child).catch(() => undefined)
          }, ms)
        }
        child.send({ id, ...request }, (error) => {
          if (error) reject(new Error('Could not send a request to Grok Build.'))
        })
      })
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      this.pending.delete(id)
    }
  }
}
