import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { NamedBotTaskService, type NamedBotTaskRunner } from '../../research/tauri-spike/named-bot-tasks'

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
