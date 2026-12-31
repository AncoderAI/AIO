import * as identities from '../../research/tauri-spike/workflows/workflow-process-identity'
import { tracingChannel } from 'node:diagnostics_channel'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkflowStore } from '../../research/tauri-spike/workflows/workflow-store'
import { WorkflowEngine, type WorkflowDispatch } from '../../research/tauri-spike/workflows/workflow-engine'

let root: string
let file: string
let scope: { projectId: string; cwd: string }
let workspace: string
const engines: WorkflowEngine[] = []
const input = { agent: 'codex', prompt: 'Add a test' }
const pending: WorkflowDispatch = ({ signal }) => new Promise((_, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason), { once: true })
})
function open(dispatch: WorkflowDispatch = pending) {
  const engine = new WorkflowEngine(file, dispatch, async () => ({ cwd: workspace, projectId: 'assigned' }))
  engines.push(engine)
  return engine
}
function sql(query: string) {
  const db = new DatabaseSync(file)
  try { db.exec(query) } finally { db.close() }
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aio-workflow-'))
  file = join(root, 'workflows.sqlite')
  scope = { cwd: root, projectId: 'project' }
  workspace = join(root, 'worker')
  mkdirSync(workspace)
})
afterEach(() => {
  for (const engine of engines.splice(0)) engine.close()
  rmSync(root, { recursive: true, force: true })
})

it('retries a busy heartbeat and fences an expired job while writes are blocked', async () => {
  const dispatch = vi.fn(pending)
  const engine = open(dispatch)
  const run = await engine.start(scope, input)
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
  const heartbeat = vi.spyOn(WorkflowStore.prototype, 'heartbeat')
  const busy = Object.assign(new Error('database is locked'), { errcode: 5 })
  try {
    heartbeat.mockImplementationOnce(() => { throw busy })
    engine.recoverInterrupted()
    expect(heartbeat).toHaveBeenCalledTimes(2)
    expect(dispatch.mock.calls[0][0].signal.aborted).toBe(false)
    sql('UPDATE attempts SET expires=0')
    heartbeat.mockImplementation(() => { throw busy })
    engine.recoverInterrupted()
    expect(heartbeat.mock.calls.length).toBeLessThanOrEqual(5)
    expect(dispatch.mock.calls[0][0].signal.aborted).toBe(true)
    expect(engine.checkpoint(run.id, run.stages[0].attemptId!, 'completed', 'late')).toBe(false)
  } finally { heartbeat.mockRestore() }
  engine.recoverInterrupted()
  expect(engine.list(scope)[0].status).toBe('blocked')
})

it('retries a busy completion without replaying the stage or poisoning the engine', async () => {
  const dispatch = vi.fn(async () => 'AIO status: completed\nreport')
  const engine = open(dispatch)
  const busy = () => { throw Object.assign(new Error('database is locked'), { errcode: 5 }) }
  const finish = vi.spyOn(WorkflowStore.prototype, 'finish').mockImplementationOnce(busy).mockImplementationOnce(busy)
  try {
    await engine.start(scope, input)
    await vi.waitFor(() => expect(engine.list(scope)[0].status).toBe('ready'))
    expect(dispatch).toHaveBeenCalledOnce()
    expect(finish).toHaveBeenCalledTimes(3)
    expect(engine.list(scope)[0].stages[0].summary).toBe('report')
  } finally { finish.mockRestore() }
})

it('keeps the executor fence until a busy exit write can be retried after lease loss', async () => {
  const dispatch = vi.fn(pending)
  const engine = open(dispatch)
  await engine.start(scope, input)
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
  sql('UPDATE attempts SET expires=0')
  const writer = new DatabaseSync(file)
  const untrack = vi.spyOn(WorkflowStore.prototype, 'untrack').mockImplementationOnce(() => {
    throw Object.assign(new Error('database is locked'), { errcode: 5 })
  })
  try {
    writer.exec('BEGIN IMMEDIATE')
    engine.recoverInterrupted()
    expect(dispatch.mock.calls[0][0].signal.aborted).toBe(true)
    await new Promise(resolve => setImmediate(resolve))
    expect(writer.prepare('SELECT pid FROM workflow_executors').all()).toHaveLength(1)
    writer.exec('ROLLBACK')
    engine.recoverInterrupted()
    expect(writer.prepare('SELECT pid FROM workflow_executors').all()).toHaveLength(0)
    expect(engine.list(scope)[0].status).toBe('blocked')
  } finally {
    untrack.mockRestore()
    writer.close()
  }
})

