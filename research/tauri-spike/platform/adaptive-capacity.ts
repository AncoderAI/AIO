import { availableParallelism, cpus, freemem, loadavg, totalmem } from 'node:os'
import { randomUUID } from 'node:crypto'
import { HEADLESS_ADAPTIVE_THRESHOLD, HEADLESS_DEFAULT_CONCURRENCY, HEADLESS_MAX_CONCURRENCY } from '../../../src/lib/headless-limits'

const MIB = 1024 * 1024
const DEFAULT_MAX_PENDING = 10_000
const RESOURCE_RECHECK_MS = 250
const RESOURCE_SAMPLE_MS = 500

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
  readResources?: () => CapacityResourceSnapshot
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

function makeResourceReader(): () => CapacityResourceSnapshot {
  let previous: { idle: number; total: number } | undefined
  let lastCpuUtilization = clamp(loadavg()[0] / Math.max(1, availableParallelism()), 0, 1) || 0.5
  return () => {
    const samples = cpus()
    const idle = samples.reduce((sum, cpu) => sum + cpu.times.idle, 0)
    const total = samples.reduce((sum, cpu) => sum
      + cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq, 0)
    const idleDelta = previous ? idle - previous.idle : 0
    const totalDelta = previous ? total - previous.total : 0
    previous = { idle, total }
    if (totalDelta > 0) lastCpuUtilization = clamp(1 - idleDelta / totalDelta, 0, 1)
    return {
      parallelism: Math.max(1, availableParallelism()),
      cpuUtilization: lastCpuUtilization,
      totalMemoryBytes: totalmem(),
      freeMemoryBytes: freemem(),
    }
  }
}

export class AdaptiveCapacityController {
  private readonly baseline: number
  private readonly fixedBaseline: number
  private readonly hardMax: number
  private readonly maxPending: number
  private readonly readResources: () => CapacityResourceSnapshot
  private readonly queues = new Map<string, WaitingRequest[]>()
  private projectOrder: string[] = []
  private nextProject = 0
  private active = 0
  private pending = 0
  private closed = false
  private recheckTimer?: ReturnType<typeof setTimeout>
  private resources: CapacityResourceSnapshot = { parallelism: 1, cpuUtilization: 0, totalMemoryBytes: 0, freeMemoryBytes: 0 }
  private resourceReadingValid = false
  private resourcesReadAt: number
  private pressure: CapacityPressure = 'none'
  private reason: CapacityReason = 'baseline'
  private effectiveLimit: number
  private lastAutomatic: boolean
  private lastConfiguredLimit: number
  private lastExcessDemand = false

