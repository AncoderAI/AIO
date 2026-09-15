import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Notification, powerSaveBlocker } from 'electron'
import type {
  GitStatus,
  LongRunStopReason,
  NightTaskMode,
  NightTaskSnapshot,
  NightTaskStatus,
  NightTaskWorkflow,
} from '../../../src/types/api'
import type { AgentRpcManager, PromptSubagentTrace, UnattendedStartExtras } from '../agent-rpc'
import type { GitService } from '../git'
import { isRecord, requireRecord, requireString } from '../validation'
import { addUsage, emptyUsage, readSessionUsage, type IterationUsage } from './budget'
import { detectVerifyCommand } from './detect-verify'
import { readPlanProgress } from './plan-file'
import { parseVerifyCommand, runVerifyCommand } from './verify'

const STORAGE_VERSION = 1
const MIN_BUDGET_MS = 5 * 60_000
const MAX_BUDGET_MS = 12 * 60 * 60_000
const MIN_ITERATIONS = 1
const MAX_ITERATIONS = 200
const DEFAULT_BUDGET_MS = 2 * 60 * 60_000
const DEFAULT_MAX_ITERATIONS = 20
const DEFAULT_MAX_COST_USD = 10
const MAX_COST_USD = 10_000
const ITERATION_TIMEOUT_MS = 15 * 60_000
const VERIFY_TIMEOUT_MS = 10 * 60_000
const MAX_TASKS = 256
const MAX_TASK_PROMPT_CHARS = 1024 * 1024
const MAX_TASK_PATH_CHARS = 4_096
const MAX_AUDIT_LEDGER_BYTES = 1024 * 1024
const MAX_AUDIT_FINDINGS = 512
const MAX_AUDIT_EVIDENCE_CHARS = 8_000
const MAX_AUDIT_REPAIR_PATHS = 64
const MAX_RETRY_ATTEMPTS = 5
const RETRY_DELAYS_MS = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 30 * 60_000] as const
const QUOTA_RECHECK_FALLBACK_MS = 30 * 60_000
const NO_PROGRESS_LIMIT = 3
const UNATTENDED_EXTRAS: UnattendedStartExtras = { noTitle: true, evictIdle: false }

export type PromptExecutionKind = 'success' | 'quota' | 'retry' | 'attention' | 'cancelled' | 'timeout' | 'runtime-failure'

export interface PromptExecutionOutcome {
  kind: PromptExecutionKind
  message?: string
  retryAfterMs?: number
  /** Completed native OMP task calls, retained only for audit-review evidence. */
  subagentTraces?: PromptSubagentTrace[]
}

export interface QuotaProbeResult {
  exhausted: boolean
  /** Absolute epoch time at which a fresh availability check should happen. */
  resumeAt?: number
  message?: string
  unknown?: boolean
}

export interface NightTaskQuotaService {
  /** `force` bypasses a short-lived usage cache after a real quota failure. */
  probe(model?: string, options?: { force?: boolean }): Promise<QuotaProbeResult>
}

type NightTaskAgentManager = Pick<AgentRpcManager, 'startUnattended' | 'runPromptToCompletion' | 'stop'> & {
  runPromptWithOutcome?: (runtimeId: unknown, messageValue: unknown, timeoutMs?: number) => Promise<PromptExecutionOutcome>
}

type NightTaskGitService = Pick<GitService, 'status' | 'branch' | 'headCommit' | 'commitsSince' | 'stage' | 'commit'>

interface ParsedCreateOptions {
  cwd: string
  prompt: string
  mode: NightTaskMode
  workflow: NightTaskWorkflow
  auditTargetPath?: string
  startAt: number
  repeatIntervalMs?: number
  budgetMs: number
  maxIterations: number
  maxCostUsd?: number
  model?: string
  executionModel?: string
  verifyCommand?: string
}

interface AuditProgress {
  issueCount: number
  confirmedCount: number
  /** Confirmed findings with explicit, passing verification evidence. */
  verifiedConfirmedCount: number
  rejectedCount: number
  inconclusiveCount: number
  complete: boolean
  /** Ledger-only progress heuristic; never authorizes an audit repair. */
  marker: string
}

type AuditVerdict = 'confirmed' | 'rejected' | 'inconclusive'

/** Main-process authority for a reviewed finding; the editable ledger mirrors it. */
interface AuditFindingRecord {
  issueId: string
  verdict: AuditVerdict
  reviewToolCallId: string
  reviewToolName: string
  reviewCycle: number
  location?: string
  impact?: string
  reproduction?: string
  evidence: string
  /** Exact worktree-relative paths the independent reviewer approved to repair. */
  repairPaths: string[]
  verification?: string
  commit?: string
}

interface TaskRecord {
  taskId: string
  cwd: string
  prompt: string
  mode: NightTaskMode
  workflow: NightTaskWorkflow
  auditTargetPath?: string
  startAt: number
  repeatIntervalMs?: number
  budgetMs: number
  maxIterations: number
  maxCostUsd?: number
  model?: string
  executionModel?: string
  verifyCommand?: string
  verifyArgv?: string[]
  /** A configured or inferred command could not be started; never treat that as a passing verification. */
  verificationUnavailable: boolean
  createdAt: number
  startedAt?: number
  nextRunAt?: number
  status: NightTaskStatus
  stopReason?: LongRunStopReason
  branch: string
  baselineHead: string
  /** Git HEAD observed at the last successfully persisted safe boundary. */
  lastKnownHead: string
  /** Dirty paths that existed before the unattended audit was allowed to stage files. */
  initialChangedPaths: string[]
  initialStatusUncertain: boolean
  iteration: number
  commits: number
  usage: IterationUsage
  executionElapsedMs: number
  waitingQuotaMs: number
  waitingIntervalMs: number
  waitStartedAt?: number
  currentSessionFile?: string
  sessionFiles: string[]
  latestError?: string
  retryAttempts: number
  quotaRecheckAttempts: number
  /** Model whose provider quota blocked the current wait, if known. */
  quotaModel?: string
  noProgressStreak: number
  pauseRequested: boolean
  cancelRequested: boolean
  auditIssueCount: number
  auditConfirmedCount: number
  auditRejectedCount: number
  auditInconclusiveCount: number
  auditFindings: AuditFindingRecord[]
  /** Last ledger coverage marker, used only for the no-progress heuristic. */
  auditCoverageMarker?: string
}

interface PersistedTaskStore {
  version: number
  tasks: TaskRecord[]
}

export interface NightTaskServiceOptions {
  storagePath: string
  playbookPath?: string
  auditPlaybookPath?: string
  quota?: NightTaskQuotaService
  renameSession?: (filePath: string, title: string) => Promise<boolean>
  onTray?: (label: string | null) => void
}

/**
 * Durable serial scheduler for unattended tasks. The service deliberately owns
 * only when a task may run; every model iteration still gets a fresh OMP
 * runtime and persists its durable progress in the task worktree.
 */
export class NightTaskService {
  private readonly tasks = new Map<string, TaskRecord>()
  private readonly listeners = new Set<(tasks: NightTaskSnapshot[]) => void>()
  private activeTaskId: string | undefined
  /** A goal/continuous loop owns the serial slot between its successful cycles. */
  private heldTaskId: string | undefined
  private wakeTimer: NodeJS.Timeout | undefined
  private persistQueue: Promise<void> = Promise.resolve()
  private pumping = false
  private disposed = false
  private powerSaveBlockerId: number | null = null

  constructor(
    private readonly manager: NightTaskAgentManager,
    private readonly git: NightTaskGitService,
    private readonly options: NightTaskServiceOptions,
  ) {}

