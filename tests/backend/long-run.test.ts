import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LongRunSessionSnapshot, RuntimeInfo } from '../../src/types/api'
import { addUsage, cacheHitRate, emptyUsage, projectCostUsd, readSessionUsage } from '../../electron/main/long-run/budget'
import { LongRunService } from '../../electron/main/long-run/service'
import { detectVerifyCommand } from '../../electron/main/long-run/detect-verify'
import { readPlanProgress } from '../../electron/main/long-run/plan-file'
import { parseVerifyCommand, runVerifyCommand } from '../../electron/main/long-run/verify'
import { waitUntil } from '../helpers/wait'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const tempDir = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir }

describe('parseVerifyCommand', () => {
  it('splits a plain command into argv', () => {
    expect(parseVerifyCommand('npm test')).toEqual(['npm', 'test'])
    expect(parseVerifyCommand('  npm   run   build  ')).toEqual(['npm', 'run', 'build'])
  })

  it('respects quoting and escaped spaces', () => {
    expect(parseVerifyCommand('npm run "build:prod"')).toEqual(['npm', 'run', 'build:prod'])
    expect(parseVerifyCommand("echo 'hello world'")).toEqual(['echo', 'hello world'])
    expect(parseVerifyCommand('foo\\ bar baz')).toEqual(['foo bar', 'baz'])
  })

  it('rejects shell chaining and substitution outright rather than interpreting it', () => {
    for (const command of ['npm test && npm run lint', 'npm test; rm -rf /', 'npm test | cat', 'echo `whoami`', 'echo $(whoami)', 'npm test > out.txt']) {
      expect(() => parseVerifyCommand(command)).toThrow(/shell operators/)
    }
  })

  it('rejects empty, oversized, and unterminated-quote input', () => {
    expect(() => parseVerifyCommand('   ')).toThrow(/empty/)
    expect(() => parseVerifyCommand('a'.repeat(2_001))).toThrow(/exceed/)
    expect(() => parseVerifyCommand('npm "unterminated')).toThrow(/quote/)
  })
})

describe('runVerifyCommand', () => {
  it('reports pass/fail from the real exit code, never through a shell', async () => {
    const dir = tempDir('prime-work-verify-')
    const pass = verifyScript(dir, 'pass.cjs', 'process.exit(0)')
    const fail = verifyScript(dir, 'fail.cjs', 'console.error("boom"); process.exit(1)')
    expect((await runVerifyCommand(dir, parseVerifyCommand(pass), 5_000)).ok).toBe(true)
    const failed = await runVerifyCommand(dir, parseVerifyCommand(fail), 5_000)
    expect(failed.ok).toBe(false)
    expect(failed.output).toContain('boom')
  })
})

describe('detectVerifyCommand', () => {
  it('prefers a test script and runs it through the project\'s own package manager', async () => {
    const dir = tempDir('prime-work-detect-npm-')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { lint: 'biome check', test: 'vitest run' } }))
    expect(await detectVerifyCommand(dir)).toEqual({ command: 'npm run test', source: 'package.json' })
    writeFileSync(join(dir, 'pnpm-lock.yaml'), '')
    expect((await detectVerifyCommand(dir))?.command).toBe('pnpm run test')
  })

  it('walks down the script priority list when there is no test script', async () => {
    const dir = tempDir('prime-work-detect-fallback-')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { lint: 'biome check', build: 'tsc' } }))
    expect((await detectVerifyCommand(dir))?.command).toBe('npm run build')
  })

  it('recognises project shapes outside npm', async () => {
    const cargo = tempDir('prime-work-detect-cargo-')
    writeFileSync(join(cargo, 'Cargo.toml'), '[package]\nname = "x"\n')
    expect(await detectVerifyCommand(cargo)).toEqual({ command: 'cargo test', source: 'cargo' })

    const go = tempDir('prime-work-detect-go-')
    writeFileSync(join(go, 'go.mod'), 'module example.com/x\n')
    expect(await detectVerifyCommand(go)).toEqual({ command: 'go test ./...', source: 'go' })

    const make = tempDir('prime-work-detect-make-')
    writeFileSync(join(make, 'Makefile'), 'build:\n\tcc main.c\n\ntest:\n\t./run-tests\n')
    expect(await detectVerifyCommand(make)).toEqual({ command: 'make test', source: 'make' })
  })

  it('returns null rather than guessing at an unrecognised project', async () => {
    expect(await detectVerifyCommand(tempDir('prime-work-detect-empty-'))).toBeNull()
    const brokenManifest = tempDir('prime-work-detect-broken-')
    writeFileSync(join(brokenManifest, 'package.json'), '{ not json')
    expect(await detectVerifyCommand(brokenManifest)).toBeNull()
  })

  // The script *body* is arbitrary shell the project owns; only its *name* ever
  // reaches the command, so a hostile package.json cannot smuggle operators
  // past the argv parser that guards every verify run.
  it('proposes only commands the argv parser accepts, never the script body', async () => {
    const dir = tempDir('prime-work-detect-parse-')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest && rm -rf / # $(whoami)' } }))
    const detected = await detectVerifyCommand(dir)
    expect(detected?.command).toBe('npm run test')
    expect(parseVerifyCommand(detected!.command)).toEqual(['npm', 'run', 'test'])
  })
})

