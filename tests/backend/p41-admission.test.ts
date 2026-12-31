import { RootBudget } from '../../research/tauri-spike/headless/root-budget'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentWorktreeRecord } from '../../src/types/api'
import { NamedBotTaskService, type NamedBotTaskRunner } from '../../research/tauri-spike/bots/named-bot-tasks'
import { HeadlessWorktreeRecovery, recoveryRoot } from '../../research/tauri-spike/headless/headless-worktree-recovery'
import { OmpHeadlessExecution, type OmpHeadlessOptions } from '../../research/tauri-spike/cli-plugins/omp/headless'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { it } from 'vitest'
import { HeadlessService } from '../../research/tauri-spike/headless/headless-service'
import { HeadlessStartRequests } from '../../research/tauri-spike/headless/headless-start-requests'
import { RootAdmission } from '../../research/tauri-spike/headless/root-admission'

const options = { projectId: 'a', pluginId: 'claude', cwd: '/project', prompt: 'go' }
const root = { scope: 'a', id: 'turn', generation: 1 }

it('rejects stale generations and isolates scopes after reopening the ledger', () => {
  const db = new DatabaseSync(':memory:')
  const gate = new RootAdmission(db)
  gate.stop(root)
  gate.stop(root)
  const reopened = new RootAdmission(db)
  assert.throws(() => reopened.check(root), /cancelled/)
  reopened.check({ ...root, scope: 'b' })
  reopened.check({ ...root, id: 'next' })
  reopened.advance({ ...root, generation: 2 })
  assert.throws(() => reopened.check(root), /stale/)
  assert.throws(() => reopened.stop(root), /stale/)
  reopened.check({ ...root, generation: 2 })
  assert.throws(() => reopened.check({ ...root, generation: 3 }))
  db.close()
})

it('persists before provider cancellation and refuses replay with or without resume', async () => {
  const db = new DatabaseSync(':memory:')
  let launches = 0
  let stops = 0
  const create = () => new HeadlessService({
    admission: new RootAdmission(db),
    authorize: async (_, cwd) => cwd, requireReady: async () => 'claude',
    startCoding: async () => {
      launches++
      return { id: 'session', provider: 'claude', cwd: options.cwd, status: 'running', revision: 1, messages: [] }
    },
    cancelCoding: () => {
      assert.throws(() => new RootAdmission(db).check(root), /cancelled/)
      stops++
      return true
    },
    startOmp: async () => assert.fail(), cancelOmp: async () => false, publish: () => {},
  })
  const service = create()
  const job = await service.start(options, undefined, undefined, undefined, root)
  db.exec('PRAGMA query_only=ON')
  await assert.rejects(service.cancel(job.id))
  assert.equal(stops, 0)
  db.exec('PRAGMA query_only=OFF')
  assert.equal(await service.cancel(job.id), true)
  assert.equal(stops, 1)
  for (const resume of ['session', undefined]) {
    await assert.rejects(create().start({ ...options, resume }, undefined, undefined, undefined, root), /cancelled/)
  }
  await assert.rejects(create().start(options, undefined, undefined, undefined, { ...root, scope: 'b' }), /scope/)
  assert.equal(launches, 1)
  db.close()
})

it('checks again after preparation and keeps missing-session cleanup retryable', async () => {
  const db = new DatabaseSync(':memory:')
  const admission = new RootAdmission(db)
  let calls = 0
  const service = new HeadlessService({
    admission, authorize: async (_, cwd) => cwd, requireReady: async () => 'omp',
    startCoding: async () => assert.fail(), cancelCoding: () => false, cancelOmp: async () => false,
    startOmp: async () => { calls++; throw new Error('session not found') },
    publish: job => { if (calls && job.status === 'running') admission.stop(root) },
  })
  const start = () => service.start({ ...options, pluginId: 'omp' }, undefined, undefined, undefined, root)
  await assert.rejects(start(), /session not found/)
  admission.check(root)
  await assert.rejects(start(), /cancelled/)
  assert.equal(calls, 1)
  db.close()
})

