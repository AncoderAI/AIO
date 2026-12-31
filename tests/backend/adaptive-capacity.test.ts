import { describe, expect, it, vi } from 'vitest'
import {
  AdaptiveCapacityController,
  AdaptiveCapacityError,
  type CapacityResourceSnapshot,
} from '../../research/tauri-spike/platform/adaptive-capacity'

const healthy = (overrides: Partial<CapacityResourceSnapshot> = {}): CapacityResourceSnapshot => ({
  parallelism: 16,
  cpuUtilization: 0.25,
  totalMemoryBytes: 64 * 1024 ** 3,
  freeMemoryBytes: 32 * 1024 ** 3,
  ...overrides,
})

describe('AdaptiveCapacityController', () => {
  it('holds the baseline without excess demand and pauses when resource sampling fails', async () => {
    vi.useFakeTimers()
    const sample = vi.fn(() => healthy({ parallelism: 256, cpuUtilization: 0 }))
    const controller = new AdaptiveCapacityController({
      getConfiguredLimit: () => 100,
      getAutomatic: () => true,
      readResources: sample,
    })
    try {
      expect(controller.stats().effectiveLimit).toBe(32)
      sample.mockImplementation(() => { throw new Error('resource sample unavailable') })
      vi.advanceTimersByTime(500)
      const waiting = controller.acquire({ projectId: 'waiting' }).catch((error: unknown) => error)
      expect(controller.stats()).toMatchObject({ pressure: 'unknown', effectiveLimit: 0, pendingCount: 1 })
      controller.close()
      expect(await waiting).toBeInstanceOf(AdaptiveCapacityError)
    } finally {
      controller.close()
      vi.useRealTimers()
    }
  })

  it('checks shared resource headroom on the 33rd request and returns to 32 when demand drops', async () => {
    const controller = new AdaptiveCapacityController({
      getConfiguredLimit: () => 100,
      getAutomatic: () => true,
      readResources: () => healthy({ parallelism: 64 }),
    })
    try {
      const active = await Promise.all(Array.from({ length: 32 }, (_, index) => controller.acquire({ projectId: `project-${index % 2}` })))
      expect(controller.stats()).toMatchObject({ activeCount: 32, pendingCount: 0, effectiveLimit: 32 })
      const extra = await controller.acquire({ projectId: 'another-project' })
      expect(controller.stats()).toMatchObject({ activeCount: 33, pendingCount: 0 })
      expect(controller.stats().effectiveLimit).toBeGreaterThan(32)
      extra.release()
      expect(controller.stats().effectiveLimit).toBe(32)
      for (const lease of active) lease.release()
    } finally {
      controller.close()
    }
  })

  it('refreshes the effective limit after a setting changes with no jobs queued', () => {
    let configuredLimit = 32
    let automatic = false
    const controller = new AdaptiveCapacityController({
      getConfiguredLimit: () => configuredLimit,
      getAutomatic: () => automatic,
      readResources: () => healthy({ parallelism: 64 }),
    })
    try {
      expect(controller.stats().effectiveLimit).toBe(32)
      configuredLimit = 100
      controller.settingsChanged()
      expect(controller.stats()).toMatchObject({ automatic: false, effectiveLimit: 100 })
      automatic = true
      controller.settingsChanged()
      expect(controller.stats()).toMatchObject({ automatic: true, configuredLimit: 100, effectiveLimit: 32 })
      automatic = false
      controller.settingsChanged()
      expect(controller.stats()).toMatchObject({ automatic: false, effectiveLimit: 100 })
    } finally {
      controller.close()
    }
  })

  it('uses a fixed cap when automatic scheduling is disabled', async () => {
    const controller = new AdaptiveCapacityController({
      getConfiguredLimit: () => 1,
      getAutomatic: () => false,
      readResources: healthy,
    })
    const first = await controller.acquire({ projectId: 'one' })
    let admitted = false
    const second = controller.acquire({ projectId: 'two' }).then((lease) => {
      admitted = true
      return lease
    })
    await Promise.resolve()
    expect(admitted).toBe(false)
    expect(controller.stats()).toMatchObject({ activeCount: 1, pendingCount: 1, effectiveLimit: 1 })
    first.release()
    const secondLease = await second
    expect(admitted).toBe(true)
    secondLease.release()
    controller.close()
  })

  it('ramps automatic capacity in sampled steps without resampling on stats reads', () => {
    const readResources = vi.fn(() => healthy({ parallelism: 48 }))
    const controller = new AdaptiveCapacityController({
      getConfiguredLimit: () => 100,
      getAutomatic: () => true,
      readResources,
    })
    const stats = controller.stats()
    expect(stats.effectiveLimit).toBeGreaterThan(0)
    expect(stats.effectiveLimit).toBeLessThan(32)
    expect(stats.effectiveLimit).toBeLessThanOrEqual(10_000)
    expect(stats).toMatchObject({ automatic: true, configuredLimit: 100, pressure: 'none', reason: 'ramping' })
    controller.stats()
    expect(readResources).toHaveBeenCalledOnce()
    controller.close()
  })

  it('limits the baseline burst when memory is barely above the hard reserve', () => {
    const controller = new AdaptiveCapacityController({
      getConfiguredLimit: () => 100,
      getAutomatic: () => true,
      readResources: () => healthy({
        parallelism: 128,
        totalMemoryBytes: 64 * 1024 ** 3,
        freeMemoryBytes: Math.floor(64 * 1024 ** 3 * 0.06),
      }),
    })
    expect(controller.stats()).toMatchObject({ effectiveLimit: 5, reason: 'resource-limited' })
    controller.close()
  })

  it('pauses new admission under critical pressure and resumes when resources recover', async () => {
    let resources = healthy({ freeMemoryBytes: 128 * 1024 ** 2 })
    const controller = new AdaptiveCapacityController({
      getConfiguredLimit: () => 100,
      getAutomatic: () => true,
      readResources: () => resources,
    })
    let admitted = false
    const pending = controller.acquire({ projectId: 'one' }).then((lease) => {
      admitted = true
      return lease
    })
    await Promise.resolve()
    expect(admitted).toBe(false)
    expect(controller.stats().pressure).toBe('memory')
    resources = healthy()
    const lease = await vi.waitFor(async () => {
      expect(admitted).toBe(true)
      return pending
    }, { timeout: 2_000 })
    ;(await lease).release()
    controller.close()
  })

  it('does not admit a replacement when an active lease releases during cached pressure', async () => {
    let resources = healthy()
    const controller = new AdaptiveCapacityController({
      getConfiguredLimit: () => 1,
      getAutomatic: () => false,
      readResources: () => resources,
    })
    const active = await controller.acquire({ projectId: 'active' })
    resources = healthy({ cpuUtilization: 0.99 })
    await new Promise((resolve) => setTimeout(resolve, 550))
    let admitted = false
    const pending = controller.acquire({ projectId: 'pending' }).then((lease) => {
      admitted = true
      return lease
    })
    expect(controller.stats().pressure).toBe('cpu')
    active.release()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(admitted).toBe(false)
    resources = healthy({ cpuUtilization: 0.5 })
    const lease = await vi.waitFor(async () => {
      expect(admitted).toBe(true)
      return pending
    }, { timeout: 2_000 })
    ;(await lease).release()
    controller.close()
  })

  it('admits queued projects in round-robin order', async () => {
    const controller = new AdaptiveCapacityController({
      getConfiguredLimit: () => 1,
      getAutomatic: () => false,
      readResources: healthy,
    })
    const active = await controller.acquire({ projectId: 'active' })
    const order: string[] = []
    const acquire = (projectId: string, name: string) => controller.acquire({ projectId }).then((lease) => {
      order.push(name)
      return lease
    })
    const a1 = acquire('a', 'a1')
    const a2 = acquire('a', 'a2')
    const b1 = acquire('b', 'b1')
    active.release()
    ;(await a1).release()
    ;(await b1).release()
    ;(await a2).release()
    expect(order).toEqual(['a1', 'b1', 'a2'])
    controller.close()
  })

  it('supports cancellation, bounded pending metadata, and yielding a live lease', async () => {
    const controller = new AdaptiveCapacityController({
      getConfiguredLimit: () => 1,
      getAutomatic: () => false,
      readResources: healthy,
    })
    const root = await controller.acquire({ projectId: 'root', ownerProjectId: 'owner' })
    const abort = new AbortController()
    const cancelled = controller.acquire({ projectId: 'cancelled', signal: abort.signal })
    abort.abort()
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })

    const worker = controller.acquire({ projectId: 'worker', ownerProjectId: 'owner' })
    expect(controller.listPending().requests).toEqual([
      expect.objectContaining({ projectId: 'worker', ownerProjectId: 'owner' }),
    ])
    let workerLease: Awaited<typeof worker> | undefined
    await root.runYielded(async () => {
      workerLease = await worker
      expect(controller.stats().activeCount).toBe(1)
      workerLease.release()
    })
    expect(controller.stats()).toMatchObject({ activeCount: 1, pendingCount: 0 })
    root.release()

    const controllerWithNoQueue = new AdaptiveCapacityController({
      getConfiguredLimit: () => 1,
      getAutomatic: () => false,
      maxPending: 0,
      readResources: healthy,
    })
    const holding = await controllerWithNoQueue.acquire({ projectId: 'one' })
    await expect(controllerWithNoQueue.acquire({ projectId: 'two' }))
      .rejects.toEqual(expect.objectContaining<Partial<AdaptiveCapacityError>>({ retryable: true, reason: 'queue-full' }))
    holding.release()
    controller.close()
    controllerWithNoQueue.close()
  })

  it('runs 10,000 queued workloads exactly once without exceeding the admitted cap', async () => {
    const controller = new AdaptiveCapacityController({
      getConfiguredLimit: () => 8,
      getAutomatic: () => false,
      maxPending: 10_000,
      readResources: healthy,
    })
    const seen = new Uint8Array(10_000)
    let active = 0
    let maximumActive = 0
    await Promise.all(Array.from({ length: 10_000 }, async (_, index) => {
      const lease = await controller.acquire({ projectId: `project-${index % 17}` })
      active += 1
      maximumActive = Math.max(maximumActive, active)
      expect(seen[index]).toBe(0)
      seen[index] = 1
      await Promise.resolve()
      active -= 1
      lease.release()
    }))
    expect(maximumActive).toBeLessThanOrEqual(8)
    expect(seen.every((value) => value === 1)).toBe(true)
    expect(controller.stats()).toMatchObject({ activeCount: 0, pendingCount: 0 })
    controller.close()
  }, 20_000)
})