it('keeps loaded history across lease renewals and unrelated project updates', async () => {
  const engine = open()
  await engine.start(scope, input)
  const { revision } = engine.page(scope, {})
  engine.recoverInterrupted()
  await engine.start({ ...scope, projectId: 'other' }, input)
  expect(engine.page(scope, { revision }).unchanged).toBe(true)
})

it('pages tied timestamps under a reserved writer and invalidates revisions across connections', async () => {
  const engine = open(async () => 'AIO status: completed\nok')
  for (let i = 0; i < 11; i++) await engine.start(scope, input)
  await vi.waitFor(() => expect(engine.list(scope).every(run => run.status === 'ready')).toBe(true))
  sql('UPDATE runs SET updatedAt=1')
  const writer = new DatabaseSync(file)
  try {
    writer.exec('BEGIN IMMEDIATE')
    const first = engine.page(scope, {})
    expect(first.runs).toHaveLength(10)
    expect(first.nextCursor).toBeTruthy()
    const second = engine.page(scope, { cursor: first.nextCursor, revision: first.revision })
    expect(second.nextCursor).toBeUndefined()
    expect(new Set([...first.runs, ...second.runs].map(run => run.id)).size).toBe(11)
    expect(engine.page(scope, { revision: first.revision })).toMatchObject({ unchanged: true, runs: [] })
    writer.exec('UPDATE runs SET updatedAt=2; COMMIT')
    const changed = engine.page(scope, { revision: first.revision })
    expect(changed.revision).not.toBe(first.revision)
    expect(changed.runs).toHaveLength(10)
    expect(engine.page({ ...scope, projectId: 'other' }, {}).runs).toEqual([])
  } finally { writer.close() }
})

it('scopes manual review, rechecks rollback safety and acknowledges without deleting files', async () => {
  const rollback = vi.fn(async (): Promise<void> => { throw new Error('modified') })
  const engine = new WorkflowEngine(file, pending, async () => scope, undefined, { create: vi.fn(), rollback })
  engines.push(engine)
  const db = new DatabaseSync(file)
  try {
    for (const id of ['retry', 'keep']) {
      db.prepare("INSERT INTO workspace_intents VALUES(?,?,?,?,'manual-review',?)")
        .run(id, scope.projectId, scope.cwd, JSON.stringify({ worktree: { cwd: workspace } }), Number.MAX_SAFE_INTEGER)
    }
  } finally { db.close() }
  expect(engine.page(scope, {}).issues).toHaveLength(2)
  for (const other of [{ ...scope, projectId: 'other' }, { ...scope, cwd: workspace }]) {
    expect(engine.page(other, {}).issues).toEqual([])
    await expect(engine.resolveIssue(other, 'keep', 'acknowledge')).rejects.toThrow()
    await expect(engine.resolveIssue(other, 'retry', 'retry')).rejects.toThrow()
  }
  await engine.resolveIssue(scope, 'keep', 'acknowledge')
  expect(rollback).not.toHaveBeenCalled()
  await expect(engine.resolveIssue(scope, 'retry', 'retry')).rejects.toThrow('modified')
  expect(engine.page(scope, {}).issues).toMatchObject([{ id: 'retry', workspace }])
  rollback.mockImplementationOnce(async () => {})
  await engine.resolveIssue(scope, 'retry', 'retry')
  expect(engine.page(scope, {}).issues).toEqual([])
  await expect(engine.resolveIssue(scope, 'retry', 'retry')).rejects.toThrow()
  expect(rollback).toHaveBeenCalledTimes(2)
})