describe('readPlanProgress', () => {
  it('treats a missing plan.md as not started, not done', async () => {
    const dir = tempDir('prime-work-plan-missing-')
    expect(await readPlanProgress(dir)).toEqual({ total: 0, checked: 0, exists: false })
  })

  it('counts checked and unchecked items', async () => {
    const dir = tempDir('prime-work-plan-')
    mkdirSync(join(dir, '.ancoder'))
    writeFileSync(join(dir, '.ancoder', 'plan.md'), '- [x] one\n- [ ] two\n* [X] three\n- not a checkbox\n')
    expect(await readPlanProgress(dir)).toEqual({ total: 3, checked: 2, exists: true })
  })
})

function verifyScript(dir: string, name: string, body: string): string {
  writeFileSync(join(dir, name), body)
  return `"${process.execPath}" "${name}"`
}

function fakeRuntime(cwd: string, overrides: Partial<RuntimeInfo> = {}): RuntimeInfo {
  return { runtimeId: 'rt-1', harness: 'omp', cwd, isStreaming: false, sessionFile: join(cwd, 'session.jsonl'), ...overrides }
}

interface FakeManager {
  startUnattended(raw: unknown, approvalModeOverride?: 'write' | 'yolo', extras?: unknown): Promise<RuntimeInfo>
  runPromptToCompletion(runtimeId: unknown, message: unknown, timeoutMs?: number): Promise<RuntimeInfo>
  stop(runtimeId: unknown): Promise<boolean>
  has(runtimeId: string): boolean
}

function fakeGit(overrides: Partial<{
  status: () => Promise<{ isRepo: boolean; files: unknown[] }>
  branch: () => Promise<string>
  headCommit: () => Promise<string | undefined>
  commitsSince: () => Promise<number>
  changedFilesSince: () => Promise<string[]>
  removeWorktree: (cwd: unknown, path: unknown) => Promise<{ path: string; branch: string }>
}> = {}) {
  return {
    status: async () => ({ isRepo: true, files: [] }),
    branch: async () => 'longrun/test',
    headCommit: async () => 'a'.repeat(40),
    commitsSince: async () => 1,
    changedFilesSince: async () => ['src/index.ts'],
    removeWorktree: async (cwd: unknown) => ({ path: String(cwd), branch: 'longrun/test' }),
    ...overrides,
  }
}

