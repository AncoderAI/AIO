import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { CapacityLease } from '../../research/tauri-spike/platform/adaptive-capacity'
import { NamedBotTaskService, type NamedBotTaskRunner } from '../../research/tauri-spike/bots/named-bot-tasks'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))) })

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), 'aio-result-ledger-'))
  directories.push(cwd)
  const file = join(cwd, 'tasks.json')
  const run = vi.fn<NamedBotTaskRunner>(async ({ prompt }) => ({ resume: 'native', text: prompt }))
  const runners = { omp: run, pi: run, claude: run, codex: run, 'grok-build': run }
  const workspace = { version: 1 as const, kind: 'directory' as const, realPath: cwd, device: 'dev', inode: 'ino', birthtimeMs: 100 }
  const resolveWorkspace = async () => workspace
  const task = { ownerId: 'owner', task: 'review', agent: 'pi', resume: 'native', generation: 2,
    cwd, model: 'selected', status: 'running', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
  return { cwd, file, run, runners, workspace, resolveWorkspace, task }
}

it.each(['start', 'continue'] as const)('checks the saved branch after capacity for %s', async (action) => {
  const { cwd, file, runners, run, workspace } = await fixture()
  let branch = 'main'
  const resolveWorkspace = async () => ({
    ...workspace, kind: 'git' as const, git: { root: cwd, gitDir: cwd, commonDir: cwd, branch },
  })
  const release = vi.fn()
  const onSettled = vi.fn()
  const service = new NamedBotTaskService(file, runners, resolveWorkspace, {}, {
    async acquire() {
      branch = 'other'
      return { requestId: 'lease', release, runYielded: (work) => work() }
    },
  })
  const input = { task: 'review', agent: 'pi' as const, prompt: 'one', environment: {} }
  if (action === 'continue') {
    const first = new NamedBotTaskService(file, runners, resolveWorkspace)
    await first.start('owner', cwd, 'project', input)
    await first.waitForProject('project')
    run.mockClear()
    await service.continue('owner', 'review', 'two', { onSettled })
  } else {
    await service.start('owner', cwd, 'project', { ...input, onSettled })
  }
  await service.waitForProject('project')
  expect(run).not.toHaveBeenCalled()
  expect(release).toHaveBeenCalledOnce()
  expect(onSettled).toHaveBeenCalledOnce()
  const reopened = new NamedBotTaskService(file, runners, resolveWorkspace)
  expect((await reopened.listResults('owner')).at(-1)).toMatchObject({
    status: 'failed', error: expect.stringContaining('changed branches'), canContinue: false,
  })
})

it.each(['start', 'continue'] as const)('cancels queued %s without interrupting running work', async (action) => {
  const { cwd, file, runners, run, resolveWorkspace } = await fixture()
  const controller = new AbortController()
  const onSettled = vi.fn()
  const options = { admissionSignal: controller.signal, onSettled }
  const service = new NamedBotTaskService(file, runners, resolveWorkspace, {}, {
    acquire: ({ signal }) => new Promise<CapacityLease>((_, reject) => {
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
    }),
  })
  const input = { task: 'review', agent: 'pi' as const, prompt: 'one', environment: {} }
  if (action === 'continue') {
    const first = new NamedBotTaskService(file, runners, resolveWorkspace)
    const active = new AbortController()
    run.mockImplementationOnce(async ({ signal }) => {
      active.abort()
      expect(signal.aborted).toBe(false)
      return { resume: 'native', text: 'done' }
    })
    await first.start('owner', cwd, 'project', { ...input, admissionSignal: active.signal })
    await first.waitForProject('project')
    expect(await first.get('owner', 'review')).toMatchObject({ status: 'idle' })
    run.mockClear()
    await service.continue('owner', 'review', 'two', options)
  } else {
    await service.start('owner', cwd, 'project', { ...input, ...options })
  }
  controller.abort(new Error('Authorization revoked'))
  await service.waitForProject('project')
  expect(run).not.toHaveBeenCalled()
  expect(onSettled).toHaveBeenCalledOnce()
  expect((await service.listResults('owner')).at(-1)).toMatchObject({
    status: 'failed', error: 'Authorization revoked', canContinue: action === 'continue',
  })
})