it('passes full reports to the next stage and points oversized prompts to the original attempt', async () => {
  const report = 'a'.repeat(5000) + 'plan tail'
  const large = 'b'.repeat(65536) + 'develop tail'
  const dispatch = vi.fn<WorkflowDispatch>()
    .mockResolvedValueOnce('AIO status: completed\n' + report)
    .mockResolvedValueOnce('AIO status: completed\n' + large)
  const engine = open(dispatch)
  const run = await engine.start(scope, input)
  const attemptId = run.stages[0].attemptId!
  await vi.waitFor(() => expect(engine.list(scope)[0].status).toBe('ready'))
  expect(engine.report(scope, attemptId)).toBe(report)
  expect(engine.page(scope, {}).runs[0].stages[0].attempts?.[0].truncated).toBe(true)
  expect(() => engine.report({ ...scope, projectId: 'other' }, attemptId)).toThrow()
  const next = await engine.resume(scope, run.id, { action: 'continue', attemptId })
  await vi.waitFor(() => expect(engine.list(scope)[0].status).toBe('ready'))
  expect(dispatch.mock.calls[1][0].prompt).toContain(report)
  expect(engine.report(scope, next.stages[1].attemptId!)).toBe(large)
  await expect(engine.resume(scope, run.id, { action: 'continue', attemptId: next.stages[1].attemptId }))
    .rejects.toThrow(/超.*原文/)
  expect(dispatch).toHaveBeenCalledTimes(2)
  expect(engine.list(scope)[0].status).toBe('ready')
})

it('fences a delayed creator when its own recovery pass has already claimed the intent', async () => {
  const rollback = vi.fn(async () => {})
  let engine: WorkflowEngine
  engine = new WorkflowEngine(file, pending, async () => scope, undefined, {
    async create(_, __, save) {
      save('intent')
      sql('UPDATE workspace_intents SET expires=0')
      engine.recoverInterrupted()
      return { cwd: workspace, projectId: 'assigned' }
    },
    rollback,
  })
  engines.push(engine)
  await expect(engine.start(scope, input)).rejects.toThrow('lease lost')
  expect(rollback).toHaveBeenCalledTimes(1)
  expect(engine.list(scope)).toEqual([])
})

it('quarantines a modified orphan across restarts without stopping unrelated work', async () => {
  const rollback = vi.fn(async () => { throw new Error('modified workspace') })
  const provision = {
    async create(_: unknown, __: string, save: (data: string) => void) {
      save('new')
      return { cwd: workspace, projectId: 'assigned' }
    },
    rollback,
  }
  open().close()
  sql("INSERT INTO workspace_intents VALUES('old','other','folder','dirty','dead',0)")
  for (let i = 0; i < 2; i++) {
    const engine = new WorkflowEngine(file, pending, async () => scope, undefined, provision)
    engines.push(engine)
    await new Promise(resolve => setImmediate(resolve))
    engine.recoverInterrupted()
    expect(engine.list(scope)).toEqual([])
    if (i === 1) expect((await engine.start(scope, input)).status).toBe('running')
    engine.close()
  }
  expect(rollback).toHaveBeenCalledTimes(1)
  const db = new DatabaseSync(file)
  try {
    expect(db.prepare('SELECT data FROM workspace_intents WHERE id=?').get('old')).toMatchObject({ data: 'dirty' })
  } finally { db.close() }
})

