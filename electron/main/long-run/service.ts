import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Notification, powerSaveBlocker } from 'electron'
import type { LongRunBudgetKind, LongRunDiscardResult, LongRunSessionSnapshot, LongRunStopReason } from '../../../shared/types/api'
import type { AgentRpcManager, UnattendedStartExtras } from '../agent-rpc'
import type { GitService } from '../git'
import { noopLogger, type Logger } from '../logging'
import { canonicalSessionPath } from '../session-paths'
import { isRecord, requireRecord, requireString } from '../validation'
import { addUsage, emptyUsage, projectCostUsd, readSessionUsage, type IterationUsage } from './budget'
import { detectVerifyCommand } from './detect-verify'
import { readPlanProgress } from './plan-file'
import { parseVerifyCommand, runVerifyCommand } from './verify'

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
const DEFAULT_MAX_COST_USD = 10
const MAX_COST_USD = 10_000
const UNATTENDED_EXTRAS: UnattendedStartExtras = { noTitle: true, evictIdle: false }

const TEST_PATH_PATTERN = /(^|\/)(tests?|__tests__|spec)(\/|$)|\.(test|spec)\.[a-z0-9]+$/i

type LongRunGitService = Pick<GitService, 'status' | 'branch' | 'headCommit' | 'commitsSince' | 'changedFilesSince' | 'removeWorktree'>
type LongRunAgentManager = Pick<AgentRpcManager, 'startUnattended' | 'runPromptToCompletion' | 'stop' | 'has'>

export interface LongRunServiceOptions {
  playbookPath?: string
  pointerPath?: string
  renameSession?: (filePath: string, title: string) => Promise<boolean>
  onTray?: (label: string | null) => void
  logger?: Logger
}

interface ActiveRun {
  runId: string
  runtimeId?: string
  sessionFile?: string
  sessionFiles: string[]
  cwd: string
  branch: string
  prompt: string
  model?: string
  executionModel?: string
  verifyArgv: string[] | null
  verifyCommand: string | null
  budgetMs: number
  maxIterations: number
  maxCostUsd?: number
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
  budgetKind?: LongRunBudgetKind
  usage: IterationUsage
  planChecked?: number
  planTotal?: number
  planExists?: boolean
  powerSaveBlockerId: number | null
  stopRequested: boolean
}

interface PointerFile {
  worktreePath: string
  runId: string
}

interface PersistedStatus extends LongRunSessionSnapshot {
  prompt: string
  sessionFiles: string[]
  model?: string
  executionModel?: string
}

/**
 * Owns the single unattended long-run task loop: a fresh OMP runtime per
 * iteration, main-process-evaluated stop conditions, cost read from each
 * session JSONL. Durable state lives in `.ancoder/status.json` plus a
 * userData pointer so an App restart can surface an interrupted run.
 */
export class LongRunService {
  private active: ActiveRun | null = null
  private latest: ActiveRun | null = null
  private readonly runs = new Map<string, ActiveRun>()
  private readonly bySessionFile = new Map<string, ActiveRun>()
  private readonly changeListeners = new Set<(snapshot: LongRunSessionSnapshot) => void>()
  private playbookPath: string | undefined
  private readonly logger: Logger

  constructor(
    private readonly manager: LongRunAgentManager,
    private readonly git: LongRunGitService,
    private readonly options: LongRunServiceOptions = {},
  ) {
    this.logger = options.logger ?? noopLogger
  }

  onDidChange(listener: (snapshot: LongRunSessionSnapshot) => void): () => void {
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }

