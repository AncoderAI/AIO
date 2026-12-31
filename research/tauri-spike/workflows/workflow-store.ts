import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { WorkflowRun, WorkflowStage } from '../../../src/types/workflow'
import { executorStopped, processIdentity } from './workflow-process-identity'

export const stages = ['plan', 'develop', 'test', 'review'] as const
const leaseMs = 15_000
const runStatuses = new Set(['ready', 'running', 'blocked', 'failed', 'completed'])
const stageStatuses = new Set(['pending', 'running', 'blocked', 'failed', 'completed'])
const attemptStatuses = new Set(['running', 'blocked', 'failed', 'completed', 'confirmed'])

export interface Scope { projectId: string; cwd: string }
export interface StoredRun extends Omit<WorkflowRun, 'stages'> {
  version: number
  digest: string
  workspaceId: string
  identity: string
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Workflow database ${label} is invalid`)
  return value
}

export class WorkflowStore {
  public readonly db: DatabaseSync

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true })
    this.db = new DatabaseSync(file)
    try {
      this.db.exec(`
        PRAGMA busy_timeout=3000;
        PRAGMA foreign_keys=ON;
        PRAGMA synchronous=FULL;
      `)
      this.checkVersion()
      this.transaction(() => {
        const version = this.checkVersion()
        this.createTables()
        this.migrateAttempts(version)
        if (this.db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Error('Workflow database integrity check failed')
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private checkVersion(): number {
    const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version)
    if (version > 1) throw new Error(`Workflow database version ${version} is newer than supported version 1`)
    return version
  }

  private createTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL, cwd TEXT NOT NULL,
        workspace TEXT NOT NULL, workspaceId TEXT NOT NULL, identity TEXT NOT NULL,
        version INTEGER NOT NULL, digest TEXT NOT NULL, prompt TEXT NOT NULL, agent TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('ready','running','blocked','failed','completed')),
        reason TEXT, updatedAt INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS workflow_scope ON runs(projectId,cwd,updatedAt DESC);
      CREATE TABLE IF NOT EXISTS stages (
        runId TEXT REFERENCES runs(id), position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 3), name TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','running','blocked','failed','completed')),
        attemptId TEXT UNIQUE, summary TEXT,
        PRIMARY KEY(runId,position)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS attempts (
        id TEXT PRIMARY KEY, runId TEXT NOT NULL, position INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('running','blocked','failed','completed','confirmed')),
        owner INTEGER NOT NULL, instance TEXT, expires INTEGER, dispatched INTEGER NOT NULL DEFAULT 0 CHECK(dispatched IN (0,1)),
        startedAt INTEGER NOT NULL, finishedAt INTEGER, summary TEXT, verification TEXT, report TEXT,
        FOREIGN KEY(runId,position) REFERENCES stages(runId,position)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS workflow_executors (
        attemptId TEXT REFERENCES attempts(id), pid INTEGER NOT NULL CHECK(pid>0),
        processIdentity TEXT, PRIMARY KEY(attemptId,pid)
      ) STRICT;
    `)
  }

  private migrateAttempts(version: number): void {
    // Never infer the original executor's identity from today's PID during migration.
    if (!this.db.prepare('PRAGMA table_info(workflow_executors)').all().some((row) => row.name === 'processIdentity')) {
      this.db.exec('ALTER TABLE workflow_executors ADD COLUMN processIdentity TEXT')
    }
    const columns = new Set(this.db.prepare('PRAGMA table_info(attempts)').all().map((row) => String(row.name)))
    if (!columns.has('report')) this.db.exec('ALTER TABLE attempts ADD COLUMN report TEXT')
    if (version === 1) return
    const additions = [['instance', 'TEXT'], ['expires', 'INTEGER'], ['dispatched', 'INTEGER NOT NULL DEFAULT 0'], ['verification', 'TEXT']] as const
    for (const [name, definition] of additions) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE attempts ADD COLUMN ${name} ${definition}`)
    }
    // Repeat every backfill until the schema version is committed. This also
    // repairs databases left between the old per-column ALTER and backfill.
    this.db.exec(`
      UPDATE attempts SET
        instance=CASE WHEN status='running' THEN COALESCE(NULLIF(instance,''),'legacy') ELSE instance END,
        expires=CASE WHEN status='running' THEN COALESCE(expires,0) ELSE expires END,
        verification=CASE WHEN status='confirmed' THEN COALESCE(NULLIF(verification,''),summary) ELSE verification END;
      UPDATE attempts SET
        dispatched=CASE
          WHEN status IN ('blocked','completed','confirmed')
            AND NOT EXISTS(SELECT 1 FROM workflow_executors WHERE attemptId=attempts.id) THEN 1
          WHEN status='running' AND (instance='legacy' OR expires=0)
            AND NOT EXISTS(SELECT 1 FROM workflow_executors WHERE attemptId=attempts.id) THEN 1
          ELSE dispatched END;
      UPDATE attempts SET verification='旧版历史尝试，未保留核实依据，无法确认是否已核实'
        WHERE status='blocked' AND verification IS NULL
          AND id NOT IN (SELECT attemptId FROM stages WHERE attemptId IS NOT NULL);
      PRAGMA user_version=1;
    `)
  }

  transaction<T>(write: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  insert(run: StoredRun): void {
    this.db.prepare('INSERT INTO runs(id, projectId, cwd, workspace, workspaceId, identity, version, digest, prompt, agent, status, updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(run.id, run.projectId, run.cwd, run.workspace, run.workspaceId, run.identity, run.version, run.digest, run.prompt, run.agent, run.status, run.updatedAt)
    const insert = this.db.prepare("INSERT INTO stages(runId,position,name,status) VALUES(?,?,?,'pending')")
    stages.forEach((name, index) => { insert.run(run.id, index, name) })
  }

  read(scope: Scope, id: string): StoredRun & { stages: WorkflowStage[] } {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=? AND projectId=? AND cwd=?').get(id, scope.projectId, scope.cwd)
    if (!row) throw new Error('Workflow not found in this project')
    const stageRows = this.db.prepare('SELECT position,name,status,attemptId,summary FROM stages WHERE runId=? ORDER BY position').all(id)
    const attemptRows = this.db.prepare('SELECT id,position,status,instance,expires,dispatched,startedAt,finishedAt,summary,verification,report IS NOT NULL AS truncated FROM attempts WHERE runId=? ORDER BY rowid').all(id)
    const executorRows = this.db.prepare(`SELECT workflow_executors.attemptId,workflow_executors.pid
      FROM workflow_executors JOIN attempts ON attempts.id=workflow_executors.attemptId WHERE attempts.runId=?`).all(id)
    this.validate(row, stageRows, attemptRows, executorRows)
    return {
      ...row as unknown as StoredRun,
      reason: row.reason as string | null ?? undefined,
      stages: stageRows.map((item, position) => ({
        name: item.name as WorkflowStage['name'], status: item.status as WorkflowStage['status'],
        attemptId: item.attemptId as string | null ?? undefined, summary: item.summary as string | null ?? undefined,
        attempts: attemptRows.filter((attempt) => attempt.position === position).map((attempt) => ({
          id: String(attempt.id), status: String(attempt.status), startedAt: Number(attempt.startedAt),
          finishedAt: attempt.finishedAt == null ? undefined : Number(attempt.finishedAt),
          summary: attempt.summary as string | null ?? undefined,
          truncated: attempt.truncated === 1,
          verification: attempt.verification as string | null ?? undefined,
        })),
      })),
    }
  }

  report(scope: Scope, attemptId: string): string {
    const row = this.db.prepare(`SELECT COALESCE(a.report,a.summary) AS report FROM attempts a
      JOIN runs r ON r.id=a.runId WHERE a.id=? AND r.projectId=? AND r.cwd=?`)
      .get(attemptId, scope.projectId, scope.cwd)
    if (typeof row?.report !== 'string') throw new Error('Workflow report not found in this project')
    return row.report
  }

  private validate(run: Record<string, unknown>, stageRows: Array<Record<string, unknown>>, attemptRows: Array<Record<string, unknown>>,
    executorRows: Array<Record<string, unknown>>): void {
    if (!runStatuses.has(String(run.status))) throw new Error('Workflow database run status is invalid')
    if (stageRows.length !== stages.length || stageRows.some((item, index) => item.position !== index || item.name !== stages[index])) {
      throw new Error('Workflow stage definition mismatch')
    }
    const attempts = new Map<string, Record<string, unknown>>()
    for (const attempt of attemptRows) {
      const id = requiredText(attempt.id, 'attempt id')
      if (attempts.has(id) || !Number.isInteger(attempt.position) || Number(attempt.position) < 0 || Number(attempt.position) >= stages.length
        || !attemptStatuses.has(String(attempt.status)) || !Number.isSafeInteger(attempt.startedAt)) {
        throw new Error('Workflow database attempt is inconsistent')
      }
      const active = attempt.status === 'running'
      if ((['completed', 'confirmed', 'blocked'].includes(String(attempt.status)) && attempt.dispatched !== 1)
        || (attempt.status === 'confirmed' && (!String(attempt.verification ?? '').trim() || attempt.verification !== attempt.summary))
        || (attempt.verification != null && !['blocked', 'confirmed'].includes(String(attempt.status)))
        || (active && attempt.summary != null)) {
        throw new Error('Workflow database dispatch or verification is inconsistent')
      }
      if ((active && attempt.finishedAt != null) || (!active && (!Number.isSafeInteger(attempt.finishedAt) || !String(attempt.summary ?? '').trim()))) {
        throw new Error('Workflow database attempt completion is inconsistent')
      }
      if (![0, 1].includes(Number(attempt.dispatched)) || (active
        && (!String(attempt.instance ?? '').trim() || !Number.isSafeInteger(attempt.expires)))) {
        throw new Error('Workflow database attempt lease is inconsistent')
      }
      attempts.set(id, attempt)
    }
    for (const executor of executorRows) {
      const attempt = attempts.get(String(executor.attemptId))
      if (attempt?.dispatched !== 1 || !Number.isSafeInteger(executor.pid) || Number(executor.pid) <= 0) {
        throw new Error('Workflow database executor dispatch is inconsistent')
      }
    }
    let firstIncomplete: number = stages.length
    const currentAttempts = new Set<string>()
    for (let position = 0; position < stageRows.length; position += 1) {
      const stage = stageRows[position]
      const status = String(stage.status)
      if (!stageStatuses.has(status)) throw new Error('Workflow database stage status is invalid')
      if (status !== 'completed' && firstIncomplete === stages.length) firstIncomplete = position
      if (position > firstIncomplete && status !== 'pending') throw new Error('Workflow stage completion order is inconsistent')
      const attemptId = stage.attemptId == null ? undefined : String(stage.attemptId)
      if (status === 'pending') {
        if (attemptId || stage.summary != null) throw new Error('Workflow pending stage has an execution result')
        continue
      }
      const attempt = attemptId && attempts.get(attemptId)
      if (!attempt || attempt.position !== position) throw new Error('Workflow stage attempt is missing or mismatched')
      currentAttempts.add(attemptId)
      const expected = status === 'completed' && attempt.status === 'confirmed' ? 'confirmed' : status
      if (attempt.status !== expected || stage.summary !== attempt.summary
        || (status === 'blocked' && attempt.verification != null)) {
        throw new Error('Workflow stage and attempt results are inconsistent')
      }
    }
    const expectedRun = firstIncomplete === stages.length ? 'completed' : String(stageRows[firstIncomplete].status) === 'pending'
      ? 'ready' : String(stageRows[firstIncomplete].status)
    if (run.status !== expectedRun) throw new Error('Workflow run and stage states are inconsistent')
    for (const attempt of attemptRows) {
      if (currentAttempts.has(String(attempt.id))) continue
      const stage = stageRows[Number(attempt.position)]
      if (!stage.attemptId || (attempt.status !== 'failed'
        && !(attempt.status === 'blocked' && String(attempt.verification ?? '').trim()))) {
        throw new Error('Workflow database has an inconsistent historical attempt')
      }
    }
    const expectedReason = ['blocked', 'failed'].includes(expectedRun) ? String(stageRows[firstIncomplete].summary) : ''
    if (String(run.reason ?? '') !== expectedReason) throw new Error('Workflow run reason is inconsistent')
  }

  list(scope: Scope): string[] {
    return this.db.prepare('SELECT id FROM runs WHERE projectId=? AND cwd=? ORDER BY updatedAt DESC')
      .all(scope.projectId, scope.cwd).map((row) => String(row.id))
  }

  claim(id: string, position: number, attempt: string, instance: string): void {
    requiredText(instance, 'instance')
    const stage = this.db.prepare('SELECT status,attemptId FROM stages WHERE runId=? AND position=?').get(id, position)
    if (!stage || !['pending', 'blocked', 'failed'].includes(String(stage.status))) throw new Error('Workflow stage cannot be claimed')
    if (stage.status === 'blocked') {
      const prior = this.db.prepare('SELECT verification FROM attempts WHERE id=? AND runId=?').get(stage.attemptId, id)
      if (!String(prior?.verification ?? '').trim()) throw new Error('Workflow retry requires a verification summary')
    }
    const now = Date.now()
    this.db.prepare("INSERT INTO attempts(id,runId,position,status,owner,instance,expires,dispatched,startedAt) VALUES(?,?,?,'running',?,?,?,?,?)")
      .run(attempt, id, position, process.pid, instance, now + leaseMs, 0, now)
    const changed = this.db.prepare("UPDATE stages SET status='running',attemptId=?,summary=NULL WHERE runId=? AND position=? AND status=?")
      .run(attempt, id, position, stage.status)
    if (changed.changes !== 1) throw new Error('Workflow stage changed while claiming')
    this.db.prepare("UPDATE runs SET status='running',reason=NULL,updatedAt=? WHERE id=?").run(now, id)
  }

  heartbeat(instance: string): void {
    const now = Date.now()
    this.db.prepare("UPDATE attempts SET expires=? WHERE instance=? AND status='running' AND expires>?").run(now + leaseMs, instance, now)
  }

  validateRun(id: string): void {
    const scope = this.db.prepare('SELECT projectId,cwd FROM runs WHERE id=?').get(id)
    if (!scope) throw new Error('Workflow database run is missing')
    this.read({ projectId: String(scope.projectId), cwd: String(scope.cwd) }, id)
  }

  track(attempt: string, pid: number, identity = processIdentity(pid)): void {
    const result = this.db.prepare(`INSERT INTO workflow_executors(attemptId,pid,processIdentity)
      SELECT id,?,? FROM attempts WHERE id=? AND dispatched=1
      ON CONFLICT(attemptId,pid) DO UPDATE SET processIdentity=excluded.processIdentity`).run(pid, identity, attempt)
    if (result.changes !== 1) {
      throw new Error('Workflow executor cannot be registered before dispatch')
    }
  }

  untrack(attempt: string, pid: number): void {
    // Never erase the only evidence of dispatch when a late exit races recovery.
    this.db.prepare(`DELETE FROM workflow_executors WHERE attemptId=? AND pid=?
      AND EXISTS (SELECT 1 FROM attempts WHERE id=attemptId AND dispatched=1)`).run(attempt, pid)
  }

  requireStopped(id: string): void {
    const records = this.db.prepare(`SELECT attemptId,pid,processIdentity FROM workflow_executors
      JOIN attempts ON attempts.id=attemptId WHERE runId=?`).all(id)
    for (const record of records) {
      const pid = Number(record.pid)
      if (executorStopped(pid, record.processIdentity)) {
        this.untrack(String(record.attemptId), pid)
        continue
      }
      throw new Error('上一次执行器尚未确认退出，请等待退出后再继续。')
    }
  }

  release(instance: string): void {
    this.db.prepare("UPDATE attempts SET expires=0 WHERE instance=? AND status='running'").run(instance)
  }

  expired(): Array<{ id: string; runId: string; dispatched: number }> {
    return this.db.prepare("SELECT id,runId,dispatched FROM attempts WHERE status='running' AND COALESCE(expires,0)<=?")
      .all(Date.now()).map((row) => ({ id: String(row.id), runId: String(row.runId), dispatched: Number(row.dispatched) }))
  }

  markDispatched(id: string, attempt: string, instance: string): void {
    const result = this.db.prepare("UPDATE attempts SET dispatched=1 WHERE id=? AND runId=? AND instance=? AND status='running' AND dispatched=0 AND expires>?")
      .run(attempt, id, instance, Date.now())
    if (result.changes !== 1) throw new Error('Workflow attempt lease expired before dispatch')
  }

  verifyRetry(id: string, attempt: string, summary: string): void {
    const verification = requiredText(summary, 'verification summary').trim().slice(0, 4000)
    const result = this.db.prepare("UPDATE attempts SET verification=? WHERE id=? AND runId=? AND status='blocked'")
      .run(verification, attempt, id)
    if (result.changes !== 1) throw new Error('Workflow blocked attempt changed before verification')
  }

  finish(id: string, attempt: string, status: 'completed' | 'blocked' | 'failed', summary: string, confirm = false, instance?: string): boolean {
    const expected = confirm ? 'blocked' : 'running'
    const current = this.db.prepare('SELECT a.status,a.instance,a.expires,a.dispatched,s.status AS stageStatus,s.position FROM attempts a JOIN stages s ON s.runId=a.runId AND s.position=a.position AND s.attemptId=a.id WHERE a.id=? AND a.runId=?')
      .get(attempt, id)
    if (!current || current.status !== expected || current.stageStatus !== expected) return false
    if ((status !== 'failed' && current.dispatched !== 1) || (confirm && status !== 'completed')) return false
    this.validateRun(id)
    if (!confirm && instance && (current.instance !== instance || Number(current.expires) <= Date.now())) return false
    const text = requiredText(summary, 'attempt summary').trim().slice(0, 4000)
    // A NULL report means the summary already holds the entire available text.
    const report = summary === text ? null : summary
    const now = Date.now()
    const attemptResult = this.db.prepare('UPDATE attempts SET status=?,finishedAt=?,summary=?,verification=?,report=? WHERE id=? AND runId=? AND status=?')
      .run(confirm ? 'confirmed' : status, now, text, confirm ? text : null, report, attempt, id, expected)
    if (attemptResult.changes !== 1) return false
    const stageResult = this.db.prepare('UPDATE stages SET status=?,summary=? WHERE runId=? AND attemptId=? AND status=?')
      .run(status, text, id, attempt, expected)
    if (stageResult.changes !== 1) throw new Error('Workflow stage changed while finishing')
    const ready = status === 'completed' && current.position !== stages.length - 1
    this.db.prepare('UPDATE runs SET status=?,reason=?,updatedAt=? WHERE id=?')
      .run(ready ? 'ready' : status, status === 'completed' ? null : text, now, id)
    return true
  }

  running() {
    return this.db.prepare("SELECT id,runId,owner,instance,expires,dispatched FROM attempts WHERE status='running'").all()
  }

  close(): void { this.db.close() }
}
