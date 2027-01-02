import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { GrokBuildProvider } from '../../research/tauri-spike/cli-plugins/grok-build/client'
import type { CodingTurn } from '../../research/tauri-spike/coding/types'

const fork = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ fork }))

class Worker extends EventEmitter {
  connected = true
  stderr = new PassThrough()
  requests: { id: number; method: string }[] = []

  send(request: { id: number; method: string }, callback: () => void) {
    this.requests.push(request)
    callback()
    if (request.method === 'close') this.result(request.id, null)
  }

  result(id: number, value: unknown) {
    this.emit('message', { id, event: 'result', value })
  }

  kill() {
    this.connected = false
    this.emit('exit')
  }
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); fork.mockReset() })

it.each(['claude-opus-5-6', 'claude-sonnet-5-6'])('sends %s directly to the native Grok Build worker', async model => {
  const worker = new Worker()
  fork.mockReturnValue(worker)
  const provider = new GrokBuildProvider('fixture-profile')
  const turn = provider.run({
    executable: process.execPath, cwd: process.cwd(), prompt: 'fixture', model,
    signal: new AbortController().signal, onDelta: vi.fn(),
  })
  expect(worker.requests[0]).toMatchObject({ method: 'run', turn: { model } })
  expect(worker.requests[0]).not.toHaveProperty('turn.gateway')
  worker.result(worker.requests[0].id, { nativeId: 'agent-fixture', actualModel: model, text: 'answer' })
  await expect(turn).resolves.toMatchObject({ actualModel: model })
  await provider.close()
})

it('isolates simultaneous Bot turns from each other and from ordinary Grok Build calls', async () => {
  const workers: Worker[] = []
  fork.mockImplementation(() => {
    const worker = new Worker()
    workers.push(worker)
    return worker
  })
  vi.stubEnv('AIO_BOT_CAPABILITY', 'ambient-secret')
  vi.stubEnv('AIO_BOT_CLI', 'untrusted')
  vi.stubEnv('CURSOR_API_KEY', 'ambient-cursor-key')
  const provider = new GrokBuildProvider('fixture-profile')
  const turn: CodingTurn = {
    executable: process.execPath, cwd: process.cwd(), prompt: 'fixture',
    signal: new AbortController().signal, onDelta: vi.fn(),
  }
  const first = provider.run({ ...turn, environment: { AIO_BOT_CAPABILITY: 'first', AIO_BOT_CLI: '共享入口', NODE_OPTIONS: 'ignored' } })
  const second = provider.run({ ...turn, environment: { AIO_BOT_CAPABILITY: 'second' } })
  const ordinary = provider.run(turn)
  expect(workers).toHaveLength(3)
  expect(fork.mock.calls.map(([, , options]) => options.env.AIO_BOT_CAPABILITY)).toEqual(['first', 'second', undefined])
  expect(fork.mock.calls.map(([, , options]) => options.env.AIO_BOT_CLI)).toEqual(['共享入口', undefined, undefined])
  expect(fork.mock.calls.every(([, , options]) => !options.env.NODE_OPTIONS && !options.env.CURSOR_API_KEY)).toBe(true)
  const firstId = workers[0].requests[0].id
  workers[1].result(firstId, 'wrong worker')
  workers[0].result(firstId, { nativeId: 'first', text: 'first' })
  await expect(first).resolves.toMatchObject({ nativeId: 'first' })
  expect(workers[0].connected).toBe(false)
  for (const worker of workers.slice(1)) worker.result(worker.requests[0].id, { nativeId: 'other', text: 'other' })
  await Promise.all([second, ordinary])
  expect(workers.map((worker) => worker.connected)).toEqual([false, false, false])
  expect(process.env.AIO_BOT_CAPABILITY).toBe('ambient-secret')
  await provider.close()
  expect(workers[2].connected).toBe(false)
})

