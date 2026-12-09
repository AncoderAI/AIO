import { fork, type ChildProcess, type ForkOptions } from 'node:child_process'
import { join } from 'node:path'
import type { GrokBuildModel } from '../../../../src/types/api'
import type { CodingActivityUpdate } from '../../../../src/types/coding'
import type { CodingReceipt, CodingTurn } from '../../coding/types'
import { isGrokBuildLoginUrl, type GrokBuildStatus, type WorkerRequest } from './protocol'

export type { GrokBuildStatus } from './protocol'

type WithoutRequestId<T> = T extends unknown ? Omit<T, 'id'> : never
type Request = WithoutRequestId<WorkerRequest>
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

  constructor(private readonly profileDir: string) {}

  status(): Promise<GrokBuildStatus> {
    return this.request<GrokBuildStatus>({ method: 'status' }).catch(() => ({ status: 'failed', error: 'The Grok Build worker is unavailable.' }))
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
    await Promise.all([...this.scopedWorkers].map((worker) => this.stopWorker(worker)))
    return this.request({ method: 'logout' })
  }

  async run(turn: CodingTurn): Promise<CodingReceipt> {
    turn.signal.throwIfAborted()
    const id = ++this.sequence
    const environment = Object.fromEntries(BOT_ENVIRONMENT_KEYS.flatMap((key) => {
      const value = turn.environment?.[key]
      return typeof value === 'string' && value ? [[key, value]] : []
    }))
    const scoped = Object.keys(environment).length > 0
    const worker = scoped ? this.spawnWorker(environment) : this.worker()
    const cancel = () => { void this.request({ method: 'cancel', runId: id }, undefined, undefined, worker).catch(() => undefined) }
    turn.signal.addEventListener('abort', cancel, { once: true })
    try {
      turn.onProgress?.(turn.nativeId ? 'reconnecting' : 'connecting')
      const { cwd, prompt, model, nativeId, images } = turn
      return await this.request<CodingReceipt>({ method: 'run', turn: { cwd, prompt, model, nativeId, images } }, (event, value) => {
        if (event === 'native' && typeof value === 'string') turn.onNativeSession?.(value)
        if (turn.signal.aborted) return
        if (event === 'delta' && typeof value === 'string') turn.onDelta(value)
        if (event === 'activity') turn.onActivity?.(value as CodingActivityUpdate)
        if (event === 'ready') {
          turn.onProgress?.('waiting')
          turn.onSteerReady?.((text) => this.request<boolean>({ method: 'steer', runId: id, text }, undefined, undefined, worker))
        }
      }, id, worker)
    } finally {
      turn.signal.removeEventListener('abort', cancel)
      if (scoped) await this.stopWorker(worker)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    const workers = [...this.scopedWorkers]
    if (this.child) workers.push(this.child)
    await Promise.all(workers.map((worker) => this.stopWorker(worker)))
  }

  private async stopWorker(worker: ChildProcess): Promise<void> {
    if (!worker.connected) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.request({ method: 'close' }, undefined, undefined, worker).catch(() => undefined),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 2_000) }),
      ])
    } finally {
      clearTimeout(timer)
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
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => {
      const key = name.toUpperCase()
      return !EXCLUDED_ENVIRONMENT.has(key) && !key.startsWith('AIO_BOT_')
    }))
    Object.assign(env, scopedEnvironment)
    const options: ForkOptions & { windowsHide: boolean } = {
      execArgv: [], env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    }
    const child = fork(join(__dirname, 'grok-build-runtime', 'grok-build-worker.cjs'), [this.profileDir], options)
    if (scopedEnvironment) this.scopedWorkers.add(child)
    else this.child = child
    const lost = () => {
      if (this.child === child) this.child = undefined
      this.scopedWorkers.delete(child)
      for (const [id, entry] of this.pending) {
        if (entry.child !== child) continue
        this.pending.delete(id)
        entry.reject(new Error('The Grok Build worker stopped.'))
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
        else entry.reject(new Error(typeof value === 'string' ? value : 'Grok Build worker request failed.'))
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

  private async request<T>(request: Request, onEvent?: Pending['onEvent'], id = ++this.sequence, child = this.worker()): Promise<T> {
    if (!child.connected) throw new Error('The Grok Build worker is unavailable.')
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { child, resolve: (value) => resolve(value as T), reject, onEvent })
      child.send({ id, ...request }, (error) => {
        if (error) {
          this.pending.delete(id)
          reject(new Error('Could not send a request to Grok Build.'))
        }
      })
    })
  }
}
