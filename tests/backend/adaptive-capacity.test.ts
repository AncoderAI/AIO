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
  it.each(['busy', 'unavailable'])('keeps base slots usable when CPU is %s', async (state) => {
    const sample = vi.fn(() => {
      if (state === 'unavailable') throw new Error('CPU reading failed')
      return healthy({ cpuUtilization: 1 })
    })
    const controller = new AdaptiveCapacityController({
      baseline: 1, getConfiguredLimit: () => 100, getAutomatic: () => true, readResources: sample,
    })
    try {
      expect(sample).not.toHaveBeenCalled()
      const first = await controller.acquire({ projectId: 'one' })
      expect(sample).not.toHaveBeenCalled()
      const second = controller.acquire({ projectId: 'two' })
      expect(controller.stats()).toMatchObject({ pendingCount: 1, effectiveLimit: 1 })
      first.release()
      expect(controller.stats()).toMatchObject({ activeCount: 1, pendingCount: 0, pressure: 'none' })
      ;(await second).release()
      expect(sample).toHaveBeenCalledOnce()
    } finally { controller.close() }
  })

  it('checks shared resource headroom on the 33rd request and returns to 32 when demand drops', async () => {
    const controller = new AdaptiveCapacityController({
      getConfiguredLimit: () => 100,
      getAutomatic: () => true,
      readMemory: healthy,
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

  it('holds expansion on limited RAM and drains immediately after a base slot releases', async () => {
    const sample = vi.fn(healthy)
    const controller = new AdaptiveCapacityController({
      baseline: 2, getAutomatic: () => true, getConfiguredLimit: () => 100,
      readMemory: () => healthy({ totalMemoryBytes: 8 * 1024 ** 3, freeMemoryBytes: 800 * 1024 ** 2 }),
      readResources: sample,
    })
    try {
      const first = await controller.acquire({ projectId: 'first' })
      const second = await controller.acquire({ projectId: 'second' })
      const queued = controller.acquire({ projectId: 'third' })
      expect(controller.stats()).toMatchObject({ effectiveLimit: 2, pendingCount: 1 })
      first.release()
      expect(controller.stats().pendingCount).toBe(0)
      ;(await queued).release()
      second.release()
    } finally { controller.close() }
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

  it('samples only blocked expansion and stops the timer on recovery or cancellation', async () => {
    vi.useFakeTimers()
    const sample = vi.fn(() => healthy({ cpuUtilization: 1 }))
    const controller = new AdaptiveCapacityController({
      baseline: 1, getConfiguredLimit: () => 100, getAutomatic: () => true, readResources: sample,
    })
    try {
      vi.advanceTimersByTime(60_000)
      expect(sample).not.toHaveBeenCalled()
      const first = await controller.acquire({ projectId: 'one' })
      const abort = new AbortController()
      const second = controller.acquire({ projectId: 'two', signal: abort.signal })
      expect(controller.stats()).toMatchObject({ pressure: 'cpu', effectiveLimit: 1, pendingCount: 1 })
      vi.advanceTimersByTime(1999)
      expect(sample).toHaveBeenCalledOnce()
      abort.abort()
      await expect(second).rejects.toMatchObject({ name: 'AbortError' })
      expect(vi.getTimerCount()).toBe(0)
      vi.advanceTimersByTime(10_000)
      expect(sample).toHaveBeenCalledOnce()
      const third = controller.acquire({ projectId: 'three' })
      sample.mockImplementation(() => healthy({ parallelism: 4 }))
      vi.advanceTimersByTime(2000)
      expect(controller.stats()).toMatchObject({ activeCount: 2, pendingCount: 0, effectiveLimit: 3 })
      expect(vi.getTimerCount()).toBe(0)
      ;(await third).release()
      first.release()
    } finally {
      controller.close()
      vi.useRealTimers()
    }
  })

  it('limits the baseline burst when memory is barely above the hard reserve', async () => {
    const controller = new AdaptiveCapacityController({
      getConfiguredLimit: () => 100,
      getAutomatic: () => true,
      readMemory: () => healthy({
        parallelism: 128,
        totalMemoryBytes: 64 * 1024 ** 3,
        freeMemoryBytes: Math.floor(64 * 1024 ** 3 * 0.06),
      }),
    })
    const first = await controller.acquire({ projectId: 'one' })
    expect(controller.stats()).toMatchObject({ effectiveLimit: 5, reason: 'resource-limited' })
    first.release()
    controller.close()
  })

  it('pauses new admission under critical pressure and resumes when resources recover', async () => {
    let resources = healthy({ freeMemoryBytes: 128 * 1024 ** 2 })
    const controller = new AdaptiveCapacityController({
      getConfiguredLimit: () => 100,
      getAutomatic: () => true,
      readMemory: () => resources,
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
    }, { timeout: 4_000 })
    ;(await lease).release()
    controller.close()
  })

  it('waits for release at a fixed cap without polling CPU', async () => {
    const sample = vi.fn(() => healthy({ cpuUtilization: 1 }))
    const controller = new AdaptiveCapacityController({
      getConfiguredLimit: () => 1, getAutomatic: () => false, readResources: sample,
    })
    try {
      const active = await controller.acquire({ projectId: 'active' })
      const pending = controller.acquire({ projectId: 'pending' })
      expect(controller.stats().pendingCount).toBe(1)
      active.release()
      expect(controller.stats().pendingCount).toBe(0)
      ;(await pending).release()
      expect(sample).not.toHaveBeenCalled()
    } finally { controller.close() }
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
