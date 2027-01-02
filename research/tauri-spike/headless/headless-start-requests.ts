import { randomUUID } from 'node:crypto'
import { errorMessage } from '../../../src/lib/errors'
import type { HeadlessJob } from '../../../src/types/api'

type Receipt = { pending: true; queued?: boolean; waitingForTask?: string } | { job: HeadlessJob } | { error: string }
interface StartRequest {
  beforeCancel?: (job?: HeadlessJob) => void
  waitingForTask?: () => string | undefined
  controller: AbortController
  receipt: Receipt
  expiresAt?: number
}

/** Keep queued starts off the native bridge's request timeout. */
export class HeadlessStartRequests {
  private readonly acknowledged = new Map<string, { jobId: string; expiresAt: number }>()
  private readonly requests = new Map<string, StartRequest>()

  start(run: (signal: AbortSignal) => Promise<HeadlessJob>, beforeCancel?: (job?: HeadlessJob) => void, waitingForTask?: () => string | undefined): { requestId: string } {
    const now = Date.now()
    for (const [id, entry] of this.acknowledged) if (entry.expiresAt <= now) this.acknowledged.delete(id)
    for (const [id, request] of this.requests) {
      if (request.expiresAt !== undefined && request.expiresAt <= now) this.requests.delete(id)
    }
    if (this.requests.size >= 10_000) throw new Error('Headless start request queue is full')
    const requestId = randomUUID()
    const request: StartRequest = { beforeCancel, waitingForTask, controller: new AbortController(), receipt: { pending: true } }
    this.requests.set(requestId, request)
    void run(request.controller.signal).then(
      (job) => { request.receipt = { job } },
      (error: unknown) => { request.receipt = { error: errorMessage(error) } },
    ).finally(() => { request.expiresAt = Date.now() + 120_000 })
    return { requestId }
  }

  read(id: string, isWaiting?: (signal: AbortSignal) => boolean, getJob?: (id: string) => HeadlessJob): Receipt {
    const request = this.requests.get(id)
    if (!request) {
      const ack = this.acknowledged.get(id)
      if (ack && getJob && ack.expiresAt > Date.now()) return { job: getJob(ack.jobId) }
      throw new Error('Headless start request is unavailable')
    }
    if (getJob && 'job' in request.receipt) {
      if (this.acknowledged.size >= 10_000) this.acknowledged.delete(this.acknowledged.keys().next().value!)
      this.acknowledged.set(id, { jobId: request.receipt.job.id, expiresAt: Date.now() + 120_000 })
    }
    if (!('pending' in request.receipt)) this.requests.delete(id)
    else {
      const waitingForTask = request.waitingForTask?.()
      if (waitingForTask) return { pending: true, waitingForTask }
      if (isWaiting?.(request.controller.signal)) return { pending: true, queued: true }
    }
    return request.receipt
  }

  cancel(id: string): void {
    const request = this.requests.get(id)
    if (!request || request.controller.signal.aborted || 'error' in request.receipt) return
    request.beforeCancel?.('job' in request.receipt ? request.receipt.job : undefined)
    request.controller.abort()
  }

  close(): void {
    for (const request of this.requests.values()) request.controller.abort()
    this.requests.clear()
    this.acknowledged.clear()
  }
}
