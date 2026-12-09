import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentWorktreeManager } from '../../research/tauri-spike/agent-worktrees'
import { SessionWorktreeAutomation } from '../../research/tauri-spike/session-worktree-automation'
import { TerminalWorktreeDelivery } from '../../research/tauri-spike/terminal-worktree-delivery'
import type { AgentWorktreeAutomationStatus, AgentWorktreeRecord } from '../../src/types/api'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
}

describe('automatic session delivery', () => {
  let root: string
  let repo: string
  let base: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'aio-session-delivery-'))
    repo = join(root, 'repo')
    await mkdir(repo)
    git(repo, 'init', '-b', 'main')
    git(repo, 'config', 'user.name', 'AIO Test')
    git(repo, 'config', 'user.email', 'aio@example.test')
    await writeFile(join(repo, 'base.txt'), 'baseline\n')
    git(repo, 'add', 'base.txt')
    git(repo, 'commit', '-m', 'base')
    base = git(repo, 'rev-parse', 'HEAD')
  })

  afterEach(async () => { await rm(root, { recursive: true, force: true }) })

  function session(id: string): AgentWorktreeRecord {
    const cwd = join(root, id)
    const branch = `aio/session/${id}`
    git(repo, 'worktree', 'add', '-b', branch, cwd)
    const timestamp = new Date().toISOString()
    return { id, cwd, branch, baseCommit: base, targetBranch: 'main', ownerProjectId: 'base', projectId: id, kind: 'headless',
      agent: 'omp', status: 'ready', createdAt: timestamp, updatedAt: timestamp, dirty: false, changeCount: 0 }
  }

  const dispose = async (...records: AgentWorktreeRecord[]) => {
    for (const record of records) await rm(record.cwd, { recursive: true, force: true })
  }

  it('pins independent commits and automatically serializes delivery to one target', async () => {
    const one = session('one')
    const two = session('two')
    let verifying = 0
    const states = new Map<string, AgentWorktreeAutomationStatus>()
    try {
      await writeFile(join(one.cwd, 'first.txt'), 'one')
      await writeFile(join(two.cwd, 'second.txt'), 'two')
      const automation = new SessionWorktreeAutomation({
        update: async (record, status) => { states.set(record.id, status) },
        verify: async (cwd) => {
          expect(verifying++).toBe(0)
          expect((await readFile(join(cwd, 'base.txt'), 'utf8')).trim()).toBe('baseline')
          verifying--
        },
      })
      await Promise.all([automation.deliver(one, repo), automation.deliver(two, repo)])
      expect(states.get('one')).toEqual(expect.objectContaining({ phase: 'merged' }))
      expect(existsSync(states.get('one')!.integrationPath!)).toBe(false)
      expect(dirname(states.get('one')!.integrationPath!)).toBe(repo + '.worktrees')
      expect(states.get('two')).toEqual(expect.objectContaining({ phase: 'merged' }))
      expect(await readFile(join(repo, 'first.txt'), 'utf8')).toBe('one')
      expect(await readFile(join(repo, 'second.txt'), 'utf8')).toBe('two')
    } finally {
      await dispose(one, two)
    }
  }, 30_000)

  it('queues a newer completion while the previous delivery is still verifying', async () => {
    const record = session('concurrent')
    try {
      await writeFile(join(record.cwd, 'first.txt'), 'one')
      let release!: () => void
      const held = new Promise<void>((resolve) => { release = resolve })
      let started!: () => void
      const verifying = new Promise<void>((resolve) => { started = resolve })
      let runs = 0
      const automation = new SessionWorktreeAutomation({
        update: async () => undefined,
        verify: async (cwd) => {
          expect(await readFile(join(cwd, 'base.txt'), 'utf8')).toContain('baseline')
          runs += 1
          if (runs === 1) { started(); await held }
        },
      })
      const first = automation.deliver(record, repo)
      await verifying
      await writeFile(join(record.cwd, 'second.txt'), 'two')
      const second = automation.deliver(record, repo)
      release()
      await Promise.all([first, second])
      expect(runs).toBe(2)
      expect(await readFile(join(repo, 'first.txt'), 'utf8')).toBe('one')
      expect(await readFile(join(repo, 'second.txt'), 'utf8')).toBe('two')
    } finally {
      await dispose(record)
    }
  }, 30_000)

  it('reuses a verified integration after the target becomes clean and skips re-verification', async () => {
    const record = session('retained')
    try {
      await writeFile(join(record.cwd, 'result.txt'), 'result')
      const verify = vi.fn(async () => undefined)
      const automation = new SessionWorktreeAutomation({
        update: async (_record, status) => { record.automation = status },
        verify,
      })
      await writeFile(join(repo, 'local.txt'), 'local\n')
      await automation.deliver(record, repo)
      expect(record.automation).toMatchObject({ phase: 'blocked', retryWhenClean: true, verifiedCommit: expect.any(String) })
      expect(verify).toHaveBeenCalledTimes(1)
      await rm(join(repo, 'local.txt'))
      await automation.resume(record, repo)
      expect(record.automation).toMatchObject({ phase: 'merged' })
      expect(verify).toHaveBeenCalledTimes(1)
      expect(await readFile(join(repo, 'result.txt'), 'utf8')).toBe('result')
    } finally {
      await dispose(record)
    }
  }, 30_000)


  it('recycles the session worktree when a completed turn committed nothing', async () => {
    const manager = new AgentWorktreeManager({
      statePath: join(root, 'profile', 'agent-worktrees-v1.json'),
      authorizeOwner: async (directory) => ({ cwd: await realpath(directory), ownerProjectId: 'owner' }),
      registerProject: async (directory) => ({
        id: directory, path: directory, folders: [directory], primaryFolder: directory,
        name: 'Worktree', harness: 'omp', pinned: false, createdAt: '', lastOpenedAt: '', sessionCount: 0,
      }),
      status: async () => ({ isRepo: true, branch: 'main', files: [] }),
    })
    const record = await manager.create(repo, { kind: 'headless', agent: 'omp' })
    manager.markUsed(record.projectId)
    const verify = vi.fn(async () => undefined)
    const automation = new SessionWorktreeAutomation({
      update: (item, status) => manager.updateAutomation(item.id, status),
      recycle: async (item, repository) => Boolean(await manager.discard(repository, item.id)),
      verify,
    })
    try {
      await automation.deliver(record, repo)
      await expect(stat(record.cwd)).rejects.toHaveProperty('code', 'ENOENT')
      expect(git(repo, 'branch', '--list', record.branch)).toBe('')
      expect(await manager.list(repo, false)).toEqual([])
      expect(verify).not.toHaveBeenCalled()
      expect(git(repo, 'rev-parse', 'HEAD')).toBe(base)
    } finally {
      await rm(record.cwd, { recursive: true, force: true })
    }
  }, 30_000)

  it('keeps a session worktree that still owns undelivered commits', async () => {
    const record = session('keep')
    const recycle = vi.fn(async () => true)
    try {
      await writeFile(join(record.cwd, 'result.txt'), 'result')
      const automation = new SessionWorktreeAutomation({ update: async () => undefined, recycle, verify: async () => {} })
      await automation.deliver(record, repo)
      expect(recycle).not.toHaveBeenCalled()
      expect(await readFile(join(repo, 'result.txt'), 'utf8')).toBe('result')
    } finally {
      await dispose(record)
    }
  }, 30_000)

  it('runs the original npm verification on the integrated worktree before landing', async () => {
    await writeFile(join(repo, 'package.json'), JSON.stringify({
      scripts: { test: 'node --check result.js' },
    }))
    await writeFile(join(repo, 'result.js'), 'export const result = 0\n')
    git(repo, 'add', 'package.json', 'result.js')
    git(repo, 'commit', '-m', 'define verification')
    base = git(repo, 'rev-parse', 'HEAD')
    const record = session('npm')
    const update = vi.fn(async (_record: AgentWorktreeRecord, _status: AgentWorktreeAutomationStatus) => undefined)
    await writeFile(join(record.cwd, 'result.js'), 'export const result = 42\n')
    await new SessionWorktreeAutomation({ update }).deliver(record, repo)
    expect(update.mock.lastCall?.[1]).toEqual(expect.objectContaining({ phase: 'merged' }))
    expect(await readFile(join(repo, 'result.js'), 'utf8')).toContain('result = 42')
  }, 30_000)

  it('accepts a terminal delivery only when the final commit carries the current request token', async () => {
    const record = session('terminal')
    const deliver = vi.fn(async (_record: AgentWorktreeRecord, _commit: string) => undefined)
    const service = new TerminalWorktreeDelivery(deliver, (error) => { throw error })
    service.attach('terminal-a', record)
    const originalPrompt = 'Implement the task'
    const prepared = await service.prepare('terminal-a', originalPrompt)
    const token = prepared.match(/AIO-Session-Delivery: ([a-f0-9-]+)/)?.[1]
    expect(token).toBeDefined()
    expect(prepared).toContain(originalPrompt)
    await writeFile(join(record.cwd, 'terminal.txt'), 'terminal change')
    git(record.cwd, 'add', 'terminal.txt')
    git(record.cwd, 'commit', '-m', 'complete task', '-m', `AIO-Session-Delivery: ${token}`)
    const commit = git(record.cwd, 'rev-parse', 'HEAD')
    await service.detach('terminal-a')
    expect(deliver.mock.calls).toEqual([[record, commit]])
    service.attach('terminal-b', record)
    await service.prepare('terminal-b', 'New task')
    await service.detach('terminal-b')
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(await service.prepare('generic-shell', 'echo hi')).toBe('echo hi')
  }, 30_000)

  it('replays a persisted terminal prompt once and skips replay if the delivery already exists', async () => {
    const record = session('terminal-reopen')
    const deliver = vi.fn(async (_record: AgentWorktreeRecord, _commit: string) => undefined)
    const persist = vi.fn(async (_restoreId: string, _task?: import('../../research/tauri-spike/terminal-worktree-delivery').TerminalPendingTask) => {})
    const first = new TerminalWorktreeDelivery(deliver, () => {}, persist)
    first.attach('old-terminal', record, 'restore-a')
    await first.prepare('old-terminal', 'Continue original task')
    const pendingTask = persist.mock.lastCall?.[1]
    expect(pendingTask).toBeDefined()
    first.stop()
    await first.detach('old-terminal')
    expect(persist).toHaveBeenCalledTimes(1)

    const resumed = new TerminalWorktreeDelivery(deliver, () => {}, persist)
    resumed.attach('new-terminal', record, 'restore-a')
    expect(await resumed.recover('new-terminal', pendingTask!)).toContain('Continue original task')
    await writeFile(join(record.cwd, 'terminal.txt'), 'completed before next launch')
    git(record.cwd, 'add', 'terminal.txt')
    git(record.cwd, 'commit', '-m', 'complete task', '-m', `AIO-Session-Delivery: ${pendingTask!.token}`)
    resumed.stop()
    const reopened = new TerminalWorktreeDelivery(deliver, () => {}, persist)
    reopened.attach('latest-terminal', record, 'restore-a')
    expect(await reopened.recover('latest-terminal', pendingTask!)).toBeUndefined()
    expect(deliver).toHaveBeenCalledTimes(1)
    await reopened.detach('latest-terminal')
  }, 30_000)

  it('resumes pinned delivery after restart and never advances a dirty target', async () => {
    const record = session('restart')
    const update = vi.fn(async (_record: AgentWorktreeRecord, _status: AgentWorktreeAutomationStatus) => undefined)
    try {
      await writeFile(join(record.cwd, 'result.txt'), 'result')
      git(record.cwd, 'add', 'result.txt')
      git(record.cwd, 'commit', '-m', 'result')
      record.automation = { phase: 'integrating', deliveryCommit: git(record.cwd, 'rev-parse', 'HEAD') }
      await writeFile(join(repo, 'base.txt'), 'local edit')
      await new SessionWorktreeAutomation({ update, verify: async () => {} }).resume(record, repo)
      expect(update.mock.lastCall?.[1]).toEqual(expect.objectContaining({ phase: 'blocked', deliveryCommit: record.automation.deliveryCommit }))
      expect(git(repo, 'rev-parse', 'HEAD')).toBe(base)
      expect(await readFile(join(repo, 'base.txt'), 'utf8')).toBe('local edit')
    } finally {
      await dispose(record)
    }
  }, 30_000)
})
