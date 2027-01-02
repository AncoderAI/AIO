import { availableParallelism, cpus, freemem, totalmem } from 'node:os'
import { randomUUID } from 'node:crypto'
import { HEADLESS_ADAPTIVE_THRESHOLD, HEADLESS_DEFAULT_CONCURRENCY, HEADLESS_MAX_CONCURRENCY } from '../../../src/lib/headless-limits'

const MIB = 1024 * 1024
const DEFAULT_MAX_PENDING = 10_000
const RESOURCE_RECHECK_MS = 2_000

export type CapacityPressure = 'none' | 'cpu' | 'memory' | 'cpu-memory' | 'unknown'
export type CapacityReason = 'fixed' | 'baseline' | 'adaptive' | 'resource-limited' | 'ramping' | 'cpu-pressure' | 'memory-pressure' | 'cpu-memory-pressure'

export interface CapacityResourceSnapshot {
  parallelism: number
  cpuUtilization: number
  totalMemoryBytes: number
  freeMemoryBytes: number
}

export interface AdaptiveCapacityStats extends CapacityResourceSnapshot {
  automatic: boolean
  configuredLimit: number
  effectiveLimit: number
  activeCount: number
  pendingCount: number
  projectCount: number
  pressure: CapacityPressure
  reason: CapacityReason
}

export interface CapacityRequest {
  projectId: string
  ownerProjectId?: string
  signal?: AbortSignal
}

export interface CapacityLease {
  readonly requestId: string
  release(): void
  runYielded<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T>
}

export interface PendingCapacityRequest {
  requestId: string
  projectId: string
  ownerProjectId?: string
  queuedAt: number
}

export interface PendingCapacityPage {
  requests: PendingCapacityRequest[]
  next?: string
}

export interface AdaptiveCapacityOptions {
  getConfiguredLimit(): number
  getAutomatic(): boolean
  readMemory?: () => Pick<CapacityResourceSnapshot, 'freeMemoryBytes' | 'totalMemoryBytes'>
  readResources?: () => Pick<CapacityResourceSnapshot, 'parallelism' | 'cpuUtilization'> | undefined
  baseline?: number
  hardMax?: number
  maxPending?: number
}

export class AdaptiveCapacityError extends Error {
  readonly retryable = true
  constructor(message: string, readonly reason: 'queue-full' | 'closed') {
    super(message)
    this.name = 'AdaptiveCapacityError'
  }
}

export class CapacityLeaseYieldConflict extends Error {
  readonly code = 'CAPACITY_LEASE_ALREADY_YIELDED'

  constructor() {
    super('Capacity lease is already yielded')
    this.name = 'CapacityLeaseYieldConflict'
  }
}

type LeaseState =
  | { kind: 'active'; release(): void }
  | { kind: 'yielded'; resume: AbortController }
  | { kind: 'released' }

interface WaitingRequest extends PendingCapacityRequest {
  resolve(lease: CapacityLease): void
  reject(error: Error): void
  signal?: AbortSignal
  abort?(): void
}

function boundedInteger(value: number, fallback: number, minimum: number, maximum: number): number {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum ? value : fallback
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value))
}

function makeResourceReader() {
  let previous: { idle: number; total: number } | undefined
  let sampledAt = 0
  return () => {
    const samples = cpus()
    const idle = samples.reduce((sum, cpu) => sum + cpu.times.idle, 0)
    const total = samples.reduce((sum, cpu) => sum
      + cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq, 0)
    const idleDelta = previous ? idle - previous.idle : 0
    const totalDelta = previous ? total - previous.total : 0
    previous = { idle, total }
    const now = Date.now()
    const stale = now - sampledAt > RESOURCE_RECHECK_MS * 3
    sampledAt = now
    // A single counter snapshot cannot establish CPU headroom.
    if (totalDelta <= 0 || stale) return undefined
    return { parallelism: availableParallelism(), cpuUtilization: clamp(1 - idleDelta / totalDelta, 0, 1) }
  }
}

export class AdaptiveCapacityController {
  private readonly baseline: number
  private readonly fixedBaseline: number
  private readonly hardMax: number
  private readonly maxPending: number
  private readonly readResources: NonNullable<AdaptiveCapacityOptions['readResources']>
  private readonly queues = new Map<string, WaitingRequest[]>()
  private readonly waitingSignals = new WeakSet<AbortSignal>()
  private projectOrder: string[] = []
  private nextProject = 0
  private active = 0
  private pending = 0
  private closed = false
  private recheckTimer?: ReturnType<typeof setTimeout>
  private resources: CapacityResourceSnapshot = { parallelism: 1, cpuUtilization: 0, totalMemoryBytes: 0, freeMemoryBytes: 0 }
  private nextSampleAt = 0
  private pressure: CapacityPressure = 'none'
  private reason: CapacityReason = 'baseline'
  private effectiveLimit: number