  onDidChange(listener: (tasks: NightTaskSnapshot[]) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async create(raw: unknown): Promise<NightTaskSnapshot> {
    const input = parseCreateOptions(raw)
    if (this.tasks.size >= MAX_TASKS) throw new Error(`At most ${MAX_TASKS} night tasks can be retained`)
    const baselineHead = await this.git.headCommit(input.cwd)
    if (!baselineHead) throw new Error('The selected worktree has no commits yet; commit at least once before scheduling a night task')
    const branch = (await this.git.branch(input.cwd)) ?? 'HEAD'
    const initialStatus = await this.git.status(input.cwd)
      .catch(() => ({ isRepo: false, files: [], error: 'Git status could not be read' } satisfies GitStatus))
    const inferred = input.verifyCommand === undefined ? await detectVerifyCommand(input.cwd) : undefined
    const verifyCommand = input.verifyCommand ?? inferred?.command
    const now = Date.now()
    const status: NightTaskStatus = input.startAt <= now ? 'queued' : 'scheduled'
    const record: TaskRecord = {
      taskId: randomUUID(),
      cwd: input.cwd,
      prompt: input.prompt,
      mode: input.mode,
      workflow: input.workflow,
      startAt: input.startAt,
      budgetMs: input.budgetMs,
      maxIterations: input.maxIterations,
      verificationUnavailable: false,
      createdAt: now,
      nextRunAt: input.startAt,
      status,
      branch,
      baselineHead,
      lastKnownHead: baselineHead,
      initialChangedPaths: [...new Set(initialStatus.files.map((file) => file.path).filter((path) => typeof path === 'string' && path.length <= MAX_TASK_PATH_CHARS))],
      initialStatusUncertain: !initialStatus.isRepo || initialStatus.truncated === true || Boolean(initialStatus.error),
      iteration: 0,
      commits: 0,
      usage: emptyUsage(),
      executionElapsedMs: 0,
      waitingQuotaMs: 0,
      waitingIntervalMs: 0,
      sessionFiles: [],
      retryAttempts: 0,
      quotaRecheckAttempts: 0,
      noProgressStreak: 0,
      pauseRequested: false,
      cancelRequested: false,
      auditIssueCount: 0,
      auditConfirmedCount: 0,
      auditRejectedCount: 0,
      auditInconclusiveCount: 0,
      auditFindings: [],
    }
    if (input.auditTargetPath) record.auditTargetPath = input.auditTargetPath
    if (input.repeatIntervalMs !== undefined) record.repeatIntervalMs = input.repeatIntervalMs
    if (input.maxCostUsd !== undefined) record.maxCostUsd = input.maxCostUsd
    if (input.model) record.model = input.model
    if (input.executionModel) record.executionModel = input.executionModel
    if (verifyCommand) {
      record.verifyCommand = verifyCommand
      record.verifyArgv = parseVerifyCommand(verifyCommand)
    }
    this.tasks.set(record.taskId, record)
    await this.persistAndPublish()
    void this.pump()
    return snapshot(record)
  }

  async list(): Promise<NightTaskSnapshot[]> { return this.snapshots() }

  /** Re-evaluate due work after Electron reports that the system woke up. */
  wake(): void {
    if (this.disposed) return
    if (this.wakeTimer) clearTimeout(this.wakeTimer)
    this.wakeTimer = undefined
    void this.pump()
  }

  async pause(taskIdValue: unknown): Promise<NightTaskSnapshot> {
    const task = this.requireTask(taskIdValue)
    task.pauseRequested = true
    task.cancelRequested = false
    if (task.status !== 'running') this.setStatus(task, 'paused')
    await this.persistAndPublish()
    const runtimeId = this.activeTaskId === task.taskId ? activeRuntime.get(task.taskId) : undefined
    if (runtimeId) await this.manager.stop(runtimeId).catch(() => false)
    return snapshot(task)
  }

  async resume(taskIdValue: unknown): Promise<NightTaskSnapshot> {
    const task = this.requireTask(taskIdValue)
    if (task.status === 'completed' || task.status === 'budget_exhausted' || task.status === 'cancelled') {
      throw new Error('This night task has already reached a terminal state')
    }
    await this.verifyRecoveryState(task)
    // A cancellation may have raced the asynchronous Git recovery checks.
    // Never revive a task after the user has already stopped it.
    if (task.cancelRequested) return snapshot(task)
    task.pauseRequested = false
    task.cancelRequested = false
    task.retryAttempts = 0
    task.quotaRecheckAttempts = 0
    task.latestError = undefined
    task.stopReason = undefined
    task.nextRunAt = Date.now()
    this.setStatus(task, 'queued')
    await this.persistAndPublish()
    void this.pump()
    return snapshot(task)
  }

  async cancel(taskIdValue: unknown): Promise<NightTaskSnapshot> {
    const task = this.requireTask(taskIdValue)
    task.cancelRequested = true
    task.pauseRequested = false
    if (task.status !== 'running') this.finish(task, 'cancelled', 'user-stopped')
    await this.persistAndPublish()
    const runtimeId = this.activeTaskId === task.taskId ? activeRuntime.get(task.taskId) : undefined
    if (runtimeId) await this.manager.stop(runtimeId).catch(() => false)
    return snapshot(task)
  }

  async recheckQuota(taskIdValue: unknown): Promise<NightTaskSnapshot> {
    const task = this.requireTask(taskIdValue)
    if (task.status === 'completed' || task.status === 'budget_exhausted' || task.status === 'cancelled') return snapshot(task)
    if (task.status !== 'waiting_quota') throw new Error('This task is not waiting for provider quota')
    await this.applyQuotaProbe(task, true)
    await this.persistAndPublish()
    void this.pump()
    return snapshot(task)
  }

  async restore(): Promise<NightTaskSnapshot[]> {
    const restored = await this.loadStore()
    for (const task of restored) {
      // A task that never started is safe to auto-schedule. Every started task
      // becomes an explicit manual recovery decision after process loss.
      if (task.status === 'needs_attention' || task.status === 'interrupted' || task.status === 'paused') {
        // These states already require an explicit user decision. Do not turn a
        // saved diagnostic into a generic interrupted/scheduled task.
      } else if (task.startedAt !== undefined || task.status === 'running' || task.status === 'waiting_quota' || task.status === 'waiting_interval' || task.status === 'waiting_retry') {
        if (!isTerminal(task.status)) this.finish(task, 'interrupted', 'interrupted')
      } else if (task.status === 'scheduled' || task.status === 'queued') {
        task.status = task.nextRunAt !== undefined && task.nextRunAt <= Date.now() ? 'queued' : 'scheduled'
      }
      task.waitStartedAt = undefined
      task.pauseRequested = false
      task.cancelRequested = false
      this.tasks.set(task.taskId, task)
    }
    await this.persistAndPublish()
    void this.pump()
    return this.snapshots()
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      try { await this.persistQueue } catch { /* the first disposal reported the persistence error */ }
      return
    }
    this.disposed = true
    if (this.wakeTimer) clearTimeout(this.wakeTimer)
    this.wakeTimer = undefined
    const active = this.activeTaskId ? this.tasks.get(this.activeTaskId) : undefined
    if (active && !isTerminal(active.status)) {
      active.latestError = 'Application exited while the task was running.'
      this.finish(active, 'interrupted', 'interrupted')
      active.waitStartedAt = undefined
      try { await this.persistAndPublish() } catch { /* shutdown proceeds; crash guards already retain the diagnostic */ }
    }
    this.syncPowerSaveBlocker()
    this.options.onTray?.(null)
  }

  private async pump(): Promise<void> {
    if (this.disposed || this.pumping || this.activeTaskId) { this.scheduleWake(); return }
    this.pumping = true
    try {
      for (;;) {
        if (this.disposed || this.activeTaskId) break
        const now = Date.now()
        const held = this.heldTaskId ? this.tasks.get(this.heldTaskId) : undefined
        const next = held && runnable(held, now)
          ? held
          : [...this.tasks.values()]
            .filter((task) => runnable(task, now))
            .sort((left, right) => (left.nextRunAt ?? left.startAt) - (right.nextRunAt ?? right.startAt) || left.createdAt - right.createdAt)[0]
        if (held && next !== held) this.heldTaskId = undefined
        if (!next) break
        if (next.status === 'waiting_quota') {
          await this.applyQuotaProbe(next, false)
          await this.persistAndPublish()
          continue
        }
        try {
          await this.runTaskCycle(next)
        } catch (error) {
          // A task-local failure must never leave the global pump wedged. The
          // task is already stopped or has no runtime at this point; preserve a
          // concrete recovery state and let later task actions retry storage.
          if (!isTerminal(next.status)) {
            next.latestError = `Night task scheduler failed: ${error instanceof Error ? error.message : String(error)}`
            this.setStatus(next, 'needs_attention')
            await this.persistAndPublish().catch(() => undefined)
          }
        }
        this.heldTaskId = holdsExecutionSlot(next) ? next.taskId : undefined
      }
    } finally {
      this.pumping = false
      this.scheduleWake()
    }
  }

  private async runTaskCycle(task: TaskRecord): Promise<void> {
    if (task.pauseRequested) { this.setStatus(task, 'paused'); await this.persistAndPublish(); return }
    if (task.cancelRequested) { this.finish(task, 'cancelled', 'user-stopped'); await this.persistAndPublish(); return }
    if (budgetExhausted(task)) { this.finish(task, 'budget_exhausted', budgetStopReason(task)); await this.persistAndPublish(); return }

    this.activeTaskId = task.taskId
    let runtimeId: string | undefined
    let cycleStartedAt: number | undefined
    let usageRecorded = false
    const chargeExecution = (): void => {
      if (cycleStartedAt === undefined) return
      const now = Date.now()
      task.executionElapsedMs += Math.max(0, now - cycleStartedAt)
      cycleStartedAt = now
    }
    try {
      this.setStatus(task, 'running')
      task.startedAt ??= Date.now()
      task.waitStartedAt = undefined
      task.latestError = undefined
      // A task must be durable before it can own an OMP runtime. Keeping this
      // write inside the try/finally also guarantees a failed write releases
      // the serial slot rather than permanently wedging the scheduler.
      await this.persistAndPublish()
      if (this.applyControlRequest(task)) return
      if (task.workflow === 'skill-audit' && !await this.assertExpectedAuditHead(task, 'before the unattended cycle')) return
      if (this.applyControlRequest(task)) return

      const pendingModel = modelForIteration(task, task.iteration + 1)
      const startProbe = await this.probeQuota(task, false, pendingModel)
      if (this.applyControlRequest(task)) return
      if (startProbe?.exhausted) {
        this.enterQuotaWait(task, startProbe, pendingModel)
        return
      }
      task.iteration += 1
      cycleStartedAt = Date.now()
      const runtime = await this.manager.startUnattended(iterationStartOptions(task), 'yolo', {
        ...UNATTENDED_EXTRAS,
        appendSystemPromptPath: task.workflow === 'skill-audit' ? this.options.auditPlaybookPath ?? this.options.playbookPath : this.options.playbookPath,
      })
      runtimeId = runtime.runtimeId
      activeRuntime.set(task.taskId, runtimeId)
      if (this.applyControlRequest(task)) return
      if (!runtime.sessionFile) throw new Error('Long-run runtime did not report a session file')
      task.currentSessionFile = runtime.sessionFile
      if (!task.sessionFiles.includes(runtime.sessionFile)) task.sessionFiles.push(runtime.sessionFile)
      // A long iteration must not run beyond the task's accumulated execution
      // budget. The manager also has its normal per-iteration cap; use the
      // tighter deadline and let the outcome handling classify a budget hit.
      const remainingBudgetMs = Math.max(1_000, task.budgetMs - task.executionElapsedMs)
      const outcome = await this.executePrompt(runtimeId, task, Math.min(ITERATION_TIMEOUT_MS, remainingBudgetMs))
      if (this.options.renameSession) await this.options.renameSession(runtime.sessionFile, title(task)).catch(() => false)
      if (task.currentSessionFile) {
        task.usage = addUsage(task.usage, await readSessionUsage(task.currentSessionFile).catch(() => emptyUsage()))
        usageRecorded = true
      }
      chargeExecution()
      await this.handleOutcome(task, outcome, chargeExecution)
    } catch (error) {
      chargeExecution()
      if (task.currentSessionFile && !usageRecorded) task.usage = addUsage(task.usage, await readSessionUsage(task.currentSessionFile).catch(() => emptyUsage()))
      // persistAndPublish marks every unsafely persisted task as needing
      // attention. Do not overwrite that state with a retry that would run
      // without a durable record.
      if (task.status !== 'needs_attention') await this.handleOutcome(task, classifyThrownError(error), chargeExecution)
    } finally {
      chargeExecution()
      if (runtimeId) await this.manager.stop(runtimeId).catch(() => false)
      activeRuntime.delete(task.taskId)
      if (this.activeTaskId === task.taskId) this.activeTaskId = undefined
      await this.persistAndPublish().catch(() => undefined)
    }
  }

