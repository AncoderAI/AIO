import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { type StoredRun, WorkflowStore } from '../../research/tauri-spike/workflows/workflow-store'

const roots: string[] = []

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'aio-workflow-store-'))
  roots.push(root)
  const file = join(root, 'workflows.sqlite')
  const scope = { projectId: 'project', cwd: root }
  const run: StoredRun = {
    ...scope,
    id: 'run', workspace: join(root, 'worker'), workspaceId: 'worker-project', identity: 'identity',
    version: 1, digest: 'digest', prompt: 'task', agent: 'codex', status: 'ready', updatedAt: 1,
  }
  const store = new WorkflowStore(file)
  store.transaction(() => store.insert(run))
  return { file, run, scope, store }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('persists leases, dispatch state and the full attempt history', () => {
  const { run, scope, store } = harness()
  store.transaction(() => store.claim(run.id, 0, 'first', 'instance'))
  store.transaction(() => store.markDispatched(run.id, 'first', 'instance'))
  expect(store.transaction(() => store.finish(run.id, 'first', 'failed', 'test failed', false, 'instance'))).toBe(true)
  store.transaction(() => store.claim(run.id, 0, 'second', 'instance'))
  expect(store.transaction(() => store.finish(run.id, 'second', 'completed', 'early', false, 'instance'))).toBe(false)
  store.transaction(() => store.markDispatched(run.id, 'second', 'instance'))
  expect(store.transaction(() => store.finish(run.id, 'second', 'completed', 'fixed', false, 'instance'))).toBe(true)

  expect(store.read(scope, run.id).stages[0]).toMatchObject({
    status: 'completed', summary: 'fixed',
    attempts: [
      { id: 'first', status: 'failed', summary: 'test failed' },
      { id: 'second', status: 'completed', summary: 'fixed' },
    ],
  })
  store.close()
})

it('requires persisted human verification before retrying an unknown result', () => {
  const { run, scope, store } = harness()
  store.transaction(() => store.claim(run.id, 0, 'unknown', 'instance'))
  store.transaction(() => store.markDispatched(run.id, 'unknown', 'instance'))
  store.transaction(() => store.finish(run.id, 'unknown', 'blocked', 'outcome unknown', false, 'instance'))
  expect(() => store.transaction(() => store.claim(run.id, 0, 'retry', 'instance'))).toThrow('verification summary')
  store.transaction(() => store.verifyRetry(run.id, 'unknown', 'inspected worktree and service logs'))
  store.transaction(() => store.claim(run.id, 0, 'retry', 'instance'))
  expect(store.read(scope, run.id).stages[0].attempts?.[0].verification).toBe('inspected worktree and service logs')
  store.close()
})

it('rejects expired or foreign owners at the dispatch and receipt boundaries', () => {
  const { run, store } = harness()
  store.transaction(() => store.claim(run.id, 0, 'attempt', 'instance'))
  expect(() => store.transaction(() => store.markDispatched(run.id, 'attempt', 'other'))).toThrow('lease expired')
  store.db.prepare('UPDATE attempts SET expires=0 WHERE id=?').run('attempt')
  expect(store.expired()).toEqual([{ id: 'attempt', runId: run.id, dispatched: 0 }])
  expect(store.transaction(() => store.finish(run.id, 'attempt', 'completed', 'late', false, 'instance'))).toBe(false)
  store.close()
})

it('fails closed when stage, attempt and run records contradict each other', () => {
  const { run, scope, store } = harness()
  store.transaction(() => store.claim(run.id, 0, 'attempt', 'instance'))
  store.transaction(() => store.markDispatched(run.id, 'attempt', 'instance'))
  store.transaction(() => store.finish(run.id, 'attempt', 'completed', 'ok', false, 'instance'))
  store.db.prepare("UPDATE attempts SET status='failed' WHERE id='attempt'").run()
  expect(() => store.read(scope, run.id)).toThrow('inconsistent')
  store.close()
})

