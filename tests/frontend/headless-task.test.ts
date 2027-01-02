import { expect, it, vi } from 'vitest'
import { runHeadlessTask } from '../../src/lib/headless-task'
import type { HeadlessJob, HeadlessStartOptions } from '../../src/types/api'

const input: HeadlessStartOptions = { pluginId: 'codex', projectId: 'p', cwd: '/repo', prompt: 'hello' }
const running: HeadlessJob = { id: 'job1', pluginId: 'codex', status: 'running', text: '' }
const completed: HeadlessJob = { ...running, status: 'completed', text: 'reply', resume: 'continuation' }

it('retrieves a final result emitted before the start acknowledgement', async () => {
  let send!: (job: HeadlessJob) => void
  const stopListening = vi.fn()
  const updates = vi.fn()
  const task = await runHeadlessTask({
    listen: async (callback) => { send = callback; return stopListening },
    start: async () => { send(completed); return running },
    get: async () => completed,
    cancel: vi.fn(async () => true),
  }, input, updates)
  expect(await task.result).toEqual(completed)
  expect(updates).toHaveBeenLastCalledWith(completed)
  expect(stopListening).toHaveBeenCalledOnce()
  expect(await task.cancel()).toBe(false)
})

it('keeps a streaming update emitted before the start acknowledgement', async () => {
  let send!: (job: HeadlessJob) => void
  const updates = vi.fn()
  const partial = { ...running, text: 'partial reply' }
  const task = await runHeadlessTask({
    listen: async (callback) => { send = callback; return () => undefined },
    start: async () => { send(partial); return running },
    get: async () => partial,
    cancel: vi.fn(async () => true),
  }, input, updates)

  expect(updates).toHaveBeenCalledWith(partial)
  send(completed)
  expect(await task.result).toEqual(completed)
})

it('streams only the requested task and delivers cancellation as a final result', async () => {
  let send!: (job: HeadlessJob) => void
  const cancel = vi.fn(async () => { send({ ...running, status: 'cancelled' }); return true })
  const updates = vi.fn()
  const task = await runHeadlessTask({
    listen: async (callback) => { send = callback; return () => undefined },
    start: async () => running, get: async () => running, cancel,
  }, input, updates)
  send({ ...running, text: 'partial' })
  send({ ...completed, id: 'other-job' })
  expect(updates.mock.lastCall?.[0].text).toBe('partial')
  await task.cancel()
  expect(cancel).toHaveBeenCalledWith(running.id)
  expect((await task.result).status).toBe('cancelled')
})

it('removes the listener when a missing plugin rejects a launch', async () => {
  const unsubscribe = vi.fn()
  await expect(runHeadlessTask({
    listen: async () => unsubscribe, start: async () => { throw new Error('disabled') }, get: vi.fn(), cancel: vi.fn(),
  }, input)).rejects.toThrow('disabled')
  expect(unsubscribe).toHaveBeenCalledOnce()
})

it('retries a transient snapshot failure and reconciles a lost final event without resending', async () => {
  vi.useFakeTimers()
  try {
    const start = vi.fn(async () => running)
    const get = vi.fn().mockRejectedValueOnce(new Error('no response')).mockResolvedValueOnce(running).mockResolvedValueOnce(completed)
    const cancel = vi.fn()
    const pending = runHeadlessTask({ start, get, cancel, listen: async () => () => {} }, input)
    await vi.advanceTimersByTimeAsync(300)
    const task = await pending
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await task.result).toEqual(completed)
    expect(start).toHaveBeenCalledOnce()
    expect(cancel).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})