  private async executePrompt(runtimeId: string, task: TaskRecord, timeoutMs: number): Promise<PromptExecutionOutcome> {
    if (this.manager.runPromptWithOutcome) return this.manager.runPromptWithOutcome(runtimeId, iterationPrompt(task), timeoutMs)
    await this.manager.runPromptToCompletion(runtimeId, iterationPrompt(task), timeoutMs)
    return { kind: 'success' }
  }

  private async handleOutcome(task: TaskRecord, outcome: PromptExecutionOutcome, chargeExecution: () => void): Promise<void> {
    if (this.disposed) { this.finish(task, 'interrupted', 'interrupted'); return }
    if (task.cancelRequested || outcome.kind === 'cancelled') {
      if (task.cancelRequested) this.finish(task, 'cancelled', 'user-stopped')
      else this.setStatus(task, 'paused')
      return
    }
    if (task.pauseRequested) { this.setStatus(task, 'paused'); return }
    // Runtime timeout is expected when the remaining task budget is shorter
    // than an iteration. Do not requeue it as a transient failure.
    if (budgetExhausted(task)) { this.finish(task, 'budget_exhausted', budgetStopReason(task)); return }
    if (outcome.kind === 'quota') {
      chargeExecution()
      const currentModel = modelForIteration(task, Math.max(1, task.iteration))
      const probe = await this.probeQuota(task, true, currentModel)
      // Quota calls can be slow. A user pause/cancel during it is authoritative
      // and must never be overwritten by this stale completion callback.
      if (this.applyControlRequest(task) || isTerminal(task.status)) return
      this.enterQuotaWait(task, probe ?? { exhausted: true, message: outcome.message, resumeAt: retryAt(outcome.retryAfterMs) }, currentModel)
      return
    }
    if (outcome.kind === 'attention') {
      task.latestError = outcome.message ?? 'Task requires attention before it can continue.'
      this.setStatus(task, 'needs_attention')
      return
    }
    if (outcome.kind === 'retry' || outcome.kind === 'timeout' || outcome.kind === 'runtime-failure') {
      task.retryAttempts += 1
      task.latestError = outcome.message ?? 'The task runtime failed before the cycle completed.'
      if (task.retryAttempts >= MAX_RETRY_ATTEMPTS) {
        this.setStatus(task, 'needs_attention')
        return
      }
      task.nextRunAt = retryAt(outcome.retryAfterMs ?? retryDelay(task.retryAttempts))
      this.setStatus(task, 'waiting_retry')
      return
    }
    task.retryAttempts = 0
    const previousAudit = task.workflow === 'skill-audit' ? auditFindingFingerprint(task) : undefined
    if (task.workflow === 'skill-audit' && !this.recordAuditReviewTraces(task, outcome.subagentTraces ?? [])) return
    chargeExecution()
    if (budgetExhausted(task)) { this.finish(task, 'budget_exhausted', budgetStopReason(task)); return }
    await this.afterSuccessfulCycle(task, chargeExecution, previousAudit)
  }

  private async afterSuccessfulCycle(task: TaskRecord, chargeExecution: () => void, previousAudit = auditFindingFingerprint(task)): Promise<void> {
    const [commits, head, verify, plan, audit] = await Promise.all([
      this.git.commitsSince(task.cwd, task.baselineHead).catch(() => task.commits),
      this.git.headCommit(task.cwd).catch(() => undefined),
      task.verifyArgv ? runVerifyCommand(task.cwd, task.verifyArgv, VERIFY_TIMEOUT_MS).catch((error) => ({ ok: false, output: error instanceof Error ? error.message : String(error), timedOut: false, spawnFailed: true })) : Promise.resolve(null),
      readPlanProgress(task.cwd),
      task.workflow === 'skill-audit' ? readAuditProgress(task.cwd) : Promise.resolve(undefined),
    ])
    chargeExecution()
    if (budgetExhausted(task)) { this.finish(task, 'budget_exhausted', budgetStopReason(task)); return }
    if (task.workflow === 'skill-audit' && (!head || head !== task.lastKnownHead)) {
      task.latestError = 'Audit paused because Git HEAD changed outside the main-process audit commit. Inspect the history before manually resuming.'
      this.setStatus(task, 'needs_attention')
      return
    }
    let madeNewCommits = commits > task.commits
    task.commits = commits
    if (head && task.workflow !== 'skill-audit') task.lastKnownHead = head
    if (this.applyControlRequest(task)) return

    let verificationPassed = verify === null && !task.verificationUnavailable && everyConfirmedFindingIsVerified(task)
    if (verify?.spawnFailed) {
      task.latestError = `Automatic verification was not executed: ${verify.output}`
      task.verifyArgv = undefined
      task.verifyCommand = undefined
      task.verificationUnavailable = true
      verificationPassed = false
    } else if (verify) {
      verificationPassed = verify.ok
      if (!verify.ok) task.latestError = `Verification did not pass: ${verify.output.slice(-1_000)}`
      else recordFindingVerification(task, verify.output)
    }

    // A skill audit may legitimately have no conventional build/test command.
    // In that case, only explicit verification evidence for every confirmed
    // finding is sufficient for an unattended repair commit or goal result.
    if (task.workflow === 'skill-audit' && verify === null) {
      verificationPassed = !task.verificationUnavailable && everyConfirmedFindingIsVerified(task)
      if (!verificationPassed && task.auditConfirmedCount) {
        task.latestError = 'Automatic verification was not configured; confirmed findings cannot be committed until a configured verification command succeeds.'
      }
    }

    if (this.applyControlRequest(task)) return
    const status: GitStatus = await this.git.status(task.cwd)
      .catch(() => ({ isRepo: false, files: [], error: 'Git status could not be read' }))
    chargeExecution()
    if (budgetExhausted(task)) { this.finish(task, 'budget_exhausted', budgetStopReason(task)); return }
    if (this.applyControlRequest(task)) return
    if (task.workflow === 'skill-audit' && verificationPassed) {
      const committed = await this.commitAuditChanges(task, status, chargeExecution)
      if (task.status === 'needs_attention') return
      if (isTerminal(task.status)) return
      if (this.applyControlRequest(task)) return
      if (committed) {
        const committedCount = await this.git.commitsSince(task.cwd, task.baselineHead).catch(() => task.commits)
        madeNewCommits = madeNewCommits || committedCount > task.commits
        task.commits = committedCount
      }
    }

    const meaningfulChanges = status.files.some((file) => !file.path.startsWith('.ancoder/'))
    const auditCoverageChanged = task.workflow === 'skill-audit' && audit !== undefined && audit.marker !== task.auditCoverageMarker
    if (task.workflow === 'skill-audit' && audit) task.auditCoverageMarker = audit.marker
    const auditProgressChanged = task.workflow === 'skill-audit' && (auditFindingFingerprint(task) !== previousAudit || auditCoverageChanged)
    // Audit work can make progress without a code commit: a durable
    // independently classified finding is a valid progress signal.
    task.noProgressStreak = madeNewCommits || (task.workflow !== 'skill-audit' && meaningfulChanges) || auditProgressChanged ? 0 : task.noProgressStreak + 1

    if (budgetExhausted(task)) { this.finish(task, 'budget_exhausted', budgetStopReason(task)); return }
    const planComplete = plan.exists && plan.total > 0 && plan.checked === plan.total
    const workflowComplete = task.workflow === 'skill-audit' ? audit?.complete === true : planComplete
    if (task.mode === 'goal' && workflowComplete && verificationPassed) {
      this.finish(task, 'completed', 'completed')
      return
    }
    if (task.mode === 'goal' && task.noProgressStreak >= NO_PROGRESS_LIMIT) {
      task.latestError ??= 'The goal made no durable progress for three cycles.'
      // Lack of progress is not evidence that the requested acceptance
      // checklist is complete. Leave a concrete manual-recovery state.
      this.setStatus(task, 'needs_attention')
      return
    }
    if (task.workflow === 'skill-audit' && task.noProgressStreak >= NO_PROGRESS_LIMIT) {
      task.latestError ??= 'The audit made no new coverage or finding-state progress for three complete cycles.'
      this.finish(task, 'completed', 'no-progress')
      return
    }
    if (task.mode === 'interval-loop') {
      const interval = task.repeatIntervalMs ?? 60 * 60_000
      task.nextRunAt = nextIntervalAt(task.startAt, interval, Date.now())
      this.setStatus(task, 'waiting_interval')
      return
    }
    task.nextRunAt = Date.now()
    this.setStatus(task, 'queued')
  }

