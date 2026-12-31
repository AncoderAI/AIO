import { mkdir, mkdtemp, rm, symlink, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { afterEach, expect, it, vi } from 'vitest'

import { NamedBotTaskService, type NamedBotTaskRun } from '../../research/tauri-spike/bots/named-bot-tasks'
import { ProjectDirectoryIsolation } from '../../research/tauri-spike/project-bot/isolation'
import { ProjectBotControl } from '../../research/tauri-spike/project-bot/control'

const services: NamedBotTaskService[] = []
const roots: string[] = []

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'aio-project-isolation-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.close()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

it('serializes project task turns in one directory while allowing independent worktrees in parallel', async () => {
  const root = await fixture()
  const shared = join(root, 'project')
  const worktree = join(root, 'project.worktrees', 'codex-independent')
  await Promise.all([mkdir(shared), mkdir(worktree, { recursive: true })])
  const isolation = new ProjectDirectoryIsolation()
  const entered: string[] = []
  const releases = new Map<string, () => void>()
  const runner = async (turn: NamedBotTaskRun) => {
    entered.push(turn.prompt)
    await new Promise<void>(resolve => releases.set(turn.prompt, resolve))
    turn.onResume(`native-${turn.prompt}`)
    return { text: `${turn.prompt} completed`, resume: `native-${turn.prompt}` }
  }
  const service = new NamedBotTaskService(join(root, 'tasks.json'), {
    omp: runner, claude: runner, codex: runner, pi: runner, 'grok-build': runner,
  }, undefined, { acquireProjectDirectory: cwd => isolation.acquire(cwd) })
  services.push(service)
  const start = (task: string, cwd: string) => service.start(`project:owner-${task}`, cwd, 'project', {
    task, agent: 'codex', prompt: task, environment: {},
  })

  await start('shared-first', shared)
  await vi.waitFor(() => expect(entered).toContain('shared-first'))
  await Promise.all([
    start('shared-second', shared),
    start('worktree', worktree),
  ])
  await vi.waitFor(() => expect(entered).toEqual(expect.arrayContaining(['shared-first', 'worktree'])))
  expect(entered).not.toContain('shared-second')

  releases.get('worktree')?.()
  releases.get('shared-first')?.()
  await vi.waitFor(() => expect(entered).toContain('shared-second'))
  releases.get('shared-second')?.()
  await service.waitForProject('project')
  expect(entered.indexOf('shared-second')).toBeGreaterThan(entered.indexOf('shared-first'))
})

it('blocks overlapping Agent paths behind a Bot job and removes an aborted waiter', async () => {
  const root = await fixture()
  await mkdir(join(root, 'nested'))
  const isolation = new ProjectDirectoryIsolation()
  const releaseBot = await isolation.acquire(process.platform === 'win32' ? root.toUpperCase() : root)
  isolation.bindJob('bot-turn', releaseBot)
  const aborted = new AbortController()
  const child = isolation.acquire(join(root, 'nested'), aborted.signal)
  const sibling = await isolation.acquire(await fixture())

  aborted.abort(new Error('Project task stopped while queued'))
  await expect(child).rejects.toThrow('stopped while queued')
  isolation.settleJob('bot-turn')
  const next = await isolation.acquire(join(root, 'nested'))
  next()
  sibling()
})

it('rejects a queued directory redirected to another active worktree without leaking the original lease', async () => {
  const root = await fixture()
  const original = await fixture()
  const other = await fixture()
  const alias = join(root, 'current')
  await symlink(original, alias, 'junction')
  const isolation = new ProjectDirectoryIsolation()
  const release = await isolation.acquire(original)
  const releaseOther = await isolation.acquire(other)
  const { signal } = new AbortController()
  const listening = vi.spyOn(signal, 'addEventListener')
  const pending = isolation.acquire(alias, signal)
  await vi.waitFor(() => expect(listening).toHaveBeenCalled())
  await unlink(alias)
  await symlink(other, alias, 'junction')
  release()
  await expect(pending).rejects.toThrow(/directory changed/i)
  const next = await isolation.acquire(original)
  next()
  releaseOther()
})

it('admits pause while a Bot waits and rechecks permission before starting', async () => {
  const cwd = await fixture()
  const control = new ProjectBotControl(join(cwd, 'control.json'))
  const scope = { projectId: 'project', ownerId: 'owner', cwd }
  const isolation = new ProjectDirectoryIsolation()
  const release = await isolation.acquire(cwd)
  const start = vi.fn(async () => ({ id: 'blocked' }))
  const attempt = vi.fn(async () => {
    await control.assertDispatch(scope)
    return isolation.startJob(cwd, new AbortController().signal, start, () => true)
  })
  const pending = control.run(scope, attempt)
  await vi.waitFor(() => expect(attempt).toHaveBeenCalledOnce())
  await control.run(scope, () => control.manage(scope, { action: 'pause', reason: 'user request' }))
  release()
  await expect(pending).rejects.toThrow(/pause/i)
  expect(start).not.toHaveBeenCalled()
})
