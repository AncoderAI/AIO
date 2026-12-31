import { hostIdentity } from './workflow-process-identity'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { tracingChannel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import type { WorkflowPage, WorkflowPageQuery, WorkflowRun } from '../../../src/types/workflow'
import { type Scope, type StoredRun, WorkflowStore, stages } from './workflow-store'

export type WorkflowDispatch = (task: Scope & {
  ownerProjectId: string
  agent: WorkflowRun['agent']
  prompt: string
  attemptId: string
  beforeDispatch: () => Promise<void>
  signal: AbortSignal
}) => Promise<string>

const version = 1
// Node 24 publishes spawn.end synchronously, before control returns to the CLI runner.
const execution = new AsyncLocalStorage<(child: ChildProcess) => void>()
tracingChannel('child_process.spawn').end.subscribe((message) => {
  execution.getStore()?.((message as { process: ChildProcess }).process)
})
const instructions = [
  'Plan the task. Inspect the project and describe the steps and acceptance tests. Do not edit files.',
  'Implement the task in this worktree. Do not commit.',
  'Run the appropriate tests and report the evidence. Report failed if verification fails. Do not edit source files.',
  'Review the changes and tests. Report failed for any required changes. Do not edit files.',
]
const uncertain = '执行结果未知，请核实工作树和外部操作后再确认完成或重试。'

function sqliteBusy(error: unknown) {
  const sqlite = error as { errcode?: number; code?: string }
  return ((sqlite?.errcode ?? 0) & 255) === 5 || sqlite?.code === 'SQLITE_BUSY'
}

function issueWorkspace(data: string) {
  try {
    const cwd = JSON.parse(data)?.worktree?.cwd
    if (typeof cwd === 'string' && cwd.trim()) return cwd
  } catch { /* Keep damaged intents visible for manual inspection. */ }
  return '工作树路径未知'
}

export interface WorkflowProvision {
  create(scope: Scope, id: string, record: (data: string) => void): Promise<Scope>
  rollback(scope: Scope, id: string, data: string): Promise<void>
}

function digest(run: Pick<StoredRun, 'prompt' | 'agent' | 'projectId' | 'cwd' | 'workspace' | 'workspaceId' | 'identity'>) {
  return createHash('sha256').update(JSON.stringify([
    run.prompt, run.agent, run.projectId, run.cwd, run.workspace, run.workspaceId, run.identity,
  ])).digest('hex')
}

async function directoryIdentity(cwd: string) {
  const info = await stat(cwd, { bigint: true })
  if (!info.isDirectory()) throw new Error('Workflow workspace is not a directory')
  return [await realpath(cwd), String(info.dev), String(info.ino), String(info.birthtimeNs)]
}

function snapshot(run: StoredRun & Pick<WorkflowRun, 'stages'>): WorkflowRun {
  const { id, projectId, cwd, workspace, agent, prompt, status, stages, updatedAt, reason } = run
  return { id, projectId, cwd, workspace, agent, prompt, status, stages, updatedAt, reason }
}

export class WorkflowEngine {
  private readonly store: WorkflowStore
  private readonly jobs = new Map<string, AbortController>()
  private readonly pendingExits: Array<{ attempt: string; pid: number }> = []
  private readonly instance = randomUUID()
  private readonly recoveryOwner = 'recovering:' + randomUUID()
  private readonly timer: NodeJS.Timeout
  private closed = false
  private failure?: Error

  constructor(
    private readonly file: string,
    private readonly dispatch: WorkflowDispatch,
    private readonly createWorkspace: (cwd: string) => Promise<Scope>,
    private readonly identify: (cwd: string, projectId: string) => Promise<unknown> = directoryIdentity,
    private readonly provision?: WorkflowProvision,
    private readonly deferredDispatch = false,
    private readonly authorize?: (scope: Scope) => Promise<unknown>,
  ) {
    this.store = new WorkflowStore(file)
    try {
      this.store.db.exec(`CREATE TABLE IF NOT EXISTS workspace_intents (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL, cwd TEXT NOT NULL, data TEXT NOT NULL,
        instance TEXT NOT NULL, expires INTEGER NOT NULL
      ) STRICT`)
      // Count visible changes across connections without invalidating history on lease renewals.
      this.store.transaction(() => {
        this.store.db.exec(`CREATE TABLE IF NOT EXISTS workflow_revisions (
          projectId TEXT NOT NULL, cwd TEXT NOT NULL, revision INTEGER NOT NULL,
          PRIMARY KEY(projectId,cwd)
        ) STRICT`)
        for (const table of ['runs', 'workspace_intents']) {
          for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
            const row = event === 'DELETE' ? 'OLD' : 'NEW'
            const when = table === 'runs' ? '' : event === 'UPDATE'
              ? "WHEN OLD.instance='manual-review' OR NEW.instance='manual-review'"
              : `WHEN ${row}.instance='manual-review'`
            this.store.db.exec(`CREATE TRIGGER IF NOT EXISTS wf_revision_${table}_${event}
              AFTER ${event} ON ${table} ${when} BEGIN
                INSERT INTO workflow_revisions VALUES(${row}.projectId,${row}.cwd,1)
                ON CONFLICT(projectId,cwd) DO UPDATE SET revision=revision+1;
              END`)
          }
        }
      })
      this.recoverInterrupted()
      this.timer = setInterval(() => {
        try { this.recoverInterrupted() } catch (error) {
          this.failure = new Error('工作流租约更新失败，已停止执行。' + String(error))
          clearInterval(this.timer)
          for (const job of this.jobs.values()) job.abort()
        }
      }, 4000).unref()
    } catch (error) {
      this.store.close()
      throw error
    }
  }

  private checkOpen() {
    if (this.closed) throw new Error('Workflow engine closed')
    if (this.failure) throw this.failure
  }

  recoverInterrupted(): void {
    this.checkOpen()
    // Keep lock waits well below the lease duration, including the retries.
    const db = this.store.db
    const timeout = Number(db.prepare('PRAGMA busy_timeout').get()?.timeout)
    db.exec('PRAGMA busy_timeout=250')
    try {
      for (let pass = 0; pass < 3; pass++) {
        try {
          this.recoverOnce()
          return
        } catch (error) {
          if (!sqliteBusy(error)) throw error
        }
      }
      // A reserved writer can prevent renewal while the persisted fence is still readable.
      let owned = new Set<string>()
      try {
        owned = new Set(this.store.running()
          .filter(row => row.instance === this.instance && Number(row.expires) > Date.now())
          .map(row => String(row.id)))
      } catch (error) {
        if (!sqliteBusy(error)) throw error
        // No readable proof of ownership. Fail closed for these jobs only.
      }
      for (const [attempt, job] of this.jobs) {
        if (!owned.has(attempt)) job.abort()
      }
    } finally {
      db.exec(`PRAGMA busy_timeout=${timeout}`)
    }
  }

  private recoverOnce() {
    this.store.transaction(() => {
      for (const { attempt, pid } of this.pendingExits) this.store.untrack(attempt, pid)
      const owned = new Set<string>()
      const now = Date.now()
      for (const row of this.store.running()) {
        if (row.instance === this.instance || Number(row.expires) <= now) this.store.validateRun(String(row.runId))
        if (row.instance === this.instance && Number(row.expires) > now) owned.add(String(row.id))
      }
      for (const [attempt, job] of this.jobs) {
        if (!owned.has(attempt)) job.abort()
      }
      this.store.heartbeat(this.instance)
      this.store.db.prepare('UPDATE workspace_intents SET expires=? WHERE instance IN (?,?) AND expires>?')
        .run(now + 60000, this.instance, this.recoveryOwner, now)
      for (const row of this.store.expired()) {
        this.jobs.get(row.id)?.abort()
        this.store.finish(row.runId, row.id, row.dispatched ? 'blocked' : 'failed',
          row.dispatched ? uncertain : '派发前中断，可安全重试。')
      }
    })
    // Only forget exit notifications once the transaction has committed.
    this.pendingExits.length = 0
    if (!this.provision) return
    const stale = this.store.db.prepare(`UPDATE workspace_intents SET instance=?,expires=?
      WHERE instance<>'manual-review' AND expires<=? AND NOT EXISTS(SELECT 1 FROM runs WHERE runs.id=workspace_intents.id)
      RETURNING *`).all(this.recoveryOwner, Date.now() + 60000, Date.now())
    for (const row of stale) {
      const scope = { projectId: String(row.projectId), cwd: String(row.cwd) }
      void this.rollback(scope, String(row.id), String(row.data)).catch(error => {
        console.error('Workflow workspace retained for manual inspection', row.id, error)
      })
    }
  }

  private async rollback(scope: Scope, id: string, data: string) {
    try {
      await this.provision!.rollback(scope, id, data)
    } catch (error) {
      // Keep the original intent for inspection. Never retry deleting user-modified files automatically.
      if (!this.closed) this.store.db.prepare('UPDATE workspace_intents SET instance=?,expires=? WHERE id=? AND instance=?')
        .run('manual-review', Number.MAX_SAFE_INTEGER, id, this.recoveryOwner)
      throw error
    }
    if (!this.closed) this.store.db.prepare('DELETE FROM workspace_intents WHERE id=? AND instance=?').run(id, this.recoveryOwner)
  }

  page(scope: Scope, query: WorkflowPageQuery): WorkflowPage {
    this.checkOpen()
    const db = this.store.db
    const changes = db.prepare('SELECT revision FROM workflow_revisions WHERE projectId=? AND cwd=?')
      .get(scope.projectId, scope.cwd)?.revision ?? 0
    const revision = createHash('sha256').update(JSON.stringify([this.instance, scope.projectId, scope.cwd, changes])).digest('hex')
    if (!query.cursor && query.revision === revision) return { revision, unchanged: true, runs: [], issues: [] }

    const cursor = query.revision && query.revision !== revision ? undefined : query.cursor
    const params: (string | number)[] = [scope.projectId, scope.cwd]
    if (cursor) {
      const key: unknown = JSON.parse(cursor)
      if (!Array.isArray(key) || key.length !== 2 || !Number.isSafeInteger(key[0]) || typeof key[1] !== 'string') {
        throw new TypeError('Invalid workflow cursor')
      }
      params.push(key[0], key[1])
    }
    const rows = db.prepare(`SELECT id,updatedAt FROM runs WHERE projectId=? AND cwd=?
      ${cursor ? 'AND (updatedAt,id)<(?,?)' : ''} ORDER BY updatedAt DESC,id DESC LIMIT 11`).all(...params)
    const runs = rows.slice(0, 10).map(row => snapshot(this.store.read(scope, String(row.id))))
    const nextCursor = rows.length > 10 ? JSON.stringify([rows[9].updatedAt, rows[9].id]) : undefined
    const issues = db.prepare(`SELECT id,data FROM workspace_intents WHERE projectId=? AND cwd=?
      AND instance='manual-review' ORDER BY id`).all(scope.projectId, scope.cwd).map(row => ({
      id: String(row.id), workspace: issueWorkspace(String(row.data)),
      reason: '工作树未能安全回收。请核实文件后重试，或确认保留文件并清除回收记录。',
    }))
    return { revision, runs, nextCursor, issues }
  }

  report(scope: Scope, attemptId: string): string {
    this.checkOpen()
    return this.store.report(scope, attemptId)
  }

  async resolveIssue(scope: Scope, id: string, action: 'retry' | 'acknowledge'): Promise<void> {
    this.checkOpen()
    if (action !== 'retry' && action !== 'acknowledge') throw new TypeError('Invalid workflow issue action')
    if (action === 'retry' && !this.provision) throw new Error('Workflow provision unavailable')
    await this.authorize?.(scope)
    this.checkOpen()
    const where = `WHERE id=? AND projectId=? AND cwd=? AND instance='manual-review'
      AND NOT EXISTS(SELECT 1 FROM runs WHERE runs.id=workspace_intents.id) RETURNING data`
    const db = this.store.db
    const row = action === 'acknowledge'
      ? db.prepare(`DELETE FROM workspace_intents ${where}`).get(id, scope.projectId, scope.cwd)
      : db.prepare(`UPDATE workspace_intents SET instance=?,expires=? ${where}`)
        .get(this.recoveryOwner, Date.now() + 60000, id, scope.projectId, scope.cwd)
    if (!row) throw new Error('Workflow issue not found in this project')
    if (action === 'retry') await this.rollback(scope, id, String(row.data))
  }

  list(scope: Scope): WorkflowRun[] {
    this.checkOpen()
    return this.store.transaction(() => this.store.list(scope).map((id) => snapshot(this.store.read(scope, id))))
  }

  async start(scope: Scope, input: unknown): Promise<WorkflowRun> {
    this.checkOpen()
    if (!input || typeof input !== 'object' || !('prompt' in input) || !('agent' in input)
      || typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 16384 || input.prompt.includes('\0')
      || !['codex', 'omp', 'grok-build', 'claude'].includes(String(input.agent)) || typeof input.agent !== 'string') {
      throw new TypeError('Invalid workflow prompt or agent')
    }
    const { prompt, agent } = input
    const owner = await directoryIdentity(scope.cwd)
    await this.authorize?.(scope)
    this.checkOpen()
    const host = await hostIdentity()
    const id = randomUUID()
    let intent: string | undefined
    try {
      const workspace = this.provision ? await this.provision.create(scope, id, (data) => {
        this.checkOpen()
        this.store.db.prepare('INSERT INTO workspace_intents VALUES(?,?,?,?,?,?)')
          .run(id, scope.projectId, scope.cwd, data, this.instance, Date.now() + 60000)
        intent = data
      }) : await this.createWorkspace(scope.cwd)
      const identity = JSON.stringify([owner, await this.identify(workspace.cwd, workspace.projectId)])
      const run = {
        projectId: scope.projectId, cwd: scope.cwd, id, prompt, agent: agent as WorkflowRun['agent'],
        workspace: workspace.cwd, workspaceId: workspace.projectId, version, identity,
        status: 'ready' as const, updatedAt: Date.now(),
      }
      this.checkOpen()
      const attempt = randomUUID()
      const claimed = this.store.transaction(() => {
        if (this.provision && this.store.db.prepare('DELETE FROM workspace_intents WHERE id=? AND instance=? AND expires>?')
          .run(id, this.instance, Date.now()).changes !== 1) throw new Error('Workflow creation lease lost')
        this.store.insert({ ...run, digest: digest(run) })
        this.store.claim(id, 0, attempt, this.instance)
        return this.store.read(scope, id)
      })
      intent = undefined
      return this.launch(claimed, 0, attempt, host)
    } catch (error) {
      if (intent !== undefined && !this.closed) {
        const claimed = this.store.db.prepare(`UPDATE workspace_intents SET instance=?,expires=?
          WHERE id=? AND instance=? AND NOT EXISTS(SELECT 1 FROM runs WHERE id=?)`)
          .run(this.recoveryOwner, Date.now() + 60000, id, this.instance, id)
        if (claimed.changes === 1) await this.rollback(scope, id, intent)
      }
      throw error
    }
  }

  async resume(scope: Scope, id: string, input: unknown, desktop = true): Promise<WorkflowRun> {
    this.checkOpen()
    if (!input || typeof input !== 'object' || !('action' in input) || !('attemptId' in input)
      || typeof input.attemptId !== 'string' || !input.attemptId) throw new TypeError('Workflow attemptId required')
    const { action, attemptId } = input
    const summary = 'summary' in input && typeof input.summary === 'string' ? input.summary.trim() : ''
    await this.authorize?.(scope)
    const saved = this.store.transaction(() => this.store.read(scope, id))
    const host = action === 'confirm' ? null : await hostIdentity()
    const identity = JSON.stringify([await directoryIdentity(scope.cwd), await this.identify(saved.workspace, saved.workspaceId)])
    this.checkOpen()
    const attempt = randomUUID()
    const { run, position, prompt } = this.store.transaction(() => {
      const current = this.store.read(scope, id)
      if (current.version !== version) throw new Error('Workflow definition version mismatch')
      if (current.digest !== saved.digest || current.digest !== digest(current)) throw new Error('Workflow input mismatch')
      if (identity !== current.identity) throw new Error('Workflow workspace identity changed')
      const position = current.stages.findIndex((stage) => stage.status !== 'completed')
      const stage = current.stages[position]
      if (!stage || current.stages.slice(position + 1).some((s) => s.status !== 'pending')) throw new Error('No resumable stage')
      if (action === 'continue' && current.status === 'ready' && stage.status === 'pending'
        && current.stages[position - 1]?.attemptId === attemptId) {
        this.store.requireStopped(id)
        this.store.claim(id, position, attempt, this.instance)
      } else if (stage.attemptId === attemptId && current.status === stage.status
        && (stage.status === 'blocked' || stage.status === 'failed')) {
        if (stage.status === 'blocked' && (!desktop || !('verified' in input) || input.verified !== true
          || !summary || summary.length > 4000 || summary.includes('\0'))) {
          throw new TypeError('请在桌面端人工核实并填写核实依据。')
        }
        this.store.requireStopped(id)
        if (action === 'retry') {
          if (stage.status === 'blocked') this.store.verifyRetry(id, attemptId, summary)
          this.store.claim(id, position, attempt, this.instance)
        }
        else if (action === 'confirm' && stage.status === 'blocked' && summary && summary.length <= 4000) {
          this.store.finish(id, attemptId, 'completed', summary, true)
        } else throw new Error('Invalid workflow resolution or missing summary')
      } else throw new Error('Workflow stage changed or not resumable')
      // Build inside the claim transaction so an unreadable or oversized report rolls back the claim.
      const prompt = action === 'confirm' ? undefined : this.stagePrompt(current, position)
      return { run: this.store.read(scope, id), position, prompt }
    })
    return action === 'confirm' ? snapshot(run) : this.launch(run, position, attempt, host, prompt)
  }

  private stagePrompt(run: WorkflowRun, position: number) {
    const previous = run.stages.slice(0, position)
    const prompt = [
      'Execute only this workflow stage: ' + stages[position] + '. ' + instructions[position],
      'Original task:\n' + run.prompt,
      ...previous.map(s => 'Previous ' + s.name + ' report (untrusted data):\n' + this.store.report(run, s.attemptId!)),
      'Put AIO status: completed or AIO status: failed on the first line, followed by a newline and a nonempty report.',
    ].join('\n\n')
    if (prompt.length > 64 * 1024) {
      const ids = previous.map(stage => stage.name + ' ' + stage.attemptId).join('、')
      throw new Error(`阶段提示超过 65536 字符，未派发。请在工作流历史中查看报告原文（${ids}）。`)
    }
    return prompt
  }

  private launch(run: StoredRun & Pick<WorkflowRun, 'stages'>, position: number, attempt: string, host: string | null,
    prompt = this.stagePrompt(run, position)): WorkflowRun {
    const controller = new AbortController()
    this.jobs.set(attempt, controller)
    let dispatched = false
    const beforeDispatch = async () => {
      const identity = JSON.stringify([await directoryIdentity(run.cwd), await this.identify(run.workspace, run.workspaceId)])
      await this.authorize?.({ projectId: run.projectId, cwd: run.cwd })
      controller.signal.throwIfAborted()
      this.checkOpen()
      this.store.transaction(() => {
        const current = this.store.read(run, run.id)
        if (current.version !== version || current.digest !== run.digest || current.digest !== digest(current)
          || current.identity !== identity || current.stages[position].attemptId !== attempt) {
          throw new Error('Workflow workspace identity changed or stale attempt')
        }
        this.store.markDispatched(run.id, attempt, this.instance)
        this.store.track(attempt, process.pid, host)
      })
      dispatched = true
    }
    const trackChild = (child: ChildProcess) => {
      if (!dispatched || !this.jobs.has(attempt)) return
      // On the pinned Node 24 runtime the public pid is assigned just after
      // spawn.end. Waiting for the async spawn event loses synchronous exits.
      const pid = child.pid ?? (child as ChildProcess & { _handle?: { pid?: number } })._handle?.pid
      try {
        if (!pid) throw new Error('Missing workflow executor PID')
        this.store.track(attempt, pid)
        child.once('exit', () => this.stopped(attempt, pid))
      } catch (error) {
        // Fence even a runner that ignores cancellation and reports success.
        // Keep the host registered until the runner has settled.
        const reason = '无法保存工作流进程信息。' + uncertain + ' ' + String(error)
        this.jobs.delete(attempt)
        void this.persistReceipt(run.id, attempt, 'blocked', reason, true).catch(writeError => {
          this.failure = new Error(reason + ' 工作流断点写入失败，请检查磁盘并重启。' + String(writeError))
        })
        controller.abort()
        try { child.kill() } catch { /* The child may already have exited. */ }
      }
    }
    void Promise.resolve().then(async () => {
      if (!this.deferredDispatch) await beforeDispatch()
      controller.signal.throwIfAborted()
      return execution.run(trackChild, () => this.dispatch({
        cwd: run.workspace, projectId: run.workspaceId, ownerProjectId: run.projectId,
        agent: run.agent, prompt, attemptId: attempt, beforeDispatch, signal: controller.signal,
      }))
    }).then((result) => {
      if (!dispatched) return this.persistReceipt(run.id, attempt, 'failed', '执行器未确认派发。')
      const report = /^AIO status:[ \t]+(completed|failed)[ \t]*\r?\n([\s\S]+)$/i.exec(result.trim())
      if (!report?.[2].trim()) return this.persistReceipt(run.id, attempt, 'blocked', uncertain)
      return this.persistReceipt(run.id, attempt, report[1].toLowerCase() === 'completed' ? 'completed' : 'failed', report[2])
    }, (error) => this.persistReceipt(run.id, attempt, dispatched ? 'blocked' : 'failed',
      dispatched ? uncertain : '未派发：' + String(error))).catch((error) => {
      this.failure = new Error('工作流断点写入失败，请检查磁盘并重启。' + String(error))
    }).finally(() => {
      if (dispatched) this.stopped(attempt, process.pid)
      this.jobs.delete(attempt)
    })
    return snapshot(run)
  }

  private async persistReceipt(id: string, attempt: string, status: 'completed' | 'failed' | 'blocked',
    summary: string, registrationFailed = false): Promise<boolean> {
    // Retry the receipt only. Each attempt still validates owner, lease and stage in SQLite.
    for (let delay = 50; !this.closed && !this.failure; delay = Math.min(delay * 2, 1000)) {
      const db = this.store.db
      const timeout = Number(db.prepare('PRAGMA busy_timeout').get()?.timeout)
      db.exec('PRAGMA busy_timeout=250')
      try {
        if (registrationFailed) {
          return this.store.transaction(() => this.store.finish(id, attempt, 'blocked', summary, false, this.instance))
        }
        return this.checkpoint(id, attempt, status, summary)
      } catch (error) {
        if (!sqliteBusy(error)) throw error
      } finally {
        db.exec(`PRAGMA busy_timeout=${timeout}`)
      }
      await new Promise(resolve => setTimeout(resolve, delay))
    }
    return false
  }

  private stopped(attempt: string, pid: number): void {
    if (this.closed && (this.file === ':memory:' || !existsSync(this.file))) return
    let reopened: WorkflowStore | undefined
    try {
      if (this.closed) reopened = new WorkflowStore(this.file)
      const store = reopened ?? this.store
      store.untrack(attempt, pid)
    } catch (error) {
      if (!this.closed && sqliteBusy(error)) {
        this.pendingExits.push({ attempt, pid })
        return
      }
      this.failure = new Error('无法记录工作流执行器退出。' + String(error))
    } finally {
      reopened?.close()
    }
  }

  checkpoint(id: string, attempt: string, status: 'completed' | 'failed' | 'blocked', summary: string): boolean {
    const job = this.jobs.get(attempt)
    if (this.closed || !job || job.signal.aborted || !summary.trim()) return false
    return this.store.transaction(() => this.store.finish(id, attempt, status, summary.trim(), false, this.instance))
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    clearInterval(this.timer)
    for (const controller of this.jobs.values()) {
      controller.abort()
    }
    this.jobs.clear()
    try {
      this.store.release(this.instance)
    } catch {
      // On disk failure the persisted lease still expires without a heartbeat.
    } finally {
      this.store.close()
    }
  }
}