  constructor(private readonly options: AdaptiveCapacityOptions) {
    this.hardMax = boundedInteger(options.hardMax ?? HEADLESS_MAX_CONCURRENCY, HEADLESS_MAX_CONCURRENCY, 1, HEADLESS_MAX_CONCURRENCY)
    this.baseline = boundedInteger(options.baseline ?? HEADLESS_ADAPTIVE_THRESHOLD, Math.min(HEADLESS_ADAPTIVE_THRESHOLD, this.hardMax), 1, this.hardMax)
    this.fixedBaseline = Math.min(HEADLESS_DEFAULT_CONCURRENCY, this.hardMax)
    this.maxPending = boundedInteger(options.maxPending ?? DEFAULT_MAX_PENDING, DEFAULT_MAX_PENDING, 0, HEADLESS_MAX_CONCURRENCY)
    this.readResources = options.readResources ?? makeResourceReader()
    this.effectiveLimit = this.baseLimit()
    this.reason = this.options.getAutomatic() ? 'baseline' : 'fixed'
  }

  stats(): AdaptiveCapacityStats {
    const automatic = this.options.getAutomatic()
    const configuredLimit = this.configuredLimit()
    return {
      ...this.resources,
      automatic,
      configuredLimit,
      effectiveLimit: this.effectiveLimit,
      activeCount: this.active,
      pendingCount: this.pending,
      projectCount: this.queues.size,
      pressure: this.pressure,
      reason: this.reason,
    }
  }

  private baseLimit(): number {
    return this.options.getAutomatic() ? this.baseline : Math.min(this.fixedBaseline, this.configuredLimit())
  }

  settingsChanged(): void {
    this.effectiveLimit = this.baseLimit()
    this.drain()
  }

  private configuredLimit(): number {
    return boundedInteger(this.options.getConfiguredLimit(), this.fixedBaseline, 1, this.hardMax)
  }

  acquire(request: CapacityRequest): Promise<CapacityLease> {
    if (this.closed) return Promise.reject(new AdaptiveCapacityError('Adaptive capacity controller is closed', 'closed'))
    if (request.signal?.aborted) return Promise.reject(new DOMException('Capacity request was cancelled', 'AbortError'))
    return new Promise<CapacityLease>((resolve, reject) => {
      const waiting: WaitingRequest = {
        requestId: randomUUID(),
        projectId: request.projectId,
        ...(request.ownerProjectId ? { ownerProjectId: request.ownerProjectId } : {}),
        queuedAt: Date.now(),
        resolve,
        reject,
        signal: request.signal,
      }
      if (request.signal) {
        waiting.abort = () => {
          if (!this.remove(waiting)) return
          reject(new DOMException('Capacity request was cancelled', 'AbortError'))
          this.drain()
        }
        this.waitingSignals.add(request.signal)
        request.signal.addEventListener('abort', waiting.abort, { once: true })
      }
      const queue = this.queues.get(request.projectId)
      if (!queue) {
        this.queues.set(request.projectId, [waiting])
        this.projectOrder.push(request.projectId)
      } else {
        queue.push(waiting)
      }
      this.pending += 1
      this.drain()
      if (this.pending > this.maxPending && this.remove(waiting)) {
        this.drain()
        reject(new AdaptiveCapacityError('Adaptive capacity queue is full', 'queue-full'))
        return
      }
    })
  }

  isWaiting(signal: AbortSignal): boolean {
    return this.waitingSignals.has(signal)
  }

  listPending(afterId?: string): PendingCapacityPage {
    const all = this.projectOrder.flatMap((projectId) => this.queues.get(projectId) ?? [])
      .sort((left, right) => left.queuedAt - right.queuedAt || left.requestId.localeCompare(right.requestId))
    const start = afterId ? Math.max(0, all.findIndex(({ requestId }) => requestId === afterId) + 1) : 0
    const page = all.slice(start, start + 128)
    return {
      requests: page.map(({ requestId, projectId, ownerProjectId, queuedAt }) => ({
        requestId, projectId, ...(ownerProjectId ? { ownerProjectId } : {}), queuedAt,
      })),
      ...(start + page.length < all.length && page.length ? { next: page.at(-1)!.requestId } : {}),
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.recheckTimer) clearTimeout(this.recheckTimer)
    this.recheckTimer = undefined
    const error = new AdaptiveCapacityError('Adaptive capacity controller is closed', 'closed')
    for (const queue of this.queues.values()) for (const waiting of queue.splice(0)) {
      if (waiting.signal) this.waitingSignals.delete(waiting.signal)
      waiting.signal?.removeEventListener('abort', waiting.abort!)
      waiting.reject(error)
    }
    this.queues.clear()
    this.projectOrder = []
    this.pending = 0
  }

