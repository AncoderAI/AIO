import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LongRunSessionSnapshot, RuntimeInfo } from '../../src/types/api'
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
    const pass = scriptFile(dir, 'pass.sh', 'exit 0\n')
    const fail = scriptFile(dir, 'fail.sh', 'echo boom 1>&2\nexit 1\n')
    expect((await runVerifyCommand(dir, [pass], 5_000)).ok).toBe(true)
    const failed = await runVerifyCommand(dir, [fail], 5_000)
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

function scriptFile(dir: string, name: string, body: string): string {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${body}`)
  chmodSync(path, 0o755)
  return path
}

function fakeRuntime(cwd: string, overrides: Partial<RuntimeInfo> = {}): RuntimeInfo {
  return { runtimeId: 'rt-1', harness: 'omp', cwd, isStreaming: false, sessionFile: join(cwd, 'session.jsonl'), ...overrides }
}

interface FakeManager {
  startUnattended(raw: unknown, approvalModeOverride?: 'write' | 'yolo'): Promise<RuntimeInfo>
  runPromptToCompletion(runtimeId: unknown, message: unknown, timeoutMs?: number): Promise<RuntimeInfo>
  stop(runtimeId: unknown): Promise<boolean>
  has(runtimeId: string): boolean
}

// Polls the durable by-session-file lookup rather than the onDidChange push
// feed: get() returns undefined once the run finishes (by design — it means
// "what's currently running"), so this is the only race-free way to observe
// a terminal snapshot from outside the service.
async function waitForStop(service: LongRunService, sessionFile: string): Promise<LongRunSessionSnapshot> {
  await waitUntil(() => service.getForSession(sessionFile)?.stopReason !== undefined, 10_000)
  return service.getForSession(sessionFile)!
}

describe('LongRunService stop conditions', () => {
  it('stops as completed once the plan is fully checked and verification passes', async () => {
    const cwd = tempDir('prime-work-longrun-complete-')
    mkdirSync(join(cwd, '.ancoder'))
    writeFileSync(join(cwd, '.ancoder', 'plan.md'), '- [x] only item\n')
    const pass = scriptFile(cwd, 'verify.sh', 'exit 0\n')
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
    const pass = scriptFile(cwd, 'verify.sh', 'exit 0\n')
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
    const pass = scriptFile(cwd, 'verify.sh', 'exit 0\n')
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
    const fail = scriptFile(cwd, 'verify.sh', 'echo "type error on line 12" 1>&2\nexit 1\n')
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
    const pass = scriptFile(cwd, 'verify.sh', 'exit 0\n')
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
    const pass = scriptFile(cwd, 'verify.sh', 'exit 0\n')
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
    const pass = scriptFile(cwd, 'verify.sh', 'exit 0\n')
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
    const pass = scriptFile(cwd, 'verify.sh', 'exit 0\n')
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
    const pass = scriptFile(cwd, 'verify.sh', 'exit 0\n')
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
    const pass = scriptFile(cwd, 'verify.sh', 'exit 0\n')
    const sessionFile = join(cwd, 'omp-session.jsonl')
    const manager: FakeManager = {
      startUnattended: async () => fakeRuntime(cwd, { sessionFile }),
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
    expect(service.getForSession(sessionFile)).toBeUndefined()
    await service.start({ cwd, prompt: 'do the thing', verifyCommand: pass, budgetMs: 5 * 60_000, maxIterations: 1 })
    expect(service.getForSession(sessionFile)?.stopReason).toBeUndefined()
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