it('fails closed when an executor registration contradicts the dispatch credential', () => {
  const { run, scope, store } = harness()
  store.transaction(() => {
    store.claim(run.id, 0, 'attempt', 'instance')
    store.markDispatched(run.id, 'attempt', 'instance')
    store.track('attempt', process.pid)
  })
  store.db.prepare("UPDATE attempts SET dispatched=0,expires=0 WHERE id='attempt'").run()

  expect(() => store.read(scope, run.id)).toThrow('executor dispatch is inconsistent')
  store.untrack('attempt', process.pid)
  expect(() => store.transaction(() => store.finish(run.id, 'attempt', 'failed', 'safe retry'))).toThrow('executor dispatch is inconsistent')
  expect(store.db.prepare("SELECT status FROM attempts WHERE id='attempt'").get()).toEqual({ status: 'running' })
  store.close()
})

it('rejects executor registration before the durable dispatch boundary', () => {
  const { run, store } = harness()
  store.transaction(() => store.claim(run.id, 0, 'attempt', 'instance'))
  expect(() => store.track('attempt', process.pid)).toThrow('before dispatch')
  expect(store.db.prepare('SELECT * FROM workflow_executors').all()).toEqual([])
  store.close()
})

function registeredExecutor() {
  const data = harness()
  const { store, run } = data
  store.transaction(() => {
    store.claim(run.id, 0, 'attempt', 'instance')
    store.markDispatched(run.id, 'attempt', 'instance')
    store.track('attempt', process.pid)
    store.finish(run.id, 'attempt', 'blocked', 'unknown', false, 'instance')
  })
  return data
}

it.runIf(['linux', 'win32'].includes(process.platform))('releases only a proven reused PID after reopening', () => {
  const { file, run, store } = registeredExecutor()
  store.close()
  const reopened = new WorkflowStore(file)
  try {
    const identity = reopened.db.prepare('SELECT processIdentity FROM workflow_executors').get()?.processIdentity
    expect(identity).toMatch(new RegExp('^' + process.platform + ':'))
    expect(() => reopened.requireStopped(run.id)).toThrow('尚未确认退出')
    const stale = String(identity).replace(/\d$/, (digit) => digit === '1' ? '2' : '1')
    reopened.db.prepare('UPDATE workflow_executors SET processIdentity=?').run(stale)
    reopened.track('attempt', process.pid)
    expect(() => reopened.requireStopped(run.id)).toThrow('尚未确认退出')
    reopened.db.prepare('UPDATE workflow_executors SET processIdentity=?').run(stale)
    reopened.transaction(() => reopened.requireStopped(run.id))
    expect(reopened.db.prepare('SELECT * FROM workflow_executors').all()).toEqual([])
    expect(reopened.db.prepare('SELECT status,dispatched FROM attempts').get()).toEqual({ status: 'blocked', dispatched: 1 })
  } finally {
    reopened.close()
  }
})