const verificationWaitMs = process.platform === 'win32' ? 25_000 : 10_000
async function waitForFinished(service: LongRunService): Promise<LongRunSessionSnapshot> {
  let latest: LongRunSessionSnapshot | undefined
  const unsubscribe = service.onDidChange((snapshot) => { latest = snapshot })
  try {
    const deadline = Date.now() + verificationWaitMs
    latest = await service.get() ?? latest
    while (latest?.stopReason === undefined) {
      if (Date.now() >= deadline) throw new Error('Timed out waiting for condition')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return latest
  } finally {
    unsubscribe()
  }
}

// Polls the durable by-session-file lookup rather than the onDidChange push
// feed: get() returns undefined once the run finishes (by design — it means
// "what's currently running"), so this is the only race-free way to observe
// a terminal snapshot from outside the service.
async function waitForStop(service: LongRunService, sessionFile: string): Promise<LongRunSessionSnapshot> {
  await waitUntil(() => service.getForSession(sessionFile)?.stopReason !== undefined, verificationWaitMs)
  return service.getForSession(sessionFile)!
}

describe('LongRunService stop conditions', () => {
  it('stops as completed once the plan is fully checked and verification passes', async () => {
    const cwd = tempDir('prime-work-longrun-complete-')
    mkdirSync(join(cwd, '.ancoder'))
    writeFileSync(join(cwd, '.ancoder', 'plan.md'), '- [x] only item\n')
    const pass = verifyScript(cwd, 'pass.cjs', 'process.exit(0)')
    const manager: FakeManager = {
      startUnattended: async () => fakeRuntime(cwd),
      runPromptToCompletion: async () => fakeRuntime(cwd),
      stop: async () => true,
      has: () => true,
    }
    const git = {
      status: async () => ({ isRepo: true, files: [] }),
      branch: async () => 'longrun/test',
      headCommit: async () => 'a'.repeat(40),
      commitsSince: async () => 1,
      changedFilesSince: async () => ['src/index.ts'],
    }
    const service = new LongRunService(manager as never, git as never)
    await service.start({ cwd, prompt: 'do the thing', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 10 })
    const finished = await waitForStop(service, join(cwd, 'session.jsonl'))
    expect(finished.stopReason).toBe('completed')
    expect(finished.lastVerifyPassed).toBe(true)

    const persisted = JSON.parse(await readFile(join(cwd, '.ancoder', 'status.json'), 'utf8'))
    expect(persisted.stopReason).toBe('completed')
  })

  it('stops on the iteration budget when maxIterations is reached', async () => {
    const cwd = tempDir('prime-work-longrun-budget-')
    const pass = verifyScript(cwd, 'pass.cjs', 'process.exit(0)')
    const manager: FakeManager = {
      startUnattended: async () => fakeRuntime(cwd),
      runPromptToCompletion: async () => fakeRuntime(cwd),
      stop: async () => true,
      has: () => true,
    }
    const git = {
      status: async () => ({ isRepo: true, files: [] }),
      branch: async () => 'longrun/test',
      headCommit: async () => 'a'.repeat(40),
      commitsSince: async () => 1,
      changedFilesSince: async () => ['src/index.ts'],
    }
    const service = new LongRunService(manager as never, git as never)
    await service.start({ cwd, prompt: 'do the thing', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 1 })
    const finished = await waitForStop(service, join(cwd, 'session.jsonl'))
    expect(finished.stopReason).toBe('budget')
    expect(finished.iteration).toBe(1)
  })

  it('stops after repeated iterations with no commits and no working-tree changes', async () => {
    const cwd = tempDir('prime-work-longrun-noprogress-')
    const pass = verifyScript(cwd, 'pass.cjs', 'process.exit(0)')
    const manager: FakeManager = {
      startUnattended: async () => fakeRuntime(cwd),
      runPromptToCompletion: async () => fakeRuntime(cwd),
      stop: async () => true,
      has: () => true,
    }
    const git = {
      status: async () => ({ isRepo: true, files: [] }),
      branch: async () => 'longrun/test',
      headCommit: async () => 'a'.repeat(40),
      commitsSince: async () => 0,
      changedFilesSince: async () => [],
    }
    const service = new LongRunService(manager as never, git as never)
    await service.start({ cwd, prompt: 'do the thing', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 20 })
    const finished = await waitForStop(service, join(cwd, 'session.jsonl'))
    expect(finished.stopReason).toBe('no-progress')
    expect(finished.iteration).toBe(3)
  })

  it('stops after the same verification failure repeats', async () => {
    const cwd = tempDir('prime-work-longrun-sameerror-')
    const fail = verifyScript(cwd, 'fail.cjs', 'console.error("type error on line 12"); process.exit(1)')
    let commits = 0
    const manager: FakeManager = {
      startUnattended: async () => fakeRuntime(cwd),
      runPromptToCompletion: async () => fakeRuntime(cwd),
      stop: async () => true,
      has: () => true,
    }
    const git = {
      status: async () => ({ isRepo: true, files: [{ path: 'src/index.ts', status: 'M', staged: false, additions: 1, deletions: 0 }] }),
      branch: async () => 'longrun/test',
      headCommit: async () => 'a'.repeat(40),
      commitsSince: async () => { commits += 1; return commits }, // dirty-but-uncommitted keeps "progress" true so this isolates same-error
      changedFilesSince: async () => ['src/index.ts'],
    }
    const service = new LongRunService(manager as never, git as never)
    await service.start({ cwd, prompt: 'do the thing', verifyCommand: fail, budgetMs: 5 * 60_000, maxIterations: 20 })
    const finished = await waitForStop(service, join(cwd, 'session.jsonl'))
    expect(finished.stopReason).toBe('same-error')
    expect(finished.iteration).toBe(5)
  })

  it('stops after several iterations that only touch test files', async () => {
    const cwd = tempDir('prime-work-longrun-testonly-')
    const pass = verifyScript(cwd, 'pass.cjs', 'process.exit(0)')
    let commits = 0
    const manager: FakeManager = {
      startUnattended: async () => fakeRuntime(cwd),
      runPromptToCompletion: async () => fakeRuntime(cwd),
      stop: async () => true,
      has: () => true,
    }
    const git = {
      status: async () => ({ isRepo: true, files: [] }),
      branch: async () => 'longrun/test',
      headCommit: async () => 'a'.repeat(40),
      commitsSince: async () => { commits += 1; return commits },
      changedFilesSince: async () => ['tests/unit/index.test.ts'],
    }
    const service = new LongRunService(manager as never, git as never)
    await service.start({ cwd, prompt: 'do the thing', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 20 })
    const finished = await waitForStop(service, join(cwd, 'session.jsonl'))
    expect(finished.stopReason).toBe('test-only-loop')
    expect(finished.iteration).toBe(3)
  })

  it('stops as a runtime failure after repeated prompt failures', async () => {
    const cwd = tempDir('prime-work-longrun-runtimefail-')
    const pass = verifyScript(cwd, 'pass.cjs', 'process.exit(0)')
    const manager: FakeManager = {
      startUnattended: async () => fakeRuntime(cwd),
      runPromptToCompletion: async () => { throw new Error('RPC command prompt timed out') },
      stop: async () => true,
      has: () => true,
    }
    const git = {
      status: async () => ({ isRepo: true, files: [] }),
      branch: async () => 'longrun/test',
      headCommit: async () => 'a'.repeat(40),
      commitsSince: async () => 0,
      changedFilesSince: async () => [],
    }
    const service = new LongRunService(manager as never, git as never)
    await service.start({ cwd, prompt: 'do the thing', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 20 })
    const finished = await waitForStop(service, join(cwd, 'session.jsonl'))
    expect(finished.stopReason).toBe('runtime-failure')
  })

  it('stops as user-stopped when stop() is called while a prompt is in flight', async () => {
    const cwd = tempDir('prime-work-longrun-userstop-')
    const pass = verifyScript(cwd, 'pass.cjs', 'process.exit(0)')
    let calls = 0
    let service!: LongRunService
    const manager: FakeManager = {
      startUnattended: async () => fakeRuntime(cwd),
      runPromptToCompletion: async () => {
        calls += 1
        if (calls === 1) { await service.stop(); throw new Error('runtime stopped mid-prompt') }
        return fakeRuntime(cwd)
      },
      stop: async () => true,
      has: () => true,
    }
    const git = {
      status: async () => ({ isRepo: true, files: [] }),
      branch: async () => 'longrun/test',
      headCommit: async () => 'a'.repeat(40),
      commitsSince: async () => 0,
      changedFilesSince: async () => [],
    }
    service = new LongRunService(manager as never, git as never)
    await service.start({ cwd, prompt: 'do the thing', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 20 })
    const finished = await waitForStop(service, join(cwd, 'session.jsonl'))
    expect(finished.stopReason).toBe('user-stopped')
    expect(calls).toBe(1)
  })

  it('refuses a second task while one is already running', async () => {
    const cwd = tempDir('prime-work-longrun-single-')
    const pass = verifyScript(cwd, 'pass.cjs', 'process.exit(0)')
    const manager: FakeManager = {
      startUnattended: async () => fakeRuntime(cwd),
      runPromptToCompletion: () => new Promise(() => undefined), // never resolves: keeps the first task "active"
      stop: async () => true,
      has: () => true,
    }
    const git = {
      status: async () => ({ isRepo: true, files: [] }),
      branch: async () => 'longrun/test',
      headCommit: async () => 'a'.repeat(40),
      commitsSince: async () => 0,
      changedFilesSince: async () => [],
    }
    const service = new LongRunService(manager as never, git as never)
    await service.start({ cwd, prompt: 'first', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 20 })
    await expect(service.start({ cwd, prompt: 'second', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 20 })).rejects.toThrow(/already running/)
  })

  it('refuses to start in a worktree with no commits yet', async () => {
    const cwd = tempDir('prime-work-longrun-nocommits-')
    const pass = verifyScript(cwd, 'pass.cjs', 'process.exit(0)')
    const manager: FakeManager = {
      startUnattended: async () => fakeRuntime(cwd),
      runPromptToCompletion: async () => fakeRuntime(cwd),
      stop: async () => true,
      has: () => true,
    }
    const git = {
      status: async () => ({ isRepo: true, files: [] }),
      branch: async () => 'longrun/test',
      headCommit: async () => undefined,
      commitsSince: async () => 0,
      changedFilesSince: async () => [],
    }
    const service = new LongRunService(manager as never, git as never)
    await expect(service.start({ cwd, prompt: 'first', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 20 })).rejects.toThrow(/no commits yet/)
  })

  it('reports the running session by its OMP session file path until it stops', async () => {
    const cwd = tempDir('prime-work-longrun-lookup-')
    const pass = verifyScript(cwd, 'pass.cjs', 'process.exit(0)')
    const sessionFile = join(cwd, 'omp-session.jsonl')
    let releasePrompt: (() => void) | undefined
    const manager: FakeManager = {
      startUnattended: async () => fakeRuntime(cwd, { sessionFile }),
      runPromptToCompletion: () => new Promise((resolve) => {
        releasePrompt = () => resolve(fakeRuntime(cwd, { sessionFile }))
      }),
      stop: async () => true,
      has: () => true,
    }
    const git = fakeGit({ commitsSince: async () => 0, changedFilesSince: async () => [] })
    const service = new LongRunService(manager as never, git as never)
    expect(service.getForSession(sessionFile)).toBeUndefined()
    await service.start({ cwd, prompt: 'do the thing', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 1 })
    await waitUntil(() => service.getForSession(sessionFile) !== undefined)
    expect(service.getForSession(sessionFile)?.stopReason).toBeUndefined()
    releasePrompt?.()
    await waitForStop(service, sessionFile)
    expect(service.getForSession(sessionFile)?.stopReason).toBe('budget')
  })
})

describe('LongRunService without a caller-supplied verify command', () => {
  const fakes = (cwd: string) => ({
    manager: {
      startUnattended: async () => fakeRuntime(cwd),
      runPromptToCompletion: async () => fakeRuntime(cwd),
      stop: async () => true,
      has: () => true,
    } satisfies FakeManager,
    git: {
      status: async () => ({ isRepo: true, files: [] }),
      branch: async () => 'longrun/test',
      headCommit: async () => 'a'.repeat(40),
      commitsSince: async () => 1,
      changedFilesSince: async () => ['src/index.ts'],
    },
  })

  it('exposes the same inference the start path uses, for the panel to preview', async () => {
    const cwd = tempDir('prime-work-longrun-preview-')
    const { manager, git } = fakes(cwd)
    const service = new LongRunService(manager as never, git as never)
    expect(await service.detectVerify(cwd)).toBeUndefined()
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }))
    expect(await service.detectVerify(cwd)).toBe('npm run test')
  })

  // The checklist is the only completion signal left, so it has to be enough on
  // its own — otherwise an unrecognised project could never finish, only time out.
  it('completes on a fully checked plan alone when nothing could be detected', async () => {
    const cwd = tempDir('prime-work-longrun-noverify-')
    mkdirSync(join(cwd, '.ancoder'))
    writeFileSync(join(cwd, '.ancoder', 'plan.md'), '- [x] only item\n')
    const { manager, git } = fakes(cwd)
    const service = new LongRunService(manager as never, git as never)
    const started = await service.start({ cwd, prompt: 'do the thing', budgetMs: 5 * 60_000, maxIterations: 10 })
    expect(started.verifyCommand).toBeUndefined()

    const finished = await waitForStop(service, join(cwd, 'session.jsonl'))
    expect(finished.stopReason).toBe('completed')
    expect(finished.iteration).toBe(1)
    expect(finished.lastVerifyPassed).toBeUndefined()
  })

  // Without this the app's own bad guess would fail identically every round and
  // land on 'same-error' five iterations later — a stall the user never caused
  // and, with the field gone, cannot correct.
  it('drops verification that cannot execute instead of spinning to same-error', async () => {
    const cwd = tempDir('prime-work-longrun-unrunnable-')
    mkdirSync(join(cwd, '.ancoder'))
    writeFileSync(join(cwd, '.ancoder', 'plan.md'), '- [x] only item\n')
    const { manager, git } = fakes(cwd)
    const service = new LongRunService(manager as never, git as never)
    await service.start({ cwd, prompt: 'do the thing', verifyCommand: join(cwd, 'not-installed.sh'), budgetMs: 5 * 60_000, maxIterations: 10 })

    const finished = await waitForStop(service, join(cwd, 'session.jsonl'))
    expect(finished.stopReason).toBe('completed')
    expect(finished.iteration).toBe(1)
    expect(finished.verifyCommand).toBeUndefined()
    expect(finished.lastVerifyPassed).toBeUndefined()
  })
})