  /**
   * The model must not control Git staging for a durable audit task. Only
   * files that were clean at creation and remain unstaged can be committed.
   * We deliberately do not unstage anything when an invariant fails: that
   * could discard or alter a user's work in a shared worktree.
   */
  private async commitAuditChanges(task: TaskRecord, status: GitStatus, chargeExecution: () => void): Promise<boolean> {
    if (this.applyControlRequest(task)) return false
    const changed = status.files.filter((file) => !isRuntimePath(file.path))
    if (task.initialStatusUncertain || !status.isRepo || status.truncated === true || status.error) {
      task.latestError = 'Git status could not establish a complete clean baseline for this audit; inspect the worktree before committing.'
      this.setStatus(task, 'needs_attention')
      return false
    }
    const initialPaths = new Set(task.initialChangedPaths)
    // A commit includes the whole index. Refuse *all* pre-staged files,
    // including .ancoder runtime records, before staging controlled changes.
    const unsafe = status.files.filter((file) => file.staged || (!isRuntimePath(file.path) && initialPaths.has(file.path)))
    if (unsafe.length) {
      task.latestError = `Audit commit paused because staged or pre-existing changes were found: ${summarizePaths(unsafe.map((file) => file.path))}`
      this.setStatus(task, 'needs_attention')
      return false
    }
    if (!changed.length) return false
    const verifiedFindings = task.auditFindings.filter((finding) => finding.verdict === 'confirmed' && Boolean(finding.verification))
    if (!verifiedFindings.length) {
      task.latestError = 'Audit commit paused because no independently confirmed finding has main-process verification evidence.'
      this.setStatus(task, 'needs_attention')
      return false
    }
    const approvedPaths = new Set(verifiedFindings.flatMap((finding) => finding.repairPaths))
    const unexpected = changed.filter((file) => !approvedPaths.has(file.path))
    if (unexpected.length) {
      task.latestError = `Audit commit paused because changed paths were not approved by the independent reviewer: ${summarizePaths(unexpected.map((file) => file.path))}`
      this.setStatus(task, 'needs_attention')
      return false
    }
    const paths = [...new Set(changed.map((file) => file.path))]
    try {
      if (this.applyControlRequest(task)) return false
      chargeExecution()
      if (budgetExhausted(task)) { this.finish(task, 'budget_exhausted', budgetStopReason(task)); return false }
      if (!await this.git.stage(task.cwd, paths)) throw new Error('Git did not confirm staging the audit changes')
      const stagedStatus = await this.git.status(task.cwd)
      chargeExecution()
      if (budgetExhausted(task)) { this.finish(task, 'budget_exhausted', budgetStopReason(task)); return false }
      if (!isOwnedStagingState(stagedStatus, paths)) {
        task.latestError = 'Audit commit paused because the Git index changed unexpectedly after staging; inspect the worktree before continuing.'
        this.setStatus(task, 'needs_attention')
        return false
      }
      if (this.applyControlRequest(task)) return false
      const result = await this.git.commit(task.cwd, `audit: resolve confirmed findings (cycle ${task.iteration})`)
      chargeExecution()
      if (!result.ok) {
        task.latestError = `Audit commit result is not conclusive: ${result.output.slice(-1_000)}`
        this.setStatus(task, 'needs_attention')
        return false
      }
      const commit = await this.git.headCommit(task.cwd)
      if (!commit) {
        task.latestError = 'Audit commit was created but its final HEAD could not be recorded; inspect Git before continuing.'
        this.setStatus(task, 'needs_attention')
        return false
      }
      task.lastKnownHead = commit
      const committedPaths = new Set(paths)
      for (const finding of task.auditFindings) {
        if (finding.verdict === 'confirmed' && finding.repairPaths.some((path) => committedPaths.has(path))) finding.commit = commit
      }
      await appendAuditCommit(task.cwd, task.iteration, commit)
      return true
    } catch (error) {
      task.latestError = `Audit commit paused: ${error instanceof Error ? error.message : String(error)}`
      this.setStatus(task, 'needs_attention')
      return false
    }
  }

  private async applyQuotaProbe(task: TaskRecord, manual: boolean): Promise<void> {
    const result = await this.probeQuota(task, manual || task.status === 'waiting_quota', task.quotaModel ?? modelForIteration(task, task.iteration + 1))
    // A stale probe must not revive a task the user paused or cancelled while
    // the provider command was still running.
    if (this.applyControlRequest(task) || isTerminal(task.status)) return
    if (!result?.exhausted) {
      task.quotaRecheckAttempts = 0
      task.quotaModel = undefined
      task.latestError = result?.unknown ? result.message ?? 'Quota availability is unknown; the task will make one controlled attempt.' : undefined
      task.nextRunAt = Date.now()
      this.setStatus(task, 'queued')
      return
    }
    this.enterQuotaWait(task, result)
    if (manual) task.latestError = result.message ?? task.latestError
  }

  private async probeQuota(_task: TaskRecord, force = false, model?: string): Promise<QuotaProbeResult | undefined> {
    if (!this.options.quota) return undefined
    try { return await this.options.quota.probe(model, { force }) }
    catch (error) { return { exhausted: false, unknown: true, message: error instanceof Error ? error.message : String(error) } }
  }

  private enterQuotaWait(task: TaskRecord, result: QuotaProbeResult, model?: string): void {
    task.latestError = result.message ?? 'The model provider reported that its quota is exhausted.'
    task.quotaModel = model
    if (validEpoch(result.resumeAt)) {
      task.quotaRecheckAttempts = 0
      task.nextRunAt = result.resumeAt
    } else {
      task.quotaRecheckAttempts += 1
      task.nextRunAt = Date.now() + quotaRecheckDelay(task.quotaRecheckAttempts)
    }
    this.setStatus(task, 'waiting_quota')
  }

  /**
   * The editable audit ledger is useful for humans, but it is not evidence
   * for an unattended repair: the parent model can edit it. A finding becomes
   * authoritative only when the scoped RPC collector observed a completed,
   * named native reviewer call whose structured result matches its request.
   */
  private recordAuditReviewTraces(task: TaskRecord, traces: readonly PromptSubagentTrace[]): boolean {
    const findings = new Map(task.auditFindings.map((finding) => [finding.issueId, finding]))
    for (const trace of traces) {
      const invocation = auditReviewerInvocation(trace.args)
      if (!invocation) continue
      if (!invocation.usesNamedReviewer) {
        task.latestError = `Audit paused because ${invocation.issueId} was reviewed without the required night-audit-reviewer agent.`
        this.setStatus(task, 'needs_attention')
        return false
      }
      if (trace.isError) {
        task.latestError = `Audit paused because the independent reviewer for ${invocation.issueId} did not complete successfully.`
        this.setStatus(task, 'needs_attention')
        return false
      }
      const review = parseAuditReviewResult(trace.result)
      if (!review || review.issueId !== invocation.issueId) {
        task.latestError = `Audit paused because the independent reviewer result for ${invocation.issueId} was missing or did not match its structured request.`
        this.setStatus(task, 'needs_attention')
        return false
      }
      const previous = findings.get(review.issueId)
      const finding: AuditFindingRecord = {
        issueId: review.issueId,
        verdict: review.verdict,
        reviewToolCallId: trace.toolCallId,
        reviewToolName: trace.toolName,
        reviewCycle: task.iteration,
        evidence: review.evidence,
        repairPaths: review.repairPaths,
      }
      if (review.location) finding.location = review.location
      if (review.impact) finding.impact = review.impact
      if (review.reproduction) finding.reproduction = review.reproduction
      // Repeated identical reviews keep the already observed build evidence
      // and commit link. A changed verdict or approved scope requires fresh
      // verification before it can be committed again.
      if (previous && previous.verdict === finding.verdict && samePaths(previous.repairPaths, finding.repairPaths)) {
        if (previous.verification) finding.verification = previous.verification
        if (previous.commit) finding.commit = previous.commit
      }
      findings.set(finding.issueId, finding)
    }
    task.auditFindings = [...findings.values()]
      .sort((left, right) => left.issueId.localeCompare(right.issueId))
      .slice(0, MAX_AUDIT_FINDINGS)
    refreshAuditFindingCounts(task)
    return true
  }

  private finish(task: TaskRecord, status: NightTaskStatus, reason: LongRunStopReason): void {
    task.stopReason = reason
    this.setStatus(task, status)
  }

  /** Applies a user action at every async boundary before more unattended work. */
  private applyControlRequest(task: TaskRecord): boolean {
    if (task.cancelRequested) {
      this.finish(task, 'cancelled', 'user-stopped')
      return true
    }
    if (task.pauseRequested) {
      this.setStatus(task, 'paused')
      return true
    }
    return false
  }

  /**
   * An interrupted task is deliberately not resumed blind. Its worktree and
   * branch must still be the recorded one, Git must have an unambiguous HEAD,
   * and an existing staged change requires the user to resolve it first.
   */
  private async verifyRecoveryState(task: TaskRecord): Promise<void> {
    try {
      const [branch, head, status, commits] = await Promise.all([
        this.git.branch(task.cwd),
        this.git.headCommit(task.cwd),
        this.git.status(task.cwd),
        this.git.commitsSince(task.cwd, task.baselineHead),
      ])
      if (!status.isRepo || status.truncated === true || status.error || !head) throw new Error('Git status or HEAD could not be read')
      if ((branch ?? 'HEAD') !== task.branch) throw new Error(`The task branch changed from ${task.branch} to ${branch ?? 'HEAD'}`)
      if (commits < task.commits) throw new Error('Git history no longer contains every commit recorded by this task')
      const staged = status.files.filter((file) => file.staged)
      if (staged.length) throw new Error(`Resolve staged changes before resuming: ${summarizePaths(staged.map((file) => file.path))}`)
      if (head !== task.lastKnownHead) {
        // A durable task must never silently take ownership of a commit made
        // while it was interrupted. Persist this observed checkpoint, then
        // require one explicit follow-up Resume after the user has inspected
        // history, rather than immediately repeating or committing work.
        if (!task.latestError?.startsWith('Recovery check requires acknowledgement:')) {
          task.lastKnownHead = head
          task.commits = commits
          throw new Error('Recovery check requires acknowledgement: Git HEAD changed since the saved checkpoint. Inspect the history, then select Resume again to continue.')
        }
      }
      task.commits = commits
    } catch (error) {
      task.latestError = `Recovery check failed: ${error instanceof Error ? error.message : String(error)}`
      this.setStatus(task, 'needs_attention')
      await this.persistAndPublish().catch(() => undefined)
      throw new Error(task.latestError)
    }
  }