it.each([
  { setting: undefined, limit: 10 },
  { setting: '4', limit: 4 },
  { setting: '12', limit: 12 },
  { setting: 'invalid', limit: 10 },
])('caps mixed runs at $limit with setting $setting and releases slots on abort, failure and shutdown', async ({ setting, limit }) => {
  vi.stubEnv('AIO_GROK_BUILD_CONCURRENCY', setting)
  const workers: Worker[] = []
  fork.mockImplementation(() => {
    const worker = new Worker()
    workers.push(worker)
    return worker
  })
  const provider = new GrokBuildProvider('fixture-profile')
  const turn: CodingTurn = {
    executable: process.execPath, cwd: process.cwd(), prompt: 'fixture',
    signal: new AbortController().signal, onDelta: vi.fn(),
  }
  const controller = new AbortController()
  const first = provider.run(turn)
  workers[0].emit('message', { id: workers[0].requests[0].id, event: 'native', value: 'same' })
  const resume = provider.run({ ...turn, nativeId: 'same' })
  const active = provider.run({ ...turn, signal: controller.signal })
  const bot = provider.run({ ...turn, environment: { AIO_BOT_CAPABILITY: 'one' } })
  const others = Array.from({ length: limit - 3 }, () => provider.run({ ...turn, model: 'grok-4.7' }))
  const queued = new AbortController()
  const cancelled = provider.run({ ...turn, signal: queued.signal })
  const next = provider.run({ ...turn, environment: { AIO_BOT_CAPABILITY: 'next' } })
  expect(workers).toHaveLength(limit)
  queued.abort()
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
  controller.abort()
  await expect(active).rejects.toMatchObject({ name: 'AbortError' })
  expect(workers).toHaveLength(limit + 1)
  expect(fork.mock.calls[limit][2].env.AIO_BOT_CAPABILITY).toBe('next')
  workers[0].emit('message', { id: workers[0].requests[0].id, event: 'error', value: 'model unavailable' })
  await expect(first).rejects.toThrow('model unavailable')
  expect(workers).toHaveLength(limit + 2)
  expect(workers[limit + 1].requests[0]).toMatchObject({ turn: { nativeId: 'same' } })
  const results = Promise.allSettled([resume, bot, ...others, next, provider.run(turn)])
  await provider.close()
  expect((await results).every(result => result.status === 'rejected')).toBe(true)
  expect(workers).toHaveLength(limit + 2)
  expect(workers.every(worker => !worker.connected)).toBe(true)
  await expect(provider.run(turn)).rejects.toThrow('stopping')
})

it('starts ten grok-4.7 workers before the first reply and admits the eleventh on success', async () => {
  vi.stubEnv('AIO_GROK_BUILD_CONCURRENCY', undefined)
  const workers: Worker[] = []
  fork.mockImplementation(() => {
    const worker = new Worker()
    workers.push(worker)
    return worker
  })
  const provider = new GrokBuildProvider('fixture-profile')
  const calls = Array.from({ length: 11 }, (_, i) => provider.run({
    executable: process.execPath, cwd: process.cwd(), prompt: String(i), model: 'grok-4.7',
    signal: new AbortController().signal, onDelta: vi.fn(),
  }))
  expect(workers).toHaveLength(10)
  for (const worker of workers) expect(worker.requests[0]).toMatchObject({ method: 'run', turn: { model: 'grok-4.7' } })
  workers[0].result(workers[0].requests[0].id, { nativeId: 'first', text: 'done' })
  await calls[0]
  expect(workers[0].connected).toBe(false)
  expect(workers).toHaveLength(11)
  for (const worker of workers.slice(1)) {
    const { id } = worker.requests[0]
    worker.result(id, { nativeId: String(id), text: 'done' })
  }
  await Promise.all(calls)
  await provider.close()
  expect(workers.every(worker => !worker.connected)).toBe(true)
})

it('preserves worker status errors and distinguishes a lost IPC channel', async () => {
  const worker = new Worker()
  fork.mockReturnValue(worker)
  const provider = new GrokBuildProvider('fixture-profile')
  const status = provider.status()
  const error = 'Windows could not access the Grok Build credential store.'
  worker.emit('message', { id: worker.requests[0].id, event: 'error', value: error })
  await expect(status).resolves.toEqual({ status: 'failed', error })
  const disconnected = provider.status()
  worker.kill()
  await expect(disconnected).resolves.toEqual({ status: 'failed', error: 'The Grok Build worker is unavailable.' })
})