it('keeps legacy and malformed identities fenced until the PID is gone', () => {
  const { file, run, store } = registeredExecutor()
  store.db.exec('ALTER TABLE workflow_executors DROP COLUMN processIdentity')
  store.close()
  const reopened = new WorkflowStore(file)
  try {
    expect(reopened.db.prepare('SELECT processIdentity FROM workflow_executors').get()).toEqual({ processIdentity: null })
    expect(() => reopened.requireStopped(run.id)).toThrow('尚未确认退出')
    reopened.db.exec("UPDATE workflow_executors SET processIdentity='unknown'")
    expect(() => reopened.requireStopped(run.id)).toThrow('尚未确认退出')
    const kill = vi.spyOn(process, 'kill')
    kill.mockImplementationOnce(() => { throw Object.assign(new Error(), { code: 'EPERM' }) })
    expect(() => reopened.requireStopped(run.id)).toThrow('尚未确认退出')
    kill.mockImplementationOnce(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
    reopened.requireStopped(run.id)
    expect(reopened.db.prepare('SELECT * FROM workflow_executors').all()).toEqual([])
  } finally {
    vi.restoreAllMocks()
    reopened.close()
  }
})

it('does not promote a valid pre-dispatch lease while recovering an interrupted migration', () => {
  const { file, run, store } = harness()
  store.transaction(() => store.claim(run.id, 0, 'attempt', 'active-instance'))
  store.db.exec('PRAGMA user_version=0')
  store.close()

  const reopened = new WorkflowStore(file)
  expect(reopened.db.prepare("SELECT instance,dispatched FROM attempts WHERE id='attempt'").get()).toEqual({
    instance: 'active-instance', dispatched: 0,
  })
  reopened.close()
})

it('preserves executor contradictions during migration for validation to reject', () => {
  const { file, run, scope, store } = harness()
  store.transaction(() => {
    store.claim(run.id, 0, 'attempt', 'instance')
    store.markDispatched(run.id, 'attempt', 'instance')
    store.track('attempt', process.pid)
  })
  store.db.prepare("UPDATE attempts SET dispatched=0 WHERE id='attempt'").run()
  store.db.exec('PRAGMA user_version=0')
  store.close()

  const reopened = new WorkflowStore(file)
  expect(() => reopened.read(scope, run.id)).toThrow('executor dispatch is inconsistent')
  reopened.close()
})

it('rejects a workflow database created by a newer schema version', () => {
  const { file, store } = harness()
  store.db.exec('DROP INDEX workflow_scope; DROP TABLE workflow_executors; PRAGMA user_version=2')
  store.close()
  const before = readFileSync(file)
  expect(() => new WorkflowStore(file)).toThrow('newer than supported')
  expect(readFileSync(file).equals(before)).toBe(true)
})

it('upgrades v1 attempts without losing summaries and only reports finished attempts', () => {
  const { file, run, scope, store } = harness()
  try {
    store.transaction(() => {
      store.claim(run.id, 0, 'old', 'instance')
      store.finish(run.id, 'old', 'failed', 'legacy summary')
    })
    store.db.exec('ALTER TABLE attempts DROP COLUMN report')
  } finally {
    store.close()
  }
  const reopened = new WorkflowStore(file)
  try {
    expect(reopened.report(scope, 'old')).toBe('legacy summary')
    reopened.transaction(() => reopened.claim(run.id, 0, 'new', 'instance'))
    expect(() => reopened.report(scope, 'new')).toThrow('not found')
    const report = 'x'.repeat(4001)
    reopened.transaction(() => reopened.finish(run.id, 'new', 'failed', report))
    expect(reopened.report(scope, 'new')).toBe(report)
    expect(reopened.read(scope, run.id).reason).toBe(report.slice(0, 4000))
  } finally {
    reopened.close()
  }
})

it('keeps full reports across retries and reopening while scoping access to the project and cwd', () => {
  const { file, run, scope, store } = harness()
  const prefix = 'a'.repeat(4000)
  const report = '  ' + prefix + ' full report\n'
  try {
    store.transaction(() => {
      store.claim(run.id, 0, 'first', 'instance')
      store.finish(run.id, 'first', 'failed', report)
      store.claim(run.id, 0, 'second', 'instance')
      store.markDispatched(run.id, 'second', 'instance')
      store.finish(run.id, 'second', 'completed', prefix)
    })
  } finally {
    store.close()
  }
  const reopened = new WorkflowStore(file)
  try {
    const stage = reopened.read(scope, run.id).stages[0]
    expect(stage.attempts?.[0].truncated).toBe(true)
    expect(stage.attempts?.[0].summary).toBe(prefix)
    expect(stage.attempts?.[1].truncated).toBeFalsy()
    expect(JSON.stringify(stage)).not.toContain('full report')
    expect(reopened.report(scope, 'first')).toBe(report)
    expect(reopened.report(scope, 'second')).toBe(prefix)
    expect(() => reopened.report({ ...scope, projectId: 'other' }, 'first')).toThrow('not found')
    expect(() => reopened.report({ ...scope, cwd: 'other' }, 'first')).toThrow('not found')
    expect(() => reopened.report(scope, 'missing')).toThrow('not found')
  } finally {
    reopened.close()
  }
})

it.each([false, true])('requires dispatch and confirmation evidence (confirmed=%s)', (confirmed) => {
  const { run, scope, store } = harness()
  try {
    store.transaction(() => {
      store.claim(run.id, 0, 'attempt', 'instance')
      store.markDispatched(run.id, 'attempt', 'instance')
      if (confirmed) store.finish(run.id, 'attempt', 'blocked', 'unknown', false, 'instance')
      store.finish(run.id, 'attempt', 'completed', 'checked', confirmed, 'instance')
    })
    store.db.exec(confirmed ? 'UPDATE attempts SET verification=NULL' : 'UPDATE attempts SET dispatched=0')
    expect(() => store.read(scope, run.id)).toThrow('inconsistent')
  } finally {
    store.close()
  }
})

it.each([false, true])('transactionally migrates complete legacy history and an interrupted column upgrade (partial=%s)', (partial) => {
  const root = mkdtempSync(join(tmpdir(), 'aio-workflow-legacy-'))
  roots.push(root)
  const file = join(root, 'workflows.sqlite')
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE runs (id TEXT PRIMARY KEY, projectId TEXT NOT NULL, cwd TEXT NOT NULL, workspace TEXT NOT NULL,
      workspaceId TEXT NOT NULL, identity TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL,
      prompt TEXT NOT NULL, agent TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, updatedAt INTEGER NOT NULL) STRICT;
    CREATE TABLE stages (runId TEXT REFERENCES runs(id), position INTEGER NOT NULL, name TEXT NOT NULL,
      status TEXT NOT NULL, attemptId TEXT UNIQUE, summary TEXT, PRIMARY KEY(runId,position)) STRICT;
    CREATE TABLE attempts (id TEXT PRIMARY KEY, runId TEXT NOT NULL, position INTEGER NOT NULL, status TEXT NOT NULL,
      owner INTEGER NOT NULL, startedAt INTEGER NOT NULL, finishedAt INTEGER, summary TEXT,
      FOREIGN KEY(runId,position) REFERENCES stages(runId,position)) STRICT;
    INSERT INTO runs VALUES('run','project','cwd','worker','worker-project','identity',1,'digest','task','codex','running',NULL,1);
    INSERT INTO stages VALUES('run',0,'plan','running','attempt',NULL);
    INSERT INTO stages VALUES('run',1,'develop','pending',NULL,NULL);
    INSERT INTO stages VALUES('run',2,'test','pending',NULL,NULL);
    INSERT INTO stages VALUES('run',3,'review','pending',NULL,NULL);
    INSERT INTO attempts VALUES('attempt','run',0,'running',123,1,NULL,NULL);

    INSERT INTO runs VALUES('history','project','cwd','worker-2','worker-project-2','identity-2',1,'digest-2','task-2','codex','ready',NULL,2);
    INSERT INTO stages VALUES('history',0,'plan','completed','complete','done');
    INSERT INTO stages VALUES('history',1,'develop','pending',NULL,NULL);
    INSERT INTO stages VALUES('history',2,'test','pending',NULL,NULL);
    INSERT INTO stages VALUES('history',3,'review','pending',NULL,NULL);
    INSERT INTO attempts VALUES('unknown','history',0,'blocked',123,1,2,'outcome unknown');
    INSERT INTO attempts VALUES('complete','history',0,'completed',123,3,4,'done');
  `)
  if (partial) {
    db.exec(`
      ALTER TABLE attempts ADD COLUMN instance TEXT;
      ALTER TABLE attempts ADD COLUMN expires INTEGER;
      ALTER TABLE attempts ADD COLUMN dispatched INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE attempts ADD COLUMN verification TEXT;
    `)
  }
  db.exec("CREATE TRIGGER interrupt BEFORE UPDATE ON attempts BEGIN SELECT RAISE(ABORT,'migration interrupted'); END")
  try {
    expect(() => new WorkflowStore(file)).toThrow('migration interrupted')
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('workflow_scope','workflow_executors')").all()).toEqual([])
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(0)
    expect(db.prepare('PRAGMA table_info(attempts)').all().some((column) => column.name === 'dispatched')).toBe(partial)
    db.exec('DROP TRIGGER interrupt')
  } finally {
    db.close()
  }

  const store = new WorkflowStore(file)
  expect(store.report({ projectId: 'project', cwd: 'cwd' }, 'complete')).toBe('done')
  expect(store.expired()).toEqual([{ id: 'attempt', runId: 'run', dispatched: 1 }])
  expect(store.read({ projectId: 'project', cwd: 'cwd' }, 'history').stages[0]).toMatchObject({
    status: 'completed',
    attempts: [
      { id: 'unknown', status: 'blocked', verification: '旧版历史尝试，未保留核实依据，无法确认是否已核实' },
      { id: 'complete', status: 'completed', summary: 'done' },
    ],
  })
  expect(store.db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 })
  store.close()
})
