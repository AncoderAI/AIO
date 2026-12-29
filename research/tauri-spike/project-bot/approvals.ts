import { randomUUID } from 'node:crypto'
import type { BotRecoveryResult } from '../../../src/types/api'

export type NativeRequest = {
  action: string
  resource: string
  risk: string
  valid(): boolean
  respond(accept: boolean): void
}

export class ProjectApprovals {
  private readonly pending = new Map<string, {
    projectId: string; receipt: string; native: NativeRequest; changed(): void
  }>()

  offer(projectId: string, receipt: string, native: NativeRequest, changed: () => void) {
    const id = randomUUID()
    this.pending.set(id, { projectId, receipt, native, changed })
    changed()
    return () => {
      if (this.pending.delete(id)) changed()
    }
  }

  list(projectId: string, rows: BotRecoveryResult[]) {
    const requests = []
    for (const [requestId, entry] of this.pending) {
      if (entry.projectId !== projectId || !entry.native.valid()) continue
      const row = rows.find(item => item.id === entry.receipt && item.status === 'running')
      if (!row) continue
      const { action, resource, risk } = entry.native
      requests.push({ projectId, kind: row.source === 'bot' ? 'bot' : 'task', target: row.id,
        generation: row.generation, currentGeneration: row.generation, requestId, revision: requestId,
        status: 'pending', action, resource, risk, expiresAt: null, remote: true })
    }
    return requests
  }

  decorate(projectId: string, rows: BotRecoveryResult[]) {
    const pending = this.list(projectId, rows)
    return rows.map(row => {
      const item = pending.find(request => request.target === row.id)
      if (!item) return row
      const { requestId, action, resource, risk } = item
      return { ...row, approvalId: requestId, approval: { projectId, action, resource, risk } }
    })
  }

  async decide(projectId: string, rows: BotRecoveryResult[], id: string, decision: unknown,
    ownsCwd: (cwd: string) => Promise<boolean>) {
    const entry = this.pending.get(id)
    const row = rows.find(item => item.id === entry?.receipt && item.status === 'running')
    if (!entry || (decision !== 'approve' && decision !== 'reject') ||
      entry.projectId !== projectId || !row?.cwd || !await ownsCwd(row.cwd) ||
      this.pending.get(id) !== entry ||
      !this.list(projectId, rows).some(request => request.requestId === id)) throw new Error('Stale or unauthorized approval')
    this.pending.delete(id)
    try { entry.native.respond(decision === 'approve') }
    finally { entry.changed() }
    return { id, decision }
  }
}
