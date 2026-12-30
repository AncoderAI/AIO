import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import type { BotRecoveryResult } from '../../../src/types/api'

export type NativeRequest = {
  action: string
  resource: string
  risk: string
  valid(): boolean
  respond(accept: boolean): void
}

function directoryIdentity(cwd: string) {
  try {
    const info = statSync(cwd, { bigint: true })
    if (info.isDirectory()) return `${info.dev}:${info.ino}:${info.birthtimeNs}`
  } catch {
    // A discarded worktree can still be in scope for history.
  }
}

export class ProjectApprovals {
  private readonly pending = new Map<string, {
    projectId: string; receipt: string; native: NativeRequest; changed(): void
    grant: string; directory?: string
  }>()

  offer(projectId: string, receipt: string, native: NativeRequest, changed: () => void,
    execution?: { projectId: string; cwd: string }) {
    const id = randomUUID()
    this.pending.set(id, { projectId, receipt, native, changed, grant: execution?.projectId ?? projectId,
      directory: execution ? directoryIdentity(execution.cwd) ?? '' : undefined })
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
    ownsCwd: (cwd: string, grant: string) => Promise<boolean>) {
    const entry = this.pending.get(id)
    const row = rows.find(item => item.id === entry?.receipt && item.status === 'running')
    if (!entry || (decision !== 'approve' && decision !== 'reject') ||
      entry.projectId !== projectId || !row?.cwd) throw new Error('Stale or unauthorized approval')
    const allowed = await ownsCwd(row.cwd, entry.grant)
    if (this.pending.get(id) !== entry ||
      !this.list(projectId, rows).some(request => request.requestId === id)) throw new Error('Stale or unauthorized approval')
    if (!allowed && entry.directory === undefined) throw new Error('Stale or unauthorized approval')
    const current = allowed && directoryIdentity(row.cwd)
    if (!current || (entry.directory !== undefined && entry.directory !== current)) {
      this.pending.delete(id)
      entry.changed()
      throw new Error('Stale or unauthorized approval')
    }
    this.pending.delete(id)
    try { entry.native.respond(decision === 'approve') }
    finally { entry.changed() }
    return { id, decision }
  }
}
