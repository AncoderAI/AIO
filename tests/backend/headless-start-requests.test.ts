import { describe, expect, it } from 'vitest'
import { HeadlessStartRequests } from '../../research/tauri-spike/headless/headless-start-requests'
import { AdaptiveCapacityController } from '../../research/tauri-spike/platform/adaptive-capacity'
import type { HeadlessJob } from '../../src/types/api'

const started: HeadlessJob = { id: 'job-1', pluginId: 'omp', status: 'running', text: '' }

describe('headless start receipts', () => {
  it('returns a pending receipt immediately and consumes the final result once', async () => {
    const requests = new HeadlessStartRequests()
    let admit!: (job: HeadlessJob) => void
    const { requestId } = requests.start(() => new Promise((resolve) => { admit = resolve }))
    expect(requests.read(requestId)).toEqual({ pending: true })
    admit(started)
    await Promise.resolve()
    expect(requests.read(requestId)).toEqual({ job: started })
    expect(() => requests.read(requestId)).toThrow('unavailable')
  })

  it('reports only its own wait for capacity and clears it when cancelled', async () => {
    const requests = new HeadlessStartRequests()
    const pool = new AdaptiveCapacityController({ getAutomatic: () => false, getConfiguredLimit: () => 1 })
    const active = await pool.acquire({ projectId: 'owner' })
    const queued = requests.start(async signal => {
      const slot = await pool.acquire({ projectId: 'queued', signal })
      slot.release()
      return started
    })
    const other = requests.start(() => Promise.resolve(started))
    const waiting = (signal: AbortSignal) => pool.isWaiting(signal)
    expect(requests.read(queued.requestId, waiting)).toEqual({ pending: true, queued: true })
    expect(requests.read(other.requestId, waiting)).toEqual({ pending: true })
    requests.cancel(queued.requestId)
    expect(pool.stats().pendingCount).toBe(0)
    active.release()
    pool.close()
    requests.close()
  })

  it('cancels a waiting start without admitting it', async () => {
    const requests = new HeadlessStartRequests()
    let attemptAdmission!: () => void
    const { requestId } = requests.start((signal) => new Promise((resolve, reject) => {
      attemptAdmission = () => { if (!signal.aborted) resolve(started) }
      signal.addEventListener('abort', () => reject(new Error('Cancelled in queue')), { once: true })
    }))
    requests.cancel(requestId)
    attemptAdmission()
    await Promise.resolve()
    expect(requests.read(requestId)).toEqual({ error: 'Cancelled in queue' })
  })
})

it('allows repeated transport reads by request ID without retaining the transcript or relaunching', async () => {
  const requests = new HeadlessStartRequests()
  let launches = 0
  const { requestId } = requests.start(async () => { launches++; return started })
  await Promise.resolve()
  expect(requests.read(requestId, undefined, () => started)).toEqual({ job: started })
  const done = { ...started, status: 'idle' as const }
  expect(requests.read(requestId, undefined, id => { expect(id).toBe(started.id); return done })).toEqual({ job: done })
  expect(launches).toBe(1)
  requests.close()
  expect(() => requests.read(requestId, undefined, () => started)).toThrow('unavailable')
})

it('reports worktree settlement only while the start receipt is pending', async () => {
  const requests = new HeadlessStartRequests()
  let finish!: (value: HeadlessJob) => void
  let task: string | undefined = 'refresh-latency'
  const start = requests.start(() => new Promise(resolve => { finish = resolve }), undefined, () => task)
  expect(requests.read(start.requestId)).toEqual({ pending: true, waitingForTask: task })
  task = undefined
  expect(requests.read(start.requestId)).toEqual({ pending: true })
  finish(started)
  await Promise.resolve()
  expect(requests.read(start.requestId)).toEqual({ job: started })
  requests.close()
})
