import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { GrokBuildProvider } from '../../research/tauri-spike/cli-plugins/grok-build/client'
import type { CodingTurn } from '../../research/tauri-spike/coding/types'

const fork = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ fork }))

class Worker extends EventEmitter {
  connected = true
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

afterEach(() => { vi.unstubAllEnvs(); fork.mockReset() })

it('isolates simultaneous Bot turns from each other and from ordinary Grok Build calls', async () => {
  const workers: Worker[] = []
  fork.mockImplementation(() => {
    const worker = new Worker()
    workers.push(worker)
    return worker
  })
  vi.stubEnv('AIO_BOT_CAPABILITY', 'ambient-secret')
  vi.stubEnv('CURSOR_API_KEY', 'ambient-cursor-key')
  const provider = new GrokBuildProvider('fixture-profile')
  const turn: CodingTurn = {
    executable: process.execPath, cwd: process.cwd(), prompt: 'fixture',
    signal: new AbortController().signal, onDelta: vi.fn(),
  }
  const first = provider.run({ ...turn, environment: { AIO_BOT_CAPABILITY: 'first', NODE_OPTIONS: 'ignored' } })
  const second = provider.run({ ...turn, environment: { AIO_BOT_CAPABILITY: 'second' } })
  const ordinary = provider.run(turn)
  expect(workers).toHaveLength(3)
  expect(fork.mock.calls.map(([, , options]) => options.env.AIO_BOT_CAPABILITY)).toEqual(['first', 'second', undefined])
  expect(fork.mock.calls.every(([, , options]) => !options.env.NODE_OPTIONS && !options.env.CURSOR_API_KEY)).toBe(true)
  const firstId = workers[0].requests[0].id
  workers[1].result(firstId, 'wrong worker')
  workers[0].result(firstId, { nativeId: 'first', text: 'first' })
  await expect(first).resolves.toMatchObject({ nativeId: 'first' })
  expect(workers[0].connected).toBe(false)
  for (const worker of workers.slice(1)) worker.result(worker.requests[0].id, { nativeId: 'other', text: 'other' })
  await Promise.all([second, ordinary])
  expect(workers.map((worker) => worker.connected)).toEqual([false, false, true])
  expect(process.env.AIO_BOT_CAPABILITY).toBe('ambient-secret')
  await provider.close()
  expect(workers[2].connected).toBe(false)
})
