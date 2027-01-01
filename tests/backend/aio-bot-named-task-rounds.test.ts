import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { type NamedBotTaskCapacity, NamedBotTaskService, type NamedBotTaskRunner } from '../../research/tauri-spike/bots/named-bot-tasks'

const directories: string[] = []
afterEach(async () => {
  for (const cwd of directories.splice(0)) await rm(cwd, { recursive: true, force: true })
})

async function fixture(capacity?: NamedBotTaskCapacity) {
  const cwd = await mkdtemp(join(tmpdir(), 'aio-rounds-'))
  directories.push(cwd)
  const file = join(cwd, 'tasks.json')
  const run = vi.fn<NamedBotTaskRunner>(async () => ({ resume: 'native', text: 'working' }))
  const runners = { omp: run, pi: run, claude: run, codex: run, 'grok-build': run }
  const workspace = async () => ({
    version: 1 as const, kind: 'directory' as const, realPath: cwd, device: 'dev', inode: 'ino', birthtimeMs: 100,
  })
  const service = new NamedBotTaskService(file, runners, workspace, {}, capacity)
  const onSettled = vi.fn()
  const start = (prompt: string, agent: 'pi' | 'omp' | 'claude' | 'codex' = 'pi') =>
    service.start('owner', cwd, 'project', { task: 'task', agent, prompt, environment: {}, onSettled })
  return { run, service, start, onSettled, file, runners, workspace }
}

it('reports the owner only while its child is live', async () => {
  const { service, run, start } = await fixture()
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  run.mockImplementationOnce(async () => {
    await pending
    return { resume: 'native', text: 'done' }
  })
  await start('inspect', 'codex')
  expect(service.activeBotOwners()).toEqual(new Set(['owner']))
  finish()
  await service.waitForProject('project')
  expect(service.activeBotOwners().size).toBe(0)
})

it.each(['claude', 'pi', 'omp'] as const)('runs exactly N sequential %s rounds in one generation and session', async (agent) => {
  const { service, run, start, onSettled } = await fixture()
  run.mockImplementationOnce(async ({ onResume }) => {
    onResume('native')
    return { resume: 'native', text: 'AIO_GOAL_COMPLETE: earlier' }
  })
  await start('/loop 3 inspect\nfiles', agent)
  await service.waitForProject('project')
  const turns = run.mock.calls.map(([turn]) => turn)
  expect(turns.map((turn) => turn.resume)).toEqual([undefined, 'native', 'native'])
  expect(new Set(turns.map((turn) => turn.recoveryId)).size).toBe(3)
  expect(turns.every((turn) => turn.prompt.endsWith('inspect\nfiles') && !turn.prompt.includes('/loop'))).toBe(true)
  expect(await service.listResults('owner')).toMatchObject([{ generation: 1, status: 'completed', result: 'working' }])
  expect(onSettled).toHaveBeenCalledOnce()
})

it.each(['claude', 'pi', 'omp', 'codex'] as const)('routes native commands only to the matching %s session', async (agent) => {
  const { service, run, start } = await fixture()
  const wrong = agent === 'omp' ? '/claude context' : '/omp get_tree'
  await expect(start(wrong, agent)).rejects.toThrow('cannot run')
  await start('describe /omp get_tree', agent)
  await service.waitForProject('project')
  expect(run.mock.calls[0][0].nativeCommand).toBeUndefined()
  await expect(service.continue('owner', 'task', wrong)).rejects.toThrow('cannot run')
  await expect(service.continue('owner', 'task', `/${agent}`)).rejects.toThrow('requires a command')
  await service.continue('owner', 'task', `/${agent} inspect\nmore`)
  await service.waitForProject('project')
  expect(run).toHaveBeenCalledTimes(2)
  expect(run.mock.calls[1][0]).toMatchObject({ nativeCommand: 'inspect\nmore', resume: 'native' })
})

it.each([
  ['claude', '/context'], ['omp', 'goal get'], ['pi', 'get_session_stats'], ['codex', 'thread/read'],
] as const)('loops native %s queries on the original session only', async (agent, query) => {
  const { service, run, start } = await fixture()
  const loop = `/loop 2 /${agent} ${query}`
  await expect(start(loop, agent)).rejects.toThrow('existing session')
  await start('begin', agent)
  await service.waitForProject('project')
  await expect(service.continue('owner', 'task', `/goal 2 /${agent} ${query}`)).rejects.toThrow('read-only')
  await expect(service.continue('owner', 'task', `/loop 2 /${agent} compact`)).rejects.toThrow('read-only')
  await service.continue('owner', 'task', loop)
  await service.waitForProject('project')
  expect(run.mock.calls.slice(1).map(([turn]) => [turn.nativeCommand, turn.resume])).toEqual([[query, 'native'], [query, 'native']])
})

