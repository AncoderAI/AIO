import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Notification, powerSaveBlocker } from 'electron'
import type { LongRunSessionSnapshot, LongRunStopReason } from '../../../src/types/api'
import type { AgentRpcManager } from '../agent-rpc'
import type { GitService } from '../git'
import { canonicalSessionPath } from '../session-paths'
import { requireRecord, requireString } from '../validation'
import { detectVerifyCommand } from './detect-verify'
import { readPlanProgress } from './plan-file'
import { parseVerifyCommand, runVerifyCommand } from './verify'

/**
 * True Ralph-Wiggum fidelity: the exact same prompt goes out every iteration,
 * with the user's task folded in rather than sent once and left to fall out
 * of context after compaction. State (what's done, what's left) lives in
 * .ancoder/plan.md and git history, never in the model's memory of earlier turns.
 */
function buildIterationPrompt(task: string): string {
  return `You are running as one iteration of an unattended long-run task. The task is:

${task}

Read .ancoder/plan.md relative to the repository root.

If .ancoder/plan.md does not exist yet: break the task above into a checklist of small, independently verifiable steps and write it to .ancoder/plan.md using "- [ ] " items. Do nothing else this turn.

If .ancoder/plan.md exists: pick the first unchecked item, implement it, then run the project's own verification and commit your change with git if it passes. If it does not pass, record what failed as a note under that item in .ancoder/plan.md and leave it unchecked — do not mark it done.

Work on exactly one item this turn, then stop. Do not ask questions; you are unattended.`
}

const ITERATION_TIMEOUT_MS = 15 * 60_000
const VERIFY_TIMEOUT_MS = 10 * 60_000
const NO_PROGRESS_LIMIT = 3
const SAME_ERROR_LIMIT = 5
const TEST_ONLY_LIMIT = 3
const RUNTIME_FAILURE_LIMIT = 2
const MIN_BUDGET_MS = 5 * 60_000
const MAX_BUDGET_MS = 12 * 60 * 60_000
const MIN_ITERATIONS = 1
const MAX_ITERATIONS = 200
const MAX_TRACKED_RUNS = 32

const TEST_PATH_PATTERN = /(^|\/)(tests?|__tests__|spec)(\/|$)|\.(test|spec)\.[a-z0-9]+$/i

type LongRunGitService = Pick<GitService, 'status' | 'branch' | 'headCommit' | 'commitsSince' | 'changedFilesSince'>
type LongRunAgentManager = Pick<AgentRpcManager, 'startUnattended' | 'runPromptToCompletion' | 'stop' | 'has'>

interface ActiveRun {
  runId: string
  runtimeId: string
  sessionFile: string
  cwd: string
  branch: string
  /** Null once the run has no usable verification — nothing detected, or the detected command could not execute. */
  verifyArgv: string[] | null
  verifyCommand: string | null
  budgetMs: number
  maxIterations: number
  startedAt: number
  baselineHead: string
  iteration: number
  commits: number
  noProgressStreak: number
  sameErrorStreak: number
  testOnlyStreak: number
  runtimeFailureStreak: number
  lastVerifyOutputHash: string | null
  lastVerifyPassed?: boolean
  stopReason?: LongRunStopReason
  powerSaveBlockerId: number | null
  stopRequested: boolean
}

/**
 * Owns the single unattended long-run task loop: one OMP runtime, repeated
 * fixed-prompt turns, main-process-evaluated stop conditions. State lives
 * only in memory plus `.ancoder/status.json` inside the task's own worktree —
 * nothing is added to the app's persisted DesktopState. See
 * docs/ancoder/long-run-plan.md for the product rationale and
 * /Users/mccree/.claude/plans/recursive-snacking-corbato.md for the design
 * decisions behind this shape.
 */
export class LongRunService {
  private active: ActiveRun | null = null
  private readonly bySessionFile = new Map<string, ActiveRun>()
  private readonly changeListeners = new Set<(snapshot: LongRunSessionSnapshot) => void>()