  /** Fail closed if an audit worktree gained a commit outside this service. */
  private async assertExpectedAuditHead(task: TaskRecord, context: string): Promise<boolean> {
    const head = await this.git.headCommit(task.cwd).catch(() => undefined)
    if (head && head === task.lastKnownHead) return true
    task.latestError = !head
      ? `Audit paused because Git HEAD could not be read ${context}.`
      : `Audit paused because Git HEAD changed outside the main-process audit commit ${context}. Inspect history before manually resuming.`
    this.setStatus(task, 'needs_attention')
    return false
  }

  private setStatus(task: TaskRecord, status: NightTaskStatus): void {
    const was = task.status
    if (this.heldTaskId === task.taskId && status !== 'queued') this.heldTaskId = undefined
    if (task.waitStartedAt !== undefined && was !== status) {
      const elapsed = Math.max(0, Date.now() - task.waitStartedAt)
      if (was === 'waiting_quota') task.waitingQuotaMs += elapsed
      if (was === 'waiting_interval') task.waitingIntervalMs += elapsed
      task.waitStartedAt = undefined
    }
    task.status = status
    if ((status === 'waiting_quota' || status === 'waiting_interval') && task.waitStartedAt === undefined) task.waitStartedAt = Date.now()
    if (isTerminal(status) || status === 'paused' || status === 'interrupted' || status === 'needs_attention') task.nextRunAt = undefined
    if (was !== status && (status === 'completed' || status === 'budget_exhausted' || status === 'needs_attention')) this.notifyTerminalTransition(task)
  }

  private scheduleWake(): void {
    if (this.disposed) return
    if (this.wakeTimer) clearTimeout(this.wakeTimer)
    const now = Date.now()
    const due = [...this.tasks.values()]
      .filter((task) => (task.status === 'scheduled' || task.status === 'queued' || task.status === 'waiting_quota' || task.status === 'waiting_retry' || task.status === 'waiting_interval') && task.nextRunAt !== undefined)
      .map((task) => task.nextRunAt!)
      .sort((left, right) => left - right)[0]
    if (due === undefined) return
    const delay = Math.min(Math.max(0, due - now), 2_147_000_000)
    this.wakeTimer = setTimeout(() => { this.wakeTimer = undefined; void this.pump() }, delay)
    this.wakeTimer.unref()
  }

  private requireTask(raw: unknown): TaskRecord {
    const taskId = requireString(raw, 'taskId', { min: 1, max: 128, trim: true })
    const task = this.tasks.get(taskId)
    if (!task) throw new Error('Night task was not found')
    return task
  }

  private snapshots(): NightTaskSnapshot[] {
    return [...this.tasks.values()].sort((left, right) => right.createdAt - left.createdAt).map(snapshot)
  }

  private syncPowerSaveBlocker(): void {
    const shouldHold = !this.disposed && [...this.tasks.values()].some((task) => keepsAppAwake(task.status))
    if (!shouldHold) {
      if (this.powerSaveBlockerId !== null) {
        try { if (powerSaveBlocker.isStarted(this.powerSaveBlockerId)) powerSaveBlocker.stop(this.powerSaveBlockerId) } catch { /* Electron may already be shutting down. */ }
        this.powerSaveBlockerId = null
      }
      return
    }
    try {
      if (this.powerSaveBlockerId !== null && !powerSaveBlocker.isStarted(this.powerSaveBlockerId)) this.powerSaveBlockerId = null
      if (this.powerSaveBlockerId === null) this.powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension')
    } catch {
      this.powerSaveBlockerId = null
    }
  }

  private notifyTerminalTransition(task: TaskRecord): void {
    try {
      if (!Notification.isSupported()) return
      const label = task.status === 'completed'
        ? 'completed'
        : task.status === 'budget_exhausted'
          ? 'reached its budget'
          : 'needs attention'
      new Notification({
        title: `AncoderWork: night task ${label}`,
        body: `${task.prompt.slice(0, 180)} · cycle ${task.iteration}/${task.maxIterations}`,
      }).show()
    } catch { /* A desktop notification must not affect scheduling. */ }
  }