it('does not acknowledge queued cancellation if persistence fails', () => {
  const starts = new HeadlessStartRequests()
  let signal!: AbortSignal
  const request = starts.start(s => { signal = s; return new Promise(() => {}) }, () => { throw new Error('disk') })
  assert.throws(() => starts.cancel(request.requestId), /disk/)
  assert.equal(signal.aborted, false)
  starts.close()
})

it('checks the OMP dispatch after onReady and disposes the runtime', async () => {
  let prompts = 0
  let stopped = false
  const execution = new OmpHeadlessExecution({
    smoke: false, requireSessionPath: async path => path, publishText: () => {},
    agents: {
      startUnattended: async () => ({ runtimeId: 'runtime' }),
      runPromptWithOutcome: async () => { prompts++; return { kind: 'success' } },
      command: async () => ({}),
      stop: async () => { stopped = true },
    } as unknown as OmpHeadlessOptions['agents'],
  })
  let cancelled = false
  const receipt = await execution.start('/project', 'test', undefined, undefined, undefined, undefined,
    () => { cancelled = true }, () => { if (cancelled) throw new Error('cancelled') })
  await assert.rejects(receipt.done, /cancelled/)
  assert.equal(prompts, 0)
  assert.equal(stopped, true)
})

it('keeps the checkpoint identity across resume updates and restart, including legacy v1', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'aio-root-'))
  try {
    const file = join(cwd, 'turn.json')
    const state = new HeadlessWorktreeRecovery(file)
    const now = new Date().toISOString()
    const record: AgentWorktreeRecord = {
      id: 'tree', ownerProjectId: 'owner', projectId: 'a', cwd, branch: 'branch', baseCommit: '1'.repeat(40),
      kind: 'headless', agent: 'claude', status: 'ready', createdAt: now, updatedAt: now, dirty: false, changeCount: 0,
    }
    const db = new DatabaseSync(':memory:')
    const gate = new RootAdmission(db)
    for (const ticket of [root, undefined]) {
      const turn = await state.checkpoint(record, { ...options, pluginId: 'claude', cwd }, ticket)
      const original = recoveryRoot(turn)
      gate.stop(original)
      await state.updateResume('a', 'new-token')
      const [pending] = await new HeadlessWorktreeRecovery(file).list()
      assert.deepEqual(recoveryRoot(pending), original)
      assert.throws(() => new RootAdmission(db).check(recoveryRoot(pending)), /cancelled/)
      await state.clearProject('a')
    }
    db.close()
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

it('fences a named runner during asynchronous preparation before acknowledging stop', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'aio-named-root-'))
  const db = new DatabaseSync(':memory:')
  try {
    const admission = new RootAdmission(db)
    let dispatched = false
    let checked = false
    let ready!: () => void
    const entered = new Promise<void>(resolve => { ready = resolve })
    const runner: NamedBotTaskRunner = async turn => {
      ready()
      await new Promise<void>(resolve => turn.signal.addEventListener('abort', () => resolve(), { once: true }))
      checked = !!turn.checkRoot
      turn.checkRoot?.()
      dispatched = true
      return { text: 'late', resume: 'session' }
    }
    const service = new NamedBotTaskService(join(cwd, 'named.json'),
      { omp: runner, claude: runner, codex: runner, pi: runner, 'grok-build': runner }, undefined, { admission })
    await service.start('owner', cwd, 'a', { task: 'one', agent: 'claude', prompt: 'go', environment: {} })
    await entered
    await service.stop('owner', 'one', 1)
    assert.equal(checked, true)
    assert.equal(dispatched, false)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM roots WHERE cancelled = 1').get()?.n, 1)
    await service.close()
  } finally {
    db.close()
    await rm(cwd, { recursive: true, force: true })
  }
})