it('preserves a completed round when admission is revoked before the next one', async () => {
  const { cwd, file, runners, run, resolveWorkspace } = await fixture()
  const controller = new AbortController()
  const service = new NamedBotTaskService(file, runners, resolveWorkspace)
  run.mockImplementationOnce(async () => {
    controller.abort(new Error('Authorization revoked'))
    return { resume: 'native', text: 'one' }
  })
  await service.start('owner', cwd, 'project', {
    task: 'review', agent: 'pi', prompt: '/loop 2 work', environment: {}, admissionSignal: controller.signal,
  })
  await service.waitForProject('project')
  expect(run).toHaveBeenCalledOnce()
  expect(await service.listResults('owner')).toMatchObject([{ status: 'interrupted', canContinue: true }])
  const reopened = new NamedBotTaskService(file, runners, resolveWorkspace)
  await reopened.continue('owner', 'review', '/resume-rounds')
  await reopened.waitForProject('project')
  expect(run).toHaveBeenCalledTimes(2)
  expect(run.mock.calls[1][0]).toMatchObject({ resume: 'native', prompt: 'Round 2 of 2. Perform this iteration once.\n\nwork' })
})

it('checks admission again after workspace verification and releases capacity', async () => {
  const { cwd, file, runners, run, workspace } = await fixture()
  const controller = new AbortController()
  const release = vi.fn()
  let acquired = false
  const service = new NamedBotTaskService(file, runners, async () => {
    if (acquired) controller.abort()
    return workspace
  }, {}, {
    async acquire() {
      acquired = true
      return { requestId: 'lease', release, runYielded: (work) => work() }
    },
  })
  await service.start('owner', cwd, 'project', {
    task: 'review', agent: 'pi', prompt: 'one', environment: {}, admissionSignal: controller.signal,
  })
  await service.waitForProject('project')
  expect(run).not.toHaveBeenCalled()
  expect(release).toHaveBeenCalledOnce()
  expect(await service.get('owner', 'review')).toMatchObject({ status: 'failed' })
})

it('requires explicit continuation after restart for an admitted CLI turn', async () => {
  const { task, workspace, runners, run, resolveWorkspace, file } = await fixture()
  const ownerId = 'cli:owner'
  await writeFile(file, JSON.stringify({ version: 2, tasks: [
    { ...task, ownerId, projectId: 'project', phase: 'admitted', previous: [], prompt: 'old',
      recoveryId: 'generation-two', startedAt: task.updatedAt, workspace },
  ] }))
  const restoreEnvironment = vi.fn(() => ({ environment: {}, release: vi.fn() }))
  const service = new NamedBotTaskService(file, runners, resolveWorkspace, { restoreEnvironment })
  await service.recoverInterrupted()
  expect(restoreEnvironment).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
  expect(await service.listResults(ownerId)).toMatchObject([{ status: 'interrupted', canContinue: true }])
  await service.continue(ownerId, 'review', 'authorized')
  await service.waitForProject('project')
  expect(run).toHaveBeenCalledOnce()
  expect(run.mock.calls[0][0]).toMatchObject({ prompt: 'authorized', resume: 'native' })
})

it('preserves both generations, stable result IDs and owner isolation after reopening', async () => {
  const { cwd, file, run, runners, resolveWorkspace } = await fixture()
  const changed = vi.fn()
  const first = new NamedBotTaskService(file, runners, resolveWorkspace, { onResultsChanged: changed })
  await first.start('owner', cwd, 'project', { task: 'review', agent: 'pi', model: 'selected', prompt: 'one', environment: {} })
  await first.waitForProject('project')
  await first.continue('owner', 'review', 'two')
  await first.waitForProject('project')
  expect(run.mock.calls[0][0].recoveryId).not.toBe(run.mock.calls[1][0].recoveryId)
  const results = await first.listResults('owner')
  expect(results).toMatchObject([
    { generation: 1, result: 'one', status: 'completed', canContinue: false },
    { generation: 2, result: 'two', model: 'selected', status: 'completed', canContinue: true },
  ])
  expect(new Set(results.map(({ id }) => id)).size).toBe(2)
  expect(changed).toHaveBeenCalledTimes(2)
  const reopened = new NamedBotTaskService(file, runners)
  expect(await reopened.listResults('owner')).toEqual(results)
  expect(await reopened.listResults('other')).toEqual([])
})