describe('readSessionUsage', () => {
  it('sums assistant usage from both flat and nested OMP JSONL shapes', async () => {
    const dir = tempDir('prime-work-budget-jsonl-')
    const sessionFile = join(dir, 'session.jsonl')
    writeFileSync(sessionFile, [
      '{"type":"message","role":"user","usage":{"input":9,"output":0,"cost":{"total":1}}}',
      '{"type":"message","role":"assistant","usage":{"input":100,"output":40,"cacheRead":20,"cacheWrite":5,"cost":{"total":1.25}}}',
      'not json',
      JSON.stringify({
        type: 'message',
        message: {
          role: 'assistant',
          usage: { input: 10, output: 5, cacheRead: 80, cacheWrite: 0, cost: { total: 0.5 } },
        },
      }),
      '',
    ].join('\n'))

    const usage = await readSessionUsage(sessionFile)
    expect(usage).toEqual({
      costUsd: 1.75,
      inputTokens: 110,
      outputTokens: 45,
      cacheReadTokens: 100,
      cacheWriteTokens: 5,
      unpricedRequests: 0,
    })
    expect(cacheHitRate(usage)).toBeCloseTo(100 / 210)
    expect(addUsage(usage, emptyUsage())).toEqual(usage)
    expect(projectCostUsd(usage, 1_000, 2_000)).toBeCloseTo(3.5)
  })

  it('counts requests without a cost object as unpriced and treats a missing file as zero', async () => {
    const dir = tempDir('prime-work-budget-unpriced-')
    const sessionFile = join(dir, 'session.jsonl')
    writeFileSync(sessionFile, `${JSON.stringify({
      type: 'message',
      role: 'assistant',
      usage: { input: 12, output: 3, cacheRead: 0, cacheWrite: 0 },
    })}\n`)
    expect(await readSessionUsage(sessionFile)).toEqual({
      costUsd: 0,
      inputTokens: 12,
      outputTokens: 3,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      unpricedRequests: 1,
    })
    expect(await readSessionUsage(join(dir, 'missing.jsonl'))).toEqual(emptyUsage())
    expect(cacheHitRate(emptyUsage())).toBeUndefined()
    expect(projectCostUsd(emptyUsage(), 1_000, 2_000)).toBeUndefined()
  })
})

