import { expect, it, vi } from 'vitest'
import { AdaptiveCapacityController } from '../../research/tauri-spike/platform/adaptive-capacity'

async function setup() {
  const capacity = new AdaptiveCapacityController({
    getConfiguredLimit: () => 1,
    getAutomatic: () => false,
    readResources: () => ({
      parallelism: 4,
      cpuUtilization: 0.1,
      totalMemoryBytes: 8 * 1024 ** 3,
      freeMemoryBytes: 4 * 1024 ** 3,
    }),
  })
  const parent = await capacity.acquire({ projectId: 'parent' })
  return { capacity, parent, abort: new AbortController() }
}

it('rejects a pre-cancelled yield without starting work or retaining the slot', async () => {
  const { capacity, parent, abort } = await setup()
  const task = vi.fn(async () => {})
  abort.abort()
  await expect(parent.runYielded(task, abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(task).not.toHaveBeenCalled()
  expect(capacity.stats()).toMatchObject({ activeCount: 0, pendingCount: 0 })
  capacity.close()
})

it('skips reacquisition when cancellation happened during yielded work', async () => {
  const { capacity, parent, abort } = await setup()
  const worker = capacity.acquire({ projectId: 'worker' })
  const acquire = vi.spyOn(capacity, 'acquire')
  const result = parent.runYielded(async () => abort.abort(), abort.signal)
  const lease = await worker
  expect(acquire).not.toHaveBeenCalled()
  await expect(result).rejects.toMatchObject({ name: 'AbortError' })
  parent.release()
  expect(capacity.stats()).toMatchObject({ activeCount: 1, pendingCount: 0 })
  lease.release()
  capacity.close()
})

it.each(['queued', 'granted', 'released'])('cleans up a %s resume exactly once', async (phase) => {
  const { capacity, parent, abort } = await setup()
  const worker = capacity.acquire({ projectId: 'worker' })
  const result = parent.runYielded(async () => {}, abort.signal)
  const lease = await worker
  expect(capacity.stats().pendingCount).toBe(1)
  if (phase !== 'queued') lease.release()
  if (phase === 'released') parent.release()
  else abort.abort()
  await expect(result).rejects.toMatchObject({ name: 'AbortError' })
  parent.release()
  expect(capacity.stats()).toMatchObject({ activeCount: phase === 'queued' ? 1 : 0, pendingCount: 0 })
  lease.release()
  capacity.close()
})