  private drain(): void {
    if (this.closed) return
    const base = this.baseLimit()
    if (this.active + this.pending <= base) this.effectiveLimit = base
    if (this.pending && this.active < this.ceiling()) this.refreshCapacity(base)
    let available = this.effectiveLimit - this.active
    while (available > 0 && this.pending > 0) {
      const waiting = this.takeNext()
      if (!waiting) break
      this.pending -= 1
      this.active += 1
      available -= 1
      if (waiting.signal) this.waitingSignals.delete(waiting.signal)
      waiting.signal?.removeEventListener('abort', waiting.abort!)
      let state: LeaseState = {
        kind: 'active',
        release: () => {
          this.active -= 1
          this.drain()
        },
      }
      const release = (): void => {
        const current = state
        state = { kind: 'released' }
        if (current.kind === 'active') current.release()
        else if (current.kind === 'yielded') current.resume.abort()
      }
      const runYielded = async <T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
        if (state.kind === 'released') throw new AdaptiveCapacityError('Capacity lease is already released', 'closed')
        if (this.closed) {
          release()
          throw new AdaptiveCapacityError('Adaptive capacity controller is closed', 'closed')
        }
        if (state.kind === 'yielded') throw new CapacityLeaseYieldConflict()
        if (signal?.aborted) {
          release()
          throw new DOMException('Capacity request was cancelled', 'AbortError')
        }
        const slot = state
        const resume = new AbortController()
        const resumeSignal = signal ? AbortSignal.any([signal, resume.signal]) : resume.signal
        state = { kind: 'yielded', resume }
        slot.release()
        // Neither a result nor a callback error may resume the caller without a slot.
        let outcome: { value: T } | { error: unknown }
        try {
          outcome = { value: await task() }
        } catch (error) {
          outcome = { error }
        }
        let resumed: CapacityLease | undefined
        try {
          if (resumeSignal.aborted) throw new DOMException('Capacity request was cancelled', 'AbortError')
          resumed = await this.acquire({
            projectId: waiting.projectId,
            ...(waiting.ownerProjectId ? { ownerProjectId: waiting.ownerProjectId } : {}),
            signal: resumeSignal,
          })
          // The slot may have been granted just before cancellation or shutdown.
          if (resumeSignal.aborted) throw new DOMException('Capacity request was cancelled', 'AbortError')
          if (this.closed) throw new AdaptiveCapacityError('Adaptive capacity controller is closed', 'closed')
          state = { kind: 'active', release: resumed.release }
        } catch (error) {
          state = { kind: 'released' }
          resumed?.release()
          throw error
        }
        if ('error' in outcome) throw outcome.error
        return outcome.value
      }
      waiting.resolve({
        requestId: waiting.requestId,
        release,
        runYielded,
      })
    }
    if (!this.pending) {
      clearTimeout(this.recheckTimer)
      this.recheckTimer = undefined
      this.pressure = 'none'
      if (this.effectiveLimit === base) this.reason = this.options.getAutomatic() ? 'baseline' : 'fixed'
    } else if (this.effectiveLimit < this.ceiling() || this.pressure === 'memory') {
      this.scheduleRecheck()
    }
  }

  private ceiling(): number {
    return this.options.getAutomatic() ? this.hardMax : this.configuredLimit()
  }

  private refreshCapacity(base: number): void {
    // The cheap memory guard is independent of the per-core CPU counters.
    let memory
    try {
      memory = this.options.readMemory?.() ?? { freeMemoryBytes: freemem(), totalMemoryBytes: totalmem() }
    } catch {
      memory = undefined
    }
    if (!memory || !Number.isFinite(memory.freeMemoryBytes) || memory.freeMemoryBytes < 0 ||
      !Number.isFinite(memory.totalMemoryBytes) || memory.totalMemoryBytes <= 0) {
      this.pressure = 'unknown'
      this.reason = 'resource-limited'
      this.effectiveLimit = 0
      return
    }
    const { freeMemoryBytes: free, totalMemoryBytes: total } = memory
    Object.assign(this.resources, { freeMemoryBytes: free, totalMemoryBytes: total })
    const floor = Math.max(512 * MIB, total * 0.05)
    if (free <= (this.pressure === 'memory' ? Math.max(1024 * MIB, total * 0.08) : floor)) {
      this.pressure = 'memory'
      this.reason = 'memory-pressure'
      this.effectiveLimit = 0
      return
    }

    const memoryLimit = Math.max(1, Math.floor((free - floor) / (128 * MIB)))
    this.effectiveLimit = Math.min(memoryLimit, Math.max(base, this.effectiveLimit))
    const ceiling = this.ceiling()
    if (this.effectiveLimit < base || this.active + this.pending <= this.effectiveLimit || ceiling <= this.effectiveLimit) {
      this.pressure = 'none'
      this.reason = this.effectiveLimit < base ? 'resource-limited'
        : this.effectiveLimit > base ? 'adaptive' : this.options.getAutomatic() ? 'baseline' : 'fixed'
      return
    }

    // Only expansion waits on CPU. A release always makes the base slot usable.
    const now = Date.now()
    if (now < this.nextSampleAt) return
    this.nextSampleAt = now + RESOURCE_RECHECK_MS
    let reading
    try { reading = this.readResources() } catch { reading = undefined }
    if (!reading || !Number.isFinite(reading.cpuUtilization) || reading.cpuUtilization < 0 ||
      reading.cpuUtilization > 1 || !Number.isFinite(reading.parallelism) || reading.parallelism < 1) {
      this.pressure = 'unknown'
      this.reason = 'resource-limited'
      this.effectiveLimit = base
      return
    }
    const { parallelism, cpuUtilization } = reading
    Object.assign(this.resources, { parallelism, cpuUtilization })
    const busy = cpuUtilization >= (this.pressure === 'cpu' ? 0.9 : 0.98)
    this.pressure = busy ? 'cpu' : 'none'
    const headroom = clamp((0.9 - cpuUtilization) / 0.65, 0, 1)
    const cpuExtra = Math.floor(parallelism * 16 * headroom)
    const memoryExtra = Math.floor(Math.max(0, free - Math.max(1024 * MIB, total * 0.1)) / (256 * MIB))
    const desired = Math.min(ceiling, memoryLimit, base + Math.min(cpuExtra, memoryExtra))
    this.effectiveLimit = Math.min(desired, this.effectiveLimit + Math.ceil(parallelism / 2))
    this.reason = busy ? 'cpu-pressure' : desired === base ? 'resource-limited'
      : this.effectiveLimit < desired ? 'ramping' : 'adaptive'
  }

  private scheduleRecheck(): void {
    if (this.recheckTimer || this.closed) return
    this.recheckTimer = setTimeout(() => {
      this.recheckTimer = undefined
      this.drain()
    }, RESOURCE_RECHECK_MS)
    this.recheckTimer.unref?.()
  }

  private takeNext(): WaitingRequest | undefined {
    for (let checked = 0; checked < this.projectOrder.length; checked++) {
      if (this.nextProject >= this.projectOrder.length) this.nextProject = 0
      const projectId = this.projectOrder[this.nextProject]
      this.nextProject += 1
      const queue = this.queues.get(projectId)
      const waiting = queue?.shift()
      if (!waiting) continue
      if (!queue!.length) {
        this.queues.delete(projectId)
        const index = this.projectOrder.indexOf(projectId)
        if (index >= 0) {
          this.projectOrder.splice(index, 1)
          if (index < this.nextProject) this.nextProject -= 1
        }
      }
      return waiting
    }
    return undefined
  }

  private remove(waiting: WaitingRequest): boolean {
    const queue = this.queues.get(waiting.projectId)
    const index = queue?.indexOf(waiting) ?? -1
    if (!queue || index < 0) return false
    queue.splice(index, 1)
    if (waiting.signal) this.waitingSignals.delete(waiting.signal)
    waiting.signal?.removeEventListener('abort', waiting.abort!)
    this.pending -= 1
    if (!queue.length) {
      this.queues.delete(waiting.projectId)
      const projectIndex = this.projectOrder.indexOf(waiting.projectId)
      if (projectIndex >= 0) {
        this.projectOrder.splice(projectIndex, 1)
        if (projectIndex < this.nextProject) this.nextProject -= 1
      }
    }
    return true
  }
}