  private async persistAndPublish(): Promise<void> {
    // Recover from a previous write failure before attempting the next state
    // snapshot. A rejected promise must not poison every later task action.
    const write = this.persistQueue.catch(() => undefined).then(async () => {
      const data: PersistedTaskStore = { version: STORAGE_VERSION, tasks: [...this.tasks.values()].map(cloneForStorage) }
      const directory = dirname(this.options.storagePath)
      await mkdir(directory, { recursive: true })
      const temporary = `${this.options.storagePath}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.options.storagePath)
      await Promise.all([...this.tasks.values()].map((task) => writeTaskArtifact(task).catch(() => undefined)))
    })
    this.persistQueue = write
    try { await write } catch (error) {
      for (const task of this.tasks.values()) {
        if (!isTerminal(task.status)) {
          task.status = 'needs_attention'
          task.latestError = `Task state could not be persisted: ${error instanceof Error ? error.message : String(error)}`
        }
      }
      throw error
    } finally {
      this.syncPowerSaveBlocker()
      const snapshots = this.snapshots()
      for (const listener of this.listeners) {
        try { listener(snapshots) } catch { /* renderer listeners cannot stop scheduling */ }
      }
      const active = this.activeTaskId ? this.tasks.get(this.activeTaskId) : undefined
      this.options.onTray?.(active ? `Night task · ${active.iteration}/${active.maxIterations}` : null)
    }
  }

  private async loadStore(): Promise<TaskRecord[]> {
    let raw: unknown
    try { raw = JSON.parse(await readFile(this.options.storagePath, 'utf8')) } catch { return [] }
    if (!isRecord(raw) || raw.version !== STORAGE_VERSION || !Array.isArray(raw.tasks)) return []
    return raw.tasks.map(parseStoredTask).filter((task): task is TaskRecord => Boolean(task)).slice(0, MAX_TASKS)
  }
}

const activeRuntime = new Map<string, string>()

function parseCreateOptions(raw: unknown): ParsedCreateOptions {
  const options = requireRecord(raw, 'options')
  const cwd = requireString(options.cwd, 'cwd', { min: 1, max: MAX_TASK_PATH_CHARS, trim: true })
  const prompt = requireString(options.prompt, 'prompt', { min: 1, max: MAX_TASK_PROMPT_CHARS })
  const mode = options.mode === 'goal' || options.mode === 'loop' || options.mode === 'interval-loop' ? options.mode : 'goal'
  const workflow = options.workflow === 'skill-audit' ? 'skill-audit' : 'general'
  const startAt = parseStartAt(options.startAt)
  const repeatIntervalMs = options.repeatIntervalMs === undefined || options.repeatIntervalMs === null ? undefined : boundedInteger(options.repeatIntervalMs, 'repeatIntervalMs', 60_000, 365 * 24 * 60 * 60_000)
  if (mode === 'interval-loop' && repeatIntervalMs === undefined) throw new TypeError('repeatIntervalMs is required for interval-loop tasks')
  const budgetMs = options.budgetMs === undefined ? DEFAULT_BUDGET_MS : boundedInteger(options.budgetMs, 'budgetMs', MIN_BUDGET_MS, MAX_BUDGET_MS)
  const maxIterations = options.maxIterations === undefined ? DEFAULT_MAX_ITERATIONS : boundedInteger(options.maxIterations, 'maxIterations', MIN_ITERATIONS, MAX_ITERATIONS)
  const maxCostUsd = optionalCost(options.maxCostUsd)
  const model = optionalString(options.model, 'model', 256)
  const executionModel = optionalString(options.executionModel, 'executionModel', 256)
  const verifyCommand = optionalString(options.verifyCommand, 'verifyCommand', 2_000)
  const auditTargetPath = normalizeAuditTarget(optionalString(options.auditTargetPath, 'auditTargetPath', MAX_TASK_PATH_CHARS))
  return { cwd, prompt, mode, workflow, startAt, repeatIntervalMs, budgetMs, maxIterations, maxCostUsd, model, executionModel, verifyCommand, auditTargetPath }
}

function parseStoredTask(value: unknown): TaskRecord | undefined {
  if (!isRecord(value)) return undefined
  try {
    const mode = value.mode === 'goal' || value.mode === 'loop' || value.mode === 'interval-loop' ? value.mode : 'goal'
    const workflow = value.workflow === 'skill-audit' ? 'skill-audit' : 'general'
    const status = validStatus(value.status) ? value.status : 'interrupted'
    const taskId = requireString(value.taskId, 'taskId', { min: 1, max: 128 })
    const cwd = requireString(value.cwd, 'cwd', { min: 1, max: MAX_TASK_PATH_CHARS })
    const prompt = requireString(value.prompt, 'prompt', { min: 1, max: MAX_TASK_PROMPT_CHARS })
    const startAt = finiteNumber(value.startAt) ?? Date.now()
    const verifyCommand = optionalString(value.verifyCommand, 'verifyCommand', 2_000)
    const baselineHead = optionalString(value.baselineHead, 'baselineHead', 512) ?? ''
    const task: TaskRecord = {
      taskId, cwd, prompt, mode, workflow,
      startAt,
      budgetMs: boundedInteger(value.budgetMs, 'budgetMs', MIN_BUDGET_MS, MAX_BUDGET_MS),
      maxIterations: boundedInteger(value.maxIterations, 'maxIterations', MIN_ITERATIONS, MAX_ITERATIONS),
      verificationUnavailable: value.verificationUnavailable === true,
      createdAt: finiteNumber(value.createdAt) ?? Date.now(),
      status,
      branch: optionalString(value.branch, 'branch', 512) ?? 'HEAD',
      baselineHead,
      lastKnownHead: optionalString(value.lastKnownHead, 'lastKnownHead', 512) ?? baselineHead,
      initialChangedPaths: Array.isArray(value.initialChangedPaths)
        ? [...new Set(value.initialChangedPaths.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0 && entry.length <= MAX_TASK_PATH_CHARS))]
        : [],
      initialStatusUncertain: value.initialStatusUncertain === true,
      iteration: nonNegativeInteger(value.iteration),
      commits: nonNegativeInteger(value.commits),
      usage: parseUsage(value.usage),
      executionElapsedMs: nonNegativeInteger(value.executionElapsedMs),
      waitingQuotaMs: nonNegativeInteger(value.waitingQuotaMs),
      waitingIntervalMs: nonNegativeInteger(value.waitingIntervalMs),
      sessionFiles: Array.isArray(value.sessionFiles) ? value.sessionFiles.filter((entry): entry is string => typeof entry === 'string' && entry.length <= MAX_TASK_PATH_CHARS).slice(0, MAX_ITERATIONS * 2) : [],
      retryAttempts: nonNegativeInteger(value.retryAttempts),
      quotaRecheckAttempts: nonNegativeInteger(value.quotaRecheckAttempts),
      noProgressStreak: nonNegativeInteger(value.noProgressStreak),
      pauseRequested: false,
      cancelRequested: false,
      auditIssueCount: nonNegativeInteger(value.auditIssueCount),
      auditConfirmedCount: nonNegativeInteger(value.auditConfirmedCount),
      auditRejectedCount: nonNegativeInteger(value.auditRejectedCount),
      auditInconclusiveCount: nonNegativeInteger(value.auditInconclusiveCount),
      auditFindings: parseAuditFindingRecords(value.auditFindings),
    }
    const auditTargetPath = normalizeAuditTarget(optionalString(value.auditTargetPath, 'auditTargetPath', MAX_TASK_PATH_CHARS))
    const repeatIntervalMs = finiteNumber(value.repeatIntervalMs)
    const maxCostUsd = optionalCost(value.maxCostUsd)
    const model = optionalString(value.model, 'model', 256)
    const executionModel = optionalString(value.executionModel, 'executionModel', 256)
    const startedAt = finiteNumber(value.startedAt)
    const nextRunAt = finiteNumber(value.nextRunAt)
    const stopReason = validStopReason(value.stopReason) ? value.stopReason : undefined
    const waitStartedAt = finiteNumber(value.waitStartedAt)
    const currentSessionFile = optionalString(value.currentSessionFile, 'currentSessionFile', MAX_TASK_PATH_CHARS)
    const latestError = optionalString(value.latestError, 'latestError', 4_000)
    const quotaModel = optionalString(value.quotaModel, 'quotaModel', 256)
    const auditCoverageMarker = optionalString(value.auditCoverageMarker, 'auditCoverageMarker', 4_000)
    if (auditTargetPath) task.auditTargetPath = auditTargetPath
    if (repeatIntervalMs !== undefined) task.repeatIntervalMs = repeatIntervalMs
    if (maxCostUsd !== undefined) task.maxCostUsd = maxCostUsd
    if (model) task.model = model
    if (executionModel) task.executionModel = executionModel
    if (verifyCommand) {
      task.verifyCommand = verifyCommand
      task.verifyArgv = parseVerifyCommand(verifyCommand)
    }
    if (startedAt !== undefined) task.startedAt = startedAt
    if (nextRunAt !== undefined) task.nextRunAt = nextRunAt
    if (stopReason) task.stopReason = stopReason
    if (waitStartedAt !== undefined) task.waitStartedAt = waitStartedAt
    if (currentSessionFile) task.currentSessionFile = currentSessionFile
    if (latestError) task.latestError = latestError
    if (quotaModel) task.quotaModel = quotaModel
    if (auditCoverageMarker) task.auditCoverageMarker = auditCoverageMarker
    refreshAuditFindingCounts(task)
    return task
  } catch { return undefined }
}

function snapshot(task: TaskRecord): NightTaskSnapshot {
  const activeWait = task.waitStartedAt === undefined ? 0 : Math.max(0, Date.now() - task.waitStartedAt)
  const waitingQuotaMs = task.waitingQuotaMs + (task.status === 'waiting_quota' ? activeWait : 0)
  const waitingIntervalMs = task.waitingIntervalMs + (task.status === 'waiting_interval' ? activeWait : 0)
  return {
    taskId: task.taskId,
    prompt: task.prompt,
    mode: task.mode,
    workflow: task.workflow,
    status: task.status,
    cwd: task.cwd,
    worktreePath: task.cwd,
    branch: task.branch,
    createdAt: new Date(task.createdAt).toISOString(),
    startedAt: task.startedAt === undefined ? undefined : new Date(task.startedAt).toISOString(),
    nextRunAt: task.nextRunAt === undefined ? undefined : new Date(task.nextRunAt).toISOString(),
    repeatIntervalMs: task.repeatIntervalMs,
    budgetMs: task.budgetMs,
    executionElapsedMs: task.executionElapsedMs,
    waitingQuotaMs,
    waitingIntervalMs,
    iteration: task.iteration,
    maxIterations: task.maxIterations,
    costUsd: task.usage.costUsd,
    inputTokens: task.usage.inputTokens,
    outputTokens: task.usage.outputTokens,
    cacheReadTokens: task.usage.cacheReadTokens,
    cacheWriteTokens: task.usage.cacheWriteTokens,
    unpricedRequests: task.usage.unpricedRequests,
    maxCostUsd: task.maxCostUsd,
    model: task.model,
    executionModel: task.executionModel,
    currentSessionFile: task.currentSessionFile,
    currentPhase: phaseForTask(task),
    latestError: task.latestError,
    auditTargetPath: task.auditTargetPath,
    auditIssueCount: task.auditIssueCount,
    auditConfirmedCount: task.auditConfirmedCount,
    auditRejectedCount: task.auditRejectedCount,
    auditInconclusiveCount: task.auditInconclusiveCount,
    stopReason: task.stopReason,
  } as NightTaskSnapshot
}

function cloneForStorage(task: TaskRecord): TaskRecord {
  const clone = structuredClone(task)
  clone.pauseRequested = false
  clone.cancelRequested = false
  return clone
}

async function writeTaskArtifact(task: TaskRecord): Promise<void> {
  const directory = join(task.cwd, '.ancoder')
  await mkdir(directory, { recursive: true })
  const path = join(directory, `night-task-${task.taskId}.json`)
  await writeFile(path, `${JSON.stringify(snapshot(task), null, 2)}\n`, 'utf8')
}

/** Main-process record for a commit that was deliberately excluded from staging. */
async function appendAuditCommit(cwd: string, iteration: number, commit: string): Promise<void> {
  if (!/^[0-9a-f]{4,64}$/i.test(commit)) throw new Error('Git returned an invalid commit id')
  const line = `\nCommit: ${commit}\nCommit cycle: ${iteration}\n`
  await mkdir(join(cwd, '.ancoder'), { recursive: true })
  await appendFile(join(cwd, '.ancoder', 'night-audit.md'), line, 'utf8')
}

function iterationStartOptions(task: TaskRecord): { cwd: string; model?: string } {
  const model = modelForIteration(task, task.iteration)
  return model ? { cwd: task.cwd, model } : { cwd: task.cwd }
}

/** The first cycle uses the planner model; later cycles use the execution model. */
function modelForIteration(task: Pick<TaskRecord, 'model' | 'executionModel'>, iteration: number): string | undefined {
  return iteration <= 1 ? task.model : task.executionModel ?? task.model
}

function iterationPrompt(task: TaskRecord): string {
  const scheduling = task.mode === 'interval-loop'
    ? `This is scheduled interval ${task.iteration}; finish exactly one safe audit or implementation cycle, then stop.`
    : `This is unattended cycle ${task.iteration}; make one safe, durable unit of progress, then stop.`
  if (task.workflow === 'skill-audit') {
    const target = task.auditTargetPath ? `Audit target (relative to this worktree): ${task.auditTargetPath}` : 'Audit the task target described by the user.'
    return `The persistent task objective is:\n\n${task.prompt}\n\n${target}\n\n${scheduling}\n\nUse .ancoder/night-audit.md as the durable audit ledger. For every suspected issue, use an Issue ID in the form ISSUE-<number>. Call a separate native OMP task subagent using the named night-audit-reviewer agent. Its task text must contain the exact marker AUDIT_ISSUE_ID: ISSUE-<number>, and it must return the agent's declared structured result. The reviewer must independently reproduce and classify the finding without modifying files. Do not repair a suspected issue until that independent confirmed result is recorded. For confirmed issues, change only concrete repair paths approved by that reviewer and run applicable verification. Record the command and concise output summary in the issue section, but leave every repair file unstaged: the main process checks file scope and creates the local commit. Never stage .ancoder runtime files. Record evidence and the resulting commit hash in the ledger. When this is a /goal task and the stated audit scope is covered, write Audit complete: yes. Do not claim broad standards compliance; report the evidence you actually collected.`
  }
  return `The task is:\n\n${task.prompt}\n\n${scheduling}\n\nRead .ancoder/plan.md. If it does not exist, create a small verifiable checklist and stop. Otherwise implement only one unchecked item, use the project verification where applicable, commit verified work without staging .ancoder runtime files, update the checklist, and stop. Do not ask questions; this task is unattended.`
}

function title(task: TaskRecord): string {
  const short = task.prompt.trim().split(/\s+/).slice(0, 6).join(' ').slice(0, 40) || 'night task'
  return `${short} · 夜间第 ${task.iteration} 轮`
}

function isTerminal(status: NightTaskStatus): boolean {
  return status === 'completed' || status === 'budget_exhausted' || status === 'cancelled'
}

function runnable(task: TaskRecord, now: number): boolean {
  if (!['scheduled', 'queued', 'waiting_quota', 'waiting_retry', 'waiting_interval'].includes(task.status)) return false
  return task.nextRunAt !== undefined && task.nextRunAt <= now
}

function holdsExecutionSlot(task: TaskRecord): boolean {
  return task.mode !== 'interval-loop' && task.status === 'queued'
}

function budgetStopReason(task: TaskRecord): LongRunStopReason {
  return task.maxCostUsd !== undefined && task.usage.unpricedRequests === 0 && task.usage.costUsd >= task.maxCostUsd
    ? 'cost-budget'
    : 'budget'
}

function phaseForTask(task: TaskRecord): string | undefined {
  if (task.status === 'waiting_quota') return 'Waiting for provider quota'
  if (task.status === 'waiting_interval') return 'Waiting for the next interval'
  if (task.status === 'waiting_retry') return 'Waiting to retry a temporary error'
  if (task.status === 'scheduled') return 'Waiting for the scheduled start time'
  if (task.status === 'queued') return 'Queued for the serial night-task slot'
  if (task.status === 'paused') return 'Paused by the user'
  if (task.status === 'interrupted') return 'Interrupted; resume manually after checking the worktree'
  if (task.status === 'needs_attention') return 'Needs manual attention before it can continue'
  if (task.workflow === 'skill-audit' && task.status === 'running') return 'Auditing, independently reviewing findings, and recording evidence'
  if (task.status === 'running') return 'Executing the next task cycle'
  return undefined
}

function budgetExhausted(task: TaskRecord): boolean {
  if (task.executionElapsedMs >= task.budgetMs || task.iteration >= task.maxIterations) return true
  return task.maxCostUsd !== undefined && task.usage.unpricedRequests === 0 && task.usage.costUsd >= task.maxCostUsd
}

function nextIntervalAt(anchor: number, interval: number, now: number): number {
  const elapsed = Math.max(0, now - anchor)
  return anchor + (Math.floor(elapsed / interval) + 1) * interval
}

function retryDelay(attempt: number): number { return RETRY_DELAYS_MS[Math.min(Math.max(0, attempt - 1), RETRY_DELAYS_MS.length - 1)] }
function quotaRecheckDelay(attempt: number): number { return RETRY_DELAYS_MS[Math.min(Math.max(0, attempt - 1), RETRY_DELAYS_MS.length - 1)] }
function retryAt(delayMs: number | undefined): number { return Date.now() + Math.max(1_000, Math.min(delayMs ?? QUOTA_RECHECK_FALLBACK_MS, QUOTA_RECHECK_FALLBACK_MS)) }
function validEpoch(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value) && value > Date.now() + 1_000 && value < Date.now() + 400 * 24 * 60 * 60_000 }
function finiteNumber(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) ? value : undefined }
function nonNegativeInteger(value: unknown): number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0 }
function boundedInteger(value: unknown, label: string, min: number, max: number): number { if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) throw new TypeError(`${label} must be an integer between ${min} and ${max}`); return Number(value) }
function optionalString(value: unknown, label: string, max: number): string | undefined { if (value === undefined || value === null || value === '') return undefined; return requireString(value, label, { min: 1, max, trim: true }) }
function normalizeAuditTarget(value: string | undefined): string | undefined {
  if (!value) return undefined
  const normalized = value.replace(/\\/g, '/')
  if (/^(?:\/|[A-Za-z]:\/)/.test(normalized)) throw new TypeError('auditTargetPath must be relative to the scheduled worktree')
  const segments = normalized.split('/').filter((segment) => segment && segment !== '.')
  if (segments.some((segment) => segment === '..')) throw new TypeError('auditTargetPath must not leave the scheduled worktree')
  return segments.join('/') || undefined
}
function optionalCost(value: unknown): number | undefined { if (value === undefined) return DEFAULT_MAX_COST_USD; if (value === null) return undefined; if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_COST_USD) throw new TypeError(`maxCostUsd must be a number between 0 and ${MAX_COST_USD}`); return value }
function parseStartAt(value: unknown): number { if (value === undefined || value === null) return Date.now(); if (typeof value === 'number' && Number.isFinite(value)) return Math.max(Date.now(), value); if (typeof value === 'string') { const parsed = Date.parse(value); if (Number.isFinite(parsed)) return Math.max(Date.now(), parsed) } throw new TypeError('startAt must be a valid ISO timestamp or epoch milliseconds') }
function validStatus(value: unknown): value is NightTaskStatus { return value === 'scheduled' || value === 'queued' || value === 'running' || value === 'waiting_interval' || value === 'waiting_quota' || value === 'waiting_retry' || value === 'paused' || value === 'interrupted' || value === 'needs_attention' || value === 'completed' || value === 'budget_exhausted' || value === 'cancelled' }
function validStopReason(value: unknown): value is LongRunStopReason { return value === 'completed' || value === 'budget' || value === 'cost-budget' || value === 'no-progress' || value === 'same-error' || value === 'test-only-loop' || value === 'runtime-failure' || value === 'user-stopped' || value === 'interrupted' }
function parseUsage(value: unknown): IterationUsage { const raw = isRecord(value) ? value : {}; return { costUsd: nonNegativeNumber(raw.costUsd), inputTokens: nonNegativeNumber(raw.inputTokens), outputTokens: nonNegativeNumber(raw.outputTokens), cacheReadTokens: nonNegativeNumber(raw.cacheReadTokens), cacheWriteTokens: nonNegativeNumber(raw.cacheWriteTokens), unpricedRequests: nonNegativeInteger(raw.unpricedRequests) } }
function nonNegativeNumber(value: unknown): number { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0 }
function classifyThrownError(error: unknown): PromptExecutionOutcome { const message = error instanceof Error ? error.message : String(error); const normalized = message.toLowerCase(); if (/(rate.?limit|quota|usage limit|too many requests|429)/.test(normalized)) return { kind: 'quota', message }; if (/(auth|login|permission|forbidden|unauthori[sz]ed|billing)/.test(normalized)) return { kind: 'attention', message }; if (/timed out/.test(normalized)) return { kind: 'timeout', message }; return { kind: 'runtime-failure', message } }

