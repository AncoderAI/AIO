import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionWorktreeAutomation } from '../../research/tauri-spike/worktrees/session-worktree-automation'
import { TerminalWorktreeDelivery } from '../../research/tauri-spike/terminal/terminal-worktree-delivery'
import type { AgentWorktreeAutomationStatus, AgentWorktreeRecord } from '../../src/types/api'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
}

// These scenarios perform two integration passes against real Git worktrees.
const twoDeliveryTimeout = process.platform === 'win32' ? 60_000 : 30_000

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
      expect(states.get('one')?.integrationPath).toBeUndefined()
      expect(states.get('two')).toEqual(expect.objectContaining({ phase: 'merged' }))
      expect(await readFile(join(repo, 'first.txt'), 'utf8')).toBe('one')
      expect(await readFile(join(repo, 'second.txt'), 'utf8')).toBe('two')
    } finally {
      await dispose(one, two)
    }
  }, twoDeliveryTimeout)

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
      const commit = await automation.snapshot(record)
      let acknowledged = false
      const second = automation.publish({ ...record }, repo, commit).then(() => { acknowledged = true })
      expect(acknowledged).toBe(false)
      await vi.waitFor(() => expect(record.automation?.pendingDeliveryCommit).toBe(commit))
      release()
      await Promise.all([first, second])
      expect(runs).toBe(2)
      expect(record.automation?.pendingDeliveryCommit).toBeUndefined()
      expect(await readFile(join(repo, 'first.txt'), 'utf8')).toBe('one')
      expect(await readFile(join(repo, 'second.txt'), 'utf8')).toBe('two')
    } finally {
      await dispose(record)
    }
  }, 30_000)

  it('drains admitted delivery work with a bounded shutdown wait', async () => {
    const record = session('shutdown-drain')
    try {
      await writeFile(join(record.cwd, 'first.txt'), 'one')
      let release!: () => void
      const held = new Promise<void>((resolve) => { release = resolve })
      let started!: () => void
      const verifying = new Promise<void>((resolve) => { started = resolve })
      const automation = new SessionWorktreeAutomation({
        update: async () => undefined,
        verify: async () => { started(); await held },
      })
      const delivery = automation.deliver(record, repo)
      await verifying
      expect(await automation.drain(5)).toBe(false)
      expect(record.automation).toMatchObject({ phase: 'integrating' })
      release()
      await delivery
      expect(await automation.drain(1_000)).toBe(true)
      expect(record.automation).toMatchObject({ phase: 'merged' })
    } finally {
      await dispose(record)
    }
  }, 30_000)

  it('rejects late delivery admission after shutdown starts', async () => {
    const record = session('shutdown-admission')
    try {
      await writeFile(join(record.cwd, 'result.txt'), 'result')
      const automation = new SessionWorktreeAutomation({
        update: async (_record, status) => { record.automation = status },
        verify: async () => undefined,
      })
      const commit = await automation.snapshot(record)
      automation.closeAdmission()
      await expect(automation.pinDelivery(record, commit)).rejects.toThrow('will resume after restart')
      await expect(automation.publish(record, repo, commit)).rejects.toThrow('will resume after restart')
      await automation.resume(record, repo)
      expect(record.automation).toBeUndefined()
      expect(git(repo, 'rev-parse', 'HEAD')).toBe(base)
    } finally {
      await dispose(record)
    }
  }, 30_000)

  it('ignores an older publish that arrives after a newer queued delivery', async () => {
    const record = session('out-of-order')
    try {
      await writeFile(join(record.cwd, 'first.txt'), 'one')
      const firstCommit = await new SessionWorktreeAutomation({ update: async () => undefined }).snapshot(record)
      let release!: () => void
      const held = new Promise<void>((resolve) => { release = resolve })
      let started!: () => void
      const verifying = new Promise<void>((resolve) => { started = resolve })
      let runs = 0
      const automation = new SessionWorktreeAutomation({
        update: async (_record, status) => { record.automation = status },
        verify: async () => {
          runs += 1
          if (runs === 1) { started(); await held }
        },
      })
      const first = automation.publish(record, repo, firstCommit)
      await verifying
      await writeFile(join(record.cwd, 'second.txt'), 'two')
      const secondCommit = await automation.snapshot(record)
      const newer = automation.publish({ ...record }, repo, secondCommit)
      await expect(automation.publish({ ...record }, repo, '0'.repeat(40))).rejects.toThrow(
        'Could not compare concurrent session deliveries',
      )
      const stale = automation.publish({ ...record }, repo, firstCommit)
      release()
      await Promise.all([first, newer, stale])

      expect(record.automation).toMatchObject({ phase: 'merged', deliveryCommit: secondCommit })
      expect(record.automation?.pendingDeliveryCommit).toBeUndefined()
      expect(await readFile(join(repo, 'second.txt'), 'utf8')).toBe('two')
      expect(git(repo, 'merge-base', '--is-ancestor', secondCommit, 'main')).toBe('')
      expect(runs).toBe(2)
    } finally {
      await dispose(record)
    }
  }, twoDeliveryTimeout)

  it('does not replace a newer pinned delivery with an older commit', async () => {
    const record = session('stale-pin')
    try {
      await writeFile(join(record.cwd, 'first.txt'), 'one')
      const firstCommit = await new SessionWorktreeAutomation({ update: async () => undefined }).snapshot(record)
      record.automation = { phase: 'integrating', deliveryCommit: firstCommit }
      await writeFile(join(record.cwd, 'second.txt'), 'two')
      const secondCommit = await new SessionWorktreeAutomation({ update: async () => undefined }).snapshot(record)
      const automation = new SessionWorktreeAutomation({
        update: async (_record, status) => { record.automation = status },
      })

      await automation.pinDelivery(record, secondCommit)
      await automation.pinDelivery({ ...record }, firstCommit)

      expect(record.automation).toMatchObject({
        phase: 'integrating',
        deliveryCommit: firstCommit,
        pendingDeliveryCommit: secondCommit,
      })
      await automation.publish({ ...record }, repo, firstCommit)
      expect(record.automation).toMatchObject({ phase: 'merged', deliveryCommit: secondCommit })
      expect(await readFile(join(repo, 'second.txt'), 'utf8')).toBe('two')
    } finally {
      await dispose(record)
    }
  }, 30_000)

  it('serializes production pre-pins and publishes from the authoritative record', async () => {
    const record = session('concurrent-pre-pin')
    try {
      await writeFile(join(record.cwd, 'first.txt'), 'one')
      const firstCommit = await new SessionWorktreeAutomation({ update: async () => undefined }).snapshot(record)
      record.automation = { phase: 'integrating', deliveryCommit: firstCommit }
      await writeFile(join(record.cwd, 'second.txt'), 'two')
      const secondCommit = await new SessionWorktreeAutomation({ update: async () => undefined }).snapshot(record)
      const original = { ...record, automation: { ...record.automation } }
      let release!: () => void
      const held = new Promise<void>((resolve) => { release = resolve })
      let started!: () => void
      const writing = new Promise<void>((resolve) => { started = resolve })
      const persisted: AgentWorktreeAutomationStatus[] = []
      const automation = new SessionWorktreeAutomation({
        update: async (_record, status) => {
          persisted.push({ ...status })
          if (status.pendingDeliveryCommit === secondCommit && persisted.length === 1) {
            started()
            await held
          }
        },
        verify: async () => undefined,
      })

      const newer = automation.pinDelivery({ ...original, automation: { ...original.automation } }, secondCommit)
      await writing
      const stale = automation.pinDelivery({ ...original, automation: { ...original.automation } }, firstCommit)
      release()
      await Promise.all([newer, stale])

      expect(persisted).toHaveLength(1)
      expect(persisted[0]).toMatchObject({ deliveryCommit: firstCommit, pendingDeliveryCommit: secondCommit })
      await automation.publish(original, repo, firstCommit)
      expect(await readFile(join(repo, 'second.txt'), 'utf8')).toBe('two')
      expect(persisted.at(-1)).toMatchObject({ phase: 'merged', deliveryCommit: secondCommit })
      expect(persisted.at(-1)?.pendingDeliveryCommit).toBeUndefined()
    } finally {
      await dispose(record)
    }
  }, 30_000)

  it('reloads a persisted newer pin when delayed publication outlives the cache', async () => {
    const record = session('delayed-pin')
    try {
      let saved: AgentWorktreeAutomationStatus | undefined
      const automation = new SessionWorktreeAutomation({
        update: async (_record, status) => { saved = { ...status } },
        reload: async () => ({ ...record, automation: saved }),
        verify: async () => undefined,
      })
      await writeFile(join(record.cwd, 'result.txt'), 'first')
      const first = await automation.snapshot(record)
      await writeFile(join(record.cwd, 'result.txt'), 'second')
      const second = await automation.snapshot(record)
      await automation.pinDelivery({ ...record }, second)
      await vi.waitFor(() => expect(Reflect.get(automation, 'deliveryPins').size).toBe(0))
      await automation.publish(record, repo, first)
      expect(saved).toMatchObject({ phase: 'merged', deliveryCommit: second })
      expect(await readFile(join(repo, 'result.txt'), 'utf8')).toBe('second')
    } finally { await dispose(record) }
  }, 60_000)

  it('evicts idle delivery pins and uses refreshed lifecycle fields after reopen', async () => {
    const record = session('pin-lifecycle')
    try {
      const automation = new SessionWorktreeAutomation({
        update: async (_record, status) => { _record.automation = status },
        verify: async () => undefined,
      })
      await writeFile(join(record.cwd, 'result.txt'), 'first')
      await automation.deliver(record, repo)
      await vi.waitFor(() => {
        const pins = Reflect.get(automation, 'deliveryPins') as Map<string, unknown>
        expect(pins.size).toBe(0)
      })

      record.targetBranch = 'missing-target'
      await writeFile(join(record.cwd, 'result.txt'), 'second')
      const delivery = await automation.snapshot(record)
      if (!record.automation) throw new Error('Expected completed automation state')
      const reopened = { ...record, targetBranch: 'main', automation: { ...record.automation } }
      await automation.publish(reopened, repo, delivery)

      expect(reopened.automation).toMatchObject({ phase: 'merged', deliveryCommit: delivery })
      expect(await readFile(join(repo, 'result.txt'), 'utf8')).toBe('second')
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


  it.each([
    ['valid\n', 'merged'],
    ['trailing space \n', 'blocked'],
  ])('checks non-npm delivery %j with Git', async (content, phase) => {
    const record = session('non-npm')
    const update = vi.fn(async (_record: AgentWorktreeRecord, _status: AgentWorktreeAutomationStatus) => undefined)
    await writeFile(join(record.cwd, 'delivery.txt'), content)
    await new SessionWorktreeAutomation({ update }).deliver(record, repo)
    expect(update.mock.lastCall?.[1].phase).toBe(phase)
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
    const persist = vi.fn(async (_restoreId: string, _task?: import('../../research/tauri-spike/terminal/terminal-worktree-delivery').TerminalPendingTask) => {})
    const first = new TerminalWorktreeDelivery(deliver, () => {}, persist)
    first.attach('old-terminal', record, 'restore-a')
    await first.prepare('old-terminal', 'Continue original task')
    const pendingTask = persist.mock.lastCall?.[1]
    expect(pendingTask).toBeDefined()
    if (!pendingTask) throw new Error('Expected a pending terminal task')
    first.stop()
    await first.detach('old-terminal')
    expect(persist).toHaveBeenCalledTimes(1)

    const resumed = new TerminalWorktreeDelivery(deliver, () => {}, persist)
    resumed.attach('new-terminal', record, 'restore-a')
    expect(await resumed.recover('new-terminal', pendingTask)).toContain('Continue original task')
    await writeFile(join(record.cwd, 'terminal.txt'), 'completed before next launch')
    git(record.cwd, 'add', 'terminal.txt')
    git(record.cwd, 'commit', '-m', 'complete task', '-m', `AIO-Session-Delivery: ${pendingTask.token}`)
    resumed.stop()
    const reopened = new TerminalWorktreeDelivery(deliver, () => {}, persist)
    reopened.attach('latest-terminal', record, 'restore-a')
    expect(await reopened.recover('latest-terminal', pendingTask)).toBeUndefined()
    expect(deliver).toHaveBeenCalledTimes(1)
    await reopened.detach('latest-terminal')
  }, 30_000)

  it('reuses a retained integration when verification is retried', async () => {
    const record = session('verification-retry')
    try {
      await writeFile(join(record.cwd, 'result.txt'), 'result')
      const verify = vi.fn(async () => { throw new Error('still failing') })
      const automation = new SessionWorktreeAutomation({
        update: async (_record, status) => { record.automation = status },
        verify,
      })
      await automation.deliver(record, repo)
      const retainedPath = record.automation?.integrationPath
      expect(record.automation).toMatchObject({ phase: 'blocked', reason: 'still failing' })
      expect(retainedPath).toBeDefined()

      await automation.deliver(record, repo)

      expect(record.automation?.integrationPath).toBe(retainedPath)
      expect(verify).toHaveBeenCalledTimes(2)
      expect(git(repo, 'worktree', 'list', '--porcelain').match(/aio\/integration\//g)).toHaveLength(1)
    } finally {
      await dispose(record)
    }
  }, 30_000)

  it('removes a superseded integration before retrying an advanced target', async () => {
    const record = session('target-advance-retry')
    try {
      await writeFile(join(record.cwd, 'result.txt'), 'result')
      const integrationPaths = new Set<string>()
      let verifications = 0
      const automation = new SessionWorktreeAutomation({
        update: async (_record, status) => {
          record.automation = status
          if (status.integrationPath) integrationPaths.add(status.integrationPath)
        },
        verify: async () => {
          if (verifications++ > 0) return
          await writeFile(join(repo, 'advanced.txt'), 'advanced')
          git(repo, 'add', 'advanced.txt')
          git(repo, 'commit', '-m', 'advance target during verification')
        },
      })

      await automation.deliver(record, repo)

      expect(record.automation).toMatchObject({ phase: 'merged' })
      expect(verifications).toBe(2)
      expect(integrationPaths.size).toBe(2)
      for (const integrationPath of integrationPaths) expect(existsSync(integrationPath)).toBe(false)
      expect(git(repo, 'branch', '--list', 'aio/integration/*')).toBe('')
    } finally {
      await dispose(record)
    }
  }, twoDeliveryTimeout)

  it('replaces a clean retained integration when a newer delivery is published', async () => {
    const record = session('newer-delivery')
    try {
      await writeFile(join(record.cwd, 'first.txt'), 'first')
      let shouldFail = true
      const automation = new SessionWorktreeAutomation({
        update: async (_record, status) => { record.automation = status },
        verify: async () => { if (shouldFail) throw new Error('retry later') },
      })
      await automation.deliver(record, repo)
      const previousPath = record.automation?.integrationPath
      if (!previousPath) throw new Error('Expected a retained integration path')
      shouldFail = false
      await writeFile(join(record.cwd, 'second.txt'), 'second')

      await automation.deliver(record, repo)

      expect(record.automation).toMatchObject({ phase: 'merged' })
      expect(existsSync(previousPath)).toBe(false)
      expect(await readFile(join(repo, 'second.txt'), 'utf8')).toBe('second')
    } finally {
      await dispose(record)
    }
  }, twoDeliveryTimeout)

  it('keeps a retained integration paired with its delivery while a newer delivery is pinned', async () => {
    const record = session('pinned-newer-delivery')
    try {
      await writeFile(join(record.cwd, 'first.txt'), 'first')
      let shouldFail = true
      const automation = new SessionWorktreeAutomation({
        update: async (_record, status) => { record.automation = status },
        verify: async () => { if (shouldFail) throw new Error('retry later') },
      })
      await automation.deliver(record, repo)
      const previousDelivery = record.automation?.deliveryCommit
      const previousPath = record.automation?.integrationPath
      if (!previousDelivery || !previousPath) throw new Error('Expected a retained integration')

      shouldFail = false
      await writeFile(join(record.cwd, 'second.txt'), 'second')
      const nextDelivery = await automation.snapshot(record)
      await automation.pinDelivery(record, nextDelivery)
      expect(record.automation).toMatchObject({ deliveryCommit: previousDelivery, integrationPath: previousPath })

      await automation.publish(record, repo, nextDelivery)

      expect(record.automation).toMatchObject({ phase: 'merged', deliveryCommit: nextDelivery })
      expect(git(repo, 'merge-base', '--is-ancestor', nextDelivery, 'main')).toBe('')
      expect(await readFile(join(repo, 'second.txt'), 'utf8')).toBe('second')
      expect(existsSync(previousPath)).toBe(false)
    } finally {
      await dispose(record)
    }
  }, 30_000)

  it('retains an advanced integration when its recorded commit has changed', async () => {
    const record = session('changed-integration')
    try {
      await writeFile(join(record.cwd, 'result.txt'), 'result')
      const automation = new SessionWorktreeAutomation({
        update: async (_record, status) => { record.automation = status },
        verify: async () => undefined,
      })
      await writeFile(join(repo, 'local.txt'), 'dirty')
      await automation.deliver(record, repo)
      const integrationPath = record.automation?.integrationPath
      if (!integrationPath) throw new Error('Expected a retained integration path')
      await rm(join(repo, 'local.txt'))
      await writeFile(join(integrationPath, 'user.txt'), 'preserve')
      git(integrationPath, 'add', 'user.txt')
      git(integrationPath, 'commit', '-m', 'user integration change')
      await writeFile(join(repo, 'advanced.txt'), 'advanced')
      git(repo, 'add', 'advanced.txt')
      git(repo, 'commit', '-m', 'advance target')

      await automation.resume(record, repo)

      expect(record.automation).toMatchObject({ phase: 'blocked' })
      expect(existsSync(integrationPath)).toBe(true)
      expect(await readFile(join(integrationPath, 'user.txt'), 'utf8')).toBe('preserve')
    } finally {
      await dispose(record)
    }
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

  it('persists a newer pinned delivery and publishes it after restart', async () => {
    const record = session('pending-restart')
    try {
      await writeFile(join(record.cwd, 'first.txt'), 'first')
      const first = new SessionWorktreeAutomation({
        update: async (_record, status) => { record.automation = status },
        verify: async () => { throw new Error('retry later') },
      })
      await first.deliver(record, repo)
      const retainedPath = record.automation?.integrationPath
      if (!retainedPath) throw new Error('Expected retained integration')
      await writeFile(join(record.cwd, 'second.txt'), 'second')
      const pending = await first.snapshot(record)
      await first.pinDelivery(record, pending)
      expect(record.automation?.pendingDeliveryCommit).toBe(pending)

      await new SessionWorktreeAutomation({
        update: async (_record, status) => { record.automation = status }, verify: async () => undefined,
      }).resume(record, repo)

      expect(record.automation).toMatchObject({ phase: 'merged', deliveryCommit: pending })
      expect(record.automation?.pendingDeliveryCommit).toBeUndefined()
      expect(await readFile(join(repo, 'second.txt'), 'utf8')).toBe('second')
      expect(existsSync(retainedPath)).toBe(false)
    } finally { await dispose(record) }
  }, 30_000)

  it('recovers an integration interrupted immediately after worktree creation', async () => {
    const record = session('creation-restart')
    try {
      await writeFile(join(record.cwd, 'result.txt'), 'result')
      const deliveryCommit = await new SessionWorktreeAutomation({ update: async () => undefined }).snapshot(record)
      const id = '11111111-1111-4111-8111-111111111111'
      const integrationPath = join(`${repo}.worktrees`, id)
      const integrationBranch = `aio/integration/${id}`
      git(repo, 'worktree', 'add', '-b', integrationBranch, integrationPath, base)
      record.automation = { phase: 'integrating', deliveryCommit, integrationPath, integrationBranch, baselineCommit: base }
      await new SessionWorktreeAutomation({
        update: async (_record, status) => { record.automation = status }, verify: async () => undefined,
      }).resume(record, repo)
      expect(record.automation).toMatchObject({ phase: 'merged', deliveryCommit })
      expect(await readFile(join(repo, 'result.txt'), 'utf8')).toBe('result')
      expect(existsSync(integrationPath)).toBe(false)
    } finally { await dispose(record) }
  }, 30_000)

  it.each(['assume-unchanged', 'skip-worktree'])('rejects verifier changes hidden with %s', async flag => {
    const record = session('hidden-check')
    try {
      await writeFile(join(record.cwd, 'base.txt'), 'delivery')
      const automation = new SessionWorktreeAutomation({
        update: async () => undefined,
        verify: async cwd => {
          git(cwd, 'update-index', `--${flag}`, 'base.txt')
          await writeFile(join(cwd, 'base.txt'), 'different data')
        },
      })
      await automation.deliver(record, repo)
      expect(record.automation?.phase).toBe('blocked')
      expect(record.automation?.reason).toContain('Verification modified')
      expect(git(repo, 'rev-parse', 'HEAD')).toBe(base)
    } finally { await dispose(record) }
  }, 60_000)

  it('isolates generated caches across deliveries and cleans verification failures', async () => {
    await writeFile(join(repo, '.gitignore'), '*.cache\n')
    git(repo, 'add', '.gitignore')
    git(repo, 'commit', '-m', 'ignore generated cache')
    base = git(repo, 'rev-parse', 'HEAD')
    const record = session('isolated-cache')
    const verified: string[] = []
    try {
      for (const turn of ['first', 'second', 'third', 'failure']) {
        await writeFile(join(record.cwd, 'result.txt'), turn)
        const automation = new SessionWorktreeAutomation({
          update: async () => undefined,
          verify: async cwd => {
            verified.push(cwd)
            expect(await readFile(join(cwd, 'result.txt'), 'utf8')).toBe(turn)
            await writeFile(join(cwd, 'build.cache'), 'generated')
            if (turn === 'failure') throw new Error('verification failed')
          },
        })
        await automation.deliver(record, repo)
        expect(record.automation?.phase).toBe(turn === 'failure' ? 'blocked' : 'merged')
        expect(record.automation?.retainedIntegrations).toBeUndefined()
        expect(verified.some(path => existsSync(path))).toBe(false)
        if (turn !== 'failure') expect(git(repo, 'branch', '--list', 'aio/integration/*')).toBe('')
      }
      expect(verified).toHaveLength(4)
      expect(await readFile(join(repo, 'result.txt'), 'utf8')).toBe('third')
    } finally { await dispose(record) }
  }, 90_000)

  it('keeps failed cleanup records across restart and still publishes newer work', async () => {
    await writeFile(join(repo, '.gitignore'), '*.cache\n')
    git(repo, 'add', '.gitignore')
    git(repo, 'commit', '-m', 'ignore cache')
    base = git(repo, 'rev-parse', 'HEAD')
    const record = session('cleanup-restart')
    try {
      await writeFile(join(record.cwd, 'first.txt'), 'first')
      const automation = new SessionWorktreeAutomation({
        update: async (_record, status) => { record.automation = status },
        verify: async () => {
          const path = record.automation?.integrationPath
          if (!path) throw new Error('Missing integration checkout')
          await writeFile(join(path, 'build.cache'), 'keep')
        },
      })
      await automation.deliver(record, repo)
      const retained = record.automation?.retainedIntegrations?.[0]
      if (!retained) throw new Error('Expected retained cleanup record')
      expect(existsSync(join(retained.integrationPath, 'build.cache'))).toBe(true)
      await writeFile(join(record.cwd, 'second.txt'), 'second')
      const pending = await automation.snapshot(record)
      await automation.pinDelivery(record, pending)
      await new SessionWorktreeAutomation({
        update: async (_record, status) => { record.automation = status }, verify: async () => undefined,
      }).resume(record, repo)
      expect(record.automation).toMatchObject({ phase: 'merged', deliveryCommit: pending })
      expect(record.automation?.retainedIntegrations).toEqual(expect.arrayContaining([retained]))
      expect(existsSync(join(retained.integrationPath, 'build.cache'))).toBe(true)
      expect(await readFile(join(repo, 'second.txt'), 'utf8')).toBe('second')
    } finally { await dispose(record) }
  }, 30_000)
})