it('blocks a stopped capacity waiter without cancelling a different project', async () => {
  const db = new DatabaseSync(':memory:')
  const admission = new RootAdmission(db)
  let calls = 0
  const service = new HeadlessService({
    admission, maxActiveJobs: 1, authorize: async (_, cwd) => cwd, requireReady: async () => 'claude',
    startCoding: async () => {
      calls++
      return { id: 'busy', provider: 'claude', cwd: options.cwd, status: 'running', revision: 1, messages: [] }
    },
    cancelCoding: () => assert.fail(), startOmp: async () => assert.fail(), cancelOmp: async () => false, publish: () => {},
  })
  const busy = await service.start({ ...options, projectId: 'b' })
  const waiting = service.start(options, undefined, undefined, undefined, root)
  assert.equal(await service.cancelProject('a'), true)
  assert.throws(() => admission.check(root), /cancelled/)
  assert.equal(service.get(busy.id).status, 'running')
  service.onCodingSession({ id: 'busy', provider: 'claude', cwd: options.cwd, status: 'idle', revision: 2, messages: [] })
  await assert.rejects(waiting, /cancelled/)
  assert.equal(calls, 1)
  db.close()
})

it('keeps a committed stop after an independent host exits without closing the ledger', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-root-stop-'))
  try {
    const file = join(dir, 'admission.sqlite')
    const entry = pathToFileURL(join(process.cwd(), 'research/tauri-spike/headless/root-admission.ts'))
    const script = [
      'import { RootAdmission } from ' + JSON.stringify(entry.href),
      'const admission = new RootAdmission(process.argv[1])',
      'admission.stop(JSON.parse(process.argv[2]))',
      'process.exit(0)',
    ].join('\n')
    execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script, file, JSON.stringify(root)], {
      windowsHide: true, timeout: 15000,
    })
    const db = new DatabaseSync(file)
    try {
      const reopened = new RootAdmission(db)
      assert.throws(() => reopened.check(root), /cancelled/)
      reopened.check({ ...root, scope: 'other' })
    } finally {
      db.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 20000)

it('enforces the host call limit before dispatch and never trusts CLI evidence from a caller', async () => {
  const db = new DatabaseSync(':memory:')
  const budget = new RootBudget(db)
  const limits = { steps: 1, tokens: 100, durationMs: 60000 }
  let calls = 0
  const service = new HeadlessService({
    admission: new RootAdmission(db), budget,
    authorize: async (_, cwd) => cwd, requireReady: async () => 'claude',
    startCoding: async () => { calls++; throw Error('provider offline') },
    cancelCoding: () => false, cancelOmp: async () => false, startOmp: async () => assert.fail(),
    publish: () => {},
  })
  try {
    await assert.rejects(service.start({ ...options, budget: { ...limits, mode: 'strict' }, controlled: true }), /Uncontrolled/)
    assert.equal(calls, 0)
    const observed = { ...options, budget: { ...limits, mode: 'observe' } }
    await assert.rejects(service.start(observed, undefined, undefined, undefined, root), /provider offline/)
    await assert.rejects(service.start(options, undefined, undefined, undefined, root), /steps/)
    assert.equal(calls, 1)
  } finally { db.close() }
})

it('propagates root cancellation only to live listeners of the matching generation', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const admission = new RootAdmission(db)
    const controller = new AbortController()
    const unrelated = new AbortController()
    admission.onStop(root, () => controller.abort())
    admission.onStop({ ...root, scope: 'B' }, () => unrelated.abort())
    let count = 0
    const release = admission.onStop(root, () => { count++ })
    release()
    admission.stop(root)
    assert.equal(controller.signal.aborted, true)
    assert.equal(unrelated.signal.aborted, false)
    assert.equal(count, 0)
    assert.throws(() => admission.onStop(root, () => {}), /cancelled/)
  } finally { db.close() }
})