/** Runtime bookkeeping is deliberately never staged by the audit committer. */
function isRuntimePath(path: string): boolean {
  const normalized = path.replace(/\\/g, '/')
  return normalized === '.ancoder' || normalized.startsWith('.ancoder/')
}

function summarizePaths(paths: readonly string[]): string {
  const unique = [...new Set(paths)].slice(0, 5)
  const suffix = paths.length > unique.length ? ` and ${paths.length - unique.length} more` : ''
  return `${unique.join(', ')}${suffix}`.slice(0, 1_000)
}

/** Verify that staging left exactly the controlled, non-runtime paths in the index. */
function isOwnedStagingState(status: GitStatus, paths: readonly string[]): boolean {
  if (!status.isRepo || status.truncated === true || status.error) return false
  const expected = new Set(paths)
  // `git commit` consumes every staged path. Runtime records must therefore
  // be part of this check even though they are excluded from `paths`.
  const staged = status.files.filter((file) => file.staged)
  if (staged.some((file) => !expected.has(file.path))) return false
  return expected.size > 0 && [...expected].every((path) => staged.some((file) => file.path === path))
}

function keepsAppAwake(status: NightTaskStatus): boolean {
  return status === 'scheduled' || status === 'queued' || status === 'running'
    || status === 'waiting_interval' || status === 'waiting_quota' || status === 'waiting_retry'
}

interface AuditReviewerInvocation {
  issueId: string
  usesNamedReviewer: boolean
}

interface ParsedAuditReview {
  issueId: string
  verdict: AuditVerdict
  location?: string
  impact?: string
  reproduction?: string
  evidence: string
  repairPaths: string[]
}

/** Extract the request marker from the actual native task-tool arguments. */
function auditReviewerInvocation(value: PromptSubagentTrace['args']): AuditReviewerInvocation | undefined {
  const strings = traceStrings(value)
  const marked = strings.map((text) => /\bAUDIT_ISSUE_ID\s*:\s*(ISSUE-[A-Za-z0-9_-]{1,96})\b/i.exec(text)?.[1]).find(Boolean)
  const direct = isRecord(value) ? normalizedAuditIssueId(value.issueId) : undefined
  const issueId = normalizedAuditIssueId(marked) ?? direct
  if (!issueId) return undefined
  return { issueId, usesNamedReviewer: strings.some((text) => /\bnight-audit-reviewer\b/i.test(text)) }
}