it('restarts after every commit and executes each approved stage exactly once', async () => {
  const dispatch = vi.fn<WorkflowDispatch>(async () => 'AIO status: completed\nverified')
  let engine = open(dispatch)
  let run = await engine.start(scope, input)
  for (const [i, stage] of run.stages.entries()) {
    await vi.waitFor(() => expect(engine.list(scope)[0].stages[i].status).toBe('completed'))
    engine.close()
    engine = open(dispatch)
    run = engine.list(scope)[0]
    expect(dispatch).toHaveBeenCalledTimes(i + 1)
    expect(dispatch.mock.calls[i][0].prompt).toContain('stage: ' + stage.name)
    expect(run.stages[i].summary).toBe('verified')
    const cursor = { action: 'continue', attemptId: run.stages[i].attemptId }
    if (i < 3) {
      const other = open(dispatch)
      const results = await Promise.allSettled([engine.resume(scope, run.id, cursor), other.resume(scope, run.id, cursor)])
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      await expect(engine.resume(scope, run.id, cursor)).rejects.toThrow()
    } else {
      expect(run.status).toBe('completed')
      await expect(engine.resume(scope, run.id, cursor)).rejects.toThrow()
    }
  }
})

it('blocks a lost receipt and requires scoped manual confirmation before advancing', async () => {
  const dispatch = vi.fn(pending)
  const first = open(dispatch)
  const run = await first.start(scope, input)
  const attemptId = run.stages[0].attemptId!
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
  expect(open().list(scope)[0].status).toBe('running')
  first.close()
  const next = open()
  expect(next.list(scope)[0].status).toBe('blocked')
  expect(next.list({ ...scope, projectId: 'other' })).toEqual([])
  expect(first.checkpoint(run.id, attemptId, 'completed', 'late')).toBe(false)
  await expect(next.resume(scope, run.id, { action: 'continue', attemptId })).rejects.toThrow()
  await expect(next.resume(scope, run.id, { action: 'confirm', attemptId })).rejects.toThrow()
  const action = { action: 'confirm', verified: true, attemptId, summary: 'checked on disk' }
  await expect(next.resume({ ...scope, projectId: 'other' }, run.id, action)).rejects.toThrow()
  expect((await next.resume(scope, run.id, action)).status).toBe('ready')
  await expect(next.resume(scope, run.id, action)).rejects.toThrow()
})

it('rejects duplicate and obsolete reports even when retrying the same stage', async () => {
  const dispatch = vi.fn<WorkflowDispatch>(async () => 'AIO status: failed\nfailed test')
  const engine = open(dispatch)
  const run = await engine.start(scope, input)
  const attempt = run.stages[0].attemptId!
  await vi.waitFor(() => expect(engine.list(scope)[0].status).toBe('failed'))
  dispatch.mockImplementationOnce(pending)
  const retry = await engine.resume(scope, run.id, { action: 'retry', attemptId: attempt })
  expect(engine.checkpoint(run.id, attempt, 'completed', 'late')).toBe(false)
  const second = retry.stages[0].attemptId!
  expect(second).not.toBe(attempt)
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2))
  expect(engine.checkpoint(run.id, second, 'completed', 'ok')).toBe(true)
  expect(engine.checkpoint(run.id, second, 'completed', 'duplicate')).toBe(false)
  expect(engine.list(scope)[0].stages[0].summary).toBe('ok')
})

it('never dispatches on a failed claim, rolls back a failed receipt and blocks on restart', async () => {
  const dispatch = vi.fn<WorkflowDispatch>(async () => 'AIO status: completed\nexternal edit')
  const engine = open(dispatch)
  sql("CREATE TRIGGER full BEFORE INSERT ON attempts BEGIN SELECT RAISE(ABORT,'database or disk is full'); END")
  await expect(engine.start(scope, input)).rejects.toThrow('disk is full')
  expect(engine.list(scope)).toEqual([])
  expect(dispatch).not.toHaveBeenCalled()
  sql("DROP TRIGGER full; CREATE TRIGGER full BEFORE UPDATE OF status ON attempts BEGIN SELECT RAISE(ABORT,'database or disk is full'); END")
  await engine.start(scope, input)
  await vi.waitFor(() => expect(() => engine.list(scope)).toThrow('disk is full'))
  engine.close()
  sql('DROP TRIGGER full')
  expect(open(dispatch).list(scope)[0].status).toBe('blocked')
  expect(dispatch).toHaveBeenCalledTimes(1)
})