it('continues an existing session until a final marker with evidence', async () => {
  const { service, run, start } = await fixture()
  await start('explain /goal 3 work')
  await service.waitForProject('project')
  expect(run.mock.calls[0][0].prompt).toBe('explain /goal 3 work')
  for (const text of ['done', 'AIO_GOAL_COMPLETE:  ', 'AIO_GOAL_COMPLETE: quoted\nunfinished', 'done\nAIO_GOAL_COMPLETE: 12 tests passed']) {
    run.mockResolvedValueOnce({ resume: 'native', text })
  }
  await service.continue('owner', 'task', '/goal 5 verify')
  await service.waitForProject('project')
  expect(run.mock.calls.slice(1).map(([turn]) => turn.resume)).toEqual(Array(4).fill('native'))
  expect(await service.get('owner', 'task')).toMatchObject({ generation: 2, status: 'idle', lastResult: expect.stringContaining('12 tests') })
})

it('surfaces exhaustion with the final response and allows manual continuation', async () => {
  const { service, run, start } = await fixture()
  await start('/goal 2 verify')
  await service.waitForProject('project')
  expect(run).toHaveBeenCalledTimes(2)
  expect(await service.listResults('owner')).toMatchObject([{
    status: 'failed', error: expect.stringContaining('exhausted 2'), result: 'working', canContinue: true,
  }])
})

it.each(['/loop', '/goal 0 work', '/loop 101 work', '/loop 1.5 work', '/goal -1 work', '/goal 2   ', '/goal work'])('rejects %s before dispatch', async (prompt) => {
  const { start, run, service } = await fixture()
  await expect(start(prompt)).rejects.toThrow('1 to 100')
  expect(run).not.toHaveBeenCalled()
  expect(await service.list('owner')).toEqual([])
})

it.each(['', 'changed'])('stops on invalid resume "%s"', async (resume) => {
  const { service, run, start } = await fixture()
  run.mockResolvedValueOnce({ resume: 'native', text: 'one' }).mockResolvedValueOnce({ resume, text: 'two' })
  await start('/loop 3 work')
  await service.waitForProject('project')
  expect(run).toHaveBeenCalledTimes(2)
  expect(await service.get('owner', 'task')).toMatchObject({ status: 'failed', error: expect.stringContaining('continuation point') })
})

it('cancels without replaying or accepting a partial loop receipt on restart', async () => {
  const { service, run, start, file, runners, workspace } = await fixture()
  run.mockImplementationOnce(async ({ signal, onResume }) => {
    onResume('native')
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    return { resume: 'native', text: 'one' }
  })
  await start('/loop 3 work')
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
  await expect(service.continue('owner', 'task', '/loop 3 work')).rejects.toThrow('already running')
  await service.close()
  const reconcile = vi.fn(async () => ({ result: 'one' }))
  const reopened = new NamedBotTaskService(file, runners, workspace, { reconcile })
  await reopened.recoverInterrupted()
  expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({ prompt: run.mock.calls[0][0].prompt }))
  expect(await reopened.listResults('owner')).toMatchObject([{ status: 'interrupted' }])
  expect(run).toHaveBeenCalledOnce()
})

it.each(['/loop 2 0s work', '/loop 2 1.5m work', '/loop 2 25h work', '/loop 2 5s', '/resume-rounds'])(
  'rejects invalid start %s', async (prompt) => {
    const { start, run } = await fixture()
    await expect(start(prompt)).rejects.toThrow()
    expect(run).not.toHaveBeenCalled()
  },
)

it('releases capacity during the interval and reacquires before the next dispatch', async () => {
  const release = vi.fn()
  const acquire = vi.fn(async () => ({ requestId: 'lease', release, runYielded: vi.fn() }))
  const { start, service, run } = await fixture({ acquire })
  await start('/loop 2 1s inspect\nfiles')
  await vi.waitFor(() => expect(release).toHaveBeenCalledOnce())
  expect(acquire).toHaveBeenCalledOnce()
  expect(run).toHaveBeenCalledOnce()
  await service.waitForProject('project')
  expect(acquire).toHaveBeenCalledTimes(2)
  expect(release).toHaveBeenCalledTimes(2)
  expect(run.mock.calls[1][0].prompt).toBe('Round 2 of 2. Perform this iteration once.\n\ninspect\nfiles')
})

