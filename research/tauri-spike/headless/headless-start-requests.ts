import { randomUUID } from 'node:crypto'
import { errorMessage } from '../../../src/lib/errors'
import type { HeadlessJob } from '../../../src/types/api'

type Receipt = { pending: true; queued?: boolean } | { job: HeadlessJob } | { error: string }
interface StartRequest {
  beforeCancel?: (job?: HeadlessJob) => void
  controller: AbortController
  receipt: Receipt
  expiresAt?: number
}

/** Keep queued starts off the native bridge's request timeout. */
export class HeadlessStartRequests {
  private readonly requests = new Map<string, StartRequest>()

  start(run: (signal: AbortSignal) => Promise<HeadlessJob>, beforeCancel?: (job?: HeadlessJob) => void): { requestId: string } {
    const now = Date.now()
    for (const [id, request] of this.requests) {
      if (request.expiresAt !== undefined && request.expiresAt <= now) this.requests.delete(id)
    }
    if (this.requests.size >= 10_000) throw new Error('Headless start request queue is full')
    const requestId = randomUUID()
    const request: StartRequest = { beforeCancel, controller: new AbortController(), receipt: { pending: true } }
    this.requests.set(requestId, request)
    void run(request.controller.signal).then(
      (job) => { request.receipt = { job } },
      (error: unknown) => { request.receipt = { error: errorMessage(error) } },
    ).finally(() => { request.expiresAt = Date.now() + 120_000 })
    return { requestId }
  }

  read(id: string, isWaiting?: (signal: AbortSignal) => boolean): Receipt {
    const request = this.requests.get(id)
    if (!request) throw new Error('Headless start request is unavailable')
    if (!('pending' in request.receipt)) this.requests.delete(id)
    else if (isWaiting?.(request.controller.signal)) return { pending: true, queued: true }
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
  }
}