  constructor(
    private readonly manager: LongRunAgentManager,
    private readonly git: LongRunGitService,
  ) {}

  /** Mirrors SessionService.onDidChange: ipc.ts subscribes/unsubscribes around its own webContents-authorization lifecycle. */
  onDidChange(listener: (snapshot: LongRunSessionSnapshot) => void): () => void {
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }

  async start(raw: unknown): Promise<LongRunSessionSnapshot> {
    if (this.active) throw new Error('A long-run task is already running; stop it before starting another')
    const options = requireRecord(raw, 'options')
    const cwd = requireString(options.cwd, 'cwd', { min: 1, max: 4_096 })
    const prompt = requireString(options.prompt, 'prompt', { min: 1, max: 1024 * 1024 })
    // Nobody types this any more: the app infers it from the project's own
    // manifests. An explicit value is still honoured so tests and any future
    // advanced entry point can pin one.
    const requested = options.verifyCommand === undefined || options.verifyCommand === null
      ? null
      : requireString(options.verifyCommand, 'verifyCommand', { min: 1, max: 2_000 })
    const verifyCommand = requested ?? (await detectVerifyCommand(cwd))?.command ?? null
    const verifyArgv = verifyCommand === null ? null : parseVerifyCommand(verifyCommand)
    const budgetMs = requireBoundedInt(options.budgetMs, 'budgetMs', MIN_BUDGET_MS, MAX_BUDGET_MS)
    const maxIterations = requireBoundedInt(options.maxIterations, 'maxIterations', MIN_ITERATIONS, MAX_ITERATIONS)

    const baselineHead = await this.git.headCommit(cwd)
    if (!baselineHead) throw new Error('The selected worktree has no commits yet; commit at least once before starting a long-run task')
    const branch = (await this.git.branch(cwd)) ?? 'HEAD'

    // 'yolo' only ever reaches this unattended child through this direct TS
    // parameter, never through the renderer-facing agent:start IPC schema —
    // see the approvalModeOverride comment on AgentRpcManager.startUnattended.
    const runtime = await this.manager.startUnattended({ cwd }, 'yolo')
    if (!runtime.sessionFile) {
      await this.manager.stop(runtime.runtimeId).catch(() => false)
      throw new Error('Long-run runtime did not report a session file')
    }

    const run: ActiveRun = {
      runId: randomUUID(),
      runtimeId: runtime.runtimeId,
      sessionFile: canonicalSessionPath(runtime.sessionFile),
      cwd,
      branch,
      verifyArgv,
      verifyCommand,
      budgetMs,
      maxIterations,
      startedAt: Date.now(),
      baselineHead,
      iteration: 0,
      commits: 0,
      noProgressStreak: 0,
      sameErrorStreak: 0,
      testOnlyStreak: 0,
      runtimeFailureStreak: 0,
      lastVerifyOutputHash: null,
      powerSaveBlockerId: startPowerSaveBlocker(),
      stopRequested: false,
    }
    this.active = run
    this.trackSessionFile(run)
    void this.runLoop(run, buildIterationPrompt(prompt)).catch((error) => {
      console.error(`Long-run task ${run.runId} loop crashed:`, error instanceof Error ? error.message : error)
      this.finish(run, 'runtime-failure')
    })
    return snapshot(run)
  }

  async stop(): Promise<boolean> {
    const run = this.active
    if (!run) return false
    run.stopRequested = true
    await this.manager.stop(run.runtimeId).catch(() => false)
    return true
  }

  async get(): Promise<LongRunSessionSnapshot | undefined> {
    return this.active ? snapshot(this.active) : undefined
  }

