import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

import { createGitWorktree } from '../../electron/main/git'
import { AgentWorktreeManager } from '../../research/tauri-spike/worktrees/agent-worktrees'
import { projectWorktreeDirectory } from '../../research/tauri-spike/worktrees/project-worktree-directory'
import type { GitFileChange, GitStatus, ProjectRecord } from '../../src/types/api'

const run = promisify(execFile)
const roots: string[] = []
const git = (cwd: string, ...args: string[]) => run('git', args, { cwd, windowsHide: true })

async function repository() {
  const root = await mkdtemp(join(tmpdir(), 'aio-agent-worktrees-'))
  roots.push(root)
  const cwd = join(root, 'project')
  await git(root, 'init', '-q', cwd)
  await git(cwd, 'config', 'user.name', 'AIO Test')
  await git(cwd, 'config', 'user.email', 'aio@example.invalid')
  await writeFile(join(cwd, 'shared.txt'), 'base\n')
  await git(cwd, 'add', 'shared.txt')
  await git(cwd, 'commit', '-q', '-m', 'base')
  return { root, cwd: await realpath(cwd) }
}

async function status(cwd: string): Promise<GitStatus> {
  const { stdout } = await git(cwd, 'status', '--porcelain')
  const files: GitFileChange[] = stdout.trim() ? [{ path: 'shared.txt', status: 'M', staged: false, additions: 0, deletions: 0 }] : []
  return { isRepo: true, branch: 'test', files }
}

async function retainedIntegration(cwd: string, id = '11111111-1111-4111-8111-111111111111') {
  const path = join(await projectWorktreeDirectory(cwd), id)
  const branch = `aio/integration/${id}`
  await git(cwd, 'worktree', 'add', '-q', '-b', branch, path, 'HEAD')
  const head = (await git(path, 'rev-parse', 'HEAD')).stdout.trim()
  return { path, branch, head }
}

function managerFor(root: string, profile = 'profile', onChange?: (owner: string, id: string, state: string) => void) {
  return new AgentWorktreeManager({
    onChange,
    statePath: join(root, profile, 'agent-worktrees-v1.json'),
    authorizeOwner: async (directory) => ({ cwd: await realpath(directory), ownerProjectId: 'owner' }),
    registerProject: async (directory, id) => ({
      id: id ?? directory, path: directory, folders: [directory], primaryFolder: directory,
      name: 'Worktree', harness: 'omp', pinned: false, createdAt: '', lastOpenedAt: '', sessionCount: 0,
    }),
    status,
  })
}