it.each(['5s', '2m', '1h'])('interrupts a %s delay and resumes only on explicit request', async (interval) => {
  const release = vi.fn()
  const { start, service, run, file, runners, workspace } = await fixture({
    acquire: async () => ({ requestId: 'lease', release, runYielded: vi.fn() }),
  })
  await start(`/loop 2 ${interval} work`)
  await vi.waitFor(() => expect(release).toHaveBeenCalledOnce())
  await service.close()
  const reconcile = vi.fn()
  const reopened = new NamedBotTaskService(file, runners, workspace, { reconcile })
  await reopened.recoverInterrupted()
  expect(reconcile).not.toHaveBeenCalled()
  expect(run).toHaveBeenCalledOnce()
  await reopened.continue('owner', 'task', '/resume-rounds')
  await reopened.waitForProject('project')
  expect(run).toHaveBeenCalledTimes(2)
  expect(run.mock.calls[1][0]).toMatchObject({ resume: 'native', prompt: 'Round 2 of 2. Perform this iteration once.\n\nwork' })
  expect(await reopened.listResults('owner')).toMatchObject([
    { generation: 1, status: 'interrupted' }, { generation: 2, status: 'completed' },
  ])
  await expect(reopened.continue('owner', 'task', '/resume-rounds')).rejects.toThrow()
})

it('requires a matching completion receipt after dispatch even if a previous round succeeded', async () => {
  const { start, service, run, file, runners, workspace } = await fixture()
  run.mockResolvedValueOnce({ resume: 'native', text: 'one' }).mockImplementationOnce(async ({ signal }) => {
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    return { resume: 'native', text: 'uncertain' }
  })
  await start('/goal 3 work')
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
  await service.close()
  const reconcile = vi.fn().mockResolvedValueOnce({ error: 'unknown' }).mockResolvedValueOnce({ result: 'two' })
  const reopened = new NamedBotTaskService(file, runners, workspace, { reconcile })
  await reopened.recoverInterrupted()
  await expect(reopened.continue('owner', 'task', '/resume-rounds')).rejects.toThrow('verified')
  await reopened.recoverInterrupted()
  expect(reconcile).toHaveBeenLastCalledWith(expect.objectContaining({ recoveryId: run.mock.calls[1][0].recoveryId }))
  expect(run).toHaveBeenCalledTimes(2)
  run.mockResolvedValueOnce({ resume: 'native', text: 'AIO_GOAL_COMPLETE: verified' })
  await reopened.continue('owner', 'task', '/resume-rounds')
  await reopened.waitForProject('project')
  expect(run.mock.calls[2][0].prompt).toMatch(/^Round 3 of 3/)
  expect(await reopened.get('owner', 'task')).toMatchObject({ status: 'idle' })
})

it('keeps the completed round when the provider is disabled before the next dispatch', async () => {
  const { run, runners, workspace, file } = await fixture()
  const { realPath } = await workspace()
  const requireReady = vi.fn(async (_agent: string) => {})
    .mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('disabled'))
  const service = new NamedBotTaskService(file, runners, workspace, { requireReady })
  await service.start('project:alpha', realPath, 'alpha', {
    task: 'task', agent: 'omp', prompt: '/loop 2 inspect', environment: {},
  })
  await service.waitForProject('alpha')
  expect(requireReady.mock.calls).toEqual([['omp'], ['omp']])
  expect(run).toHaveBeenCalledOnce()
  expect(await service.listResults('project:alpha')).toMatchObject([{ status: 'interrupted', error: 'disabled' }])
  await service.close()
  const reopened = new NamedBotTaskService(file, runners, workspace, { requireReady })
  await reopened.recoverInterrupted()
  await reopened.continue('project:alpha', 'task', '/resume-rounds')
  await reopened.waitForProject('alpha')
  expect(run).toHaveBeenCalledTimes(2)
  expect(run.mock.calls[1][0].prompt).toContain('Round 2 of 2')
  expect(run.mock.calls[1][0].resume).toBe('native')
})