  async start(raw: unknown): Promise<LongRunSessionSnapshot> {
    if (this.active) throw new Error('A long-run task is already running; stop it before starting another')
    const options = requireRecord(raw, 'options')
    const cwd = requireString(options.cwd, 'cwd', { min: 1, max: 4_096 })
    const prompt = requireString(options.prompt, 'prompt', { min: 1, max: 1024 * 1024 })
    const requested = options.verifyCommand === undefined || options.verifyCommand === null
      ? null
      : requireString(options.verifyCommand, 'verifyCommand', { min: 1, max: 2_000 })
    const verifyCommand = requested ?? (await detectVerifyCommand(cwd))?.command ?? null
    const verifyArgv = verifyCommand === null ? null : parseVerifyCommand(verifyCommand)
    const budgetMs = requireBoundedInt(options.budgetMs, 'budgetMs', MIN_BUDGET_MS, MAX_BUDGET_MS)
    const maxIterations = requireBoundedInt(options.maxIterations, 'maxIterations', MIN_ITERATIONS, MAX_ITERATIONS)
    const model = optionalModel(options.model)
    const executionModel = optionalModel(options.executionModel)
    const maxCostUsd = optionalCostCap(options.maxCostUsd)

    const baselineHead = await this.git.headCommit(cwd)
    if (!baselineHead) throw new Error('The selected worktree has no commits yet; commit at least once before starting a long-run task')
    const branch = (await this.git.branch(cwd)) ?? 'HEAD'
    this.playbookPath = await resolvePlaybookPath(this.options.playbookPath)

    const run: ActiveRun = {
      runId: randomUUID(),
      sessionFiles: [],
      cwd,
      branch,
      prompt,
      model,
      executionModel,
      verifyArgv,
      verifyCommand,
      budgetMs,
      maxIterations,
      maxCostUsd,
      startedAt: Date.now(),
      baselineHead,
      iteration: 0,
      commits: 0,
      noProgressStreak: 0,
      sameErrorStreak: 0,
      testOnlyStreak: 0,
      runtimeFailureStreak: 0,
      lastVerifyOutputHash: null,
      usage: emptyUsage(),
      powerSaveBlockerId: startPowerSaveBlocker(),
      stopRequested: false,
    }
    this.active = run
    this.latest = run
    this.runs.set(run.runId, run)
    this.evictIfNeeded()
    await this.writePointer(run)
    void this.runLoop(run).catch((error) => {
      this.logger.error('long-run task loop crashed', { runId: run.runId, reason: error instanceof Error ? error.message : String(error) })
      this.finish(run, 'runtime-failure')
    })
    return snapshot(run)
  }

  async continue(rawRunId: unknown): Promise<LongRunSessionSnapshot> {
    const runId = requireString(rawRunId, 'runId', { min: 1, max: 128 })
    const previous = this.runs.get(runId) ?? this.latest
    if (!previous || previous.runId !== runId) throw new Error('No long-run task was found to continue')
    if (!previous.stopReason) throw new Error('The long-run task is still running')
    if (previous.stopReason === 'completed') throw new Error('A completed long-run task cannot be continued')
    const persisted = await readPersistedStatus(previous.cwd)
    const prompt = persisted?.prompt ?? previous.prompt
    const remaining = previous.stopReason === 'interrupted'
    const elapsedMs = Math.max(0, Date.now() - previous.startedAt)
    const budgetMs = remaining
      ? Math.max(MIN_BUDGET_MS, previous.budgetMs - elapsedMs)
      : previous.budgetMs
    const maxIterations = remaining ? Math.max(MIN_ITERATIONS, previous.maxIterations - previous.iteration) : previous.maxIterations
    const maxCostUsd = remaining && previous.maxCostUsd !== undefined
      ? Math.max(0, previous.maxCostUsd - previous.usage.costUsd)
      : previous.maxCostUsd ?? null
    return this.start({
      cwd: previous.cwd,
      prompt,
      verifyCommand: previous.verifyCommand ?? undefined,
      budgetMs,
      maxIterations,
      model: previous.model,
      executionModel: previous.executionModel,
      maxCostUsd,
    })
  }

  async discard(rawRunId: unknown): Promise<LongRunDiscardResult> {
    const runId = requireString(rawRunId, 'runId', { min: 1, max: 128 })
    const run = this.runs.get(runId) ?? (this.latest?.runId === runId ? this.latest : undefined)
    if (!run) throw new Error('No long-run task was found to discard')
    if (!run.stopReason) throw new Error('Stop the task before discarding its worktree')
    if (!run.branch.startsWith('longrun/')) throw new Error('Only longrun/ worktrees can be discarded this way')
    await this.git.removeWorktree(run.cwd, run.cwd)
    this.forget(run)
    await this.clearPointer()
    this.options.onTray?.(null)
    return { worktreePath: run.cwd }
  }

