import { afterEach, expect, it, vi } from 'vitest'
import { AdaptiveCapacityController, CapacityLeaseYieldConflict } from '../../research/tauri-spike/platform/adaptive-capacity'
import { BotControlService } from '../../research/tauri-spike/bots/bot-control'

const pool = () => new AdaptiveCapacityController({
  getConfiguredLimit: () => 1,
  getAutomatic: () => false,
  maxPending: 1,
  readResources: () => ({
    parallelism: 4, cpuUtilization: 0.1, totalMemoryBytes: 8 * 1024 ** 3, freeMemoryBytes: 4 * 1024 ** 3,
  }),
})

let capacity: AdaptiveCapacityController
async function setup() {
  capacity = pool()
  return capacity.acquire({ projectId: 'parent', ownerProjectId: 'owner' })
}

afterEach(() => capacity.close())

it('retires the lease when resume cannot queue and leaves other projects intact', async () => {
  const parent = await setup()
  await parent.runYielded(async () => 'first')
  const worker = capacity.acquire({ projectId: 'worker' })
  const result = parent.runYielded(async () => 'must not escape')
  const next = capacity.acquire({ projectId: 'next' })
  await expect(result).rejects.toMatchObject({ reason: 'queue-full', retryable: true })
  expect(capacity.listPending().requests).toEqual([expect.objectContaining({ projectId: 'next' })])
  const task = vi.fn(async () => {})
  await expect(parent.runYielded(task)).rejects.toMatchObject({ reason: 'closed' })
  expect(task).not.toHaveBeenCalled()
  parent.release()
  parent.release()
  expect(capacity.stats()).toMatchObject({ activeCount: 1, pendingCount: 1 })
  ;(await worker).release()
  ;(await next).release()
  expect(capacity.stats()).toMatchObject({ activeCount: 0, pendingCount: 0 })
})

it.each(['release', 'abort', 'close'])('rejects a queued resume on %s and never runs another wait', async action => {
  const parent = await setup()
  const abort = new AbortController()
  const worker = capacity.acquire({ projectId: 'worker' })
  const result = parent.runYielded(async () => 'done', abort.signal)
  const lease = await worker
  expect(capacity.listPending().requests).toEqual([
    expect.objectContaining({ projectId: 'parent', ownerProjectId: 'owner' }),
  ])
  if (action === 'release') parent.release()
  if (action === 'abort') abort.abort()
  if (action === 'close') capacity.close()
  await expect(result).rejects.toMatchObject(action === 'close' ? { reason: 'closed' } : { name: 'AbortError' })
  const task = vi.fn(async () => {})
  await expect(parent.runYielded(task)).rejects.toMatchObject({ reason: 'closed' })
  expect(task).not.toHaveBeenCalled()
  parent.release()
  expect(capacity.stats()).toMatchObject({ activeCount: 1, pendingCount: 0 })
  lease.release()
  expect(capacity.stats().activeCount).toBe(0)
})

it('rejects release during the wait even if the callback succeeds', async () => {
  const parent = await setup()
  const worker = capacity.acquire({ projectId: 'worker' })
  await expect(parent.runYielded(async () => {
    parent.release()
    return 'done'
  })).rejects.toMatchObject({ name: 'AbortError' })
  expect(capacity.stats()).toMatchObject({ activeCount: 1, pendingCount: 0 })
  ;(await worker).release()
  expect(capacity.stats().activeCount).toBe(0)
})

it('returns a just-granted slot when shutdown wins before the resume continuation', async () => {
  const parent = await setup()
  const worker = capacity.acquire({ projectId: 'worker' })
  const result = parent.runYielded(async () => 'done')
  ;(await worker).release()
  expect(capacity.stats()).toMatchObject({ activeCount: 1, pendingCount: 0 })
  capacity.close()
  await expect(result).rejects.toMatchObject({ reason: 'closed' })
  parent.release()
  expect(capacity.stats().activeCount).toBe(0)
})

it('does not start a wait after shutdown', async () => {
  const parent = await setup()
  capacity.close()
  const task = vi.fn(async () => {})
  await expect(parent.runYielded(task)).rejects.toMatchObject({ reason: 'closed' })
  expect(task).not.toHaveBeenCalled()
  parent.release()
  expect(capacity.stats().activeCount).toBe(0)
})

it('keeps one slot through repeated serial waits without nesting leases', async () => {
  const parent = await setup()
  for (let i = 0; i < 5000; i++) {
    await parent.runYielded(async () => {})
  }
  expect(capacity.stats()).toMatchObject({ activeCount: 1, pendingCount: 0 })
  parent.release()
  expect(capacity.stats().activeCount).toBe(0)
})

it('rejects overlapping waits through reacquisition and restores capacity even after a callback error', async () => {
  const parent = await setup()
  const worker = capacity.acquire({ projectId: 'worker' })
  const failure = new Error('wait failed')
  const result = parent.runYielded(async () => { throw failure }).catch((error: unknown) => error)
  const other = vi.fn(async () => 'next')
  await expect(parent.runYielded(other)).rejects.toBeInstanceOf(CapacityLeaseYieldConflict)
  expect(capacity.stats()).toMatchObject({ activeCount: 1, pendingCount: 1 })
  await expect(parent.runYielded(other)).rejects.toBeInstanceOf(CapacityLeaseYieldConflict)
  expect(other).not.toHaveBeenCalled()
  ;(await worker).release()
  expect(await result).toBe(failure)
  await expect(parent.runYielded(other)).resolves.toBe('next')
  expect(capacity.stats()).toMatchObject({ activeCount: 1, pendingCount: 0 })
  parent.release()
  parent.release()
  expect(capacity.stats().activeCount).toBe(0)
})

it('maps only typed concurrent waits to HTTP 409 and allows serial recovery', async () => {
  const parent = await setup()
  const summary = {
    task: 'child', agent: 'codex' as const, cwd: process.cwd(), projectId: 'parent', status: 'idle' as const,
    generation: 1, createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T00:00:01.000Z',
  }
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  const wait = vi.fn(async () => {
    await gate
    return summary
  })
  const control = new BotControlService(undefined, {
    directory: '', createWorkspace: vi.fn(),
    namedTasks: { wait, list: vi.fn(), get: vi.fn(), start: vi.fn(), continue: vi.fn(), close: vi.fn() },
  })
  try {
    const { env } = await control.prepare(process.cwd(), 'parent', 'owner', undefined, undefined, {
      withYieldedCapacity: parent.runYielded,
    })
    const request = () => fetch(`${env.AIO_BOT_API_URL}/v1/tasks/child?generation=1&waitMs=10000`, {
      headers: { authorization: `Bearer ${env.AIO_BOT_CAPABILITY}` }, signal: AbortSignal.timeout(5000),
    })
    const first = request()
    await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce())
    const conflict = await request()
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({
      code: 'CAPACITY_LEASE_ALREADY_YIELDED', error: expect.stringMatching(/serially/i),
    })
    expect(wait).toHaveBeenCalledOnce()
    finish()
    expect((await first).status).toBe(200)
    expect((await request()).status).toBe(200)
    wait.mockRejectedValueOnce(new Error('Capacity lease is already yielded'))
    expect((await request()).status).toBe(500)
    expect(capacity.stats()).toMatchObject({ activeCount: 1, pendingCount: 0 })
  } finally {
    finish()
    await control.stop()
    parent.release()
  }
})