  /**
   * The same inference `start` performs, exposed so the panel can tell the user
   * what will be checked before they commit to an unattended run. Undefined
   * means the run would have no verification at all.
   */
  async detectVerify(rawCwd: unknown): Promise<string | undefined> {
    const cwd = requireString(rawCwd, 'cwd', { min: 1, max: 4_096 })
    return (await detectVerifyCommand(cwd))?.command
  }

  getForSession(filePath: string): LongRunSessionSnapshot | undefined {
    const run = this.bySessionFile.get(canonicalSessionPath(filePath))
    return run ? snapshot(run) : undefined
  }

  /** Releases the power-save blocker on app shutdown; the runtime itself is stopped by the owning AgentRpcManager's own shutdown path. */
  dispose(): void {
    if (this.active) stopPowerSaveBlocker(this.active)
  }

  private async runLoop(run: ActiveRun, prompt: string): Promise<void> {
    for (;;) {
      run.iteration += 1
      try {
        await this.manager.runPromptToCompletion(run.runtimeId, prompt, ITERATION_TIMEOUT_MS)
        run.runtimeFailureStreak = 0
      } catch (error) {
        if (run.stopRequested) { await this.finish(run, 'user-stopped'); return }
        run.runtimeFailureStreak += 1
        console.error(`Long-run task ${run.runId} iteration ${run.iteration} failed:`, error instanceof Error ? error.message : error)
        if (run.runtimeFailureStreak >= RUNTIME_FAILURE_LIMIT || !this.manager.has(run.runtimeId)) {
          await this.finish(run, 'runtime-failure')
          return
        }
        await this.persist(run)
        continue
      }
      if (run.stopRequested) { await this.finish(run, 'user-stopped'); return }

      const verifyArgv = run.verifyArgv
      const [commitsTotal, status, verify, changedPaths, plan] = await Promise.all([
        this.git.commitsSince(run.cwd, run.baselineHead).catch(() => run.commits),
        this.git.status(run.cwd).catch(() => ({ isRepo: true, files: [] })),
        verifyArgv === null ? Promise.resolve(null) : runVerifyCommand(run.cwd, verifyArgv, VERIFY_TIMEOUT_MS).catch((error) => ({ ok: false, output: error instanceof Error ? error.message : String(error), timedOut: false, spawnFailed: false })),
        this.git.changedFilesSince(run.cwd, run.baselineHead).catch(() => [] as string[]),
        readPlanProgress(run.cwd),
      ])

      // A command the app inferred but that cannot execute would otherwise fail
      // identically forever and land on 'same-error' after burning five
      // iterations — a stall the user never caused and cannot fix, since there
      // is no longer a field to correct. Drop to a budget-only run instead.
      if (verify?.spawnFailed && run.iteration === 1) {
        console.error(`Long-run task ${run.runId} cannot execute its verify command (${run.verifyCommand}); continuing without verification:`, verify.output)
        run.verifyArgv = null
        run.verifyCommand = null
      }
      const verified = run.verifyArgv === null ? null : verify

      const madeNewCommits = commitsTotal > run.commits
      run.commits = commitsTotal
      run.lastVerifyPassed = verified?.ok

      run.noProgressStreak = !madeNewCommits && status.files.length === 0 ? run.noProgressStreak + 1 : 0

      const outputHash = verified === null || verified.ok ? null : hashOutput(verified.output)
      run.sameErrorStreak = outputHash === null ? 0 : outputHash === run.lastVerifyOutputHash ? run.sameErrorStreak + 1 : 1
      run.lastVerifyOutputHash = outputHash

      const touchedOnlyTests = changedPaths.length > 0 && changedPaths.every((path) => TEST_PATH_PATTERN.test(path))
      run.testOnlyStreak = touchedOnlyTests ? run.testOnlyStreak + 1 : 0

      const planComplete = plan.exists && plan.total > 0 && plan.checked === plan.total
      const elapsedMs = Date.now() - run.startedAt

      await this.persist(run)

      // Without verification the checklist is the only completion signal there
      // is; the double gate collapses to a single one rather than to "never
      // finishes".
      if (planComplete && (verified === null || verified.ok)) { await this.finish(run, 'completed'); return }
      if (elapsedMs >= run.budgetMs || run.iteration >= run.maxIterations) { await this.finish(run, 'budget'); return }
      if (run.noProgressStreak >= NO_PROGRESS_LIMIT) { await this.finish(run, 'no-progress'); return }
      if (run.sameErrorStreak >= SAME_ERROR_LIMIT) { await this.finish(run, 'same-error'); return }
      if (run.testOnlyStreak >= TEST_ONLY_LIMIT) { await this.finish(run, 'test-only-loop'); return }
    }
  }

