import { execFile } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, it } from 'vitest'

import { AgentWorktreeManager } from '../../research/tauri-spike/worktrees/agent-worktrees'
import { workflowProvision } from '../../research/tauri-spike/workflows/workflow-provision'
import type { GitStatus } from '../../src/types/api'

const run = promisify(execFile)
const roots: string[] = []
const git = (cwd: string, ...args: string[]) => run('git', args, { cwd, windowsHide: true })

async function repository() {
  const root = await mkdtemp(join(tmpdir(), 'aio-workflow-provision-'))
  roots.push(root)
  const cwd = join(root, 'project')
  await git(root, 'init', '-q', cwd)
  await git(cwd, 'config', 'user.name', 'AIO Test')
  await git(cwd, 'config', 'user.email', 'aio@example.invalid')
  await writeFile(join(cwd, 'base.txt'), 'base\n')
  await git(cwd, 'add', 'base.txt')
  await git(cwd, 'commit', '-qm', 'base')
  return { root, cwd: await realpath(cwd) }
}

function manager(root: string, cwd: string) {
  return new AgentWorktreeManager({
    statePath: join(root, 'profile', 'agent-worktrees-v1.json'),
    authorizeOwner: async directory => {
      expect(await realpath(directory)).toBe(cwd)
      return { cwd, ownerProjectId: 'owner' }
    },
    registerProject: async directory => ({
      id: `project:${directory}`, path: directory, folders: [directory], primaryFolder: directory,
      name: 'Workflow', harness: 'omp', pinned: false, createdAt: '', lastOpenedAt: '', sessionCount: 0,
    }),
    status: async directory => {
      const output = await git(directory, 'status', '--porcelain', '--untracked-files=all', '--ignored=matching')
      return { isRepo: true, branch: 'workflow', files: output.stdout ? [{
        path: 'unknown', status: 'M', staged: false, additions: 0, deletions: 0,
      }] : [] } satisfies GitStatus
    },
  })
}

afterEach(async () => {
  while (roots.length) {
    const root = roots.pop()
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

it('records an intent before creating and compensates the exact clean worktree', async () => {
  const { root, cwd } = await repository()
  const worktrees = manager(root, cwd)
  const provision = workflowProvision(worktrees)
  let intent = ''
  const workspace = await provision.create({ cwd, projectId: 'owner' }, 'workflow-1', data => { intent = data })
  expect(intent).not.toBe('')
  expect(await stat(workspace.cwd).then(entry => entry.isDirectory())).toBe(true)
  expect(await worktrees.list(cwd, false)).toHaveLength(1)

  await provision.rollback({ cwd, projectId: 'owner' }, 'workflow-1', intent)
  await expect(stat(workspace.cwd)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await worktrees.list(cwd, false)).toEqual([])
  expect((await git(cwd, 'branch', '--list', 'aio/session/*')).stdout).toBe('')
}, 30_000)

it('recovers an orphaned clean worktree after the manager ledger is lost', async () => {
  const { root, cwd } = await repository()
  const first = manager(root, cwd)
  const provision = workflowProvision(first)
  let intent = ''
  const workspace = await provision.create({ cwd, projectId: 'owner' }, 'workflow-2', data => { intent = data })
  await rm(join(root, 'profile', 'agent-worktrees-v1.json'))

  await workflowProvision(manager(root, cwd)).rollback({ cwd, projectId: 'owner' }, 'workflow-2', intent)
  await expect(stat(workspace.cwd)).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await git(cwd, 'worktree', 'list', '--porcelain')).stdout).not.toContain(workspace.cwd)
}, 30_000)

it('preserves a modified worktree and rejects mismatched workflow intents', async () => {
  const { root, cwd } = await repository()
  const worktrees = manager(root, cwd)
  const provision = workflowProvision(worktrees)
  let intent = ''
  const workspace = await provision.create({ cwd, projectId: 'owner' }, 'workflow-3', data => { intent = data })
  await writeFile(join(workspace.cwd, 'result.txt'), 'keep\n')

  await expect(provision.rollback({ cwd, projectId: 'owner' }, 'other-workflow', intent)).rejects.toThrow('does not match')
  await expect(provision.rollback({ cwd, projectId: 'owner' }, 'workflow-3', intent)).rejects.toThrow('modified')
  expect(await readFile(join(workspace.cwd, 'result.txt'), 'utf8')).toBe('keep\n')
  expect(await worktrees.list(cwd, false)).toHaveLength(1)
}, 30_000)

it('does not create a worktree when persisting the intent fails', async () => {
  const { root, cwd } = await repository()
  const before = (await git(cwd, 'worktree', 'list', '--porcelain')).stdout
  await expect(workflowProvision(manager(root, cwd)).create(
    { cwd, projectId: 'owner' }, 'workflow-4', () => { throw new Error('database full') },
  )).rejects.toThrow('database full')
  expect((await git(cwd, 'worktree', 'list', '--porcelain')).stdout).toBe(before)
  expect((await git(cwd, 'branch', '--list', 'aio/session/*')).stdout).toBe('')
}, 30_000)