  async stop(): Promise<boolean> {
    const run = this.active
    if (!run) return false
    run.stopRequested = true
    if (run.runtimeId) await this.manager.stop(run.runtimeId).catch(() => false)
    return true
  }

  async get(): Promise<LongRunSessionSnapshot | undefined> {
    if (this.active) return snapshot(this.active)
    return this.latest ? snapshot(this.latest) : undefined
  }

  async detectVerify(rawCwd: unknown): Promise<string | undefined> {
    const cwd = requireString(rawCwd, 'cwd', { min: 1, max: 4_096 })
    return (await detectVerifyCommand(cwd))?.command
  }

  getForSession(filePath: string): LongRunSessionSnapshot | undefined {
    const run = this.bySessionFile.get(canonicalSessionPath(filePath))
    return run ? snapshot(run) : undefined
  }

  async restore(): Promise<LongRunSessionSnapshot | undefined> {
    const pointer = await this.readPointer()
    if (!pointer) return undefined
    const persisted = await readPersistedStatus(pointer.worktreePath)
    if (!persisted || persisted.runId !== pointer.runId) {
      await this.clearPointer()
      return undefined
    }
    const run = hydrate(persisted)
    if (!run.stopReason) run.stopReason = 'interrupted'
    this.latest = run
    this.runs.set(run.runId, run)
    for (const file of run.sessionFiles) this.bySessionFile.set(file, run)
    this.evictIfNeeded()
    await this.persist(run)
    return snapshot(run)
  }

