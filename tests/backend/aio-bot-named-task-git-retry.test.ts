import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { GitCheckUnavailableError } from '../../research/tauri-spike/worktrees/git-ancestry'
import { NamedBotTaskService, type NamedBotTaskRunner } from '../../research/tauri-spike/bots/named-bot-tasks'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function fixture() {
  const cwd = await mkdtemp(join(process.cwd(), '.named-git-'))
  roots.push(cwd)
  const file = join(cwd, 'tasks.json')
  const workspace = { version: 1 as const, kind: 'directory' as const, realPath: cwd, device: 'dev', inode: 'ino', birthtimeMs: 1 }
  const resolve = vi.fn(async () => workspace)
  const run = vi.fn<NamedBotTaskRunner>(async ({ prompt }) => ({ resume: 'native', text: prompt }))
  const runners = { omp: run, pi: run, claude: run, codex: run, 'grok-build': run }
  const restoreEnvironment = vi.fn(() => ({ environment: {}, release: vi.fn() }))
  const reconcile = vi.fn(async () => ({}))
  const open = () => new NamedBotTaskService(file, runners, resolve, { restoreEnvironment, reconcile })
  const service = open()
  const start = async (prompt = 'first') => {
    await service.start('owner', cwd, 'project', { task: 'review', agent: 'pi', prompt, environment: {} })
    await service.waitForProject('project')
  }
  const unavailable = new GitCheckUnavailableError('timeout', undefined, 2, 5000)
  return { cwd, file, workspace, resolve, run, open, service, start, unavailable, restoreEnvironment, reconcile }
}

it('records an explicit fresh-dispatch retry when no native session exists', async () => {
  const { resolve, workspace, unavailable, start, open, run } = await fixture()
  resolve.mockResolvedValueOnce(workspace).mockRejectedValueOnce(unavailable)
  await start()
  const reopened = open()
  await reopened.recoverInterrupted()
  expect(await reopened.listResults('owner')).toMatchObject([{
    status: 'failed', canContinue: false, error: expect.stringMatching(/^\[GIT_CHECK_UNAVAILABLE\].*Retry explicitly.*new task name/),
  }])
  expect(run).not.toHaveBeenCalled()
})

it('requires fresh admission and execution checks after a queued continuation fails', async () => {
  const { resolve, workspace, unavailable, start, service, open, run } = await fixture()
  await start()
  resolve.mockResolvedValueOnce(workspace).mockRejectedValueOnce(unavailable)
  await service.continue('owner', 'review', 'second')
  await service.waitForProject('project')
  const reopened = open()
  await reopened.recoverInterrupted()
  expect((await reopened.listResults('owner')).at(-1)).toMatchObject({ status: 'failed', canContinue: true, error: unavailable.message })
  resolve.mockRejectedValueOnce(unavailable)
  await expect(reopened.continue('owner', 'review', 'retry')).rejects.toThrow(unavailable.message)
  expect(run).toHaveBeenCalledOnce()
  resolve.mockClear()
  await reopened.continue('owner', 'review', 'retry')
  await reopened.waitForProject('project')
  expect(resolve).toHaveBeenCalledTimes(2)
  expect(run).toHaveBeenCalledTimes(2)
  expect(run.mock.calls[1][0]).toMatchObject({ resume: 'native', prompt: 'retry' })
})

it('keeps a real authorization denial blocked even if its message resembles a Git outage', async () => {
  const { resolve, workspace, unavailable, start, service, open, run } = await fixture()
  await start()
  resolve.mockResolvedValueOnce(workspace).mockRejectedValueOnce(new Error(unavailable.message))
  await service.continue('owner', 'review', 'second')
  await service.waitForProject('project')
  expect((await open().listResults('owner')).at(-1)).toMatchObject({ status: 'failed', canContinue: false })
  expect(run).toHaveBeenCalledOnce()
})

it.each(['admitted', 'dispatched'])('keeps interrupted %s work retryable without replay', async phase => {
  const { file, cwd, workspace, resolve, unavailable, service, open, run, restoreEnvironment, reconcile } = await fixture()
  const now = new Date().toISOString()
  await writeFile(file, JSON.stringify({ version: 2, tasks: [{
    ownerId: 'owner', task: 'review', agent: 'pi', projectId: 'project', cwd, workspace, generation: 2,
    status: 'running', resume: 'native', startedAt: now, updatedAt: now, createdAt: now,
    phase, previous: [], prompt: 'old', recoveryId: 'generation-two',
  }] }))
  resolve.mockRejectedValueOnce(unavailable)
  await service.recoverInterrupted()
  expect(reconcile).not.toHaveBeenCalled()
  const reopened = open()
  expect(await reopened.listResults('owner')).toMatchObject([{ status: 'interrupted', canContinue: true, error: unavailable.message }])
  await reopened.recoverInterrupted()
  await reopened.waitForProject('project')
  expect(restoreEnvironment).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
  await reopened.continue('owner', 'review', 'explicit')
  await reopened.waitForProject('project')
  expect(run).toHaveBeenCalledOnce()
  expect(run.mock.calls[0][0]).toMatchObject({ resume: 'native', prompt: 'explicit' })
})

it('retains the completed round and resumes only the remaining work explicitly', async () => {
  const { resolve, workspace, unavailable, start, open, run } = await fixture()
  resolve.mockResolvedValueOnce(workspace).mockResolvedValueOnce(workspace).mockRejectedValueOnce(unavailable)
  await start('/loop 2 inspect')
  const reopened = open()
  await reopened.recoverInterrupted()
  expect(run).toHaveBeenCalledOnce()
  await reopened.continue('owner', 'review', '/resume-rounds')
  await reopened.waitForProject('project')
  expect(run).toHaveBeenCalledTimes(2)
})