  constructor(private readonly options: AdaptiveCapacityOptions) {
    this.hardMax = boundedInteger(options.hardMax ?? HEADLESS_MAX_CONCURRENCY, HEADLESS_MAX_CONCURRENCY, 1, HEADLESS_MAX_CONCURRENCY)
    this.baseline = boundedInteger(options.baseline ?? HEADLESS_ADAPTIVE_THRESHOLD, Math.min(HEADLESS_ADAPTIVE_THRESHOLD, this.hardMax), 1, this.hardMax)
    this.fixedBaseline = Math.min(HEADLESS_DEFAULT_CONCURRENCY, this.hardMax)
    this.maxPending = boundedInteger(options.maxPending ?? DEFAULT_MAX_PENDING, DEFAULT_MAX_PENDING, 0, HEADLESS_MAX_CONCURRENCY)
    this.readResources = options.readResources ?? makeResourceReader()
    this.resourcesReadAt = Date.now()
    this.lastAutomatic = options.getAutomatic()
    this.lastConfiguredLimit = this.configuredLimit()
    this.effectiveLimit = this.lastAutomatic ? 0 : Math.min(this.fixedBaseline, this.lastConfiguredLimit)
    this.refreshCapacity(this.resourcesReadAt, true)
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

  settingsChanged(): void {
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
        reject(new AdaptiveCapacityError('Adaptive capacity queue is full', 'queue-full'))
        return
      }
    })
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
      waiting.signal?.removeEventListener('abort', waiting.abort!)
      waiting.reject(error)
    }
    this.queues.clear()
    this.projectOrder = []
    this.pending = 0
  }

  private drain(): void {
    if (this.closed) return
    this.refreshCapacity()
    let available = this.pressure === 'none' ? this.effectiveLimit - this.active : 0
    while (available > 0 && this.pending > 0) {
      const waiting = this.takeNext()
      if (!waiting) break
      this.pending -= 1
      this.active += 1
      available -= 1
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
    if (this.pending > 0) this.scheduleRecheck()
  }

  private refreshCapacity(now = Date.now(), force = false): void {
    const automatic = this.options.getAutomatic()
    const configuredLimit = this.configuredLimit()
    const baseline = automatic ? this.baseline : this.fixedBaseline
    const excessDemand = this.active + this.pending > baseline
    const settingsChanged = automatic !== this.lastAutomatic || configuredLimit !== this.lastConfiguredLimit
    const sampled = now - this.resourcesReadAt >= RESOURCE_SAMPLE_MS
    if (sampled || force) {
      try {
        const reading = this.readResources()
        this.resourceReadingValid = Number.isFinite(reading.cpuUtilization)
          && reading.cpuUtilization >= 0 && reading.cpuUtilization <= 1
          && Number.isFinite(reading.parallelism) && reading.parallelism >= 1
          && Number.isFinite(reading.totalMemoryBytes) && reading.totalMemoryBytes > 0
          && Number.isFinite(reading.freeMemoryBytes) && reading.freeMemoryBytes >= 0
        if (this.resourceReadingValid) this.resources = reading
      } catch {
        this.resourceReadingValid = false
      }
      this.resourcesReadAt = now
    }
    if (!force && !sampled && !settingsChanged && excessDemand === this.lastExcessDemand) return
    this.lastAutomatic = automatic
    this.lastConfiguredLimit = configuredLimit
    this.lastExcessDemand = excessDemand
    if (!this.resourceReadingValid) {
      this.pressure = 'unknown'
      this.effectiveLimit = 0
      this.reason = 'resource-limited'
      return
    }
    const cpuWasPressured = this.pressure === 'cpu' || this.pressure === 'cpu-memory'
    const memoryWasPressured = this.pressure === 'memory' || this.pressure === 'cpu-memory'
    const cpu = cpuWasPressured ? this.resources.cpuUtilization >= 0.9 : this.resources.cpuUtilization >= 0.98
    const memoryEnter = Math.max(512 * MIB, this.resources.totalMemoryBytes * 0.05)
    const memoryExit = Math.max(1024 * MIB, this.resources.totalMemoryBytes * 0.08)
    const memory = this.resources.freeMemoryBytes <= (memoryWasPressured ? memoryExit : memoryEnter)
    this.pressure = cpu && memory ? 'cpu-memory' : cpu ? 'cpu' : memory ? 'memory' : 'none'
    if (this.pressure !== 'none') {
      this.effectiveLimit = this.active
      this.reason = this.pressure === 'cpu-memory' ? 'cpu-memory-pressure'
        : this.pressure === 'cpu' ? 'cpu-pressure' : 'memory-pressure'
      return
    }
    if (!automatic && configuredLimit <= baseline) {
      this.effectiveLimit = configuredLimit
      this.reason = 'fixed'
      return
    }
    const cpuHeadroom = clamp((0.9 - this.resources.cpuUtilization) / 0.65, 0, 1)
    const memoryFloor = Math.max(512 * MIB, this.resources.totalMemoryBytes * 0.05)
    const cpuBaselineSlots = Math.floor(this.resources.parallelism * 8 * cpuHeadroom)
    const memoryBaselineSlots = Math.floor(Math.max(0, this.resources.freeMemoryBytes - memoryFloor) / (128 * MIB))
    const baselineTarget = Math.min(baseline, Math.max(1, Math.min(cpuBaselineSlots, memoryBaselineSlots)))
    const cpuExtra = Math.floor(this.resources.parallelism * 16 * cpuHeadroom)
    const memoryReserve = Math.max(1024 * MIB, this.resources.totalMemoryBytes * 0.1)
    const memoryExtra = Math.max(0, Math.floor((this.resources.freeMemoryBytes - memoryReserve) / (256 * MIB)))
    const ceiling = automatic ? this.hardMax : configuredLimit
    const desired = baselineTarget < baseline || !excessDemand
      ? baselineTarget
      : Math.min(ceiling, baseline + Math.min(cpuExtra, memoryExtra))
    if (desired <= this.effectiveLimit) {
      this.effectiveLimit = desired
      this.reason = desired < baseline ? 'resource-limited' : desired > baseline ? 'adaptive' : 'baseline'
      return
    }
    const expansionStep = Math.max(1, Math.ceil(this.resources.parallelism / 2))
    this.effectiveLimit = Math.min(desired, this.effectiveLimit + expansionStep)
    this.reason = this.effectiveLimit < desired ? 'ramping'
      : desired < baseline ? 'resource-limited'
        : desired > baseline ? 'adaptive' : 'baseline'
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
