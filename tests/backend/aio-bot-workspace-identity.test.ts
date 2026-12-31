import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentWorktreeRecord } from '../../src/types/api'
import { NamedBotTaskService, type NamedBotTaskRunner } from '../../research/tauri-spike/bots/named-bot-tasks'
import { resolveNamedBotWorkspaceIdentity } from '../../research/tauri-spike/bots/named-bot-workspace'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
}

function runner(): NamedBotTaskRunner {
  return async (turn) => ({ resume: turn.resume ?? `native-${turn.agent}`, text: 'done' })
}

function runners() {
  const run = runner()
  return { omp: run, claude: run, codex: run, pi: run, 'grok-build': run }
}

describe('named Bot workspace identity', () => {
  it('serializes admissions that wait on the same workspace resolver', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-named-admission-'))
    roots.push(root)
    const workspace = join(root, 'workspace')
    await mkdir(workspace)
    let release!: () => void
    let gate = Promise.resolve()
    let blocked = false
    let entered = 0
    const resolver = async () => {
      if (blocked) {
        entered += 1
        await gate
      }
      return { version: 1 as const, kind: 'directory' as const, realPath: workspace, device: 'dev', inode: 'ino', birthtimeMs: 1 }
    }
    const service = new NamedBotTaskService(join(root, 'tasks.json'), runners(), resolver)

    blocked = true
    gate = new Promise<void>((resolve) => { release = resolve })
    const starts = [1, 2].map(() => service.start('owner', workspace, 'project', {
      task: 'same', agent: 'codex', prompt: 'start', environment: {},
    }))
    await vi.waitFor(() => expect(entered).toBe(2))
    release()
    const startResults = await Promise.allSettled(starts)
    expect(startResults.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
    expect(startResults.filter(({ status }) => status === 'rejected')).toHaveLength(1)
    await service.waitForProject('project')

    entered = 0
    gate = new Promise<void>((resolve) => { release = resolve })
    const continuations = [1, 2].map(() => service.continue('owner', 'same', 'continue'))
    await vi.waitFor(() => expect(entered).toBe(2))
    release()
    const continueResults = await Promise.allSettled(continuations)
    expect(continueResults.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
    expect(continueResults.filter(({ status }) => status === 'rejected')).toHaveLength(1)
    await service.waitForProject('project')
  })

  it('waits for a detached child admission created by a finishing parent turn', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-named-project-wait-'))
    roots.push(root)
    const workspace = join(root, 'workspace')
    await mkdir(workspace)
    let resolverCalls = 0
    let releaseChild!: () => void
    const childGate = new Promise<void>((resolve) => { releaseChild = resolve })
    const resolver = async () => {
      resolverCalls += 1
      if (resolverCalls === 2) await childGate
      return { version: 1 as const, kind: 'directory' as const, realPath: workspace, device: 'dev', inode: 'ino', birthtimeMs: 1 }
    }
    let service!: NamedBotTaskService
    const run: NamedBotTaskRunner = async (turn) => {
      if (turn.prompt === 'parent') void service.start('owner', workspace, 'project', {
        task: 'child', agent: 'omp', prompt: 'child', environment: {},
      }).catch(() => undefined)
      return { resume: turn.resume ?? `native-${turn.prompt}`, text: 'done' }
    }
    service = new NamedBotTaskService(join(root, 'tasks.json'), {
      omp: run, claude: run, codex: run, pi: run, 'grok-build': run,
    }, resolver)
    await service.start('owner', workspace, 'project', {
      task: 'parent', agent: 'claude', prompt: 'parent', environment: {},
    })
    const waiting = service.waitForProject('project')
    let settled = false
    void waiting.then(() => { settled = true })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    releaseChild()
    await waiting
    expect(await service.get('owner', 'child')).toMatchObject({ status: 'idle' })
  })

  it('continues in a normal repository on the same branch after commits and dirty changes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-named-main-repo-'))
    roots.push(root)
    const repository = join(root, 'repository')
    await mkdir(repository)
    git(repository, 'init', '-b', 'main')
    git(repository, 'config', 'user.name', 'AIO Test')
    git(repository, 'config', 'user.email', 'aio@example.test')
    await writeFile(join(repository, 'base.txt'), 'base\n')
    git(repository, 'add', 'base.txt')
    git(repository, 'commit', '-m', 'base')
    const resolver = (cwd: string, projectId?: string) => resolveNamedBotWorkspaceIdentity(cwd, projectId, {
      authorize: async (path) => path,
      findManaged: async () => undefined,
    })
    const service = new NamedBotTaskService(join(root, 'tasks.json'), runners(), resolver)
    await service.start('owner', repository, 'main-project', {
      task: 'main', agent: 'grok-build', prompt: 'first', environment: {},
    })
    await service.waitForProject('main-project')
    await writeFile(join(repository, 'commit.txt'), 'next\n')
    git(repository, 'add', 'commit.txt')
    git(repository, 'commit', '-m', 'next')
    await writeFile(join(repository, 'dirty.txt'), 'dirty\n')
    await expect(service.continue('owner', 'main', 'second')).resolves.toMatchObject({ generation: 2 })
    await service.waitForProject('main-project')

    git(repository, 'checkout', '--detach')
    await service.start('owner', repository, 'main-project', {
      task: 'detached', agent: 'codex', prompt: 'detached start', environment: {},
    })
    await service.waitForProject('main-project')
    await writeFile(join(repository, 'detached.txt'), 'detached commit\n')
    git(repository, 'add', 'detached.txt')
    git(repository, 'commit', '-m', 'detached continuation')
    const detachedCommit = git(repository, 'rev-parse', 'HEAD')
    await expect(service.continue('owner', 'detached', 'direct descendant')).resolves.toMatchObject({ generation: 2 })
    await service.waitForProject('main-project')
    git(repository, 'switch', 'main')
    await expect(service.continue('owner', 'detached', 'attached elsewhere')).rejects.toThrow('attached')
    git(repository, 'checkout', '--detach', `${detachedCommit}^`)
    await writeFile(join(repository, 'sibling.txt'), 'sibling\n')
    git(repository, 'add', 'sibling.txt')
    git(repository, 'commit', '-m', 'divergent detached commit')
    await expect(service.continue('owner', 'detached', 'diverged')).rejects.toThrow('no longer directly extends')
  }, 25_000)

  it('continues a real managed worktree after commits, dirty changes, delivery metadata, and restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-named-workspace-'))
    roots.push(root)
    const repository = join(root, 'repository')
    const worktree = join(root, 'worktree')
    await mkdir(repository)
    git(repository, 'init', '-b', 'main')
    git(repository, 'config', 'user.name', 'AIO Test')
    git(repository, 'config', 'user.email', 'aio@example.test')
    await writeFile(join(repository, 'base.txt'), 'base\n')
    git(repository, 'add', 'base.txt')
    git(repository, 'commit', '-m', 'base')
    git(repository, 'worktree', 'add', '-b', 'aio/session/test', worktree)
    const now = new Date().toISOString()
    let managed: AgentWorktreeRecord | undefined = {
      id: 'managed-id', ownerProjectId: 'owner-project', projectId: 'worktree-project', cwd: worktree,
      branch: 'aio/session/test', baseCommit: git(repository, 'rev-parse', 'HEAD'), targetBranch: 'main',
      kind: 'headless', agent: 'omp', role: 'bot', status: 'ready', createdAt: now, updatedAt: now,
      dirty: false, changeCount: 0,
    }
    let authorized = true
    const resolver = (cwd: string, projectId?: string) => resolveNamedBotWorkspaceIdentity(cwd, projectId, {
      authorize: async (path, grant) => {
        if (!authorized || grant !== 'worktree-project' || path !== worktree) throw new Error('Project workspace authorization was revoked')
        return path
      },
      findManaged: async () => managed,
    })
    const statePath = join(root, 'tasks.json')
    const first = new NamedBotTaskService(statePath, runners(), resolver)
    await first.start('owner', worktree, 'worktree-project', {
      task: 'implementation', agent: 'codex', prompt: 'first', environment: {},
    })
    await first.waitForProject('worktree-project')

    await writeFile(join(worktree, 'change.txt'), 'committed\n')
    git(worktree, 'add', 'change.txt')
    git(worktree, 'commit', '-m', 'same branch commit')
    await writeFile(join(worktree, 'dirty.txt'), 'dirty\n')
    managed = { ...managed!, automation: { phase: 'merged', deliveryCommit: git(worktree, 'rev-parse', 'HEAD') } }

    const restarted = new NamedBotTaskService(statePath, runners(), resolver)
    await expect(restarted.continue('owner', 'implementation', 'second')).resolves.toMatchObject({ generation: 2 })
    await restarted.waitForProject('worktree-project')
    expect(await restarted.get('owner', 'implementation')).toMatchObject({ status: 'idle', generation: 2 })

    git(worktree, 'switch', '-c', 'different-branch')
    await expect(restarted.continue('owner', 'implementation', 'wrong branch')).rejects.toThrow('authorization record')
    git(worktree, 'switch', 'aio/session/test')
    managed = { ...managed!, id: 'replacement-id' }
    await expect(restarted.continue('owner', 'implementation', 'wrong worktree')).rejects.toThrow('managed worktree identity')
    managed = { ...managed!, id: 'managed-id' }
    const savedTip = git(worktree, 'rev-parse', 'HEAD')
    git(repository, 'update-ref', '-d', 'refs/heads/aio/session/test')
    await expect(restarted.continue('owner', 'implementation', 'deleted ref')).rejects.toThrow('Managed Git HEAD')
    git(repository, 'update-ref', 'refs/heads/aio/session/test', savedTip)
    git(worktree, 'checkout', '--detach')
    await expect(restarted.continue('owner', 'implementation', 'detached')).rejects.toThrow('branch')
    git(worktree, 'switch', 'aio/session/test')
    authorized = false
    await expect(restarted.continue('owner', 'implementation', 'revoked')).rejects.toThrow('authorization was revoked')
  }, 15_000)

  it('allows a stable non-Git directory and blocks same-path replacement', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-named-directory-'))
    roots.push(root)
    const workspace = join(root, 'workspace')
    await mkdir(workspace)
    const resolver = (cwd: string, projectId?: string) => resolveNamedBotWorkspaceIdentity(cwd, projectId, {
      authorize: async (path) => path,
      findManaged: async () => undefined,
    })
    const service = new NamedBotTaskService(join(root, 'tasks.json'), runners(), resolver)
    await service.start('owner', workspace, 'plain-project', {
      task: 'plain', agent: 'omp', prompt: 'first', environment: {},
    })
    await service.waitForProject('plain-project')
    await writeFile(join(workspace, 'dirty.txt'), 'allowed')
    await expect(service.continue('owner', 'plain', 'second')).resolves.toMatchObject({ generation: 2 })
    await service.waitForProject('plain-project')

    await rm(workspace, { recursive: true, force: true })
    await expect(service.continue('owner', 'plain', 'missing')).rejects.toThrow('missing or inaccessible')
    await mkdir(workspace)
    await expect(service.continue('owner', 'plain', 'replacement')).rejects.toThrow('directory was replaced')
  })

  it('captures workspace identity when continuing a legacy task record', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-named-legacy-'))
    roots.push(root)
    const workspace = join(root, 'workspace')
    const statePath = join(root, 'tasks.json')
    await mkdir(workspace)
    const now = new Date().toISOString()
    await writeFile(statePath, `${JSON.stringify({ version: 1, tasks: [{
      ownerId: 'owner', task: 'legacy', agent: 'claude', cwd: workspace, projectId: 'legacy-project',
      status: 'idle', generation: 1, resume: 'legacy-native', createdAt: now, updatedAt: now,
    }] })}\n`)
    const resolver = (cwd: string, projectId?: string) => resolveNamedBotWorkspaceIdentity(cwd, projectId, {
      authorize: async (path) => path,
      findManaged: async () => undefined,
    })
    const service = new NamedBotTaskService(statePath, runners(), resolver)
    await expect(service.continue('owner', 'legacy', 'continue')).resolves.toMatchObject({ generation: 2 })
    await service.waitForProject('legacy-project')
    expect(JSON.parse(await readFile(statePath, 'utf8')).tasks[0]).toMatchObject({
      workspace: { version: 1, kind: 'directory', realPath: workspace },
    })
  })
})