  private async finish(run: ActiveRun, reason: LongRunStopReason): Promise<void> {
    if (run.stopReason) return
    run.stopReason = reason
    stopPowerSaveBlocker(run)
    await this.manager.stop(run.runtimeId).catch(() => false)
    await this.persist(run)
    if (this.active === run) this.active = null
    notify(run)
  }

  private async persist(run: ActiveRun): Promise<void> {
    const current = snapshot(run)
    this.emitChange(current)
    try {
      await mkdir(join(run.cwd, '.ancoder'), { recursive: true })
      await writeFile(join(run.cwd, '.ancoder', 'status.json'), `${JSON.stringify(current, null, 2)}\n`, 'utf8')
    } catch (error) {
      console.error(`Long-run task ${run.runId} could not persist status.json:`, error instanceof Error ? error.message : error)
    }
  }

  private emitChange(current: LongRunSessionSnapshot): void {
    for (const listener of this.changeListeners) {
      try { listener(current) } catch { /* a renderer listener cannot break the long-run loop */ }
    }
  }

  private trackSessionFile(run: ActiveRun): void {
    this.bySessionFile.delete(run.sessionFile)
    this.bySessionFile.set(run.sessionFile, run)
    while (this.bySessionFile.size > MAX_TRACKED_RUNS) {
      const oldest = this.bySessionFile.keys().next().value
      if (oldest === undefined) break
      this.bySessionFile.delete(oldest)
    }
  }
}

function requireBoundedInt(value: unknown, label: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) {
    throw new TypeError(`${label} must be an integer between ${min} and ${max}`)
  }
  return Number(value)
}

function hashOutput(output: string): string {
  return createHash('sha256').update(output).digest('hex')
}

function snapshot(run: ActiveRun): LongRunSessionSnapshot {
  return {
    runId: run.runId,
    iteration: run.iteration,
    maxIterations: run.maxIterations,
    startedAt: new Date(run.startedAt).toISOString(),
    budgetMs: run.budgetMs,
    elapsedMs: Date.now() - run.startedAt,
    verifyCommand: run.verifyCommand ?? undefined,
    worktreePath: run.cwd,
    branch: run.branch,
    commits: run.commits,
    lastVerifyPassed: run.lastVerifyPassed,
    stopReason: run.stopReason,
  }
}

function startPowerSaveBlocker(): number | null {
  try { return powerSaveBlocker.start('prevent-app-suspension') } catch { return null }
}

function stopPowerSaveBlocker(run: ActiveRun): void {
  if (run.powerSaveBlockerId === null) return
  try { if (powerSaveBlocker.isStarted(run.powerSaveBlockerId)) powerSaveBlocker.stop(run.powerSaveBlockerId) } catch { /* best effort */ }
  run.powerSaveBlockerId = null
}

function notify(run: ActiveRun): void {
  try {
    if (!Notification.isSupported()) return
    new Notification({
      title: run.stopReason === 'completed' ? 'AncoderWork: long-run task finished' : 'AncoderWork: long-run task stopped',
      body: `${run.iteration} iterations · ${run.commits} commits · ${run.stopReason}`,
    }).show()
  } catch { /* a notification failure must never fail the task */ }
}