it('records bounded stderr without leaking credentials split across chunks', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grok-stderr-'))
  const worker = new Worker()
  fork.mockReturnValue(worker)
  const provider = new GrokBuildProvider(directory)
  try {
    const status = provider.status()
    expect(fork.mock.calls[0][2].stdio[2]).toBe('pipe')
    worker.stderr.write('startup failed Bear')
    worker.stderr.write('er sensitive-value\nAuthorization: hidden\n')
    worker.result(worker.requests[0].id, { status: 'logged-out' })
    await status
    const file = join(directory, 'grok-build-worker.log')
    const log = await readFile(file, 'utf8')
    expect(log).toContain('startup failed')
    expect(log).not.toMatch(/sensitive-value|hidden/)
    expect((await stat(file)).size).toBeLessThanOrEqual(1024 * 1024)
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('forwards both text fragments around 58 activities before the run finishes', async () => {
  const worker = new Worker()
  fork.mockReturnValue(worker)
  const provider = new GrokBuildProvider('fixture-profile')
  const onDelta = vi.fn()
  const onActivity = vi.fn()
  const run = provider.run({
    executable: process.execPath, cwd: process.cwd(), prompt: 'test',
    signal: new AbortController().signal, onDelta, onActivity,
  })
  const id = worker.requests[0].id
  worker.emit('message', { id, event: 'delta', value: '先查看 AIO 收' })
  expect(onDelta).toHaveBeenCalledWith('先查看 AIO 收')
  for (let index = 0; index < 58; index++) {
    worker.emit('message', {
      id, event: 'activity',
      value: { type: 'upsert', activity: { id: String(index), kind: 'tool', name: 'read', status: 'completed' } },
    })
  }
  worker.emit('message', { id, event: 'delta', value: '件箱' })
  expect(onDelta.mock.calls).toEqual([['先查看 AIO 收'], ['件箱']])
  expect(onActivity).toHaveBeenCalledTimes(58)
  worker.result(id, { nativeId: 'fixture', text: '先查看 AIO 收件箱', finalText: '先查看 AIO 收件箱' })
  await run
  await provider.close()
})

it('bounds control waits and cancels an unresponsive run on abort', async () => {
  vi.useFakeTimers()
  const worker = new Worker()
  fork.mockReturnValue(worker)
  const provider = new GrokBuildProvider('fixture-profile')
  const status = provider.status()
  await vi.advanceTimersByTimeAsync(60_000)
  await expect(status).resolves.toEqual({ status: 'failed', error: 'Grok Build status timed out.' })
  const controller = new AbortController()
  const onActivity = vi.fn()
  const onDelta = vi.fn()
  const run = provider.run({
    executable: process.execPath, cwd: process.cwd(), prompt: 'test', signal: controller.signal, onActivity, onDelta,
  })
  const id = worker.requests[1].id
  const value = { type: 'reasoning-delta', id: 'thinking', delta: 'working' }
  worker.emit('message', { id, event: 'activity', value })
  expect(onActivity).toHaveBeenCalledWith(value)
  expect(onDelta).not.toHaveBeenCalled()
  controller.abort()
  await expect(run).rejects.toMatchObject({ name: 'AbortError' })
  expect(worker.requests[2]).toMatchObject({ method: 'cancel', runId: id })
  await provider.close()
})

it('recovers an interrupted worker by exact run receipt without submitting the prompt again', async () => {
  const first = new Worker()
  const recovery = new Worker()
  fork.mockReturnValueOnce(first).mockReturnValueOnce(recovery)
  const provider = new GrokBuildProvider('fixture-profile')
  const result = provider.run({ executable: process.execPath, cwd: process.cwd(), prompt: 'do not repeat',
    signal: new AbortController().signal, onDelta: vi.fn() })
  const id = first.requests[0].id
  first.emit('message', { id, event: 'native', value: 'agent-session' })
  first.emit('message', { id, event: 'ready', value: 'run-123' })
  first.kill()
  void result.catch(() => undefined)
  await vi.waitFor(() => expect(recovery.requests[0]).toMatchObject({ method: 'receipt', runId: 'run-123' }))
  expect(JSON.stringify(recovery.requests)).not.toContain('do not repeat')
  recovery.result(recovery.requests[0].id, { nativeId: 'agent-session', text: 'done', finalText: 'done' })
  await expect(result).resolves.toMatchObject({ text: 'done' })
  await provider.close()
})