it('blocks a child registration failure even if cancellation is ignored and success is reported', async () => {
  const child = { pid: process.pid + 1, kill: vi.fn() }
  const dispatch = vi.fn<WorkflowDispatch>(async () => {
    tracingChannel('child_process.spawn').end.publish({ process: child })
    return 'AIO status: completed\nignored abort'
  })
  const engine = open(dispatch)
  sql(`CREATE TRIGGER reject_child BEFORE INSERT ON workflow_executors
    WHEN NEW.pid != ${process.pid} BEGIN SELECT RAISE(ABORT,'failed tracking'); END`)
  const run = await engine.start(scope, input)
  const attemptId = run.stages[0].attemptId!
  await vi.waitFor(() => expect(child.kill).toHaveBeenCalledOnce())
  expect(dispatch.mock.calls[0][0].signal.aborted).toBe(true)
  expect(engine.checkpoint(run.id, attemptId, 'completed', 'late')).toBe(false)
  expect(engine.list(scope)[0]).toMatchObject({ status: 'blocked', reason: expect.stringContaining('failed tracking') })
  engine.close()
  const next = open()
  await expect(next.resume(scope, run.id, { action: 'retry', attemptId })).rejects.toThrow('核实')
  expect(next.list(scope)[0].status).toBe('blocked')
})

it('refuses corrupt databases, changed definitions, inputs and missing workspaces', async () => {
  writeFileSync(file, 'not a sqlite database')
  expect(() => open()).toThrow()
  rmSync(file)
  const engine = open(async () => 'AIO status: completed\nok')
  const run = await engine.start(scope, input)
  const attemptId = run.stages[0].attemptId!
  await vi.waitFor(() => expect(engine.list(scope)[0].status).toBe('ready'))
  const resume = () => engine.resume(scope, run.id, { action: 'continue', attemptId })
  sql('UPDATE runs SET version=2')
  await expect(resume()).rejects.toThrow('version')
  sql("UPDATE runs SET version=1,prompt='changed'")
  await expect(resume()).rejects.toThrow('input')
  rmSync(workspace, { recursive: true })
  await expect(resume()).rejects.toThrow('ENOENT')
})

it.each(['unstructured response', 'AIO status: completed\n '])('does not trust malformed outcomes: %s', async (result) => {
  const engine = open(async () => result)
  await engine.start(scope, input)
  await vi.waitFor(() => expect(engine.list(scope)[0].status).toBe('blocked'))
})

it('requires explicit desktop verification to retry an uncertain attempt and retains evidence', async () => {
  const dispatch = vi.fn<WorkflowDispatch>(async () => { throw new Error('lost receipt') })
  const engine = open(dispatch)
  const run = await engine.start(scope, input)
  await vi.waitFor(() => expect(engine.list(scope)[0].status).toBe('blocked'))
  const cursor = { action: 'retry', attemptId: run.stages[0].attemptId }
  for (const fields of [{}, { verified: true, summary: '   ' }, { summary: 'checked disk' }]) {
    await expect(engine.resume(scope, run.id, { ...cursor, ...fields })).rejects.toThrow()
  }
  const verified = { ...cursor, verified: true, summary: 'checked disk' }
  await expect(engine.resume(scope, run.id, verified, false)).rejects.toThrow()
  expect(dispatch).toHaveBeenCalledOnce()
  const retry = await engine.resume(scope, run.id, verified)
  expect(retry.stages[0].attempts?.[0].verification).toBe('checked disk')
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2))
})

it('fences expired leases regardless of PID and distinguishes pre-dispatch interruption', async () => {
  const engine = new WorkflowEngine(file, pending, async () => scope, undefined, undefined, true)
  engines.push(engine)
  const run = await engine.start(scope, input)
  const next = open()
  expect(engine.checkpoint(run.id, run.stages[0].attemptId!, 'completed', 'early')).toBe(false)
  expect(next.list(scope)[0].status).toBe('running')
  await expect(next.resume(scope, run.id, { action: 'continue', attemptId: run.stages[0].attemptId })).rejects.toThrow()
  sql('UPDATE attempts SET expires=0')
  next.recoverInterrupted()
  expect(next.list(scope)[0].status).toBe('failed')
  expect(engine.checkpoint(run.id, run.stages[0].attemptId!, 'completed', 'late')).toBe(false)
})

