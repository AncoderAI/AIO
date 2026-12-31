import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { SessionWorktreeAutomation } from '../../research/tauri-spike/worktrees/session-worktree-automation'
import type { AgentWorktreeRecord } from '../../src/types/api'

it('leaves a blocked delivery idle until the colliding ignored file is removed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aio-retry-'))
  const repo = join(root, 'repo')
  const cwd = join(root, 'session')
  const git = (dir: string, ...args: string[]) => execFileSync('git', args, {
    cwd: dir, encoding: 'utf8', windowsHide: true,
  }).trim()
  try {
    git(root, 'init', '-q', '-b', 'main', repo)
    git(repo, 'config', 'user.name', 'AIO')
    git(repo, 'config', 'user.email', 'test@example.org')
    await writeFile(join(repo, '.gitignore'), '*.local\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'initial')
    const branch = 'aio/session/retry'
    git(repo, 'worktree', 'add', '-qb', branch, cwd)
    const record: AgentWorktreeRecord = {
      id: 'retry', projectId: 'retry', ownerProjectId: 'owner', cwd, branch, targetBranch: 'main',
      baseCommit: git(repo, 'rev-parse', 'HEAD'), agent: 'codex', kind: 'headless', status: 'ready',
      dirty: false, changeCount: 0, createdAt: '', updatedAt: '',
    }
    const local = join(repo, 'config.local')
    await writeFile(local, 'local')
    await writeFile(join(repo, 'other.local'), 'unrelated')
    await writeFile(join(cwd, 'config.local'), 'incoming')
    git(cwd, 'add', '-f', 'config.local')
    const update = vi.fn(async () => undefined)
    const verify = vi.fn(async () => undefined)
    const automation = new SessionWorktreeAutomation({ update, verify })
    await automation.deliver(record, repo)
    expect(record.automation?.phase).toBe('blocked')
    update.mockClear()
    await automation.resume(record, repo)
    await new SessionWorktreeAutomation({ update, verify }).resume(record, repo)
    expect(update).not.toHaveBeenCalled()
    expect(await readFile(local, 'utf8')).toBe('local')
    await rm(local)
    await automation.resume(record, repo)
    expect(record.automation?.phase).toBe('merged')
    expect(verify).toHaveBeenCalledTimes(1)
    expect(await readFile(local, 'utf8')).toBe('incoming')
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 60_000)

it('leaves a blocked delivery idle while the target has an unfinished Git operation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aio-retry-operation-'))
  const repo = join(root, 'repo')
  const cwd = join(root, 'session')
  const git = (dir: string, ...args: string[]) => execFileSync('git', args, {
    cwd: dir, encoding: 'utf8', windowsHide: true,
  }).trim()
  try {
    git(root, 'init', '-q', '-b', 'main', repo)
    git(repo, 'config', 'user.name', 'AIO')
    git(repo, 'config', 'user.email', 'test@example.org')
    git(repo, 'commit', '--allow-empty', '-qm', 'initial')
    const branch = 'aio/session/retry-operation'
    git(repo, 'worktree', 'add', '-qb', branch, cwd)
    const record: AgentWorktreeRecord = {
      id: 'retry-operation', projectId: 'retry-operation', ownerProjectId: 'owner', cwd, branch, targetBranch: 'main',
      baseCommit: git(repo, 'rev-parse', 'HEAD'), agent: 'codex', kind: 'headless', status: 'ready',
      dirty: false, changeCount: 0, createdAt: '', updatedAt: '',
    }
    await writeFile(join(cwd, 'result.txt'), 'delivery')
    const marker = resolve(repo, git(repo, 'rev-parse', '--git-path', 'MERGE_HEAD'))
    await writeFile(marker, record.baseCommit)
    const update = vi.fn(async () => undefined)
    const automation = new SessionWorktreeAutomation({ update, verify: async () => undefined })
    await automation.deliver(record, repo)
    expect(record.automation).toMatchObject({ phase: 'blocked', retryWhenClean: true })
    expect(record.automation?.reason).toContain('unfinished Git operation')
    update.mockClear()
    await automation.resume(record, repo)
    expect(update).not.toHaveBeenCalled()
    await rm(marker)
    await automation.resume(record, repo)
    expect(record.automation?.phase).toBe('merged')
    expect(await readFile(join(repo, 'result.txt'), 'utf8')).toBe('delivery')
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 60_000)
