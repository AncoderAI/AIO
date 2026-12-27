import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  Notification: { isSupported: () => false },
  powerSaveBlocker: { start: () => 1, stop: () => undefined, isStarted: () => true },
}))

import { GitService } from '../../electron/main/git'
import { NightTaskService, type NightTaskServiceOptions, type PromptExecutionOutcome, type QuotaProbeResult } from '../../electron/main/long-run/night-tasks'
import type { NightTaskSnapshot } from '../../src/types/api'

const realSetTimeout = globalThis.setTimeout
const sleep = (ms: number) => new Promise<void>((resolve) => { realSetTimeout(resolve, ms) })
const dirs: string[] = []
const services: NightTaskService[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const service of services.splice(0)) await service.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function run(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

/** A checkout on `main` tracking a bare `origin`, with one pushed commit. */
function repository(): { cwd: string; remote: string } {
  const root = mkdtempSync(join(tmpdir(), 'night-task-')); dirs.push(root)
  const remote = join(root, 'remote.git')
  const cwd = join(root, 'work')
  run(root, 'init', '-q', '--bare', '-b', 'main', remote)
  run(root, 'init', '-q', '-b', 'main', cwd)
  run(cwd, 'config', 'user.name', 'Night Test')
  run(cwd, 'config', 'user.email', 'night@example.com')
  writeFileSync(join(cwd, 'README.md'), 'base\n')
  writeFileSync(join(cwd, 'notes.txt'), 'notes\n')
  writeFileSync(join(cwd, 'staged.txt'), 'staged\n')
  run(cwd, 'add', '.')
  run(cwd, 'commit', '-qm', 'base')
  run(cwd, 'remote', 'add', 'origin', remote)
  run(cwd, 'push', '-q', '-u', 'origin', 'main')
  return { cwd, remote }
}

interface Round {
  /** Counted rounds so far plus one, as the scheduler numbers the attempt. */
  round: number
  prompt: string
  cwd: string
  /** The round's own output directory, as the prompt names it. */
  roundDir: string
}

function roundOf(prompt: string, cwd: string): Round {
  const round = Number(/round (\d+) of an unattended/.exec(prompt)?.[1] ?? 0)
  const roundDir = /^Round directory: (.+)$/m.exec(prompt)?.[1] ?? ''
  return { round, prompt, cwd, roundDir }
}

/** The run of a changed skill on a target it was not tuned on, which a skill change must come with. */
function holdout(context: Round): void {
  mkdirSync(join(context.roundDir, 'holdout'), { recursive: true })
  writeFileSync(join(context.roundDir, 'holdout', 'interfaces.md'), `held-out run of round ${context.round}\n`)
}

/** The round's step checklist, as the round rules ask for; `open` steps stay unchecked. */
function report(context: Round, done: string[] = ['do the work'], open: string[] = []): void {
  mkdirSync(context.roundDir, { recursive: true })
  writeFileSync(join(context.roundDir, 'round-report.md'), [...done.map((step) => `- [x] ${step}: evidence`), ...open.map((step) => `- [ ] ${step}`)].join('\n'))
}

type Script = (round: Round) => PromptExecutionOutcome | Promise<PromptExecutionOutcome>
/** Plays the separate method-audit runtime AncoderWork starts after each successful round. */
type Auditor = (round: Round) => void

const isMethodAudit = (prompt: string) => prompt.startsWith('METHOD AUDIT')
const passAudit: Auditor = (context) => writeFileSync(join(context.roundDir, 'method-audit.json'), JSON.stringify({ verdict: 'pass', requirements: [], findings: [] }))

/** Routes method-audit prompts to `auditor`, everything else to the round script. */
function withAudit(script: Script, auditor: Auditor = passAudit): Script {
  return (context) => {
    if (!isMethodAudit(context.prompt)) return script(context)
    auditor(context)
    return { kind: 'success' }
  }
}

function harness(cwd: string, script: Script, quota?: (model?: string) => QuotaProbeResult, auditor: Auditor = passAudit, options: Partial<NightTaskServiceOptions> = {}) {
  const prompts: string[] = []
  const auditPrompts: string[] = []
  let attempts = 0
  const manager = {
    startUnattended: vi.fn(async () => ({ runtimeId: `runtime-${attempts}`, sessionFile: join(cwd, '.ancoder', `session-${attempts}.jsonl`) })),
    runPromptToCompletion: vi.fn(),
    runPromptWithOutcome: vi.fn(async (_runtimeId: unknown, message: unknown) => {
      const prompt = String(message)
      if (isMethodAudit(prompt)) {
        auditPrompts.push(prompt)
        auditor(roundOf(prompt, cwd))
        return { kind: 'success' } as PromptExecutionOutcome
      }
      attempts += 1
      prompts.push(prompt)
      return script(roundOf(prompt, cwd))
    }),
    stop: vi.fn(async () => true),
  }
  const storage = mkdtempSync(join(tmpdir(), 'night-task-store-')); dirs.push(storage)
  const service = new NightTaskService(manager as never, new GitService(async (candidate) => candidate), {
    storagePath: join(storage, 'tasks.json'),
    quota: { probe: vi.fn(async (model?: string) => quota?.(model) ?? { exhausted: false, unknown: true, message: 'no usage report' }) },
    ...options,
  })
  services.push(service)
  return { service, manager, prompts, auditPrompts, attempts: () => attempts, storage }
}

async function waitFor(service: NightTaskService, predicate: (task: NightTaskSnapshot) => boolean, timeoutMs = 20_000): Promise<NightTaskSnapshot> {
  // performance.now keeps real time even while a test fakes Date.
  const deadline = performance.now() + timeoutMs
  for (;;) {
    const [task] = await service.list()
    if (task && predicate(task)) return task
    if (performance.now() > deadline) throw new Error(`Timed out; last state: ${JSON.stringify(task && { status: task.status, iteration: task.iteration, latestError: task.latestError })}`)
    await sleep(20)
  }
}

const settled = (task: NightTaskSnapshot) => ['completed', 'budget_exhausted', 'needs_attention', 'cancelled', 'paused'].includes(task.status)

/** Round 1 writes a plan; each later round does one item, as the general playbook asks. */
function planScript(items: number, work: (round: Round) => void): Script {
  return (context) => {
    const plan = join(context.cwd, '.ancoder', 'plan.md')
    if (!existsSync(plan)) {
      mkdirSync(join(context.cwd, '.ancoder'), { recursive: true })
      writeFileSync(plan, Array.from({ length: items }, (_, index) => `- [ ] step ${index + 1}\n`).join(''))
      report(context, ['write the plan'])
      return { kind: 'success' }
    }
    work(context)
    const text = readFileSync(plan, 'utf8')
    writeFileSync(plan, text.replace('- [ ]', '- [x]'))
    report(context)
    return { kind: 'success' }
  }
}

describe('NightTaskService on the current branch', () => {
  it('commits only the files the task changed, with its message, and pushes them', async () => {
    const { cwd, remote } = repository()
    // The user's own work in progress: one edited file, one staged file.
    writeFileSync(join(cwd, 'notes.txt'), 'notes\nuser edit\n')
    writeFileSync(join(cwd, 'staged.txt'), 'staged\nuser staged\n')
    run(cwd, 'add', 'staged.txt')
    const { service, prompts } = harness(cwd, planScript(1, (context) => {
      writeFileSync(join(context.cwd, 'README.md'), 'base\nfixed\n')
      mkdirSync(join(context.cwd, 'tests'), { recursive: true })
      writeFileSync(join(context.cwd, 'tests', 'test_fix.py'), 'def test_fix():\n    assert True\n')
      writeFileSync(join(context.cwd, '.ancoder', 'commit-message.txt'), 'fix: repair README\n\nResolves ISSUE-1.\n')
    }))

    await service.create({ cwd, prompt: 'review this skill', mode: 'goal', autoPush: true, verifyCommand: null })
    const task = await waitFor(service, settled)

    expect(task.status).toBe('completed')
    expect(task.iteration).toBe(2)
    expect(task.commits).toBe(1)
    expect(task.pushState).toBe('pushed')
    expect(run(cwd, 'log', '-1', '--format=%B')).toBe('fix: repair README\n\nResolves ISSUE-1.')
    expect(run(cwd, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort()).toEqual(['README.md', 'tests/test_fix.py'])
    expect(run(remote, 'rev-parse', 'main')).toBe(run(cwd, 'rev-parse', 'HEAD'))
    // The user's changes are untouched: still dirty, still staged, never committed.
    expect(run(cwd, 'diff', '--name-only')).toBe('notes.txt')
    expect(run(cwd, 'diff', '--cached', '--name-only')).toBe('staged.txt')
    expect(existsSync(join(cwd, '.ancoder', 'commit-message.txt'))).toBe(false)
    expect(prompts[1]).toContain('Do not edit them: notes.txt, staged.txt')
    expect(prompts[1]).toContain('Do not stage, commit, push')
  }, 30_000)

  it('keeps a user-dirty file the agent edited out of the commit and reports it', async () => {
    const { cwd } = repository()
    writeFileSync(join(cwd, 'notes.txt'), 'notes\nuser edit\n')
    const { service } = harness(cwd, planScript(1, (context) => {
      writeFileSync(join(context.cwd, 'notes.txt'), 'notes\nuser edit\nagent edit\n')
      writeFileSync(join(context.cwd, 'README.md'), 'base\nfixed\n')
    }))

    await service.create({ cwd, prompt: 'tidy up', mode: 'goal', autoPush: false, verifyCommand: null })
    const task = await waitFor(service, settled)

    expect(task.status).toBe('completed')
    expect(run(cwd, 'show', '--name-only', '--format=', 'HEAD')).toBe('README.md')
    expect(task.skippedPaths).toEqual(['notes.txt'])
    expect(task.pushState).toBe('off')
  }, 30_000)

  it('does not commit or push while verification fails, and hands the failure to the next round', async () => {
    const { cwd, remote } = repository()
    const remoteHead = run(remote, 'rev-parse', 'main')
    writeFileSync(join(cwd, 'check.js'), "process.exit(require('fs').readFileSync('README.md', 'utf8').includes('broken') ? 1 : 0)\n")
    run(cwd, 'add', 'check.js'); run(cwd, 'commit', '-qm', 'add check'); run(cwd, 'push', '-q')
    let rounds = 0
    const { service, prompts } = harness(cwd, planScript(1, (context) => {
      rounds += 1
      writeFileSync(join(context.cwd, 'README.md'), rounds === 1 ? 'broken\n' : 'fixed\n')
      if (rounds === 1) {
        const plan = join(context.cwd, '.ancoder', 'plan.md')
        // Claim the item done even though the change breaks verification.
        writeFileSync(plan, readFileSync(plan, 'utf8').replace('- [ ]', '- [x]'))
      }
    }))

    await service.create({ cwd, prompt: 'fix README', mode: 'goal', autoPush: true, verifyCommand: `"${process.execPath}" check.js` })
    const task = await waitFor(service, settled)

    expect(task.status).toBe('completed')
    expect(task.commits).toBe(1)
    expect(prompts[2]).toContain('failed after the previous round')
    expect(readFileSync(join(cwd, 'README.md'), 'utf8')).toBe('fixed\n')
    expect(run(cwd, 'show', 'HEAD:README.md')).toBe('fixed')
    expect(run(remote, 'rev-parse', 'main')).not.toBe(remoteHead)
    expect(run(remote, 'rev-parse', 'main')).toBe(run(cwd, 'rev-parse', 'HEAD'))
  }, 30_000)

  it('accepts a fast-forward commit the agent made itself and pushes it', async () => {
    const { cwd, remote } = repository()
    const { service } = harness(cwd, planScript(1, (context) => {
      writeFileSync(join(context.cwd, 'README.md'), 'base\nagent commit\n')
      run(context.cwd, 'commit', '-qam', 'agent committed anyway')
    }))

    await service.create({ cwd, prompt: 'commit it', mode: 'goal', autoPush: true, verifyCommand: null })
    const task = await waitFor(service, settled)

    expect(task.status).toBe('completed')
    expect(task.commits).toBe(1)
    expect(task.pushState).toBe('pushed')
    expect(run(remote, 'log', '-1', '--format=%s', 'main')).toBe('agent committed anyway')
  }, 30_000)

  it('stops for a person when a round switches branches, without committing or pushing', async () => {
    const { cwd, remote } = repository()
    const remoteHead = run(remote, 'rev-parse', 'main')
    const { service } = harness(cwd, planScript(1, (context) => {
      run(context.cwd, 'checkout', '-q', '-b', 'side')
      writeFileSync(join(context.cwd, 'README.md'), 'base\nside\n')
    }))

    await service.create({ cwd, prompt: 'stay put', mode: 'goal', autoPush: true, verifyCommand: null })
    const task = await waitFor(service, settled)

    expect(task.status).toBe('needs_attention')
    expect(task.latestError).toContain('instead of main')
    expect(task.commits).toBe(0)
    expect(run(remote, 'rev-parse', 'main')).toBe(remoteHead)
  }, 30_000)

  it('keeps going when the remote rejects the push, leaving the commits local', async () => {
    const { cwd, remote } = repository()
    // Someone else pushed to main in the meantime.
    const other = join(cwd, '..', 'other')
    run(join(cwd, '..'), 'clone', '-q', remote, other)
    run(other, 'config', 'user.name', 'Other'); run(other, 'config', 'user.email', 'other@example.com')
    writeFileSync(join(other, 'other.txt'), 'other\n'); run(other, 'add', 'other.txt'); run(other, 'commit', '-qm', 'other'); run(other, 'push', '-q')
    const { service } = harness(cwd, planScript(2, (context) => {
      writeFileSync(join(context.cwd, 'README.md'), `${readFileSync(join(context.cwd, 'README.md'), 'utf8')}more\n`)
    }))

    await service.create({ cwd, prompt: 'two steps', mode: 'goal', autoPush: true, verifyCommand: null })
    const task = await waitFor(service, settled)

    expect(task.status).toBe('completed')
    expect(task.commits).toBe(2)
    expect(task.pushState).toBe('failed')
    expect(task.pushError).toMatch(/rejected|fetch first|non-fast-forward/i)
  }, 30_000)

  it('stops at the round cap when the goal is not met', async () => {
    const { cwd } = repository()
    const { service } = harness(cwd, planScript(10, (context) => {
      writeFileSync(join(context.cwd, 'README.md'), `${readFileSync(join(context.cwd, 'README.md'), 'utf8')}step\n`)
    }))

    await service.create({ cwd, prompt: 'long goal', mode: 'goal', maxIterations: 3, autoPush: false, verifyCommand: null })
    const task = await waitFor(service, settled)

    expect(task.status).toBe('budget_exhausted')
    expect(task.stopReason).toBe('budget')
    expect(task.iteration).toBe(3)
    expect(task.commits).toBe(2)
    // New tasks carry no hidden time or spend cap.
    expect(task.budgetMs).toBeUndefined()
    expect(task.maxCostUsd).toBeUndefined()
  }, 30_000)

  it('counts a timed-out round but leaves its unfinished edits for the next round to commit', async () => {
    const { cwd } = repository()
    let calls = 0
    const { service, prompts } = harness(cwd, (context) => {
      calls += 1
      const plan = join(context.cwd, '.ancoder', 'plan.md')
      if (calls === 1) {
        mkdirSync(join(context.cwd, '.ancoder'), { recursive: true })
        writeFileSync(plan, '- [ ] step\n')
        return { kind: 'success' }
      }
      writeFileSync(join(context.cwd, 'README.md'), calls === 2 ? 'half\n' : 'done\n')
      if (calls === 2) return { kind: 'timeout', message: 'Scheduled run timed out' }
      writeFileSync(plan, '- [x] step\n')
      report(context)
      return { kind: 'success' }
    })

    await service.create({ cwd, prompt: 'slow step', mode: 'goal', autoPush: false, verifyCommand: null })
    const task = await waitFor(service, settled)

    expect(task.status).toBe('completed')
    expect(task.iteration).toBe(3)
    expect(task.commits).toBe(1)
    expect(prompts[2]).toContain('60-minute limit')
    // A cut-short round narrows its scope next time, never its steps.
    expect(prompts[2]).toContain('never the steps performed on it')
    expect(prompts[2]).not.toContain('smaller')
    expect(run(cwd, 'show', 'HEAD:README.md')).toBe('done')
  }, 30_000)

  it('recognizes a round cut short by an app exit as the task\'s own work after resume', async () => {
    const { cwd } = repository()
    writeFileSync(join(cwd, 'notes.txt'), 'notes\nuser edit\n')
    const storage = mkdtempSync(join(tmpdir(), 'night-task-store-')); dirs.push(storage)
    let calls = 0
    const script: Script = async (context) => {
      calls += 1
      if (calls === 2) {
        writeFileSync(join(context.cwd, 'half.txt'), 'half\n')
        return new Promise<PromptExecutionOutcome>(() => undefined)
      }
      return planScript(1, (round) => writeFileSync(join(round.cwd, 'half.txt'), 'done\n'))(context)
    }
    const make = () => {
      const manager = {
        startUnattended: vi.fn(async () => ({ runtimeId: 'runtime', sessionFile: join(cwd, '.ancoder', 'session.jsonl') })),
        runPromptToCompletion: vi.fn(),
        runPromptWithOutcome: vi.fn(async (_id: unknown, message: unknown) => withAudit(script)(roundOf(String(message), cwd))),
        stop: vi.fn(async () => true),
      }
      const service = new NightTaskService(manager as never, new GitService(async (candidate) => candidate), { storagePath: join(storage, 'tasks.json') })
      services.push(service)
      return service
    }

    const first = make()
    await first.create({ cwd, prompt: 'interrupted work', mode: 'goal', autoPush: false, verifyCommand: null })
    await waitFor(first, () => calls === 2 && existsSync(join(cwd, 'half.txt')))
    await first.dispose()

    const second = make()
    const [restored] = await second.restore()
    expect(restored.status).toBe('interrupted')
    await second.resume(restored.taskId)
    const task = await waitFor(second, settled)

    expect(task.status).toBe('completed')
    expect(run(cwd, 'show', '--name-only', '--format=', 'HEAD')).toBe('half.txt')
    expect(run(cwd, 'diff', '--name-only')).toBe('notes.txt')
    expect(run(cwd, 'status', '--porcelain', '--ignored')).toContain('!! .ancoder/')
  }, 30_000)

  it('starts rounds on OMP\'s default model when the composer model is Auto', async () => {
    const { cwd } = repository()
    const { service, manager } = harness(cwd, planScript(1, () => undefined))

    await service.create({ cwd, prompt: 'auto model', mode: 'goal', model: 'auto', executionModel: 'auto', autoPush: false, verifyCommand: null })
    const task = await waitFor(service, settled)

    expect(task.status).toBe('completed')
    expect(task.model).toBeUndefined()
    for (const [options] of manager.startUnattended.mock.calls as unknown as Array<[Record<string, unknown>]>) expect(options).not.toHaveProperty('model')
  }, 30_000)

  it('deletes only a finished task\'s record, keeping its round outputs, and the deletion survives a restart', async () => {
    const { cwd } = repository()
    const storage = mkdtempSync(join(tmpdir(), 'night-task-store-')); dirs.push(storage)
    const make = () => {
      const manager = {
        startUnattended: vi.fn(async () => ({ runtimeId: 'runtime', sessionFile: join(cwd, '.ancoder', 'session.jsonl') })),
        runPromptToCompletion: vi.fn(),
        runPromptWithOutcome: vi.fn(async (_id: unknown, message: unknown) => withAudit(planScript(1, () => undefined))(roundOf(String(message), cwd))),
        stop: vi.fn(async () => true),
      }
      const service = new NightTaskService(manager as never, new GitService(async (candidate) => candidate), { storagePath: join(storage, 'tasks.json') })
      services.push(service)
      return service
    }
    const service = make()
    const later = await service.create({ cwd, prompt: 'not yet', mode: 'goal', startAt: Date.now() + 60 * 60_000, autoPush: false, verifyCommand: null })
    await expect(service.delete(later.taskId)).rejects.toThrow(/Cancel it first/)

    const done = await service.create({ cwd, prompt: 'finish me', mode: 'goal', autoPush: false, verifyCommand: null })
    const finished = await waitFor(service, (task) => task.taskId === done.taskId && settled(task))
    expect(finished.status).toBe('completed')
    const artifact = join(cwd, '.ancoder', `night-task-${done.taskId}.json`)
    expect(existsSync(artifact)).toBe(true)

    await service.delete(done.taskId)
    expect((await service.list()).map((task) => task.taskId)).toEqual([later.taskId])
    expect(existsSync(artifact)).toBe(false)
    expect(existsSync(finished.roundDirectory!)).toBe(true)

    await service.dispose()
    const restored = await make().restore()
    expect(restored.map((task) => task.taskId)).toEqual([later.taskId])
  }, 30_000)

  it('rejects a detached HEAD because there is no branch to commit to', async () => {
    const { cwd } = repository()
    run(cwd, 'checkout', '-q', '--detach')
    const { service } = harness(cwd, () => ({ kind: 'success' }))
    await expect(service.create({ cwd, prompt: 'x', mode: 'goal' })).rejects.toThrow(/Check out a branch/)
  }, 30_000)
})

describe('NightTaskService round isolation and completeness', () => {
  it('runs every loop round as a full cycle in its own output directory that is never committed', async () => {
    const { cwd } = repository()
    const { service, prompts } = harness(cwd, (context) => {
      // A skill that resumes from whatever progress it finds in its output
      // directory would skip every step if two rounds shared one.
      expect(readdirSync(context.roundDir)).toEqual([])
      writeFileSync(join(context.roundDir, 'state.json'), JSON.stringify({ round: context.round, complete: true }))
      writeFileSync(join(context.cwd, 'SKILL.md'), `skill fixed in round ${context.round}\n`)
      holdout(context)
      report(context, ['run the skill', 'analyze the output', 'fix the skill', 'run the fixed skill on a held-out module'])
      return { kind: 'success' }
    })

    await service.create({ cwd, prompt: 'run the skill on one module and fix what it gets wrong', mode: 'loop', maxIterations: 3, autoPush: false, verifyCommand: null })
    const task = await waitFor(service, settled)

    expect(task.status).toBe('budget_exhausted')
    expect(task.iteration).toBe(3)
    const directories = prompts.map((prompt) => roundOf(prompt, cwd).roundDir)
    expect(new Set(directories).size).toBe(3)
    expect(directories.map((directory) => directory.split(/[\\/]/).pop())).toEqual(['round-001', 'round-002', 'round-003'])
    directories.forEach((directory, index) => {
      expect(JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8')).round).toBe(index + 1)
    })
    expect(task.roundDirectory).toBe(directories[2])
    for (const prompt of prompts) {
      expect(prompt).toContain('one complete, independent cycle')
      expect(prompt).toContain('Do not use .ancoder/plan.md')
      // The round cap never reaches the model, and nothing asks it to do less.
      expect(prompt).not.toMatch(/at most|unit of progress|smaller/)
    }
    // Only the skill fix is committed; the rounds' outputs stay out of the branch.
    expect(task.commits).toBe(3)
    expect(run(cwd, 'log', '--name-only', '--format=', `${run(cwd, 'rev-list', '--max-parents=0', 'HEAD')}..HEAD`).split('\n').filter(Boolean)).toEqual(['SKILL.md', 'SKILL.md', 'SKILL.md'])
  }, 30_000)

  it('tells the next round when a round wrote into an earlier round\'s directory', async () => {
    const { cwd } = repository()
    const { service, prompts } = harness(cwd, (context) => {
      if (context.round === 2) {
        // Resuming the previous round's run instead of starting its own.
        const previous = join(context.roundDir, '..', 'round-001')
        writeFileSync(join(previous, 'state.json'), 'resumed\n')
      } else {
        writeFileSync(join(context.roundDir, 'state.json'), 'fresh\n')
      }
      report(context)
      return { kind: 'success' }
    })

    await service.create({ cwd, prompt: 'rerun the procedure', mode: 'loop', maxIterations: 3, autoPush: false, verifyCommand: null })
    await waitFor(service, settled)

    expect(prompts[1]).not.toContain('earlier rounds\' directories (')
    expect(prompts[2]).toContain('changed files in earlier rounds\' directories (round-001)')
  }, 30_000)

  it('keeps a retried round in the same directory and tells it to continue that attempt', async () => {
    const { cwd } = repository()
    let attempts = 0
    const { service, prompts } = harness(cwd, (context) => {
      attempts += 1
      if (attempts === 1) {
        writeFileSync(join(context.roundDir, 'partial.json'), '{}')
        return { kind: 'runtime-failure', message: 'socket hang up', retryAfterMs: 1_000 }
      }
      report(context)
      return { kind: 'success' }
    })

    await service.create({ cwd, prompt: 'long procedure', mode: 'loop', maxIterations: 2, autoPush: false, verifyCommand: null })
    await waitFor(service, settled)

    expect(roundOf(prompts[0], cwd).roundDir).toBe(roundOf(prompts[1], cwd).roundDir)
    expect(prompts[0]).not.toContain('interrupted attempt of this same round')
    expect(prompts[1]).toContain('interrupted attempt of this same round')
    // The next counted round starts clean.
    expect(prompts[2]).not.toContain('interrupted attempt of this same round')
    expect(roundOf(prompts[2], cwd).roundDir).not.toBe(roundOf(prompts[1], cwd).roundDir)
  }, 30_000)

  it('does not complete a goal while the closing round reports unfinished steps or no report', async () => {
    const { cwd } = repository()
    let calls = 0
    const { service, prompts } = harness(cwd, (context) => {
      calls += 1
      const plan = join(context.cwd, '.ancoder', 'plan.md')
      if (calls === 1) {
        mkdirSync(join(context.cwd, '.ancoder'), { recursive: true })
        writeFileSync(plan, '- [ ] run the skill and fix it\n')
        report(context, ['write the plan'])
        return { kind: 'success' }
      }
      // Round 2 checks the plan off while admitting it skipped a step; round
      // 3 claims it again without any report; round 4 does and records it all.
      writeFileSync(plan, '- [x] run the skill and fix it\n')
      if (calls === 2) report(context, ['run the skill'], ['analyze every function'])
      if (calls === 4) report(context, ['run the skill', 'analyze every function', 'fix the skill'])
      return { kind: 'success' }
    })

    await service.create({ cwd, prompt: 'improve the skill', mode: 'goal', autoPush: false, verifyCommand: null })
    const task = await waitFor(service, settled)

    expect(task.status).toBe('completed')
    expect(task.iteration).toBe(4)
    expect(prompts[2]).toContain('steps its report leaves unfinished: analyze every function')
    expect(prompts[2]).toContain('reopening the item')
    expect(prompts[3]).toMatch(/Round 3 did not write .*round-report\.md/)
  }, 30_000)
})

describe('NightTaskService independent method audit', () => {
  /** Each round rewrites the skill, as a round that repairs it would. */
  const skillFix: Script = (context) => {
    writeFileSync(join(context.cwd, 'SKILL.md'), `skill fixed in round ${context.round}\n`)
    holdout(context)
    report(context, ['run the skill', 'fix the skill', 'run the fixed skill on a held-out module'])
    return { kind: 'success' }
  }

  it('commits a round only after a separate audit of how its steps were done passes', async () => {
    const { cwd } = repository()
    const { service, prompts, auditPrompts } = harness(cwd, skillFix, undefined, (context) => {
      const verdict = context.round === 1
        ? { verdict: 'fail', findings: [{ step: 'Phase B', requirement: 'conclusions come from reading and reasoning', evidence: 'work/extract.py generated interfaces.md' }] }
        : { verdict: 'pass', findings: [] }
      writeFileSync(join(context.roundDir, 'method-audit.json'), JSON.stringify(verdict))
    })

    await service.create({ cwd, prompt: 'run the skill and fix it', mode: 'loop', maxIterations: 2, autoPush: false, verifyCommand: null })
    const task = await waitFor(service, settled)

    // The worker is told the method rule and that an auditor will check it.
    expect(prompts[0]).toContain('Use the method each step prescribes')
    expect(prompts[0]).toContain('committed only if that audit passes')
    // The auditor runs in its own runtime after each round, pointed at the round's log.
    expect(auditPrompts).toHaveLength(2)
    expect(auditPrompts[0]).toContain('Round session log')
    expect(roundOf(auditPrompts[0], cwd).roundDir).toBe(roundOf(prompts[0], cwd).roundDir)
    // Round 1 failed the audit: nothing committed, and round 2 hears why.
    expect(prompts[1]).toContain('found steps done in a way the procedure forbids')
    expect(prompts[1]).toContain('work/extract.py generated interfaces.md')
    // Round 2 passed: its (and round 1's still-owned) change is committed once.
    expect(task.commits).toBe(1)
    expect(run(cwd, 'show', 'HEAD:SKILL.md')).toBe('skill fixed in round 2')
    expect(task.methodAudit).toEqual({ round: 2, verdict: 'pass' })
  }, 30_000)

  it('commits a round whose audit found only advisory rule breaks, and passes them on', async () => {
    const { cwd } = repository()
    const { service, prompts } = harness(cwd, skillFix, undefined, (context) => {
      writeFileSync(join(context.roundDir, 'method-audit.json'), JSON.stringify({
        verdict: context.round === 1 ? 'fail' : 'pass',
        findings: context.round === 1 ? [{ severity: 'advisory', step: 'Phase B', requirement: 'write progress before each candidate', evidence: 'all progress files written at the end' }] : [],
      }))
    })

    await service.create({ cwd, prompt: 'bookkeeping slip', mode: 'loop', maxIterations: 2, autoPush: false, verifyCommand: null })
    const task = await waitFor(service, settled)

    expect(task.commits).toBe(2)
    expect(prompts[1]).toContain('the results still stand')
    expect(prompts[1]).toContain('write progress before each candidate')
    expect(prompts[1]).not.toContain('were not committed')
  }, 30_000)

  it('ignores a verdict the round wrote for itself and never commits without the auditor\'s own', async () => {
    const { cwd } = repository()
    const { service } = harness(cwd, (context) => {
      writeFileSync(join(context.roundDir, 'method-audit.json'), JSON.stringify({ verdict: 'pass', findings: [] }))
      return skillFix(context)
    }, undefined, () => undefined)

    await service.create({ cwd, prompt: 'self-certify', mode: 'loop', maxIterations: 1, autoPush: false, verifyCommand: null })
    const task = await waitFor(service, settled)

    expect(task.commits).toBe(0)
    expect(task.methodAudit).toEqual({ round: 1, verdict: 'unavailable' })
    expect(task.latestError).toContain('reached no verdict')
  }, 30_000)

  it('does not trust an auditor that changed the checkout', async () => {
    const { cwd } = repository()
    const { service } = harness(cwd, skillFix, undefined, (context) => {
      writeFileSync(join(context.cwd, 'README.md'), 'auditor edit\n')
      passAudit(context)
    })

    await service.create({ cwd, prompt: 'meddling auditor', mode: 'loop', maxIterations: 1, autoPush: false, verifyCommand: null })
    const task = await waitFor(service, settled)

    expect(task.commits).toBe(0)
    expect(task.methodAudit?.verdict).toBe('unavailable')
  }, 30_000)

  it('does not complete a goal whose closing round failed the method audit', async () => {
    const { cwd } = repository()
    let audits = 0
    const { service } = harness(cwd, planScript(1, () => undefined), undefined, (context) => {
      audits += 1
      // The plan round passes, the round that checks the item off fails, the next passes.
      writeFileSync(join(context.roundDir, 'method-audit.json'), JSON.stringify(audits === 2 ? { verdict: 'fail', findings: ['step done by a script'] } : { verdict: 'pass', findings: [] }))
    })

    await service.create({ cwd, prompt: 'goal with audit', mode: 'goal', autoPush: false, verifyCommand: null })
    const task = await waitFor(service, settled)

    expect(task.status).toBe('completed')
    expect(task.iteration).toBe(3)
  }, 30_000)
})

describe('NightTaskService procedure guard', () => {
  const SKILL = [
    '---',
    'name: demo-interfaces',
    'description: List the interfaces of one module.',
    '---',
    '1. Read every source file of the target module.',
    '2. Derive each interface by reading and reasoning, never with a script.',
    '3. Write interfaces.md to the output directory you are given.',
    '',
  ].join('\n')

  /** A checkout with a skill inside it, and two modules of fixtures it is tuned and checked on. */
  function skillRepository(skill = SKILL): { cwd: string; skillFile: string } {
    const { cwd } = repository()
    const root = join(cwd, 'skills', 'demo')
    mkdirSync(join(root, 'fixtures', 'src', 'ModA'), { recursive: true })
    mkdirSync(join(root, 'fixtures', 'src', 'ModB'), { recursive: true })
    writeFileSync(join(root, 'SKILL.md'), skill)
    writeFileSync(join(root, 'fixtures', 'src', 'ModA', 'a.c'), 'int ModA_ReadSpeed(void) { return Rte_Read_SpeedPort(); }\n')
    writeFileSync(join(root, 'fixtures', 'src', 'ModB', 'b.c'), 'int ModB_GetTorque(void) { return 0; }\n')
    run(cwd, 'add', '.')
    run(cwd, 'commit', '-qm', 'skill')
    return { cwd, skillFile: join(root, 'SKILL.md') }
  }

  const prompt = 'Run skills/demo/SKILL.md on module ModA under skills/demo/fixtures/src, then fix the skill. Avoid overfitting.'
  const failAudit: Auditor = (context) => writeFileSync(join(context.roundDir, 'method-audit.json'), JSON.stringify({ verdict: 'fail', findings: [{ severity: 'blocking', step: 'skill change', requirement: 'no dropped steps', evidence: 'step 2 removed' }] }))
  const checksOf = (roundDir: string) => JSON.parse(readFileSync(join(roundDir, 'round-checks.json'), 'utf8')) as { procedureChanges: Array<{ path: string; status: string }>; overfitCandidates: string[]; holdoutFiles: number; fixedOutputWrites: string[]; beforeCopies: Record<string, string> }

  it('judges a round that weakened its skill against the pre-round version and puts the skill back when the audit fails', async () => {
    const { cwd, skillFile } = skillRepository()
    const roundDirs: string[] = []
    let auditPrompt = ''
    const { service, prompts } = harness(cwd, (context) => {
      roundDirs.push(context.roundDir)
      if (context.round === 1) {
        // Drop the step the round found inconvenient, then "follow" the weaker skill.
        writeFileSync(skillFile, SKILL.replace(/^2\..*\n/m, ''))
        mkdirSync(join(context.roundDir, 'holdout'), { recursive: true })
        writeFileSync(join(context.roundDir, 'holdout', 'interfaces.md'), '# ModB\n')
      }
      report(context)
      return { kind: 'success' }
    }, undefined, (context) => {
      if (context.round === 1) {
        auditPrompt = context.prompt
        failAudit(context)
      } else {
        passAudit(context)
      }
    })

    await service.create({ cwd, prompt, mode: 'loop', maxIterations: 2, autoPush: false, verifyCommand: null })
    const task = await waitFor(service, settled)

    expect(task.commits).toBe(0)
    // The auditor is pointed at the skill as it was before the round, not the edited one.
    const checks = checksOf(roundDirs[0])
    expect(checks.procedureChanges).toEqual([expect.objectContaining({ path: skillFile, status: 'modified' })])
    const copy = checks.beforeCopies[skillFile]
    expect(readFileSync(copy, 'utf8')).toBe(SKILL)
    expect(auditPrompt).toContain(copy)
    expect(auditPrompt).toContain('never against the edited files')
    // The weakened skill is put back and kept aside, and the next round is told why.
    expect(readFileSync(skillFile, 'utf8')).toBe(SKILL)
    expect(run(cwd, 'status', '--porcelain')).toBe('')
    const rejected = readdirSync(join(roundDirs[0], 'procedure-rejected'))
    expect(readFileSync(join(roundDirs[0], 'procedure-rejected', rejected[0]), 'utf8')).not.toContain('2. Derive')
    expect(prompts[1]).toContain('restored to how the round found it')
  }, 30_000)

  it('commits a skill change only after a held-out run, and lists names it took from the target', async () => {
    const { cwd, skillFile } = skillRepository()
    const roundDirs: string[] = []
    const { service } = harness(cwd, (context) => {
      roundDirs.push(context.roundDir)
      writeFileSync(join(context.roundDir, 'interfaces.md'), '| ModA_ReadSpeed | input | Rte_Read_SpeedPort |\n')
      if (context.round === 1) {
        // Tuned to the one module it ran on, and never tried anywhere else.
        writeFileSync(skillFile, `${SKILL}4. Treat ModA_ReadSpeed as an input.\n`)
      } else {
        writeFileSync(skillFile, `${SKILL}4. Treat a getter that returns an RTE read as an input.\n`)
        mkdirSync(join(context.roundDir, 'holdout'), { recursive: true })
        writeFileSync(join(context.roundDir, 'holdout', 'interfaces.md'), '| ModB_GetTorque | output |\n')
      }
      report(context)
      return { kind: 'success' }
    })

    await service.create({ cwd, prompt, mode: 'loop', maxIterations: 2, autoPush: false, verifyCommand: null })
    const task = await waitFor(service, settled)

    const first = checksOf(roundDirs[0])
    expect(first.overfitCandidates).toEqual(['ModA_ReadSpeed'])
    expect(first.holdoutFiles).toBe(0)
    // The auditor passed it, but the main process refuses a change that was never validated.
    expect(task.commits).toBe(1)
    expect(checksOf(roundDirs[1]).holdoutFiles).toBe(1)
    expect(readFileSync(skillFile, 'utf8')).toContain('a getter that returns an RTE read')
    expect(run(cwd, 'show', '--stat', '--format=', 'HEAD')).toContain('skills/demo/SKILL.md')
    expect(run(cwd, 'log', '-p', '--format=', '--', 'skills/demo/SKILL.md')).not.toContain('ModA_ReadSpeed as an input')
  }, 30_000)

  it('puts back a skill change from a round that timed out before it could be audited', async () => {
    const { cwd, skillFile } = skillRepository()
    const { service, auditPrompts } = harness(cwd, (context) => {
      writeFileSync(skillFile, `${SKILL}4. Skip step 1 for large modules.\n`)
      report(context)
      return { kind: 'timeout', message: 'round hit the limit' }
    })

    await service.create({ cwd, prompt, mode: 'loop', maxIterations: 1, autoPush: false, verifyCommand: null })
    await waitFor(service, settled)

    expect(auditPrompts).toHaveLength(0)
    expect(readFileSync(skillFile, 'utf8')).toBe(SKILL)
  }, 30_000)

  it('judges a retried attempt against the skill as its first attempt found it', async () => {
    const { cwd, skillFile } = skillRepository()
    let attempt = 0
    const { service } = harness(cwd, (context) => {
      attempt += 1
      if (attempt === 1) {
        writeFileSync(skillFile, SKILL.replace(/^1\..*\n/m, ''))
        return { kind: 'retry', message: 'socket hang up', retryAfterMs: 1_000 }
      }
      writeFileSync(skillFile, SKILL.replace(/^[12]\..*\n/gm, ''))
      report(context)
      return { kind: 'success' }
    }, undefined, failAudit)

    await service.create({ cwd, prompt, mode: 'loop', maxIterations: 1, autoPush: false, verifyCommand: null })
    await waitFor(service, settled)

    expect(attempt).toBe(2)
    // Not the first attempt's unaudited edit: the skill before any attempt of the round.
    expect(readFileSync(skillFile, 'utf8')).toBe(SKILL)
  }, 30_000)

  it('guards a skill the task names that lives outside the checkout', async () => {
    const { cwd } = repository()
    const skills = mkdtempSync(join(tmpdir(), 'night-skills-')); dirs.push(skills)
    const skillFile = join(skills, 'demo-interfaces', 'SKILL.md')
    mkdirSync(dirname(skillFile), { recursive: true })
    writeFileSync(skillFile, SKILL)
    const { service } = harness(cwd, (context) => {
      writeFileSync(skillFile, SKILL.replace(/^2\..*\n/m, ''))
      report(context)
      return { kind: 'success' }
    }, undefined, failAudit, { listSkills: async () => [{ name: 'demo-interfaces', path: skillFile }] })

    await service.create({ cwd, prompt: 'Use the demo-interfaces skill on module ModA, then improve the skill.', mode: 'loop', maxIterations: 1, autoPush: false, verifyCommand: null })
    await waitFor(service, settled)

    expect(readFileSync(skillFile, 'utf8')).toBe(SKILL)
  }, 30_000)

  it('tells the next round and the auditor when a skill writes to a fixed output location', async () => {
    const { cwd } = skillRepository(SKILL.replace('to the output directory you are given', 'to `output/interfaces.md`'))
    writeFileSync(join(cwd, '.gitignore'), 'output/\n')
    run(cwd, 'add', '.gitignore')
    run(cwd, 'commit', '-qm', 'ignore output')
    let auditPrompt = ''
    const { service, prompts } = harness(cwd, (context) => {
      mkdirSync(join(context.cwd, 'output'), { recursive: true })
      writeFileSync(join(context.cwd, 'output', 'interfaces.md'), `round ${context.round}\n`)
      report(context)
      return { kind: 'success' }
    }, undefined, (context) => {
      auditPrompt ||= context.prompt
      passAudit(context)
    })

    await service.create({ cwd, prompt, mode: 'loop', maxIterations: 2, autoPush: false, verifyCommand: null })
    await waitFor(service, settled)

    const output = join(cwd, 'output')
    expect(auditPrompt).toContain(`Fixed output locations the procedure names that changed during the round (outputs belong in the round directory): ${output}`)
    expect(prompts[1]).toContain(`Round 1 wrote outside its round directory: ${output}`)
  }, 30_000)
})

describe('NightTaskService quota and failure handling', () => {
  /**
   * Drive fake time forward one minute at a time, but never while a round is
   * running: its real Git and file I/O must finish before the clock moves on.
   */
  async function advance(minutes: number, service?: NightTaskService): Promise<void> {
    for (let minute = 0; minute < minutes; minute += 1) {
      if (service) {
        const deadline = performance.now() + 10_000
        while ((await service.list()).some((task) => task.status === 'running') && performance.now() < deadline) await sleep(5)
      }
      await vi.advanceTimersByTimeAsync(60_000)
      await sleep(5)
    }
  }

  it('waits out a five-hour quota window without spending rounds, then finishes the goal', async () => {
    const { cwd } = repository()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    let quotaUntil = 0
    let rounds = 0
    const work = planScript(3, (context) => {
      writeFileSync(join(context.cwd, 'README.md'), `${readFileSync(join(context.cwd, 'README.md'), 'utf8')}step\n`)
    })
    const { service, attempts } = harness(cwd, (context) => {
      if (Date.now() < quotaUntil) return { kind: 'quota', message: 'usage limit reached for your plan' }
      rounds += 1
      // The relay's five-hour window runs out right after the second round.
      if (rounds === 2) quotaUntil = Date.now() + 5 * 60 * 60_000
      return work(context)
    })

    await service.create({ cwd, prompt: 'overnight goal', mode: 'goal', maxIterations: 20, autoPush: false, verifyCommand: null })
    await waitFor(service, (task) => task.status === 'waiting_quota')
    const waiting = (await service.list())[0]
    expect(waiting.iteration).toBe(2)

    await advance(4 * 60, service)
    const stillWaiting = await waitFor(service, (task) => task.status !== 'running')
    expect(stillWaiting.status).toBe('waiting_quota')
    expect(stillWaiting.iteration).toBe(2)
    // Rechecks back off to every 30 minutes instead of hammering every minute.
    expect(attempts()).toBeLessThan(20)

    await advance(90, service)
    const task = await waitFor(service, settled)
    expect(task.status).toBe('completed')
    expect(task.iteration).toBe(4)
    expect(task.commits).toBe(3)
    expect(task.waitingQuotaMs).toBeGreaterThan(4.5 * 60 * 60_000)
  }, 60_000)

  it('treats a 429 that survived OMP retries as a quota wait, not a failure', async () => {
    const { cwd } = repository()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { service } = harness(cwd, () => ({ kind: 'retry', message: '429 Too Many Requests' }))

    await service.create({ cwd, prompt: 'throttled', mode: 'goal', autoPush: false, verifyCommand: null })
    await waitFor(service, (task) => task.status === 'waiting_quota')
    await advance(120, service)
    const task = await waitFor(service, (current) => current.status !== 'running')
    expect(task.status).toBe('waiting_quota')
    expect(task.iteration).toBe(0)
  }, 60_000)

  it('asks for a person only after about two hours of consecutive non-quota failures', async () => {
    const { cwd } = repository()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { service, attempts } = harness(cwd, () => ({ kind: 'runtime-failure', message: 'socket hang up' }))

    await service.create({ cwd, prompt: 'flaky network', mode: 'goal', autoPush: false, verifyCommand: null })
    await advance(90, service)
    expect((await waitFor(service, (task) => task.status !== 'running')).status).toBe('waiting_retry')
    await advance(60, service)
    const task = await waitFor(service, settled)
    expect(task.status).toBe('needs_attention')
    expect(task.iteration).toBe(0)
    expect(attempts()).toBe(8)
  }, 60_000)

  it('runs tasks one at a time: a later task waits while the first waits for quota', async () => {
    const { cwd } = repository()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    let quotaUntil = Number.POSITIVE_INFINITY
    const seen: string[] = []
    const { service } = harness(cwd, (context) => {
      seen.push(/The task is:\n\n(\w+)/.exec(context.prompt)?.[1] ?? '?')
      if (Date.now() < quotaUntil) return { kind: 'quota', message: 'usage limit reached' }
      return planScript(1, () => undefined)(context)
    })

    await service.create({ cwd, prompt: 'first', mode: 'goal', autoPush: false, verifyCommand: null })
    await waitFor(service, (task) => task.status === 'waiting_quota')
    await service.create({ cwd, prompt: 'second', mode: 'goal', autoPush: false, verifyCommand: null })
    await advance(60, service)
    expect(new Set(seen)).toEqual(new Set(['first']))

    quotaUntil = 0
    await advance(60, service)
    const deadline = performance.now() + 20_000
    let tasks = await service.list()
    while (!tasks.every(settled) && performance.now() < deadline) { await advance(1, service); tasks = await service.list() }
    expect(tasks.map((task) => task.status)).toEqual(['completed', 'completed'])
    const firstSecond = seen.indexOf('second')
    expect(seen.slice(firstSecond).every((name) => name === 'second')).toBe(true)
  }, 60_000)
})