/** Only accept a whole JSON value or an explicit structured-output object. */
function parseAuditReviewResult(value: PromptSubagentTrace['result']): ParsedAuditReview | undefined {
  const record = structuredAuditResultRecord(value)
  if (!record) return undefined
  const issueId = normalizedAuditIssueId(record.issueId)
  const verdict = record.verdict === 'confirmed' || record.verdict === 'rejected' || record.verdict === 'inconclusive' ? record.verdict : undefined
  const evidence = boundedAuditText(record.evidence, MAX_AUDIT_EVIDENCE_CHARS)
  if (!issueId || !verdict || !evidence) return undefined
  const repairPaths = parseRepairPaths(record.repairPaths)
  if (!repairPaths) return undefined
  const review: ParsedAuditReview = { issueId, verdict, evidence, repairPaths }
  const location = boundedAuditText(record.location, MAX_TASK_PATH_CHARS)
  const impact = boundedAuditText(record.impact, 4_000)
  const reproduction = boundedAuditText(record.reproduction, 4_000)
  if (location) review.location = location
  if (impact) review.impact = impact
  if (reproduction) review.reproduction = reproduction
  return review
}

function structuredAuditResultRecord(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 3) return undefined
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value)
      return isRecord(parsed) ? structuredAuditResultRecord(parsed, depth + 1) : undefined
    } catch { return undefined }
  }
  if (!isRecord(value)) return undefined
  if (Object.hasOwn(value, 'issueId') || Object.hasOwn(value, 'verdict')) return value
  for (const key of ['result', 'output', 'data', 'review']) {
    const nested = structuredAuditResultRecord(value[key], depth + 1)
    if (nested) return nested
  }
  if (Array.isArray(value.content)) {
    for (const part of value.content.slice(0, 8)) {
      const nested = structuredAuditResultRecord(part, depth + 1)
      if (nested) return nested
    }
  }
  return undefined
}

function traceStrings(value: unknown, depth = 0, result: string[] = []): string[] {
  if (depth > 4 || result.length >= 64) return result
  if (typeof value === 'string') {
    result.push(value.slice(0, MAX_AUDIT_EVIDENCE_CHARS))
    return result
  }
  if (Array.isArray(value)) {
    for (const entry of value.slice(0, 32)) traceStrings(entry, depth + 1, result)
  } else if (isRecord(value)) {
    for (const nested of Object.values(value).slice(0, 32)) traceStrings(nested, depth + 1, result)
  }
  return result
}

function normalizedAuditIssueId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toUpperCase()
  return /^ISSUE-[A-Z0-9_-]{1,96}$/.test(normalized) ? normalized : undefined
}

function boundedAuditText(value: unknown, maximum: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.replace(/\0/g, '').trim()
  return normalized ? normalized.slice(0, maximum) : undefined
}

function parseRepairPaths(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_AUDIT_REPAIR_PATHS) return undefined
  const paths: string[] = []
  for (const candidate of value) {
    if (typeof candidate !== 'string') return undefined
    const path = normalizeRepairPath(candidate)
    if (!path) return undefined
    if (!paths.includes(path)) paths.push(path)
  }
  return paths
}

function normalizeRepairPath(value: string): string | undefined {
  if (value.includes('\0') || ['*', '?', '[', ']'].some((character) => value.includes(character)) || /[\\/]$/.test(value)) return undefined
  try { return normalizeAuditTarget(value) } catch { return undefined }
}

function samePaths(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && [...left].sort().every((path, index) => path === [...right].sort()[index])
}

function refreshAuditFindingCounts(task: Pick<TaskRecord, 'auditFindings' | 'auditIssueCount' | 'auditConfirmedCount' | 'auditRejectedCount' | 'auditInconclusiveCount'>): void {
  task.auditIssueCount = task.auditFindings.length
  task.auditConfirmedCount = task.auditFindings.filter((finding) => finding.verdict === 'confirmed').length
  task.auditRejectedCount = task.auditFindings.filter((finding) => finding.verdict === 'rejected').length
  task.auditInconclusiveCount = task.auditFindings.filter((finding) => finding.verdict === 'inconclusive').length
}

function everyConfirmedFindingIsVerified(task: Pick<TaskRecord, 'auditFindings'>): boolean {
  return task.auditFindings.every((finding) => finding.verdict !== 'confirmed' || Boolean(finding.verification))
}

function recordFindingVerification(task: Pick<TaskRecord, 'auditFindings' | 'verifyCommand'>, output: string): void {
  const summary = boundedAuditText(output, 4_000) ?? 'Verification command completed successfully.'
  const evidence = `${task.verifyCommand ?? 'Automatic verification'}: ${summary}`.slice(0, MAX_AUDIT_EVIDENCE_CHARS)
  for (const finding of task.auditFindings) {
    if (finding.verdict === 'confirmed') finding.verification = evidence
  }
}

function auditFindingFingerprint(task: Pick<TaskRecord, 'auditFindings'>): string {
  return task.auditFindings
    .map((finding) => `${finding.issueId}:${finding.verdict}:${finding.reviewToolCallId}:${finding.verification ?? ''}:${finding.commit ?? ''}:${finding.repairPaths.join(',')}`)
    .sort()
    .join('|')
    .slice(0, MAX_AUDIT_EVIDENCE_CHARS)
}

function parseAuditFindingRecords(value: unknown): AuditFindingRecord[] {
  if (!Array.isArray(value)) return []
  const findings = new Map<string, AuditFindingRecord>()
  for (const raw of value.slice(0, MAX_AUDIT_FINDINGS)) {
    if (!isRecord(raw)) continue
    const issueId = normalizedAuditIssueId(raw.issueId)
    const verdict = raw.verdict === 'confirmed' || raw.verdict === 'rejected' || raw.verdict === 'inconclusive' ? raw.verdict : undefined
    const reviewToolCallId = boundedAuditText(raw.reviewToolCallId, 512)
    const reviewToolName = boundedAuditText(raw.reviewToolName, 256)
    const reviewCycle = nonNegativeInteger(raw.reviewCycle)
    const evidence = boundedAuditText(raw.evidence, MAX_AUDIT_EVIDENCE_CHARS)
    const repairPaths = parseRepairPaths(raw.repairPaths)
    if (!issueId || !verdict || !reviewToolCallId || !reviewToolName || !evidence || !repairPaths) continue
    const finding: AuditFindingRecord = { issueId, verdict, reviewToolCallId, reviewToolName, reviewCycle, evidence, repairPaths }
    const location = boundedAuditText(raw.location, MAX_TASK_PATH_CHARS)
    const impact = boundedAuditText(raw.impact, 4_000)
    const reproduction = boundedAuditText(raw.reproduction, 4_000)
    const verification = boundedAuditText(raw.verification, MAX_AUDIT_EVIDENCE_CHARS)
    const commit = boundedAuditText(raw.commit, 64)
    if (location) finding.location = location
    if (impact) finding.impact = impact
    if (reproduction) finding.reproduction = reproduction
    if (verification) finding.verification = verification
    if (commit && /^[0-9a-f]{4,64}$/i.test(commit)) finding.commit = commit
    findings.set(issueId, finding)
  }
  return [...findings.values()].sort((left, right) => left.issueId.localeCompare(right.issueId))
}

/**
 * Reads only the small, explicit ledger convention required by the audit
 * playbook. It does not infer findings from prose: an issue is counted only
 * when it has an `Issue ID:` or `ISSUE-…` heading and a nearby `Status:`.
 */
async function readAuditProgress(cwd: string): Promise<AuditProgress> {
  let text: string
  try { text = await readFile(join(cwd, '.ancoder', 'night-audit.md'), 'utf8') }
  catch { return { issueCount: 0, confirmedCount: 0, verifiedConfirmedCount: 0, rejectedCount: 0, inconclusiveCount: 0, complete: false, marker: 'missing' } }
  if (Buffer.byteLength(text) > MAX_AUDIT_LEDGER_BYTES) text = text.slice(0, MAX_AUDIT_LEDGER_BYTES)

  const issueMarker = /^(?:\s*#{1,6}\s*)?(?:issue\s*(?:id)?\s*[:#-]\s*|)((?:ISSUE|FINDING|BUG)-[A-Za-z0-9_-]{1,96})\b.*$/gim
  const matches = [...text.matchAll(issueMarker)]
  const issues = new Map<string, { status: 'confirmed' | 'rejected' | 'inconclusive' | undefined; verified: boolean }>()
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]
    const id = match[1].toUpperCase()
    if (issues.has(id)) continue
    const start = (match.index ?? 0) + match[0].length
    const end = index + 1 < matches.length ? (matches[index + 1].index ?? text.length) : text.length
    const section = text.slice(start, end)
    const status = /\b(?:status|verdict|conclusion)\s*:\s*(confirmed|rejected|inconclusive)\b/i.exec(section)?.[1]?.toLowerCase()
    const classified = status === 'confirmed' || status === 'rejected' || status === 'inconclusive' ? status : undefined
    const verified = /\b(?:verification|build|compile|test)\s*(?:result|status)?\s*:\s*(?:pass(?:ed)?|ok|successful)\b/i.test(section)
    issues.set(id, { status: classified, verified })
  }
  let confirmedCount = 0
  let verifiedConfirmedCount = 0
  let rejectedCount = 0
  let inconclusiveCount = 0
  for (const issue of issues.values()) {
    if (issue.status === 'confirmed') {
      confirmedCount += 1
      if (issue.verified) verifiedConfirmedCount += 1
    } else if (issue.status === 'rejected') rejectedCount += 1
    else if (issue.status === 'inconclusive') inconclusiveCount += 1
  }
  const complete = /^\s*audit\s+complete\s*:\s*(?:yes|true|complete)\b/im.test(text)
  // This marker only prevents genuine coverage work from being mistaken for a
  // stalled audit. Findings and commit authorization still come exclusively
  // from the main-process native-task records above.
  const marker = `${text.length}:${issues.size}:${confirmedCount}:${rejectedCount}:${inconclusiveCount}:${complete ? 'complete' : 'open'}`
  return { issueCount: issues.size, confirmedCount, verifiedConfirmedCount, rejectedCount, inconclusiveCount, complete, marker }
}