  dispose(): void {
    const run = this.active
    if (run && !run.stopReason) {
      run.stopReason = 'interrupted'
      stopPowerSaveBlocker(run)
      try {
        const target = join(run.cwd, '.ancoder', 'status.json')
        const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`
        writeFileSync(temporary, `${JSON.stringify(persisted(run), null, 2)}\n`, 'utf8')
        renameSync(temporary, target)
      } catch { /* shutdown persist is best-effort */ }
    }
    this.options.onTray?.(null)
  }

  private async runLoop(run: ActiveRun): Promise<void> {
    for (;;) {
      run.iteration += 1
      let runtimeId: string | undefined
      try {
        const runtime = await this.manager.startUnattended(iterationStartOptions(run), 'yolo', {
          ...UNATTENDED_EXTRAS,
          appendSystemPromptPath: this.playbookPath,
        })
        runtimeId = runtime.runtimeId
        run.runtimeId = runtimeId
        if (!runtime.sessionFile) throw new Error('Long-run runtime did not report a session file')
        this.trackSessionFile(run, runtime.sessionFile)
        await this.manager.runPromptToCompletion(runtimeId, iterationPrompt(run), ITERATION_TIMEOUT_MS)
        if (this.options.renameSession) {
          await this.options.renameSession(runtime.sessionFile, sessionTitle(run.prompt, run.iteration)).catch(() => false)
        }
        run.runtimeFailureStreak = 0
      } catch (error) {
        if (run.stopRequested) { await this.finish(run, 'user-stopped'); return }
        run.runtimeFailureStreak += 1
        this.logger.error('long-run task iteration failed', { runId: run.runId, iteration: run.iteration, reason: error instanceof Error ? error.message : String(error) })
        if (run.sessionFile) {
          run.usage = addUsage(run.usage, await readSessionUsage(run.sessionFile).catch(() => emptyUsage()))
        }
        if (run.runtimeFailureStreak >= RUNTIME_FAILURE_LIMIT) {
          await this.finish(run, 'runtime-failure')
          return
        }
        await this.persist(run)
        continue
      } finally {
        if (runtimeId) await this.manager.stop(runtimeId).catch(() => false)
        run.runtimeId = undefined
      }
      if (run.stopRequested) { await this.finish(run, 'user-stopped'); return }

      if (run.sessionFile) {
        run.usage = addUsage(run.usage, await readSessionUsage(run.sessionFile).catch(() => emptyUsage()))
      }

      const verifyArgv = run.verifyArgv
      const [commitsTotal, status, verify, changedPaths, plan] = await Promise.all([
        this.git.commitsSince(run.cwd, run.baselineHead).catch(() => run.commits),
        this.git.status(run.cwd).catch(() => ({ isRepo: true, files: [] })),
        verifyArgv === null ? Promise.resolve(null) : runVerifyCommand(run.cwd, verifyArgv, VERIFY_TIMEOUT_MS).catch((error) => ({ ok: false, output: error instanceof Error ? error.message : String(error), timedOut: false, spawnFailed: false })),
        this.git.changedFilesSince(run.cwd, run.baselineHead).catch(() => [] as string[]),
        readPlanProgress(run.cwd),
      ])

      if (verify?.spawnFailed && run.iteration === 1) {
        this.logger.error('long-run task cannot execute its verify command; continuing without verification', { runId: run.runId, verifyCommand: run.verifyCommand, output: verify.output })
        run.verifyArgv = null
        run.verifyCommand = null
      }
      const verified = run.verifyArgv === null ? null : verify

      const madeNewCommits = commitsTotal > run.commits
      run.commits = commitsTotal
      run.lastVerifyPassed = verified?.ok
      run.planExists = plan.exists
      run.planChecked = plan.checked
      run.planTotal = plan.total

      run.noProgressStreak = !madeNewCommits && status.files.length === 0 ? run.noProgressStreak + 1 : 0

      const outputHash = verified === null || verified.ok ? null : hashOutput(verified.output)
      run.sameErrorStreak = outputHash === null ? 0 : outputHash === run.lastVerifyOutputHash ? run.sameErrorStreak + 1 : 1
      run.lastVerifyOutputHash = outputHash

      const touchedOnlyTests = changedPaths.length > 0 && changedPaths.every((path) => TEST_PATH_PATTERN.test(path))
      run.testOnlyStreak = touchedOnlyTests ? run.testOnlyStreak + 1 : 0

      const planComplete = plan.exists && plan.total > 0 && plan.checked === plan.total
      const elapsedMs = Date.now() - run.startedAt

      await this.persist(run)

      if (planComplete && (verified === null || verified.ok)) { await this.finish(run, 'completed'); return }
      if (elapsedMs >= run.budgetMs) { run.budgetKind = 'time'; await this.finish(run, 'budget'); return }
      if (run.iteration >= run.maxIterations) { run.budgetKind = 'iterations'; await this.finish(run, 'budget'); return }
      if (run.maxCostUsd !== undefined && run.usage.unpricedRequests === 0 && run.usage.costUsd >= run.maxCostUsd) {
        await this.finish(run, 'cost-budget')
        return
      }
      if (run.noProgressStreak >= NO_PROGRESS_LIMIT) { await this.finish(run, 'no-progress'); return }
      if (run.sameErrorStreak >= SAME_ERROR_LIMIT) { await this.finish(run, 'same-error'); return }
      if (run.testOnlyStreak >= TEST_ONLY_LIMIT) { await this.finish(run, 'test-only-loop'); return }
    }
  }

  private async finish(run: ActiveRun, reason: LongRunStopReason): Promise<void> {
    if (run.stopReason) return
    if (run.runtimeId) await this.manager.stop(run.runtimeId).catch(() => false)
    run.runtimeId = undefined
    // Durability first: while run.stopReason is still unset the run keeps looking
    // unfinished to every reader — the change feed, get(), getForSession() — so no
    // observer can see a terminal snapshot that status.json does not carry yet.
    await this.writeStatus(run, reason)
    run.stopReason = reason
    stopPowerSaveBlocker(run)
    this.emitChange(snapshot(run))
    this.options.onTray?.(null)
    if (this.active === run) this.active = null
    notify(run)
  }

  private async persist(run: ActiveRun): Promise<void> {
    await this.writeStatus(run, run.stopReason)
    // Publish only after the durable write settled: a listener reacting to a
    // terminal snapshot must be able to read the matching status.json.
    this.emitChange(snapshot(run))
    this.options.onTray?.(run.stopReason ? null : trayLabel(run))
  }

  /**
   * Replaces status.json in a single atomic step. The terminal reason is passed
   * in rather than read off the run, so `finish()` can make the record durable
   * before the live object exposes it. writeFile would truncate the target in
   * place, so the write goes through a temporary file plus rename — the same
   * convention the night-task store uses.
   */
  private async writeStatus(run: ActiveRun, stopReason?: LongRunStopReason): Promise<void> {
    const target = join(run.cwd, '.ancoder', 'status.json')
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`
    try {
      await mkdir(join(run.cwd, '.ancoder'), { recursive: true })
      await writeFile(temporary, `${JSON.stringify(persisted({ ...run, stopReason }), null, 2)}\n`, 'utf8')
      await rename(temporary, target)
    } catch (error) {
      await unlink(temporary).catch(() => undefined)
      this.logger.error('long-run task could not persist status.json', { runId: run.runId, reason: error instanceof Error ? error.message : String(error) })
    }
  }

  private emitChange(current: LongRunSessionSnapshot): void {
    for (const listener of this.changeListeners) {
      try { listener(current) } catch { /* a renderer listener cannot break the long-run loop */ }
    }
  }

  private trackSessionFile(run: ActiveRun, sessionFile: string): void {
    const path = canonicalSessionPath(sessionFile)
    run.sessionFile = path
    if (!run.sessionFiles.includes(path)) run.sessionFiles.push(path)
    this.bySessionFile.set(path, run)
  }

  private evictIfNeeded(): void {
    while (this.runs.size > MAX_TRACKED_RUNS) {
      const oldest = [...this.runs.values()].find((candidate) => candidate !== this.active && candidate.stopReason)
      if (!oldest) break
      this.forget(oldest)
    }
  }

  private forget(run: ActiveRun): void {
    this.runs.delete(run.runId)
    for (const file of run.sessionFiles) this.bySessionFile.delete(file)
    if (this.latest === run) this.latest = [...this.runs.values()].at(-1) ?? null
  }

  private async writePointer(run: ActiveRun): Promise<void> {
    if (!this.options.pointerPath) return
    try {
      await writeFile(this.options.pointerPath, `${JSON.stringify({ worktreePath: run.cwd, runId: run.runId } satisfies PointerFile)}\n`, 'utf8')
    } catch (error) {
      this.logger.error('long-run task could not persist its pointer', { runId: run.runId, reason: error instanceof Error ? error.message : String(error) })
    }
  }

  private async readPointer(): Promise<PointerFile | undefined> {
    if (!this.options.pointerPath) return undefined
    try {
      const raw: unknown = JSON.parse(await readFile(this.options.pointerPath, 'utf8'))
      if (!isRecord(raw) || typeof raw.worktreePath !== 'string' || typeof raw.runId !== 'string') return undefined
      return { worktreePath: raw.worktreePath, runId: raw.runId }
    } catch {
      return undefined
    }
  }

  private async clearPointer(): Promise<void> {
    if (!this.options.pointerPath) return
    await unlink(this.options.pointerPath).catch(() => undefined)
  }
}

function iterationStartOptions(run: ActiveRun): { cwd: string; model?: string } {
  const wanted = run.iteration <= 1 ? run.model : (run.executionModel ?? run.model)
  return wanted ? { cwd: run.cwd, model: wanted } : { cwd: run.cwd }
}

function iterationPrompt(run: ActiveRun): string {
  return `The task is:

${run.prompt}

This is iteration ${run.iteration} of an unattended long-run. Follow the iteration playbook.`
}

function sessionTitle(prompt: string, iteration: number): string {
  const slug = prompt.trim().split(/\s+/).slice(0, 6).join(' ').slice(0, 40) || 'task'
  return `${slug} · 第 ${iteration} 轮`
}

function optionalModel(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const model = requireString(value, 'model', { min: 1, max: 256, trim: true })
  return model === 'auto' ? undefined : model
}

function optionalCostCap(value: unknown): number | undefined {
  if (value === undefined) return DEFAULT_MAX_COST_USD
  if (value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_COST_USD) {
    throw new TypeError(`maxCostUsd must be a number between 0 and ${MAX_COST_USD}`)
  }
  return value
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
  const elapsedMs = Date.now() - run.startedAt
  return {
    runId: run.runId,
    iteration: run.iteration,
    maxIterations: run.maxIterations,
    startedAt: new Date(run.startedAt).toISOString(),
    budgetMs: run.budgetMs,
    elapsedMs,
    verifyCommand: run.verifyCommand ?? undefined,
    worktreePath: run.cwd,
    branch: run.branch,
    commits: run.commits,
    lastVerifyPassed: run.lastVerifyPassed,
    stopReason: run.stopReason,
    budgetKind: run.budgetKind,
    costUsd: run.usage.costUsd,
    inputTokens: run.usage.inputTokens,
    outputTokens: run.usage.outputTokens,
    cacheReadTokens: run.usage.cacheReadTokens,
    cacheWriteTokens: run.usage.cacheWriteTokens,
    unpricedRequests: run.usage.unpricedRequests,
    maxCostUsd: run.maxCostUsd,
    projectedCostUsd: projectCostUsd(run.usage, elapsedMs, run.budgetMs),
    planChecked: run.planChecked,
    planTotal: run.planTotal,
    planExists: run.planExists,
    currentSessionFile: run.sessionFile,
    executionModel: run.executionModel,
    model: run.model,
  }
}

function persisted(run: ActiveRun): PersistedStatus {
  return {
    ...snapshot(run),
    prompt: run.prompt,
    sessionFiles: run.sessionFiles,
    model: run.model,
    executionModel: run.executionModel,
  }
}

function hydrate(status: PersistedStatus): ActiveRun {
  return {
    runId: status.runId,
    sessionFile: status.currentSessionFile,
    sessionFiles: status.sessionFiles.map((file) => canonicalSessionPath(file)),
    cwd: status.worktreePath,
    branch: status.branch,
    prompt: status.prompt,
    model: status.model,
    executionModel: status.executionModel,
    verifyArgv: status.verifyCommand ? parseVerifyCommand(status.verifyCommand) : null,
    verifyCommand: status.verifyCommand ?? null,
    budgetMs: status.budgetMs,
    maxIterations: status.maxIterations,
    maxCostUsd: status.maxCostUsd,
    startedAt: Date.now() - Math.max(0, status.elapsedMs),
    baselineHead: '',
    iteration: status.iteration,
    commits: status.commits,
    noProgressStreak: 0,
    sameErrorStreak: 0,
    testOnlyStreak: 0,
    runtimeFailureStreak: 0,
    lastVerifyOutputHash: null,
    lastVerifyPassed: status.lastVerifyPassed,
    stopReason: status.stopReason,
    budgetKind: status.budgetKind,
    usage: {
      costUsd: status.costUsd,
      inputTokens: status.inputTokens,
      outputTokens: status.outputTokens,
      cacheReadTokens: status.cacheReadTokens,
      cacheWriteTokens: status.cacheWriteTokens,
      unpricedRequests: status.unpricedRequests,
    },
    planChecked: status.planChecked,
    planTotal: status.planTotal,
    planExists: status.planExists,
    powerSaveBlockerId: null,
    stopRequested: false,
  }
}

async function readPersistedStatus(cwd: string): Promise<PersistedStatus | undefined> {
  try {
    const raw: unknown = JSON.parse(await readFile(join(cwd, '.ancoder', 'status.json'), 'utf8'))
    if (!isRecord(raw) || typeof raw.runId !== 'string' || typeof raw.prompt !== 'string') return undefined
    if (!Array.isArray(raw.sessionFiles) || typeof raw.worktreePath !== 'string') return undefined
    return raw as unknown as PersistedStatus
  } catch {
    return undefined
  }
}

async function resolvePlaybookPath(path: string | undefined): Promise<string | undefined> {
  if (!path) return undefined
  try {
    await access(path)
    return path
  } catch {
    return undefined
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
      body: `${run.iteration} iterations · ${run.commits} commits · ${formatCost(run.usage.costUsd)} · ${run.stopReason}`,
    }).show()
  } catch { /* a notification failure must never fail the task */ }
}

function trayLabel(run: ActiveRun): string {
  return `Long-run · round ${run.iteration} · ${formatElapsed(Date.now() - run.startedAt)} · ${formatCost(run.usage.costUsd)}`
}

function formatElapsed(ms: number): string {
  const totalMinutes = Math.max(0, Math.round(ms / 60_000))
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours === 0) return `${minutes}m`
  return `${hours}h${minutes ? `${minutes}m` : ''}`
}

function formatCost(usd: number): string {
  return `$${usd.toFixed(2)}`
}