it('migrates legacy terminal and interrupted records once, preserving invalid source files', async () => {
  const { task, runners, file } = await fixture()
  await writeFile(file, JSON.stringify({ version: 1, tasks: [
    task, { ...task, task: 'done', status: 'idle', lastResult: 'done result' },
    { ...task, task: 'error', status: 'failed', error: 'provider failed' },
  ] }))
  const reopened = new NamedBotTaskService(file, runners)
  const entries = await reopened.listResults('owner')
  expect(entries.map((entry) => entry.status).sort()).toEqual(['completed', 'failed', 'interrupted'])
  expect(JSON.parse(await readFile(file, 'utf8')).version).toBe(2)
  expect(await new NamedBotTaskService(file, runners).listResults('owner')).toEqual(entries)
  const broken = '{"version":1,"tasks":[{}]}'
  await writeFile(file, broken)
  await expect(new NamedBotTaskService(file, runners).recoverInterrupted()).rejects.toThrow(/invalid record/)
  expect(await readFile(file, 'utf8')).toBe(broken)
})

it.each(['admitted', 'dispatched'] as const)('recovers %s continuation without duplicate execution', async (phase) => {
  const { task, workspace, runners, run, resolveWorkspace, file } = await fixture()
  await writeFile(file, JSON.stringify({ version: 2, tasks: [
    { ...task, projectId: 'project', phase, previous: [], prompt: 'continue', recoveryId: 'generation-two', startedAt: task.updatedAt, workspace },
  ] }))
  const reconcile = vi.fn(async () => ({ result: 'verified native result' }))
  const release = vi.fn()
  run.mockImplementation(async (turn) => {
    expect(JSON.parse(await readFile(file, 'utf8')).tasks[0].phase).toBe('dispatched')
    expect(turn).toMatchObject({ resume: 'native', model: 'selected', prompt: 'continue', recoveryId: 'generation-two' })
    return { text: 'resumed admitted turn', resume: 'native' }
  })
  const service = new NamedBotTaskService(file, runners, resolveWorkspace, { reconcile,
    restoreEnvironment: () => ({ environment: { AIO_BOT_CAPABILITY: 'fresh' }, release }),
  })
  await Promise.all([service.recoverInterrupted(), service.recoverInterrupted()])
  await service.waitForProject('project')
  expect(run).toHaveBeenCalledTimes(phase === 'admitted' ? 1 : 0)
  expect(release).toHaveBeenCalledTimes(phase === 'admitted' ? 1 : 0)
  expect(await service.listResults('owner')).toMatchObject([{ status: 'completed', generation: 2,
    result: phase === 'admitted' ? 'resumed admitted turn' : 'verified native result' }])
})

it('keeps the full verified UTF-8 result after reopening without rerunning the task', async () => {
  const { task, workspace, runners, run, resolveWorkspace, file } = await fixture()
  await writeFile(file, JSON.stringify({ version: 2, tasks: [
    { ...task, previous: [], phase: 'dispatched', prompt: 'work', startedAt: task.updatedAt, workspace },
  ] }))
  const result = 'x'.repeat(1024 * 1024 - 1) + '🚀tail'
  const reconcile = vi.fn(async () => ({ result }))
  const service = new NamedBotTaskService(file, runners, resolveWorkspace, { reconcile })
  await service.recoverInterrupted()

  const reopened = new NamedBotTaskService(file, runners, resolveWorkspace, { reconcile })
  await reopened.recoverInterrupted()
  const [receipt] = await reopened.listResults(task.ownerId)
  expect(receipt).toMatchObject({ status: 'completed', generation: task.generation })
  expect(receipt.result).toBe(result)
  expect(reconcile).toHaveBeenCalledOnce()
  expect(run).not.toHaveBeenCalled()
})

it.each(['close', 'continue'] as const)('ignores a late receipt after %s', async (action) => {
  const { task, workspace, runners, resolveWorkspace, file } = await fixture()
  await writeFile(file, JSON.stringify({ version: 2, tasks: [
    { ...task, projectId: 'project', previous: [], phase: 'dispatched', prompt: 'old', startedAt: task.updatedAt, workspace },
  ] }))
  let settle!: (value: { result: string }) => void
  const receipt = new Promise<{ result: string }>((resolve) => { settle = resolve })
  const reconcile = vi.fn(() => receipt)
  const service = new NamedBotTaskService(file, runners, resolveWorkspace, {
    reconcile,
  })
  const recovering = service.recoverInterrupted()
  await vi.waitFor(() => expect(reconcile).toHaveBeenCalledOnce())
  if (action === 'close') await service.close()
  else {
    await service.continue('owner', 'review', 'new')
    await service.waitForProject('project')
  }
  settle({ result: 'stale' })
  await recovering
  const entries = await service.listResults('owner')
  expect(entries.map(({ status }) => status)).toEqual(action === 'close' ? ['interrupted'] : ['interrupted', 'completed'])
  expect(entries.some(({ result }) => result === 'stale')).toBe(false)
})