it('cancels a remotely revoked job and fences verified retries until the runner settles', async () => {
  let finish!: (result: string) => void
  const dispatch = vi.fn<WorkflowDispatch>(() => new Promise((resolve) => { finish = resolve }))
  const first = open(dispatch)
  const run = await first.start(scope, input)
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
  const next = open()
  sql('UPDATE attempts SET expires=0')
  next.recoverInterrupted()
  const retry = { action: 'retry', attemptId: run.stages[0].attemptId, verified: true, summary: 'checked' }
  await expect(next.resume(scope, run.id, retry)).rejects.toThrow('退出')
  first.recoverInterrupted()
  expect(dispatch.mock.calls[0][0].signal.aborted).toBe(true)
  await expect(next.resume(scope, run.id, retry)).rejects.toThrow('退出')
  finish('AIO status: completed\nlate')
  expect((await next.resume(scope, run.id, retry)).status).toBe('running')
})

it('retains contradictory records instead of rewriting them during recovery', async () => {
  const engine = open()
  await engine.start(scope, input)
  sql("UPDATE attempts SET expires=0; UPDATE runs SET status='ready'")
  expect(() => open()).toThrow('inconsistent')
  expect(() => engine.list(scope)).toThrow('inconsistent')
})

it('refuses a substituted workspace after waiting for capacity', async () => {
  let identity = 'original'
  const execute = vi.fn()
  const engine = new WorkflowEngine(file, async ({ beforeDispatch }) => {
    identity = 'replaced'
    await beforeDispatch()
    execute()
    return 'AIO status: completed\nok'
  }, async () => scope, async () => identity, undefined, true)
  engines.push(engine)
  await engine.start(scope, input)
  await vi.waitFor(() => expect(engine.list(scope)[0].reason).toContain('identity changed'))
  expect(engine.list(scope)[0].status).toBe('failed')
  expect(execute).not.toHaveBeenCalled()
})

it('persists intent before side effects and compensates a failed claim', async () => {
  const rollback = vi.fn(async () => {})
  const create = vi.fn(async (_scope, _id, record) => {
    record('owned')
    return scope
  })
  const engine = new WorkflowEngine(file, pending, async () => scope, undefined, { create, rollback })
  engines.push(engine)
  sql("CREATE TRIGGER full BEFORE INSERT ON attempts BEGIN SELECT RAISE(ABORT,'disk full'); END")
  await expect(engine.start(scope, input)).rejects.toThrow('disk full')
  expect(rollback).toHaveBeenCalledWith(scope, expect.any(String), 'owned')
  expect(engine.list(scope)).toEqual([])
  sql("INSERT INTO workspace_intents VALUES('interrupted','project','path','orphan','old',0)")
  engine.recoverInterrupted()
  expect(rollback).toHaveBeenCalledWith({ projectId: 'project', cwd: 'path' }, 'interrupted', 'orphan')
})

it('resolves host identity before claiming a lease and keeps an unknown host fenced', async () => {
  const engine = open()
  const lookup = vi.spyOn(identities, 'hostIdentity').mockImplementationOnce(async () => {
    const db = new DatabaseSync(file)
    try {
      db.exec('BEGIN IMMEDIATE')
      expect(db.prepare('SELECT * FROM attempts').all()).toEqual([])
    } finally { db.close() }
    return null
  })
  try {
    await engine.start(scope, input)
    expect(lookup).toHaveBeenCalledOnce()
    await vi.waitFor(() => {
      const db = new DatabaseSync(file)
      try {
        expect(db.prepare('SELECT pid,processIdentity FROM workflow_executors').all())
          .toEqual([{ pid: process.pid, processIdentity: null }])
      } finally { db.close() }
    })
  } finally { lookup.mockRestore() }
})