afterEach(async () => {
  while (roots.length) {
    const root = roots.pop()
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

describe('AgentWorktreeManager', () => {
  const botOptions = { kind: 'headless', agent: 'codex', role: 'bot' } as const

  it('releases a committed coordinator Bot without losing its unmerged branch or original baseline', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const ordinary = await manager.create(cwd, botOptions)
    expect(await manager.releaseDeliveredBot(cwd, ordinary.id, () => true)).toBe(false)
    const bot = await manager.create(cwd, botOptions, undefined, true)
    const file = join(bot.cwd, 'shared.txt')
    await writeFile(file, 'local change\n')
    expect(await manager.releaseDeliveredBot(cwd, bot.id, () => true)).toBe(false)
    await git(bot.cwd, 'commit', '-am', 'delivery')
    const tip = (await git(bot.cwd, 'rev-parse', 'HEAD')).stdout.trim()
    expect(await manager.releaseDeliveredBot(cwd, bot.id, () => false)).toBe(false)
    expect(await managerFor(root).releaseDeliveredBot(cwd, bot.id, () => true)).toBe(true)
    await expect(stat(bot.cwd)).rejects.toHaveProperty('code', 'ENOENT')
    expect((await git(cwd, 'rev-parse', bot.branch)).stdout.trim()).toBe(tip)
    expect((await git(cwd, 'rev-parse', 'HEAD')).stdout.trim()).toBe(bot.baseCommit)
    const restarted = managerFor(root)
    expect(await restarted.findByProjectId(bot.projectId)).toMatchObject({
      released: true, baseCommit: bot.baseCommit, lastSessionCommit: tip,
    })
    await restarted.restoreBotWorktree(bot.ownerProjectId, bot.cwd, cwd)
    expect((await git(bot.cwd, 'rev-parse', 'HEAD')).stdout.trim()).toBe(tip)
    expect((await readFile(file, 'utf8')).trim()).toBe('local change')
  }, 60_000)

  async function remoteRepository(name = 'origin') {
    const { root, cwd } = await repository()
    const remote = join(root, 'remote')
    await git(cwd, 'branch', '-M', 'trunk')
    await git(root, 'clone', '-q', cwd, remote)
    await git(cwd, 'remote', 'add', name, remote)
    await git(cwd, 'fetch', name)
    await git(remote, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'fresh')
    const tip = (await git(remote, 'rev-parse', 'HEAD')).stdout.trim()
    return { root, cwd, remote, tip }
  }

  it('pins a fresh origin HEAD while preserving the matching local merge target and source label', async () => {
    const { root, cwd, tip } = await remoteRepository()
    await git(cwd, 'remote', 'add', 'another', join(root, 'missing'))
    await git(cwd, 'switch', '-c', 'other')
    expect((await git(cwd, 'rev-parse', 'origin/trunk')).stdout.trim()).not.toBe(tip)
    const bot = await managerFor(root).create(cwd, botOptions, intent => expect(intent.baseCommit).toBe(tip))
    expect(bot).toMatchObject({ baseCommit: tip, createdFrom: 'origin/trunk', targetBranch: 'trunk' })
    expect((await git(bot.cwd, 'rev-parse', 'HEAD')).stdout.trim()).toBe(tip)
    expect((await managerFor(root).list(cwd, false))[0].createdFrom).toBe('origin/trunk')
    expect((await git(cwd, 'rev-parse', 'trunk')).stdout.trim()).not.toBe(tip)
  }, 30_000)

  it('selects an exact remote branch on the sole remote and never targets an unrelated checkout', async () => {
    const { root, cwd, remote, tip } = await remoteRepository('upstream')
    await git(remote, 'branch', 'release/one', tip)
    await git(remote, 'switch', '-c', 'default', 'HEAD~1')
    const manager = managerFor(root)
    const bot = await manager.create(cwd, { ...botOptions, baseBranch: 'release/one' })
    expect(bot).toMatchObject({ baseCommit: tip, createdFrom: 'upstream/release/one' })
    expect(bot.targetBranch).toBeUndefined()
    await git(cwd, 'branch', 'release/one', 'HEAD')
    const same = await manager.create(cwd, { ...botOptions, baseBranch: 'release/one' })
    expect(same).toMatchObject({ baseCommit: tip, targetBranch: 'release/one' })
    await expect(manager.create(cwd, { ...botOptions, baseBranch: 'one' })).rejects.toThrow(/not found/)
  }, 30_000)

  it('uses an exact local-only branch with and without a remote, and fails closed when offline', async () => {
    const { root, cwd } = await remoteRepository()
    await git(cwd, 'branch', 'local/topic')
    const local = (await git(cwd, 'rev-parse', 'HEAD')).stdout.trim()
    await git(cwd, 'commit', '--allow-empty', '-qm', 'different')
    const manager = managerFor(root)
    const options = { ...botOptions, baseBranch: 'local/topic' }
    const expected = { baseCommit: local, targetBranch: 'local/topic', createdFrom: 'local/topic' }
    expect(await manager.create(cwd, options)).toMatchObject(expected)
    await git(cwd, 'remote', 'set-url', 'origin', join(root, 'missing'))
    await expect(manager.create(cwd, options)).rejects.toThrow(/ls-remote/)
    await expect(manager.create(cwd, botOptions)).rejects.toThrow(/ls-remote/)
    const ordinary = await manager.create(cwd, { kind: 'headless', agent: 'codex' })
    expect(ordinary.targetBranch).toBe('trunk')
    await git(cwd, 'remote', 'remove', 'origin')
    expect(await manager.create(cwd, options)).toMatchObject(expected)
    await expect(manager.create(cwd, { ...botOptions, baseBranch: 'trunk~1' })).rejects.toThrow()
  }, 30_000)

  it('follows a changed remote HEAD without merging into an unrelated same-name branch', async () => {
    const { root, cwd, remote, tip } = await remoteRepository()
    await git(remote, 'switch', '-c', 'new-default')
    await git(cwd, 'switch', '--orphan', 'new-default')
    await git(cwd, 'commit', '--allow-empty', '-qm', 'independent root')
    const manager = managerFor(root)
    const bot = await manager.create(cwd, botOptions)
    expect(bot).toMatchObject({ baseCommit: tip, createdFrom: 'origin/new-default' })
    expect(bot.targetBranch).toBeUndefined()
    await git(cwd, 'remote', 'rename', 'origin', 'one')
    await git(cwd, 'remote', 'add', 'two', remote)
    await expect(manager.create(cwd, botOptions)).rejects.toThrow(/multiple remotes/)
  }, 30_000)

  it.each([false, true])('bases a new Bot on the main checkout from a linked worktree (detached=%s)', async (detached) => {
    const { root, cwd } = await repository()
    const linked = join(root, 'linked')
    await git(cwd, 'worktree', 'add', '-q', '-b', 'linked-topic', linked)
    const linkedHead = (await git(linked, 'rev-parse', 'HEAD')).stdout.trim()
    await git(cwd, 'checkout', '-q', '-b', 'release/current')
    await git(cwd, 'commit', '--allow-empty', '-qm', 'main checkout only')
    if (detached) await git(cwd, 'checkout', '-q', '--detach')
    const mainHead = (await git(cwd, 'rev-parse', 'HEAD')).stdout.trim()
    const manager = managerFor(root)
    const bot = await manager.create(linked, { kind: 'headless', agent: 'codex', role: 'bot' })
    expect(bot.baseCommit).toBe(mainHead)
    expect(bot.targetBranch).toBe(detached ? undefined : 'release/current')
    expect((await git(bot.cwd, 'rev-parse', 'HEAD')).stdout.trim()).toBe(mainHead)
    const ordinary = await manager.create(linked, { kind: 'headless', agent: 'codex' })
    expect(ordinary).toMatchObject({ baseCommit: linkedHead, targetBranch: 'linked-topic' })
    if (detached) {
      await git(linked, 'worktree', 'remove', bot.cwd)
      const restored = await managerFor(root, 'fresh').recover({ ...bot, repositoryPath: linked })
      expect(restored.targetBranch).toBeUndefined()
      expect(restored.baseCommit).toBe(mainHead)
    }
  }, 30_000)

  it('finishes registration after a crash following checkout of an advanced session tip', async () => {
    const { root, cwd } = await repository()
    const profile = 'registration-retry'
    const manager = managerFor(root, profile)
    const bot = await manager.create(cwd, { kind: 'headless', agent: 'codex', role: 'bot' })
    await git(bot.cwd, 'commit', '--allow-empty', '-qm', 'tip')
    const head = (await git(bot.cwd, 'rev-parse', 'HEAD')).stdout.trim()
    const state = join(root, profile, 'agent-worktrees-v1.json')
    const ledger = JSON.parse(await readFile(state, 'utf8'))
    Object.assign(ledger.worktrees[0], { released: true, status: 'missing', restoringHead: head })
    await writeFile(state, JSON.stringify(ledger))
    for (let i = 0; i < 2; i++) {
      expect(await managerFor(root, profile).restoreBotWorktree('owner', bot.cwd, cwd))
        .toMatchObject({ id: bot.id, status: 'ready', released: false })
      expect((await git(bot.cwd, 'rev-parse', 'HEAD')).stdout.trim()).toBe(head)
    }
    expect(JSON.parse(await readFile(state, 'utf8')).worktrees[0].restoringHead).toBeUndefined()
  }, 60_000)

  it('rejects a linked session after its ref is deleted', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const bot = await manager.create(cwd, { kind: 'headless', agent: 'codex', role: 'bot' })
    await git(cwd, 'update-ref', '-d', `refs/heads/${bot.branch}`)
    await expect(manager.restore(bot, cwd)).rejects.toThrow()
  }, 30_000)

  it.each([false, true])('recovers .omx after interruption and repeated reopen (checkout attached: %s)', async attached => {
    const { root, cwd } = await repository()
    const profile = 'interrupted-residue'
    const manager = managerFor(root, profile)
    const bot = await manager.create(cwd, { kind: 'headless', agent: 'codex', role: 'bot' })
    if (!attached) {
      await git(cwd, 'worktree', 'remove', bot.cwd)
      await mkdir(bot.cwd)
    }
    const state = join(root, profile, 'agent-worktrees-v1.json')
    const ledger = JSON.parse(await readFile(state, 'utf8'))
    const token = '1dc80b32-8483-4324-87e1-ea92937b117a'
    ledger.worktrees[0].residueToken = token
    await writeFile(state, JSON.stringify(ledger))
    const backup = `${bot.cwd}.omx-${token}`
    await mkdir(backup)
    await writeFile(join(backup, 'keep'), 'preserved')
    for (let i = 0; i < 2; i++) {
      const reopened = managerFor(root, profile)
      expect(await reopened.restore(bot, cwd)).toMatchObject({ id: bot.id, status: 'ready' })
      expect(await readFile(join(bot.cwd, '.omx', 'keep'), 'utf8')).toBe('preserved')
      expect((await git(bot.cwd, 'rev-parse', 'HEAD')).stdout.trim()).toBe(bot.baseCommit)
      expect(JSON.parse(await readFile(state, 'utf8')).worktrees[0].residueToken).toBeUndefined()
    }
  }, 60_000)

  it('repairs stale ready Bot residue at the session tip without resetting active checkouts', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const bot = await manager.create(cwd, { kind: 'headless', agent: 'codex', role: 'bot' })
    await git(bot.cwd, 'commit', '--allow-empty', '-qm', 'session tip')
    const tip = (await git(bot.cwd, 'rev-parse', 'HEAD')).stdout.trim()
    await git(cwd, 'worktree', 'remove', bot.cwd)
    await mkdir(join(bot.cwd, '.omx'), { recursive: true })
    await writeFile(join(bot.cwd, '.omx', 'keep'), 'state')
    await manager.restore(bot, cwd)
    expect(await readFile(join(bot.cwd, '.omx', 'keep'), 'utf8')).toBe('state')
    expect((await git(bot.cwd, 'rev-parse', 'HEAD')).stdout.trim()).toBe(tip)
    await manager.restore(bot, cwd)
    await git(bot.cwd, 'switch', '-c', 'other')
    await expect(manager.restore(bot, cwd)).rejects.toThrow('different branch')
    expect((await git(bot.cwd, 'branch', '--show-current')).stdout.trim()).toBe('other')
  }, 30_000)

  it('reattaches a manually deleted Bot with stale Git registration', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const bot = await manager.create(cwd, { kind: 'headless', agent: 'codex', role: 'bot' })
    await rm(bot.cwd, { recursive: true })
    await manager.restore(bot, cwd)
    expect((await git(bot.cwd, 'branch', '--show-current')).stdout.trim()).toBe(bot.branch)
  }, 30_000)

  it.each(['delivery', 'merge', 'fallback'])('recovers a deleted Bot from %s', async source => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const bot = await manager.create(cwd, { kind: 'headless', agent: 'codex', role: 'bot' })
    await git(bot.cwd, 'commit', '--allow-empty', '-qm', 'session tip')
    const tip = (await git(bot.cwd, 'rev-parse', 'HEAD')).stdout.trim()
    if (source === 'delivery') await manager.updateAutomation(bot.id, { phase: 'queued', deliveryCommit: tip })
    if (source === 'merge') await git(cwd, 'merge', '--no-ff', '-m', `Merge branch '${bot.branch}'`, bot.branch)
    await git(cwd, 'worktree', 'remove', bot.cwd)
    await git(cwd, 'branch', '-D', bot.branch)
    await git(cwd, 'commit', '--allow-empty', '-qm', 'later')
    const restored = source === 'fallback'
      ? await managerFor(root, 'fresh').recover({ ...bot, repositoryPath: cwd, baseCommit: undefined, targetBranch: 'gone' })
      : await manager.restoreBotWorktree('owner', bot.cwd, cwd)
    expect(restored?.id).toBe(bot.id)
    const target = (await git(cwd, 'rev-parse', 'HEAD')).stdout.trim()
    expect((await git(bot.cwd, 'rev-parse', 'HEAD')).stdout.trim()).toBe(source === 'fallback' ? target : tip)
    if (source === 'fallback') {
      expect(restored?.targetBranch).toBe('gone')
      expect(restored).toHaveProperty('recoveryWarning', expect.stringContaining(target.slice(0, 12)))
    }
    else expect(restored).not.toHaveProperty('recoveryWarning')
  }, 30_000)

  it('restores a released bot by owner and original cwd with the same identity and advanced branch', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const bot = await manager.create(cwd, { kind: 'headless', agent: 'codex', role: 'bot' })
    expect(await manager.discardClean(cwd, bot.id)).toBe(true)
    await manager.requestDispose(bot.id)
    await git(cwd, 'commit', '--allow-empty', '-qm', 'later')
    const head = (await git(cwd, 'rev-parse', 'HEAD')).stdout.trim()
    await git(cwd, 'branch', '-f', bot.branch, head)
    const restarted = managerFor(root)
    await expect(restarted.restoreBotWorktree('other', bot.cwd, cwd)).rejects.toThrow('does not own')
    expect(await restarted.restoreBotWorktree('owner', join(bot.cwd, 'other'), cwd)).toBeUndefined()
    const restored = await restarted.restoreBotWorktree('owner', bot.cwd, cwd)
    expect(restored).toMatchObject({
      id: bot.id, projectId: bot.projectId, cwd: bot.cwd, createdAt: bot.createdAt, status: 'ready',
      released: false, baseCommit: bot.baseCommit, automation: { phase: 'queued', deliveryCommit: head },
    })
    expect((await git(bot.cwd, 'rev-parse', 'HEAD')).stdout.trim()).toBe(head)
    expect((await git(bot.cwd, 'branch', '--show-current')).stdout.trim()).toBe(bot.branch)
    const records = await managerFor(root).all()
    expect(records).toHaveLength(1)
    expect(records[0].disposeRequestedAt).toBeUndefined()
    expect(records[0].released).toBe(false)
  }, 30_000)

  it('recreates a missing bot branch from its recorded base, ignoring the current HEAD', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const bot = await manager.create(cwd, { kind: 'headless', agent: 'claude', role: 'bot' })
    await git(cwd, 'worktree', 'remove', '--', bot.cwd)
    await git(cwd, 'branch', '-d', bot.branch)
    await git(cwd, 'commit', '--allow-empty', '-qm', 'later')
    expect(await manager.list(cwd)).toMatchObject([{ status: 'missing' }])
    expect(await manager.restoreBotWorktree('owner', bot.cwd, cwd)).toMatchObject({ id: bot.id, status: 'ready' })
    expect((await git(bot.cwd, 'rev-parse', 'HEAD')).stdout.trim()).toBe(bot.baseCommit)
    expect((await git(bot.cwd, 'branch', '--show-current')).stdout.trim()).toBe(bot.branch)
  }, 30_000)

  it('refuses occupied and redirected bot paths without changing the released record', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const bot = await manager.create(cwd, { kind: 'headless', agent: 'codex', role: 'bot' })
    expect(await manager.release(bot, cwd)).toBe(true)
    await mkdir(bot.cwd)
    await expect(manager.restoreBotWorktree('owner', bot.cwd, cwd)).rejects.toThrow('occupied')
    await writeFile(join(bot.cwd, 'shared.txt'), 'keep')
    await expect(manager.restoreBotWorktree('owner', bot.cwd, cwd)).rejects.toThrow('occupied')
    expect(await readFile(join(bot.cwd, 'shared.txt'), 'utf8')).toBe('keep')
    await rm(dirname(bot.cwd), { recursive: true })
    const outside = join(root, 'outside')
    await mkdir(outside)
    await symlink(outside, dirname(bot.cwd), 'junction')
    await expect(manager.restoreBotWorktree('owner', bot.cwd, cwd)).rejects.toThrow('sibling')
    await expect(stat(bot.cwd)).rejects.toHaveProperty('code', 'ENOENT')
    expect(await manager.findByProjectId(bot.projectId)).toMatchObject({ released: true })
  }, 30_000)

  it('skips non-bot and archived sessions even when released', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const session = await manager.create(cwd, { kind: 'headless', agent: 'codex' })
    expect(await manager.release(session, cwd)).toBe(true)
    expect(await manager.restoreBotWorktree('owner', session.cwd, cwd)).toBeUndefined()
    const bot = await manager.create(cwd, { kind: 'headless', agent: 'codex', role: 'bot' })
    expect(await manager.release(bot, cwd)).toBe(true)
    expect(await manager.trash(cwd, bot.id, {
      id: 'closed', ordinal: 1, projectId: bot.projectId, cwd: bot.cwd, ownerProjectId: 'owner',
      sourceCwd: cwd, provider: bot.agent, role: 'bot', worktreeId: bot.id,
    })).toBe(true)
    expect(await manager.restoreBotWorktree('owner', bot.cwd, cwd)).toBeUndefined()
    await expect(stat(bot.cwd)).rejects.toHaveProperty('code', 'ENOENT')
  }, 30_000)

  it('publishes only worktree transitions, including changes after restart', async () => {
    const { root, cwd } = await repository()
    const events: string[][] = []
    const record = await managerFor(root, 'profile', (...args) => events.push(args))
      .create(cwd, { kind: 'headless', agent: 'codex' })
    const reopened = managerFor(root, 'profile', (...args) => events.push(args))
    await writeFile(join(record.cwd, 'shared.txt'), 'changed')
    await reopened.list(cwd)
    await reopened.list(cwd)
    expect(events).toEqual([['owner', record.id, 'ready'], ['owner', record.id, 'ready:dirty']])
  })

  it.each(['ignored-file', 'commit'] as const)('preserves %s created during failed project registration', async mutation => {
    const { root, cwd } = await repository()
    await writeFile(join(cwd, '.gitignore'), '*.local\n')
    await git(cwd, 'add', '.gitignore')
    await git(cwd, 'commit', '-qm', 'ignore local files')
    let target = ''
    const manager = new AgentWorktreeManager({
      statePath: join(root, 'profile', 'agent-worktrees-v1.json'),
      authorizeOwner: async directory => ({ cwd: await realpath(directory), ownerProjectId: 'owner' }),
      registerProject: async directory => {
        target = directory
        const name = mutation === 'ignored-file' ? 'settings.local' : 'registered.txt'
        await writeFile(join(directory, name), 'keep\n')
        if (mutation === 'commit') {
          await git(directory, 'add', name)
          await git(directory, 'commit', '-qm', 'registration side effect')
        }
        throw new Error('registration failed')
      },
      status,
    })
    await expect(manager.create(cwd, { kind: 'headless', agent: 'codex' })).rejects.toThrow('registration failed')
    expect(await readFile(join(target, mutation === 'ignored-file' ? 'settings.local' : 'registered.txt'), 'utf8')).toBe('keep\n')
    expect((await git(cwd, 'worktree', 'list', '--porcelain')).stdout.replaceAll('\\', '/')).toContain(target.replaceAll('\\', '/'))
  }, 30_000)

  it('keeps ignored local files during release and deferred close', async () => {
    const { root, cwd } = await repository()
    await writeFile(join(cwd, '.gitignore'), '*.local\n')
    await git(cwd, 'add', '.gitignore')
    await git(cwd, 'commit', '-qm', 'ignore local data')
    const manager = managerFor(root)
    const record = await manager.create(cwd, { kind: 'headless', agent: 'codex' })
    const path = join(record.cwd, 'settings.local')
    await writeFile(path, 'keep')
    expect(await manager.release(record, cwd)).toBe(false)
    expect(await manager.discardClean(cwd, record.id)).toBe(false)
    expect(await readFile(path, 'utf8')).toBe('keep')
  }, 30_000)

  it.each(['assume-unchanged', 'skip-worktree'])('keeps files hidden by %s during release and close', async flag => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const record = await manager.create(cwd, { kind: 'headless', agent: 'codex' })
    await git(record.cwd, 'update-index', `--${flag}`, 'shared.txt')
    await writeFile(join(record.cwd, 'shared.txt'), 'local data\n')
    expect(await manager.release(record, cwd)).toBe(false)
    expect(await manager.discardClean(cwd, record.id)).toBe(false)
    expect(await readFile(join(record.cwd, 'shared.txt'), 'utf8')).toBe('local data\n')
  }, 30_000)

  it('keeps a worktree while a Git operation is unfinished', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const record = await manager.create(cwd, { kind: 'headless', agent: 'codex' })
    const marker = (await git(record.cwd, 'rev-parse', '--git-path', 'MERGE_HEAD')).stdout.trim()
    await writeFile(marker, record.baseCommit)
    expect(await manager.release(record, cwd)).toBe(false)
    expect(await manager.discardClean(cwd, record.id)).toBe(false)
    expect(await readFile(marker, 'utf8')).toBe(record.baseCommit)
  }, 30_000)

  it('remounts a released checkout when restoring its archived tab', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const record = await manager.create(cwd, { kind: 'headless', agent: 'claude' })
    expect(await manager.release(record, cwd)).toBe(true)
    await expect(stat(record.cwd)).rejects.toHaveProperty('code', 'ENOENT')
    expect(await manager.trash(cwd, record.id, {
      id: 'closed-tab', ordinal: 1, projectId: record.projectId, cwd: record.cwd, ownerProjectId: record.ownerProjectId,
      sourceCwd: cwd, provider: record.agent, worktreeId: record.id,
    })).toBe(true)
    const restarted = managerFor(root)
    const occupiedFile = join(record.cwd, 'unrelated.txt')
    await mkdir(record.cwd)
    await writeFile(occupiedFile, 'keep this directory\n')
    await expect(restarted.restoreTrash(cwd, record.id)).rejects.toThrow('path is occupied')
    expect(await readFile(occupiedFile, 'utf8')).toBe('keep this directory\n')
    expect(await restarted.listTrash()).toMatchObject([{ id: record.id }])
    await rm(occupiedFile)
    await rm(record.cwd, { recursive: true })
    expect(await restarted.restoreTrash(cwd, record.id)).toMatchObject({ id: record.id, tab: { id: 'closed-tab', cwd: record.cwd } })
    expect(await readFileAt(record.cwd)).toBe('base\n')
    expect(await restarted.listTrash()).toEqual([])
  }, 30_000)

  describe('releaseArchived', () => {
    async function archivedBot() {
      const { root, cwd } = await repository()
      const manager = managerFor(root)
      const bot = await manager.create(cwd, botOptions)
      expect(await manager.trash(cwd, bot.id, {
        id: 'closed-bot', ordinal: 1, projectId: bot.projectId, cwd: bot.cwd, ownerProjectId: bot.ownerProjectId,
        sourceCwd: cwd, provider: bot.agent, role: 'bot', worktreeId: bot.id,
      })).toBe(true)
      const [entry] = await manager.listTrash()
      if (!entry) throw new Error('Expected a trashed bot')
      return { root, cwd, manager, bot, entry }
    }

    it('restores a deleted archive directory without losing its registered index or unrelated worktrees', async () => {
      const { root, manager, cwd, bot, entry } = await archivedBot()
      const other = await retainedIntegration(cwd)
      await rm(other.path, { recursive: true })
      await writeFile(join(bot.cwd, 'shared.txt'), 'staged\n')
      await git(bot.cwd, 'add', 'shared.txt')
      await rm(bot.cwd, { recursive: true })

      expect(await manager.releaseArchived(cwd, bot.id, entry.trashedAt, () => true)).toBe(false)
      expect(await manager.discardClean(cwd, bot.id, undefined, entry.trashedAt)).toBe(false)
      expect(await manager.restoreTrash(cwd, bot.id)).toEqual(entry)
      expect((await git(bot.cwd, 'branch', '--show-current')).stdout.trim()).toBe(bot.branch)
      expect((await git(bot.cwd, 'show', ':shared.txt')).stdout.trim()).toBe('staged')
      expect((await readFile(join(bot.cwd, 'shared.txt'), 'utf8')).trim()).toBe('staged')
      expect((await git(cwd, 'worktree', 'list', '--porcelain')).stdout).toContain(`branch refs/heads/${other.branch}`)
      expect(await managerFor(root).listTrash()).toEqual([])
    }, 60_000)

    it('preserves the archive and registration when the missing checkout is locked', async () => {
      const { manager, cwd, bot, entry } = await archivedBot()
      await git(cwd, 'worktree', 'lock', '--reason', 'offline', bot.cwd)
      await rm(bot.cwd, { recursive: true })
      await expect(manager.restoreTrash(cwd, bot.id)).rejects.toThrow(/lock/i)
      await expect(stat(bot.cwd)).rejects.toHaveProperty('code', 'ENOENT')
      expect(await manager.listTrash()).toEqual([entry])
      expect((await git(cwd, 'worktree', 'list', '--porcelain')).stdout).toContain('locked offline')
    }, 60_000)

    it.each(['reused path', 'branch elsewhere', 'unmerged tip'])(
      'keeps an externally unlinked archive with a %s',
      async reason => {
        const { root, manager, cwd, bot, entry } = await archivedBot()
        if (reason === 'unmerged tip') await git(bot.cwd, 'commit', '--allow-empty', '-qm', 'unmerged')
        const head = (await git(bot.cwd, 'rev-parse', 'HEAD')).stdout.trim()
        await git(cwd, 'worktree', 'remove', '--', bot.cwd)
        if (reason === 'reused path') {
          await mkdir(bot.cwd)
          await writeFile(join(bot.cwd, 'local.txt'), 'keep')
        }
        if (reason === 'branch elsewhere') await git(cwd, 'worktree', 'add', '-q', join(root, 'elsewhere'), bot.branch)

        expect(await manager.discardClean(cwd, bot.id, undefined, entry.trashedAt)).toBe(false)
        expect(await managerFor(root).listTrash()).toEqual([entry])
        expect((await git(cwd, 'rev-parse', bot.branch)).stdout.trim()).toBe(head)
        if (reason === 'reused path') expect(await readFile(join(bot.cwd, 'local.txt'), 'utf8')).toBe('keep')
        if (reason === 'branch elsewhere') expect((await git(join(root, 'elsewhere'), 'branch', '--show-current')).stdout.trim()).toBe(bot.branch)
      },
      60_000,
    )

    it('frees a clean checkout and preserves the archived tab and branch tip for restore and reopen', async () => {
      const { root, cwd, manager, bot, entry } = await archivedBot()
      await git(bot.cwd, 'commit', '--allow-empty', '-qm', 'session tip')
      const tip = (await git(bot.cwd, 'rev-parse', 'HEAD')).stdout.trim()
      expect(await manager.releaseArchived(cwd, bot.id, entry.trashedAt, () => true)).toBe(false)
      await git(cwd, 'merge', '--ff-only', bot.branch)

      expect(await manager.releaseArchived(cwd, bot.id, entry.trashedAt, () => true)).toBe(true)
      await expect(stat(bot.cwd)).rejects.toHaveProperty('code', 'ENOENT')
      expect((await git(cwd, 'worktree', 'list', '--porcelain')).stdout.match(/^worktree /gm)).toHaveLength(1)
      expect((await git(cwd, 'rev-parse', `refs/heads/${bot.branch}`)).stdout.trim()).toBe(tip)

      const restarted = managerFor(root)
      expect(await restarted.listTrash()).toEqual([{ ...entry, released: true }])
      expect(await restarted.restoreTrash(cwd, bot.id)).toEqual({ ...entry, released: true })
      expect(await restarted.listTrash()).toEqual([])
      expect(await managerFor(root).restoreBotWorktree(bot.ownerProjectId, bot.cwd, cwd))
        .toMatchObject({ id: bot.id, projectId: bot.projectId, cwd: bot.cwd, status: 'ready', released: false })
      expect((await git(bot.cwd, 'branch', '--show-current')).stdout.trim()).toBe(bot.branch)
      expect((await git(bot.cwd, 'rev-parse', 'HEAD')).stdout.trim()).toBe(tip)
    }, 30_000)

    it('considers only one checkout per tick even when the oldest one stays busy', async () => {
      const { manager, cwd, bot } = await archivedBot()
      const second = await manager.create(cwd, botOptions)
      await manager.trash(cwd, second.id, {
        id: 'second', ordinal: 2, projectId: second.projectId, cwd: second.cwd, ownerProjectId: second.ownerProjectId,
        sourceCwd: cwd, provider: second.agent, role: second.role, worktreeId: second.id,
      })
      const later = Date.now() + 3_601_000
      const idle = (projectId: string) => projectId !== bot.projectId
      const reports: string[] = []
      const report = (id: string) => { reports.push(id) }
      expect(await manager.releaseExpiredTrash(later, idle, report)).toBe(true)
      expect(reports).toEqual([])
      expect(await manager.releaseExpiredTrash(later + 60_000, idle, report)).toBe(false)
      expect(reports).toEqual([second.id])
      expect(await stat(bot.cwd)).toBeDefined()
      await expect(stat(second.cwd)).rejects.toHaveProperty('code', 'ENOENT')
    }, 30_000)

    it('waits an hour, rechecks activity before removal and skips already released entries', async () => {
      const { manager, entry, bot } = await archivedBot()
      const reports: string[] = []
      const report = (id: string) => { reports.push(id) }
      const later = Date.now() + 3_601_000
      await manager.releaseExpiredTrash(Date.now(), () => true, report)
      let checks = 0
      await manager.releaseExpiredTrash(later, () => ++checks < 5, report)
      expect(reports).toEqual([])
      expect(await stat(bot.cwd)).toBeDefined()
      await manager.releaseExpiredTrash(later, () => true, report)
      await manager.releaseExpiredTrash(later, () => true, report)
      expect(reports).toEqual([entry.id])
      await expect(stat(bot.cwd)).rejects.toHaveProperty('code', 'ENOENT')
    }, 30_000)

    it.each(['stale timestamp', 'busy callback', 'ignored .env', 'dirty tracked file'])(
      'retains the archived checkout and tab for a %s',
      async reason => {
        const { root, cwd, manager, bot, entry } = await archivedBot()
        const ignored = reason === 'ignored .env'
        const file = join(bot.cwd, ignored ? '.env' : 'shared.txt')
        if (ignored) {
          await writeFile(join(cwd, '.git', 'info', 'exclude'), '.env\n')
          await writeFile(file, 'local only\n')
          expect((await git(bot.cwd, 'status', '--porcelain')).stdout).toBe('')
        } else if (reason === 'dirty tracked file') {
          await writeFile(file, 'unsaved changes\n')
        }
        const contents = await readFile(file, 'utf8')
        const timestamp = reason === 'stale timestamp' ? '2000-01-01T00:00:00.000Z' : entry.trashedAt

        expect(await manager.releaseArchived(cwd, bot.id, timestamp, () => reason !== 'busy callback')).toBe(false)
        expect(await readFile(file, 'utf8')).toBe(contents)
        expect((await git(bot.cwd, 'branch', '--show-current')).stdout.trim()).toBe(bot.branch)
        const restarted = managerFor(root)
        expect(await restarted.listTrash()).toEqual([entry])
        expect((await restarted.findByProjectId(bot.projectId))?.released).not.toBe(true)
      },
      30_000,
    )
  })

  it.each(['directory', 'registration', 'branch'])('clears an archive after external removal of its %s', async removal => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const record = await manager.create(cwd, { kind: 'headless', agent: 'codex' })
    expect(await manager.trash(cwd, record.id, {
      id: 'missing-tab', ordinal: 1, projectId: record.projectId, cwd: record.cwd, ownerProjectId: record.ownerProjectId,
      sourceCwd: cwd, provider: record.agent, worktreeId: record.id,
    })).toBe(true)
    const [entry] = await manager.listTrash()
    if (!entry) throw new Error('Expected a trashed worktree')
    if (removal === 'directory') await rm(record.cwd, { recursive: true, force: true })
    else {
      await git(cwd, 'worktree', 'remove', '--', record.cwd)
      if (removal === 'branch') await git(cwd, 'branch', '-d', record.branch)
    }
    expect(await manager.discardClean(cwd, record.id, undefined, entry.trashedAt)).toBe(true)
    expect((await git(cwd, 'worktree', 'list', '--porcelain')).stdout.replaceAll('\\', '/'))
      .not.toContain(record.cwd.replaceAll('\\', '/'))
    expect((await git(cwd, 'branch', '--list', record.branch)).stdout).toBe('')
    expect(await manager.listTrash()).toEqual([])
  }, 30_000)

  it.each(['missing', 'pruned'])('only force purges a %s checkout with unmerged commits', async state => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const record = await manager.create(cwd, { kind: 'headless', agent: 'codex' })
    await writeFile(join(record.cwd, 'unmerged.txt'), 'keep\n')
    await git(record.cwd, 'add', 'unmerged.txt')
    await git(record.cwd, 'commit', '-qm', 'unmerged work')
    expect(await manager.trash(cwd, record.id, {
      id: 'unmerged-tab', ordinal: 1, projectId: record.projectId, cwd: record.cwd, ownerProjectId: record.ownerProjectId,
      sourceCwd: cwd, provider: record.agent, worktreeId: record.id,
    })).toBe(true)
    const [entry] = await manager.listTrash()
    if (!entry) throw new Error('Expected a trashed worktree')
    await rm(record.cwd, { recursive: true, force: true })
    if (state === 'pruned') await git(cwd, 'worktree', 'prune', '--expire', 'now')
    expect(await manager.discardClean(cwd, record.id, undefined, entry.trashedAt)).toBe(false)
    expect((await git(cwd, 'branch', '--list', record.branch)).stdout).toContain(record.branch)
    expect(await manager.listTrash()).toMatchObject([{ id: record.id }])
    expect(await manager.purgeTrash(entry, () => true)).toBe(true)
    expect((await git(cwd, 'branch', '--list', record.branch)).stdout).toBe('')
    expect(await manager.listTrash()).toEqual([])
  }, 30_000)

  it.each(['locked', 'switched', 'reused', 'busy', 'stale'])('refuses force purge of a %s archive', async state => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const record = await manager.create(cwd, { kind: 'headless', agent: 'codex' })
    await manager.trash(cwd, record.id, {
      id: 'protected', ordinal: 1, projectId: record.projectId, cwd: record.cwd, ownerProjectId: record.ownerProjectId,
      sourceCwd: cwd, provider: record.agent, worktreeId: record.id,
    })
    const [entry] = await manager.listTrash()
    if (!entry) throw new Error('Expected a trashed worktree')
    if (state === 'locked') await git(cwd, 'worktree', 'lock', record.cwd)
    if (state === 'switched') await git(record.cwd, 'switch', '-c', 'other')
    if (state === 'reused') {
      await git(cwd, 'worktree', 'remove', '--', record.cwd)
      await mkdir(record.cwd)
    }
    if (state === 'stale') entry.trashedAt = '2000-01-01T00:00:00.000Z'
    await writeFile(join(record.cwd, 'keep.txt'), 'keep')
    expect(await manager.purgeTrash(entry, () => state !== 'busy')).toBe(false)
    expect(await readFile(join(record.cwd, 'keep.txt'), 'utf8')).toBe('keep')
    expect(await manager.listTrash()).toHaveLength(1)
  }, 30_000)

  it('allows either restore or cleanup to win for the same archived worktree', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const record = await manager.create(cwd, { kind: 'headless', agent: 'claude' })
    expect(await manager.trash(cwd, record.id, {
      id: 'closing-tab', ordinal: 1, projectId: record.projectId, cwd: record.cwd, ownerProjectId: record.ownerProjectId,
      sourceCwd: cwd, provider: record.agent, worktreeId: record.id,
    })).toBe(true)
    const [entry] = await manager.listTrash()
    if (!entry) throw new Error('Expected a trashed worktree')
    const [restored, removed] = await Promise.allSettled([
      manager.restoreTrash(cwd, record.id),
      manager.discardClean(cwd, record.id, undefined, entry.trashedAt),
    ])
    expect(removed.status).toBe('fulfilled')
    expect(removed.status === 'fulfilled' && removed.value).toBe(restored.status === 'rejected')
    expect(await manager.listTrash()).toEqual([])
    if (restored.status === 'fulfilled') await expect(stat(record.cwd)).resolves.toBeDefined()
    else await expect(stat(record.cwd)).rejects.toHaveProperty('code', 'ENOENT')
  }, 30_000)

  it('keeps a retained integration linked while its archived session can be restored', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const record = await manager.create(cwd, { kind: 'headless', agent: 'claude' })
    const integration = await retainedIntegration(cwd)
    await manager.updateAutomation(record.id, {
      phase: 'blocked', deliveryCommit: record.baseCommit,
      integrationPath: integration.path, integrationBranch: integration.branch,
      baselineCommit: record.baseCommit, integrationCommit: integration.head,
      reason: 'verification failed',
    })
    expect(await manager.trash(cwd, record.id, {
      id: 'closed-tab', ordinal: 1, projectId: record.projectId, cwd: record.cwd, ownerProjectId: record.ownerProjectId,
      sourceCwd: cwd, provider: record.agent, worktreeId: record.id,
    })).toBe(true)
    expect((await git(cwd, 'worktree', 'list', '--porcelain')).stdout.replaceAll('/', '\\')).toContain(integration.path)
    expect(await manager.restoreTrash(cwd, record.id)).toMatchObject({ id: record.id })
    expect((await git(cwd, 'branch', '--list', integration.branch)).stdout).toContain(integration.branch)
  }, 30_000)

  it('discards a clean retained integration only when permanently clearing its archived session', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const record = await manager.create(cwd, { kind: 'headless', agent: 'claude' })
    const integration = await retainedIntegration(cwd)
    await manager.updateAutomation(record.id, {
      phase: 'blocked', deliveryCommit: record.baseCommit,
      integrationPath: integration.path, integrationBranch: integration.branch,
      baselineCommit: record.baseCommit, integrationCommit: integration.head,
      reason: 'verification failed',
    })
    await manager.trash(cwd, record.id, {
      id: 'closed-tab', ordinal: 1, projectId: record.projectId, cwd: record.cwd, ownerProjectId: record.ownerProjectId,
      sourceCwd: cwd, provider: record.agent, worktreeId: record.id,
    })
    const [entry] = await manager.listTrash()
    expect(entry).toBeDefined()
    if (!entry) throw new Error('Archived session was not listed')

    expect(await manager.discardClean(cwd, record.id, undefined, entry.trashedAt)).toBe(true)
    await expect(stat(record.cwd)).rejects.toHaveProperty('code', 'ENOENT')
    await expect(stat(integration.path)).rejects.toHaveProperty('code', 'ENOENT')
    expect((await git(cwd, 'branch', '--list', record.branch, integration.branch)).stdout).toBe('')
  }, 30_000)

  it('persists every retained integration and force clears dirty integrations only on explicit purge', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const record = await manager.create(cwd, { kind: 'headless', agent: 'claude' })
    const first = await retainedIntegration(cwd, '11111111-1111-4111-8111-111111111111')
    const second = await retainedIntegration(cwd, '22222222-2222-4222-8222-222222222222')
    await manager.updateAutomation(record.id, {
      phase: 'merged', deliveryCommit: record.baseCommit, pendingDeliveryCommit: 'pending-commit',
      retainedIntegrations: [
        { integrationPath: first.path, integrationBranch: first.branch, integrationCommit: first.head },
        { integrationPath: second.path, integrationBranch: second.branch, integrationCommit: second.head },
      ],
    })
    await writeFile(join(second.path, 'keep.txt'), 'keep\n')
    await manager.trash(cwd, record.id, {
      id: 'closed-tab', ordinal: 1, projectId: record.projectId, cwd: record.cwd, ownerProjectId: record.ownerProjectId,
      sourceCwd: cwd, provider: record.agent, worktreeId: record.id,
    })
    const [entry] = await manager.listTrash()
    if (!entry) throw new Error('Archived session was not listed')

    const restarted = managerFor(root)
    const stored = await restarted.findByProjectId(record.projectId)
    expect(stored?.automation).toMatchObject({ pendingDeliveryCommit: 'pending-commit' })
    expect(stored?.automation?.retainedIntegrations).toHaveLength(2)
    stored?.automation?.retainedIntegrations?.pop()
    expect((await restarted.findByProjectId(record.projectId))?.automation?.retainedIntegrations).toHaveLength(2)
    expect(await restarted.discardClean(cwd, record.id, undefined, entry.trashedAt)).toBe(false)
    await expect(stat(first.path)).resolves.toBeDefined()
    await expect(readFile(join(second.path, 'keep.txt'), 'utf8')).resolves.toBe('keep\n')

    expect(await restarted.purgeTrash(entry, path => path !== second.path)).toBe(false)
    await expect(stat(first.path)).resolves.toBeDefined()
    expect(await restarted.purgeTrash(entry, () => true)).toBe(true)
    await expect(stat(first.path)).rejects.toHaveProperty('code', 'ENOENT')
    await expect(stat(second.path)).rejects.toHaveProperty('code', 'ENOENT')
  }, 30_000)

  it('preserves both archived worktrees when the retained integration has local files', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const record = await manager.create(cwd, { kind: 'headless', agent: 'claude' })
    const integration = await retainedIntegration(cwd)
    await writeFile(join(integration.path, 'keep.txt'), 'keep\n')
    await manager.updateAutomation(record.id, {
      phase: 'blocked', deliveryCommit: record.baseCommit,
      integrationPath: integration.path, integrationBranch: integration.branch,
      baselineCommit: record.baseCommit, integrationCommit: integration.head,
      reason: 'verification failed',
    })
    await manager.trash(cwd, record.id, {
      id: 'closed-tab', ordinal: 1, projectId: record.projectId, cwd: record.cwd, ownerProjectId: record.ownerProjectId,
      sourceCwd: cwd, provider: record.agent, worktreeId: record.id,
    })
    const [entry] = await manager.listTrash()
    expect(entry).toBeDefined()
    if (!entry) throw new Error('Archived session was not listed')

    expect(await manager.discardClean(cwd, record.id, undefined, entry.trashedAt)).toBe(false)
    expect(await readFile(join(integration.path, 'keep.txt'), 'utf8')).toBe('keep\n')
    await expect(stat(record.cwd)).resolves.toBeDefined()
    expect(await manager.listTrash()).toMatchObject([{ id: record.id }])
  }, 30_000)

  it('suppresses legacy disposal and automatic release once a worktree is archived', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const record = await manager.create(cwd, { kind: 'headless', agent: 'claude' })
    expect(await manager.requestDispose(record.id)).toBe(true)
    const previous = await manager.findByProjectId(record.projectId)
    expect(previous?.disposeRequestedAt).toBeDefined()
    expect(await manager.trash(cwd, record.id, {
      id: 'preserve-tab', ordinal: 1, projectId: record.projectId, cwd: record.cwd, ownerProjectId: record.ownerProjectId,
      sourceCwd: cwd, provider: record.agent, worktreeId: record.id,
    })).toBe(true)
    const restarted = managerFor(root)
    expect(await restarted.requestDispose(record.id)).toBe(false)
    expect(await restarted.discardClean(cwd, record.id, previous?.disposeRequestedAt)).toBe(false)
    expect(await restarted.release(record, cwd)).toBe(false)
    expect(await readFileAt(record.cwd)).toBe('base\n')
    expect(await restarted.listTrash()).toMatchObject([{ id: record.id }])
  }, 30_000)

  it('discards a clean worktree after a host restart and keeps a dirty one', async () => {
    const { root, cwd } = await repository()
    const createManager = () => new AgentWorktreeManager({
      statePath: join(root, 'profile', 'agent-worktrees-v1.json'),
      authorizeOwner: async (directory) => ({ cwd: await realpath(directory), ownerProjectId: 'owner' }),
      registerProject: async (directory) => ({
        id: directory, path: directory, folders: [directory], primaryFolder: directory,
        name: 'Worktree', harness: 'omp', pinned: false, createdAt: '', lastOpenedAt: '', sessionCount: 0,
      }),
      status,
    })
    const options = { kind: 'headless', agent: 'claude' } as const
    const clean = await createManager().create(cwd, options)
    const dirty = await createManager().create(cwd, options)
    await writeFile(join(dirty.cwd, 'untracked.txt'), 'keep')
    const reloaded = createManager()

    expect(await reloaded.discardClean(cwd, clean.id)).toBe(true)
    expect(await reloaded.discardClean(cwd, dirty.id)).toBe(false)
    await expect(stat(clean.cwd)).rejects.toHaveProperty('code', 'ENOENT')
    expect((await git(cwd, 'rev-parse', clean.branch)).stdout.trim()).toBe(clean.baseCommit)
    expect(await reloaded.findByProjectId(clean.projectId)).toMatchObject({ released: true })
    expect(await readFile(join(dirty.cwd, 'untracked.txt'), 'utf8')).toBe('keep')
  })

  it('releases an unchanged worktree, restores it at the same path, and discards it cleanly', async () => {
    const { root, cwd } = await repository()
    const registered: string[] = []
    let registrationFailure = false
    const manager = new AgentWorktreeManager({
      statePath: join(root, 'profile', 'agent-worktrees-v1.json'),
      authorizeOwner: async (directory) => ({ cwd: await realpath(directory), ownerProjectId: 'owner' }),
      registerProject: async (directory) => {
        if (registrationFailure) throw new Error('project refresh failed')
        registered.push(directory)
        return {
          id: directory, path: directory, folders: [directory], primaryFolder: directory,
          name: 'Worktree', harness: 'omp', pinned: false, createdAt: '', lastOpenedAt: '', sessionCount: 0,
        }
      },
      status,
    })
    const record = await manager.create(cwd, { kind: 'headless', agent: 'claude' })
    expect(await manager.release(record, cwd)).toBe(true)
    await expect(stat(record.cwd)).rejects.toHaveProperty('code', 'ENOENT')
    expect((await git(cwd, 'branch', '--list', record.branch)).stdout.trim()).toBe(record.branch)
    expect(await manager.list(cwd)).toEqual([])

    registrationFailure = true
    await expect(manager.restore(record, cwd)).rejects.toThrow('project refresh failed')
    await expect(stat(record.cwd)).rejects.toHaveProperty('code', 'ENOENT')
    registrationFailure = false

    const restored = await manager.restore(record, cwd)
    expect(restored).toMatchObject({ id: record.id, status: 'ready', released: false })
    expect(registered.at(-1)).toBe(record.cwd)
    expect(await readFileAt(restored.cwd)).toBe('base\n')

    expect(await manager.discardClean(cwd, record.id)).toBe(true)
    await expect(stat(record.cwd)).rejects.toHaveProperty('code', 'ENOENT')
    expect((await git(cwd, 'rev-parse', record.branch)).stdout.trim()).toBe(record.baseCommit)
    expect(await manager.findByProjectId(record.projectId)).toMatchObject({ released: true })
  }, 30_000)

  it('preserves files created by failed restore registration', async () => {
    const { root, cwd } = await repository()
    await writeFile(join(cwd, '.gitignore'), '*.local\n')
    await git(cwd, 'add', '.gitignore')
    await git(cwd, 'commit', '-qm', 'ignore local files')
    let fail = false
    const manager = new AgentWorktreeManager({
      statePath: join(root, 'profile', 'agent-worktrees-v1.json'),
      authorizeOwner: async directory => ({ cwd: await realpath(directory), ownerProjectId: 'owner' }),
      registerProject: async directory => {
        if (fail) {
          await writeFile(join(directory, 'restore.local'), 'keep\n')
          throw new Error('restore registration failed')
        }
        return { id: directory, path: directory, folders: [directory], primaryFolder: directory,
          name: 'Worktree', harness: 'omp', pinned: false, createdAt: '', lastOpenedAt: '', sessionCount: 0 }
      },
      status,
    })
    const record = await manager.create(cwd, { kind: 'headless', agent: 'codex' })
    expect(await manager.release(record, cwd)).toBe(true)
    fail = true
    await expect(manager.restore(record, cwd)).rejects.toThrow('restore registration failed')
    expect(await readFile(join(record.cwd, 'restore.local'), 'utf8')).toBe('keep\n')
    expect((await git(cwd, 'worktree', 'list', '--porcelain')).stdout.replaceAll('\\', '/')).toContain(record.cwd.replaceAll('\\', '/'))
  }, 30_000)

  it('restores a worktree recorded as ready after its directory vanished', async () => {
    const { root, cwd } = await repository()
    const manager = new AgentWorktreeManager({
      statePath: join(root, 'profile', 'agent-worktrees-v1.json'),
      authorizeOwner: async (directory) => ({ cwd: await realpath(directory), ownerProjectId: 'owner' }),
      registerProject: async (directory) => ({
        id: directory, path: directory, folders: [directory], primaryFolder: directory,
        name: 'Worktree', harness: 'omp', pinned: false, createdAt: '', lastOpenedAt: '', sessionCount: 0,
      }),
      status,
    })
    const record = await manager.create(cwd, { kind: 'headless', agent: 'claude' })
    await git(cwd, 'worktree', 'remove', '--force', record.cwd)
    await expect(stat(record.cwd)).rejects.toHaveProperty('code', 'ENOENT')

    const restored = await manager.restore(record, cwd)
    expect(restored).toMatchObject({ id: record.id, status: 'ready', released: false })
    expect(await readFileAt(restored.cwd)).toBe('base\n')
    expect(await manager.discardClean(cwd, record.id)).toBe(true)
  }, 30_000)

  it('keeps a worktree that has changes when release or clean discard is requested', async () => {
    const { root, cwd } = await repository()
    const manager = new AgentWorktreeManager({
      statePath: join(root, 'profile', 'agent-worktrees-v1.json'),
      authorizeOwner: async (directory) => ({ cwd: await realpath(directory), ownerProjectId: 'owner' }),
      registerProject: async (directory) => ({
        id: directory, path: directory, folders: [directory], primaryFolder: directory,
        name: 'Worktree', harness: 'omp', pinned: false, createdAt: '', lastOpenedAt: '', sessionCount: 0,
      }),
      status,
    })
    const record = await manager.create(cwd, { kind: 'headless', agent: 'claude' })
    await writeFile(join(record.cwd, 'change.txt'), 'keep\n')

    expect(await manager.release(record, cwd)).toBe(false)
    expect(await manager.discardClean(cwd, record.id)).toBe(false)
    expect(await readFile(join(record.cwd, 'change.txt'), 'utf8')).toBe('keep\n')
  }, 30_000)

  it('discards a clean worktree after its branch is merged into the target', async () => {
    const { root, cwd } = await repository()
    const manager = new AgentWorktreeManager({
      statePath: join(root, 'profile', 'agent-worktrees-v1.json'),
      authorizeOwner: async (directory) => ({ cwd: await realpath(directory), ownerProjectId: 'owner' }),
      registerProject: async (directory) => ({
        id: directory, path: directory, folders: [directory], primaryFolder: directory,
        name: 'Worktree', harness: 'omp', pinned: false, createdAt: '', lastOpenedAt: '', sessionCount: 0,
      }),
      status,
    })
    const record = await manager.create(cwd, { kind: 'headless', agent: 'claude' })
    await writeFile(join(record.cwd, 'merged.txt'), 'merged\n')
    await git(record.cwd, 'add', 'merged.txt')
    await git(record.cwd, 'commit', '-q', '-m', 'session change')

    expect(await manager.discardClean(cwd, record.id)).toBe(false)
    await git(cwd, 'merge', '--ff-only', record.branch)
    await writeFile(join(record.cwd, 'untracked.txt'), 'keep\n')
    expect(await manager.discardClean(cwd, record.id)).toBe(false)
    expect(await readFile(join(record.cwd, 'untracked.txt'), 'utf8')).toBe('keep\n')
    await rm(join(record.cwd, 'untracked.txt'))

    expect(await manager.discardClean(cwd, record.id)).toBe(true)
    await expect(stat(record.cwd)).rejects.toHaveProperty('code', 'ENOENT')
    expect((await git(cwd, 'rev-parse', record.branch)).stdout.trim()).toBe((await git(cwd, 'rev-parse', 'HEAD')).stdout.trim())
    expect(await manager.findByProjectId(record.projectId)).toMatchObject({ released: true })
  }, 30_000)

  it.skipIf(process.platform !== 'win32')('checks out long paths without changing repository Git configuration', async () => {
    const { root, cwd } = await repository()
    const file = join('a'.repeat(75), 'b'.repeat(75), 'source.c')
    const target = join(root, `worktree-${'c'.repeat(120)}`)
    const source = join(cwd, file)
    expect(join(target, file).length).toBeGreaterThan(260)
    await mkdir(dirname(source), { recursive: true })
    await writeFile(source, 'source\n')
    await git(cwd, '-c', 'core.longpaths=true', 'add', '--', file)
    await git(cwd, '-c', 'core.longpaths=true', 'commit', '-qm', 'add nested file')
    await git(cwd, 'config', '--local', 'core.longpaths', 'false')

    await createGitWorktree(cwd, target, 'aio/session/long-path')

    await expect(readFile(join(target, file), 'utf8')).resolves.toBe('source\n')
    expect((await git(cwd, 'config', '--local', 'core.longpaths')).stdout.trim()).toBe('false')
  }, 30_000)

  it('explains how to proceed when the current branch has no commits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-agent-worktrees-'))
    roots.push(root)
    const cwd = join(root, 'project')
    await git(root, 'init', '-q', cwd)
    const projectPath = await realpath(cwd)
    const manager = new AgentWorktreeManager({
      statePath: join(root, 'profile', 'agent-worktrees-v1.json'),
      authorizeOwner: async () => ({ cwd: projectPath, ownerProjectId: 'owner-project' }),
      registerProject: async () => { throw new Error('Unexpected project registration') },
      status,
    })
    await expect(manager.create(projectPath, { kind: 'terminal', agent: 'claude' }))
      .rejects.toThrow('Create the first commit in the project checkout before starting a Worktree session.')
    await expect(stat(join(root, 'project.worktrees'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await manager.list(projectPath, false)).toEqual([])
  }, 30_000)

  it('refuses a redirected sibling worktree directory', async () => {
    const { root, cwd } = await repository()
    const outside = join(root, 'redirected')
    await mkdir(outside)
    await symlink(outside, `${cwd}.worktrees`, 'junction')
    await expect(projectWorktreeDirectory(cwd)).rejects.toThrow('must be a sibling on the same volume')
  }, 30_000)

  it('pins creation to the inspected commit even when the source branch advances', async () => {
    const { root, cwd } = await repository()
    const { stdout } = await git(cwd, 'rev-parse', 'HEAD')
    const pinned = stdout.trim()
    await writeFile(join(cwd, 'later.txt'), 'later\n')
    await git(cwd, 'add', 'later.txt')
    await git(cwd, 'commit', '-q', '-m', 'later')
    const target = join(root, 'pinned-worktree')

    await createGitWorktree(cwd, target, 'aio/session/pinned', pinned)

    expect((await git(target, 'rev-parse', 'HEAD')).stdout.trim()).toBe(pinned)
    await expect(readFile(join(target, 'later.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  }, 30_000)

  it('creates one persistent worktree and branch per session and reports changes', async () => {
    const { root, cwd } = await repository()
    let projectSequence = 0
    const managerOptions = {
      statePath: join(root, 'profile', 'agent-worktrees-v1.json'),
      authorizeOwner: async (value: string) => ({ cwd: await realpath(value), ownerProjectId: 'owner-project' }),
      registerProject: async (value: string): Promise<ProjectRecord> => {
        const path = await realpath(value)
        return {
          id: `worktree-project-${++projectSequence}`, harness: 'omp', name: 'agent', path,
          folders: [path], primaryFolder: path, pinned: false,
          createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(), sessionCount: 0,
        }
      },
      status,
    }
    const manager = new AgentWorktreeManager(managerOptions)
    const terminal = await manager.create(cwd, { kind: 'terminal', agent: 'omp' })
    const bot = await manager.create(cwd, { kind: 'headless', agent: 'claude', role: 'bot' })

    expect(terminal.ownerProjectId).toBe('owner-project')
    expect(terminal.projectId).not.toBe(bot.projectId)
    expect(terminal.cwd).not.toBe(bot.cwd)
    expect(dirname(terminal.cwd)).toBe(join(dirname(cwd), 'project.worktrees'))
    expect(dirname(bot.cwd)).toBe(dirname(terminal.cwd))
    expect(terminal.branch).toMatch(/^aio\/session\/omp-[0-9a-f]{8}$/)
    expect(bot.branch).toMatch(/^aio\/session\/claude-bot-[0-9a-f]{8}$/)
    expect(terminal.baseCommit).toMatch(/^[0-9a-f]{40}$/)
    expect(terminal.targetBranch).toBe('master')

    await writeFile(join(terminal.cwd, 'shared.txt'), 'terminal change\n')
    expect(await readFileAt(bot.cwd)).toBe('base\n')
    expect(await readFileAt(cwd)).toBe('base\n')
    expect(await manager.diff(cwd, terminal.id)).toMatchObject({
      staged: false,
      truncated: false,
      text: expect.stringContaining('+terminal change'),
    })

    const reloaded = new AgentWorktreeManager(managerOptions)
    const listed = await reloaded.list(cwd)
    expect(listed).toHaveLength(2)
    expect(listed.find(({ id }) => id === terminal.id)).toMatchObject({ status: 'ready', dirty: true, changeCount: 1 })
    expect(listed.find(({ id }) => id === bot.id)).toMatchObject({ status: 'ready', dirty: false, changeCount: 0 })
  }, 30_000)

  it('retains a missing worktree in the ledger instead of silently losing its session', async () => {
    const { root, cwd } = await repository()
    const manager = new AgentWorktreeManager({
      statePath: join(root, 'profile', 'agent-worktrees-v1.json'),
      authorizeOwner: async (value) => ({ cwd: await realpath(value), ownerProjectId: 'owner-project' }),
      registerProject: async (value) => {
        const path = await realpath(value)
        return { id: 'grant', harness: 'omp', name: 'agent', path, folders: [path], primaryFolder: path, pinned: false, createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(), sessionCount: 0 }
      },
      status,
    })
    const record = await manager.create(cwd, { kind: 'headless', agent: 'codex' })
    await git(cwd, 'worktree', 'remove', '--force', record.cwd)

    expect(await manager.list(cwd)).toEqual([
      expect.objectContaining({ id: record.id, status: 'missing', error: expect.stringMatching(/no longer linked/) }),
    ])
  }, 30_000)

  it('persists a close intent across restarts until the worktree takes it back', async () => {
    const { root, cwd } = await repository()
    const managerOptions = {
      statePath: join(root, 'profile', 'agent-worktrees-v1.json'),
      authorizeOwner: async (value: string) => ({ cwd: await realpath(value), ownerProjectId: 'owner-project' }),
      registerProject: async (value: string): Promise<ProjectRecord> => {
        const path = await realpath(value)
        return {
          id: 'worktree-project', harness: 'omp', name: 'agent', path, folders: [path], primaryFolder: path,
          pinned: false, createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(), sessionCount: 0,
        }
      },
      status,
    }
    const record = await new AgentWorktreeManager(managerOptions).create(cwd, { kind: 'headless', agent: 'claude' })
    const manager = new AgentWorktreeManager(managerOptions)

    expect(await manager.requestDispose(record.id)).toBe(true)
    const requestedAt = (await manager.findByProjectId(record.projectId))?.disposeRequestedAt
    expect(requestedAt).toBeTruthy()
    const reloaded = new AgentWorktreeManager(managerOptions)
    expect((await reloaded.findByProjectId(record.projectId))?.disposeRequestedAt).toBe(requestedAt)
    // A sweep acting on an older intent must not remove a worktree whose tab
    // reopened and took the close request back.
    expect(await reloaded.discardClean(cwd, record.id, '2000-01-01T00:00:00.000Z')).toBe(false)
    expect((await reloaded.findByProjectId(record.projectId))?.disposeRequestedAt).toBe(requestedAt)

    // A stale clear from an older close must not cancel a newer intent.
    await reloaded.clearDispose(record.id, '2000-01-01T00:00:00.000Z')
    expect((await reloaded.findByProjectId(record.projectId))?.disposeRequestedAt).toBe(requestedAt)
    await reloaded.clearDispose(record.id, requestedAt)
    expect((await reloaded.findByProjectId(record.projectId))?.disposeRequestedAt).toBeUndefined()
    expect(await reloaded.requestDispose('missing')).toBe(false)
  }, 30_000)

  const agents = ['omp', 'claude', 'codex', 'grok-build', 'pi'] as const
  const roles = [undefined, 'bot'] as const
  it.skipIf(process.platform !== 'win32').each(agents.flatMap(agent => roles.map(role => ({ agent, role }))))(
    'retries partially removed clean worktrees for $agent with role $role',
    async ({ agent, role }) => {
      const { root, cwd } = await repository()
      const profile = `${agent}-${role ?? 'ordinary'}`
      const manager = managerFor(root, profile)
      const record = await manager.create(cwd, { kind: 'headless', agent, role })
      const holder = spawn(process.execPath, ['-e', "process.stdout.write('ready'); setInterval(() => {}, 1000)"], {
        cwd: record.cwd,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      })
      try {
        if (!holder.stdout) throw new Error('Expected child process output')
        await once(holder.stdout, 'data')
        expect(await manager.discardClean(cwd, record.id)).toBe(false)
        const pending = await manager.findByProjectId(record.projectId)
        expect(pending?.disposeRequestedAt).toBeTruthy()
        expect((await git(cwd, 'worktree', 'list', '--porcelain')).stdout).not.toContain(record.branch)
        await expect(stat(record.cwd)).resolves.toBeDefined()

        const stopped = once(holder, 'exit')
        holder.kill()
        await stopped

        const reloaded = managerFor(root, profile)
        if (!pending?.disposeRequestedAt) throw new Error('Expected a pending cleanup request')
        expect(await reloaded.discardClean(cwd, record.id, pending.disposeRequestedAt)).toBe(true)
        await expect(stat(record.cwd)).rejects.toHaveProperty('code', 'ENOENT')
        expect((await git(cwd, 'rev-parse', record.branch)).stdout.trim()).toBe(record.baseCommit)
        expect(await reloaded.findByProjectId(record.projectId)).toMatchObject({ released: true })
      } finally {
        if (holder.exitCode === null && holder.signalCode === null) {
          const stopped = once(holder, 'exit')
          holder.kill()
          await stopped
        }
      }
    },
    30_000,
  )

  it.skipIf(process.platform !== 'win32')('preserves an unlinked worktree directory that gains files before disposal retries', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const record = await manager.create(cwd, { kind: 'headless', agent: 'claude', role: 'bot' })
    const holder = spawn(process.execPath, ['-e', "process.stdout.write('ready'); setInterval(() => {}, 1000)"], {
      cwd: record.cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    try {
      if (!holder.stdout) throw new Error('Expected child process output')
      await once(holder.stdout, 'data')
      expect(await manager.discardClean(cwd, record.id)).toBe(false)
      const pending = await manager.findByProjectId(record.projectId)
      expect(pending?.disposeRequestedAt).toBeTruthy()
      const stopped = once(holder, 'exit')
      holder.kill()
      await stopped
      await writeFile(join(record.cwd, 'appeared-after-close.txt'), 'keep\n')

      const reloaded = managerFor(root)
      if (!pending?.disposeRequestedAt) throw new Error('Expected a pending cleanup request')
      expect(await reloaded.discardClean(cwd, record.id, pending.disposeRequestedAt)).toBe(false)
      expect(await readFile(join(record.cwd, 'appeared-after-close.txt'), 'utf8')).toBe('keep\n')
      expect((await reloaded.findByProjectId(record.projectId))?.disposeRequestedAt).toBeUndefined()
      expect((await git(cwd, 'branch', '--list', record.branch)).stdout).toContain(record.branch)
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) {
        const stopped = once(holder, 'exit')
        holder.kill()
        await stopped
      }
    }
  }, 30_000)

  it('rolls back its generated worktree and branch when project authorization fails', async () => {
    const { root, cwd } = await repository()
    const manager = new AgentWorktreeManager({
      statePath: join(root, 'profile', 'agent-worktrees-v1.json'),
      authorizeOwner: async (value) => ({ cwd: await realpath(value), ownerProjectId: 'owner-project' }),
      registerProject: async () => { throw new Error('grant failed') },
      status,
    })

    await expect(manager.create(cwd, { kind: 'terminal', agent: 'omp' })).rejects.toThrow('grant failed')
    const { stdout: worktrees } = await git(cwd, 'worktree', 'list', '--porcelain')
    const { stdout: branches } = await git(cwd, 'branch', '--list', 'aio/session/*')
    expect(worktrees.match(/^worktree /gm)).toHaveLength(1)
    expect(branches.trim()).toBe('')
  }, 30_000)
})

async function readFileAt(cwd: string): Promise<string> {
  return readFile(join(cwd, 'shared.txt'), 'utf8')
}

describe('AgentWorktreeManager recovery', () => {
  it('preserves files created by failed recovery registration', async () => {
    const { root, cwd } = await repository()
    await writeFile(join(cwd, '.gitignore'), '*.local\n')
    await git(cwd, 'add', '.gitignore')
    await git(cwd, 'commit', '-qm', 'ignore local files')
    const original = await managerFor(root).create(cwd, { kind: 'headless', agent: 'codex' })
    await git(cwd, 'worktree', 'remove', '--force', original.cwd)
    const manager = new AgentWorktreeManager({
      statePath: join(root, 'recovery-profile', 'agent-worktrees-v1.json'),
      authorizeOwner: async directory => ({ cwd: await realpath(directory), ownerProjectId: 'owner' }),
      registerProject: async directory => {
        await writeFile(join(directory, 'recovery.local'), 'keep\n')
        throw new Error('recovery registration failed')
      },
      status,
    })
    await expect(manager.recover({
      id: original.id, projectId: original.projectId, ownerProjectId: original.ownerProjectId,
      cwd: original.cwd, repositoryPath: cwd, branch: original.branch,
      agent: original.agent, baseCommit: original.baseCommit, targetBranch: original.targetBranch,
    })).rejects.toThrow('recovery registration failed')
    expect(await readFile(join(original.cwd, 'recovery.local'), 'utf8')).toBe('keep\n')
    expect((await git(cwd, 'worktree', 'list', '--porcelain')).stdout.replaceAll('\\', '/')).toContain(original.cwd.replaceAll('\\', '/'))
  }, 30_000)

  it('recreates a disposed worktree from its recorded base commit', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const original = await manager.create(cwd, { kind: 'headless', agent: 'codex', role: 'bot' })
    expect(await manager.discardClean(cwd, original.id)).toBe(true)
    await writeFile(join(cwd, 'later.txt'), 'later\n')
    await git(cwd, 'add', 'later.txt')
    await git(cwd, 'commit', '-qm', 'later')

    const recovered = await managerFor(root, 'fresh-profile').recover({
      id: original.id, projectId: original.projectId, ownerProjectId: 'owner',
      cwd: original.cwd, repositoryPath: cwd, branch: original.branch,
      agent: 'codex', role: 'bot', baseCommit: original.baseCommit, targetBranch: original.targetBranch,
    })
    expect(recovered).toMatchObject({
      id: original.id, projectId: original.projectId, cwd: original.cwd,
      branch: original.branch, baseCommit: original.baseCommit, status: 'ready',
    })
    expect((await git(cwd, 'rev-parse', `refs/heads/${original.branch}`)).stdout.trim()).toBe(original.baseCommit)
    expect(await readFile(join(recovered.cwd, 'shared.txt'), 'utf8')).toBe('base\n')
    await expect(stat(join(recovered.cwd, 'later.txt'))).rejects.toHaveProperty('code', 'ENOENT')
    expect(await manager.findByProjectId(original.projectId)).toMatchObject({ id: original.id, cwd: original.cwd })
  }, 30_000)

  it('reuses an existing session branch at its moved head', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const original = await manager.create(cwd, { kind: 'headless', agent: 'claude' })
    await writeFile(join(original.cwd, 'work.txt'), 'work\n')
    await git(original.cwd, 'add', 'work.txt')
    await git(original.cwd, 'commit', '-qm', 'work')
    const head = (await git(original.cwd, 'rev-parse', 'HEAD')).stdout.trim()
    await git(cwd, 'worktree', 'remove', '--force', original.cwd)

    const recovered = await managerFor(root, 'fresh-profile').recover({
      id: original.id, projectId: original.projectId, ownerProjectId: 'owner',
      cwd: original.cwd, repositoryPath: cwd, branch: original.branch,
      agent: 'claude', baseCommit: original.baseCommit, targetBranch: original.targetBranch,
    })
    expect(recovered.baseCommit).toBe(original.baseCommit)
    expect(recovered.automation).toMatchObject({ phase: 'queued', deliveryCommit: head })
    expect(await readFile(join(recovered.cwd, 'work.txt'), 'utf8')).toBe('work\n')
    expect((await git(cwd, 'worktree', 'list', '--porcelain')).stdout.replaceAll('\\', '/')).toContain(recovered.cwd.replaceAll('\\', '/'))
  }, 30_000)

  it('keeps original recovery metadata when a clean closed tab is reopened after restart', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const original = await manager.create(cwd, { kind: 'headless', agent: 'codex' })
    expect(await manager.discardClean(cwd, original.id)).toBe(true)
    expect(await manager.discardClean(cwd, original.id)).toBe(true)
    await git(cwd, 'checkout', '-qb', 'other')

    const restarted = managerFor(root)
    const retained = await restarted.findByProjectId(original.projectId)
    expect(retained).toMatchObject({
      id: original.id, released: true, baseCommit: original.baseCommit, targetBranch: original.targetBranch,
    })
    if (!retained) throw new Error('Expected retained recovery metadata')
    const restored = await restarted.restore(retained, cwd)
    expect(restored).toMatchObject({
      id: original.id, released: false, baseCommit: original.baseCommit, targetBranch: original.targetBranch,
    })
    expect((await git(restored.cwd, 'branch', '--show-current')).stdout.trim()).toBe(original.branch)
  }, 30_000)

  it('refuses legacy recovery without authoritative branch metadata', async () => {
    const { root, cwd } = await repository()
    const target = join(root, 'project.worktrees', 'codex-abcdef12')
    await expect(managerFor(root).recover({
      projectId: 'legacy', ownerProjectId: 'owner', cwd: target, repositoryPath: cwd,
      branch: 'aio/session/codex-abcdef12', agent: 'codex',
    })).rejects.toThrow('base commit is unavailable')
  }, 30_000)

  it('refuses a path that is already occupied', async () => {
    const { root, cwd } = await repository()
    const manager = managerFor(root)
    const original = await manager.create(cwd, { kind: 'headless', agent: 'pi' })
    await expect(manager.recover({
      projectId: 'other-project', ownerProjectId: 'owner',
      cwd: original.cwd, repositoryPath: cwd, branch: original.branch, agent: 'pi',
    })).rejects.toThrow('already occupied')
  }, 30_000)

  it('reports a missing source repository clearly', async () => {
    const { root } = await repository()
    const cwd = join(root, 'project.worktrees', 'codex-bot-abcdef12')
    await expect(managerFor(root).recover({
      projectId: 'project', ownerProjectId: 'owner', cwd,
      repositoryPath: join(root, 'gone'), branch: 'aio/session/codex-bot-abcdef12', agent: 'codex', role: 'bot',
    })).rejects.toThrow(`Could not recreate the disposed session worktree at ${cwd}`)
  }, 30_000)
})