it('reports replaced workspace and avoids replay or reconciliation', async () => {
  const { file, task, workspace, runners, run } = await fixture()
  await writeFile(file, JSON.stringify({ version: 2, tasks: [
    { ...task, previous: [], phase: 'dispatched', prompt: 'work', startedAt: task.updatedAt, workspace },
  ] }))
  const reconcile = vi.fn(async () => ({ result: 'wrong workspace' }))
  const service = new NamedBotTaskService(file, runners, async () => ({ ...workspace, inode: 'other' }), { reconcile })
  await service.recoverInterrupted()
  expect(await service.listResults('owner')).toMatchObject([{ status: 'interrupted', canContinue: false, error: expect.stringContaining('replaced') }])
  expect(reconcile).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
})

it.each(['admitted', 'dispatched'])('keeps unresolved project %s turns reserved across restarts', async (phase) => {
  const { task, workspace, runners, run, resolveWorkspace, file } = await fixture()
  const ownerId = 'project:alpha'
  await writeFile(file, JSON.stringify({ version: 2, tasks: [
    { ...task, ownerId, projectId: 'alpha', phase, previous: [], prompt: 'old',
      recoveryId: 'generation-two', startedAt: task.updatedAt, workspace },
  ] }))
  const restoreEnvironment = vi.fn(() => ({ environment: {}, release: vi.fn() }))
  const reconcile = vi.fn(async () => ({}))
  for (let attempt = 0; attempt < 3; attempt++) {
    const service = new NamedBotTaskService(file, runners, resolveWorkspace, { restoreEnvironment, reconcile })
    await service.recoverInterrupted()
    await expect(service.continue(ownerId, task.task, 'again')).rejects.toThrow(/unconfirmed/)
    expect(await service.listResults(ownerId, true)).toMatchObject([
      { generation: 2, unconfirmed: true, canContinue: false },
    ])
    await service.close()
  }
  expect(restoreEnvironment).not.toHaveBeenCalled()
  expect(reconcile).toHaveBeenCalledTimes(phase === 'dispatched' ? 3 : 0)
  expect(run).not.toHaveBeenCalled()
})

it('binds replacements to the failed workspace and retires only the project predecessor', async () => {
  const { task, workspace, runners, run, file, cwd } = await fixture()
  const ownerId = 'project:alpha'
  let branch = 'main'
  const resolveWorkspace = async () => ({
    ...workspace, kind: 'git' as const, git: { root: cwd, gitDir: cwd, commonDir: cwd, branch },
  })
  const prior = { ...task, projectId: 'alpha', status: 'failed', previous: [], workspace: await resolveWorkspace() }
  await writeFile(file, JSON.stringify({ version: 2, tasks: [prior, { ...prior, ownerId }] }))
  const changes: (boolean | undefined)[] = []
  const service = new NamedBotTaskService(file, runners, resolveWorkspace, {
    onResultsChanged: row => changes.push(row.closed),
  })
  await service.closeTask(ownerId, task.task, 2)
  expect(await service.listResults(ownerId)).toMatchObject([{ canContinue: false }])
  await service.restoreTask(ownerId, task.task, 2)
  expect(changes).toEqual([true, undefined])
  expect(await service.listResults(ownerId)).toMatchObject([{ canContinue: true }])
  const replace = (name: string, generation = 2) => service.start(ownerId, cwd, 'alpha', {
    task: name, agent: 'pi', prompt: 'fix', environment: {}, replaces: task.task, replacesGeneration: generation,
  })
  branch = 'other'
  await expect(replace('next')).rejects.toThrow(/changed branches/)
  branch = 'main'
  await expect(replace('next', 1)).rejects.toThrow(/changed/)
  await replace('next')
  await service.waitForProject('alpha')
  await expect(replace('another')).rejects.toThrow(/replaced/)
  await service.close()
  const reopened = new NamedBotTaskService(file, runners, resolveWorkspace)
  await expect(reopened.continue(ownerId, task.task, 'again')).rejects.toThrow(/replaced/)
  expect(await reopened.listResults(ownerId)).toEqual(expect.arrayContaining([
    expect.objectContaining({ task: task.task, canContinue: false }),
    expect.objectContaining({ task: 'next', canContinue: true }),
  ]))
  expect(await reopened.listResults('owner')).toMatchObject([{ canContinue: true }])
  expect(run).toHaveBeenCalledOnce()
})

