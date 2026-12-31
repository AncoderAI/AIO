import { describe, expect, it } from 'vitest'
import { HeadlessStartRequests } from '../../research/tauri-spike/headless/headless-start-requests'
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