describe('LongRunService fresh runtime loop', () => {
  it('starts and stops a new runtime each iteration, passing extras and the execution model from round 2', async () => {
    const cwd = tempDir('prime-work-longrun-fresh-')
    const playbook = join(cwd, 'playbook.md')
    writeFileSync(playbook, 'follow the playbook\n')
    const pass = verifyScript(cwd, 'pass.cjs', 'process.exit(0)')
    const starts: Array<{ raw: { cwd?: string; model?: string }; extras: { noTitle?: boolean; evictIdle?: boolean; appendSystemPromptPath?: string } | undefined }> = []
    const stops: string[] = []
    let n = 0
    const titles: string[] = []
    const manager: FakeManager = {
      startUnattended: async (raw, _mode, extras) => {
        n += 1
        starts.push({ raw: raw as { cwd?: string; model?: string }, extras: extras as typeof starts[number]['extras'] })
        return fakeRuntime(cwd, { runtimeId: `rt-${n}`, sessionFile: join(cwd, `session-${n}.jsonl`) })
      },
      runPromptToCompletion: async (runtimeId) => fakeRuntime(cwd, { runtimeId: String(runtimeId) }),
      stop: async (runtimeId) => { stops.push(String(runtimeId)); return true },
      has: () => true,
    }
    const service = new LongRunService(manager as never, fakeGit() as never, {
      playbookPath: playbook,
      renameSession: async (_path, title) => { titles.push(title); return true },
    })
    await service.start({
      cwd, prompt: 'ship the feature', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 2,
      model: 'planner-model', executionModel: 'cheap-model',
    })
    const finished = await waitForFinished(service)
    expect(finished.stopReason).toBe('budget')
    expect(finished.budgetKind).toBe('iterations')
    expect(finished.maxCostUsd).toBe(10)
    expect(starts).toHaveLength(2)
    expect(stops).toEqual(['rt-1', 'rt-2'])
    expect(starts[0].raw.model).toBe('planner-model')
    expect(starts[1].raw.model).toBe('cheap-model')
    expect(starts[0].extras).toMatchObject({ noTitle: true, evictIdle: false, appendSystemPromptPath: playbook })
    expect(titles).toEqual(['ship the feature · 第 1 轮', 'ship the feature · 第 2 轮'])
    expect(service.getForSession(join(cwd, 'session-1.jsonl'))?.runId).toBe(finished.runId)
    expect(service.getForSession(join(cwd, 'session-2.jsonl'))?.runId).toBe(finished.runId)
  })

  it('heals a single runtime crash and stops after two consecutive failures', async () => {
    const cwd = tempDir('prime-work-longrun-heal-')
    const pass = verifyScript(cwd, 'pass.cjs', 'process.exit(0)')
    let startCalls = 0
    const manager: FakeManager = {
      startUnattended: async () => {
        startCalls += 1
        if (startCalls === 1) throw new Error('spawn failed')
        return fakeRuntime(cwd, { runtimeId: `rt-${startCalls}`, sessionFile: join(cwd, `session-${startCalls}.jsonl`) })
      },
      runPromptToCompletion: async () => fakeRuntime(cwd),
      stop: async () => true,
      has: () => true,
    }
    const healed = new LongRunService(manager as never, fakeGit({
      commitsSince: async () => 0,
      changedFilesSince: async () => [],
    }) as never)
    await healed.start({ cwd, prompt: 'heal', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 20 })
    const recovered = await waitForFinished(healed)
    expect(recovered.stopReason).toBe('no-progress')
    expect(recovered.iteration).toBeGreaterThanOrEqual(3)
    expect(startCalls).toBeGreaterThan(1)

    const cwd2 = tempDir('prime-work-longrun-doublefail-')
    const pass2 = verifyScript(cwd2, 'pass.cjs', 'process.exit(0)')
    const failing: FakeManager = {
      startUnattended: async () => { throw new Error('spawn failed') },
      runPromptToCompletion: async () => fakeRuntime(cwd2),
      stop: async () => true,
      has: () => true,
    }
    const doomed = new LongRunService(failing as never, fakeGit() as never)
    await doomed.start({ cwd: cwd2, prompt: 'fail', verifyCommand: pass2, budgetMs: 5 * 60_000, maxIterations: 20 })
    const stopped = await waitForFinished(doomed)
    expect(stopped.stopReason).toBe('runtime-failure')
    expect(stopped.iteration).toBe(2)
  })

  it('stops on the spend cap after summing the iteration session file', async () => {
    const cwd = tempDir('prime-work-longrun-cost-')
    const pass = verifyScript(cwd, 'pass.cjs', 'process.exit(0)')
    const sessionFile = join(cwd, 'session.jsonl')
    const manager: FakeManager = {
      startUnattended: async () => {
        writeFileSync(sessionFile, `${JSON.stringify({
          type: 'message',
          role: 'assistant',
          usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 2.5 } },
        })}\n`)
        return fakeRuntime(cwd, { sessionFile })
      },
      runPromptToCompletion: async () => fakeRuntime(cwd, { sessionFile }),
      stop: async () => true,
      has: () => true,
    }
    const service = new LongRunService(manager as never, fakeGit() as never)
    await service.start({ cwd, prompt: 'spend', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 20, maxCostUsd: 1 })
    const finished = await waitForFinished(service)
    expect(finished.stopReason).toBe('cost-budget')
    expect(finished.costUsd).toBe(2.5)
    expect(finished.iteration).toBe(1)

    const persisted = JSON.parse(await readFile(join(cwd, '.ancoder', 'status.json'), 'utf8')) as { prompt: string; costUsd: number }
    expect(persisted.prompt).toBe('spend')
    expect(persisted.costUsd).toBe(2.5)
  })

  // The change feed is the app's "this is now true" signal, so a listener that
  // sees a terminal snapshot must find that same snapshot on disk. Publishing
  // before the write — or truncating status.json in place instead of replacing
  // it — let the read above race a half-written or stale file.
  it('publishes a terminal snapshot only once its durable status landed', async () => {
    const cwd = tempDir('prime-work-longrun-durable-order-')
    const pass = verifyScript(cwd, 'pass.cjs', 'process.exit(0)')
    const sessionFile = join(cwd, 'session.jsonl')
    const readStatus = (): { stopReason?: string; costUsd?: number } => JSON.parse(readFileSync(join(cwd, '.ancoder', 'status.json'), 'utf8'))
    const manager: FakeManager = {
      startUnattended: async () => {
        writeFileSync(sessionFile, `${JSON.stringify({
          type: 'message',
          role: 'assistant',
          usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 2.5 } },
        })}\n`)
        return fakeRuntime(cwd, { sessionFile })
      },
      runPromptToCompletion: async () => fakeRuntime(cwd, { sessionFile }),
      stop: async () => true,
      has: () => true,
    }
    const service = new LongRunService(manager as never, fakeGit() as never)
    const published: Array<{ stopReason?: string; onDisk: { stopReason?: string; costUsd?: number } }> = []
    service.onDidChange((snapshot) => {
      if (!snapshot.stopReason) return
      published.push({ stopReason: snapshot.stopReason, onDisk: readStatus() })
    })

    await service.start({ cwd, prompt: 'spend', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 20, maxCostUsd: 1 })
    // Poll the by-session lookup exactly the way the panel does, and read
    // status.json the moment it reports a terminal reason.
    const polled = (async () => {
      const deadline = Date.now() + 10_000
      for (;;) {
        const terminal = service.getForSession(sessionFile)?.stopReason
        if (terminal) return { stopReason: terminal, onDisk: readStatus() }
        if (Date.now() >= deadline) throw new Error('Timed out waiting for the run to stop')
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
    })()

    expect((await waitForFinished(service)).stopReason).toBe('cost-budget')
    const observed = await polled

    expect(published).toHaveLength(1)
    expect(published[0].onDisk.stopReason).toBe(published[0].stopReason)
    expect(published[0].onDisk.costUsd).toBe(2.5)
    expect(observed.onDisk.stopReason).toBe(observed.stopReason)
    expect(readdirSync(join(cwd, '.ancoder')).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('does not stop on spend when the model has no pricing', async () => {
    const cwd = tempDir('prime-work-longrun-unpriced-cap-')
    const pass = verifyScript(cwd, 'pass.cjs', 'process.exit(0)')
    const sessionFile = join(cwd, 'session.jsonl')
    const manager: FakeManager = {
      startUnattended: async () => {
        writeFileSync(sessionFile, `${JSON.stringify({
          type: 'message',
          role: 'assistant',
          usage: { input: 100, output: 20 },
        })}\n`)
        return fakeRuntime(cwd, { sessionFile })
      },
      runPromptToCompletion: async () => fakeRuntime(cwd, { sessionFile }),
      stop: async () => true,
      has: () => true,
    }
    const service = new LongRunService(manager as never, fakeGit() as never)
    await service.start({ cwd, prompt: 'unpriced', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 1, maxCostUsd: 0.01 })
    const finished = await waitForFinished(service)
    expect(finished.stopReason).toBe('budget')
    expect(finished.unpricedRequests).toBeGreaterThan(0)
  })

  it('restores an unfinished status.json as interrupted and continues from disk settings', async () => {
    const cwd = tempDir('prime-work-longrun-restore-')
    const pass = verifyScript(cwd, 'pass.cjs', 'process.exit(0)')
    const pointerPath = join(cwd, 'long-run-active.json')
    const sessionFile = join(cwd, 'session.jsonl')
    mkdirSync(join(cwd, '.ancoder'))
    const runId = '11111111-1111-1111-1111-111111111111'
    writeFileSync(join(cwd, '.ancoder', 'status.json'), `${JSON.stringify({
      runId,
      iteration: 3,
      maxIterations: 20,
      startedAt: new Date().toISOString(),
      budgetMs: 5 * 60_000,
      elapsedMs: 60_000,
      worktreePath: cwd,
      branch: 'longrun/test',
      commits: 1,
      costUsd: 1.25,
      inputTokens: 10,
      outputTokens: 4,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      unpricedRequests: 0,
      maxCostUsd: 10,
      prompt: 'keep going',
      sessionFiles: [sessionFile],
      currentSessionFile: sessionFile,
      verifyCommand: pass,
      executionModel: 'cheap-model',
      model: 'planner-model',
    }, null, 2)}\n`)
    writeFileSync(pointerPath, `${JSON.stringify({ worktreePath: cwd, runId })}\n`)

    const manager: FakeManager = {
      startUnattended: async () => fakeRuntime(cwd),
      runPromptToCompletion: async () => fakeRuntime(cwd),
      stop: async () => true,
      has: () => true,
    }
    const restoredService = new LongRunService(manager as never, fakeGit() as never, { pointerPath })
    const restored = await restoredService.restore()
    expect(restored?.stopReason).toBe('interrupted')
    expect(restored?.costUsd).toBe(1.25)
    expect(JSON.parse(await readFile(join(cwd, '.ancoder', 'status.json'), 'utf8')).stopReason).toBe('interrupted')

    await restoredService.continue(runId)
    const continued = await waitForFinished(restoredService)
    expect(continued.stopReason).toBeDefined()
    expect(continued.stopReason).not.toBe('interrupted')
  })

  it('discards a longrun/ worktree and refuses any other branch', async () => {
    const cwd = tempDir('prime-work-longrun-discard-')
    const pass = verifyScript(cwd, 'pass.cjs', 'process.exit(0)')
    const removed: Array<{ cwd: unknown; path: unknown }> = []
    const manager: FakeManager = {
      startUnattended: async () => fakeRuntime(cwd),
      runPromptToCompletion: async () => fakeRuntime(cwd),
      stop: async () => true,
      has: () => true,
    }
    const git = fakeGit({
      removeWorktree: async (worktreeCwd, path) => {
        removed.push({ cwd: worktreeCwd, path })
        return { path: String(path), branch: 'longrun/test' }
      },
    })
    const service = new LongRunService(manager as never, git as never)
    const started = await service.start({ cwd, prompt: 'discard me', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 1 })
    const finished = await waitForFinished(service)
    expect(finished.stopReason).toBe('budget')
    await expect(service.discard(started.runId)).resolves.toEqual({ worktreePath: cwd })
    expect(removed).toEqual([{ cwd, path: cwd }])

    const other = tempDir('prime-work-longrun-discard-main-')
    const blockedManager: FakeManager = {
      startUnattended: async () => fakeRuntime(other),
      runPromptToCompletion: async () => fakeRuntime(other),
      stop: async () => true,
      has: () => true,
    }
    const blockedGit = fakeGit({ branch: async () => 'main' })
    const blocked = new LongRunService(blockedManager as never, blockedGit as never)
    await blocked.start({ cwd: other, prompt: 'stay', verifyCommand: verifyScript(other, 'pass.cjs', 'process.exit(0)'), budgetMs: 5 * 60_000, maxIterations: 1 })
    const stayed = await waitForFinished(blocked)
    await expect(blocked.discard(stayed.runId)).rejects.toThrow(/longrun\//)
  })
})