it('releases a verified project round checkpoint before checking the single slot', async () => {
  const { task, workspace, runners, run, resolveWorkspace, file } = await fixture()
  const ownerId = 'project:alpha'
  await writeFile(file, JSON.stringify({ version: 2, tasks: [
    { ...task, ownerId, projectId: 'alpha', phase: 'round-completed', previous: [], prompt: '/loop 2 work',
      round: 1, recoveryId: 'first', startedAt: task.updatedAt, workspace },
  ] }))
  const service = new NamedBotTaskService(file, runners, resolveWorkspace)
  await service.recoverInterrupted()
  expect(run).not.toHaveBeenCalled()
  await service.continue(ownerId, task.task, '/resume-rounds', {
    async beforeStart() {
      expect((await service.listResults(ownerId, true)).some(row => row.unconfirmed || row.status === 'running')).toBe(false)
    },
  })
  await service.waitForProject('alpha')
  expect(run).toHaveBeenCalledOnce()
  expect(run.mock.calls[0][0].prompt).toContain('Round 2 of 2')
})

it.each(['stopped', 'closed', 'replaced'])('never reauthorizes a %s queued project continuation', async (state) => {
  const { task, workspace, runners, run, resolveWorkspace, file } = await fixture()
  const ownerId = 'project:alpha'
  const stopped = { ...task, ownerId, status: 'failed', interrupted: true, phase: 'admitted',
    previous: [], prompt: 'old', recoveryId: 'queued', startedAt: task.updatedAt, workspace,
    ...(state === 'closed' ? { closed: true } : {}) }
  const successor = { ...task, ownerId, task: 'next', status: 'failed', previous: [], replaces: task.task }
  await writeFile(file, JSON.stringify({ version: 2, tasks: state === 'replaced' ? [stopped, successor] : [stopped] }))
  const restoreEnvironment = vi.fn(() => ({ environment: {}, release: vi.fn() }))
  const service = new NamedBotTaskService(file, runners, resolveWorkspace, { restoreEnvironment })
  await service.recoverInterrupted()
  expect(restoreEnvironment).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
})

it('rejects a continuation if a different generation finished during admission', async () => {
  const { file, cwd, runners, run, resolveWorkspace } = await fixture()
  const service = new NamedBotTaskService(file, runners, resolveWorkspace)
  const owner = 'project:alpha'
  await service.start(owner, cwd, 'alpha', { task: 'review', agent: 'pi', prompt: 'first', environment: {} })
  await service.waitForProject('alpha')
  await expect(service.continue(owner, 'review', 'stale', {
    async beforeStart() {
      await service.continue(owner, 'review', 'second')
      await service.wait(owner, 'review', 2, 2000)
    },
  })).rejects.toThrow(/changed/)
  expect(run).toHaveBeenCalledTimes(2)
  await service.close()
})

it('keeps the original generation on replay and never copies a previous result into a running turn', async () => {
  const { cwd, file, runners, run, resolveWorkspace } = await fixture()
  const service = new NamedBotTaskService(file, runners, resolveWorkspace)
  const owner = 'project:one'
  await service.start(owner, cwd, 'p', { task: 'review', agent: 'pi', prompt: 'one', environment: {} })
  await service.waitForProject('p')
  expect(await service.get(owner, 'review')).toMatchObject({ status: 'idle', generation: 1 })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  run.mockImplementationOnce(async () => {
    await gate
    throw new Error('second failed')
  })
  const retry = () => service.continue(owner, 'review', 'two', { requestId: 'same-request' })
  try {
    await retry()
    const rows = await service.listResults(owner, true)
    expect(rows).toMatchObject([
      { generation: 1, status: 'completed', result: 'one', canContinue: false },
      { generation: 2, status: 'running', canContinue: false },
    ])
    expect(rows[1]).not.toHaveProperty('result')
    expect(await service.listResults(owner)).toHaveLength(1)
  } finally {
    release()
    await service.waitForProject('p')
  }
  expect(await retry()).toMatchObject({ generation: 2, replayed: true, status: 'failed' })
  expect(run).toHaveBeenCalledTimes(2)
  expect(await service.listResults(owner, true)).toMatchObject([
    { generation: 1, status: 'completed' }, { generation: 2, status: 'failed', error: 'second failed' },
  ])
  await service.continue(owner, 'review', 'three')
  await service.waitForProject('p')
  await expect(retry()).rejects.toThrow('earlier task generation')
  expect(run).toHaveBeenCalledTimes(3)
})
