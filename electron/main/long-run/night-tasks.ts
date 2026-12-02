import { randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Notification, powerSaveBlocker } from 'electron'
import type {
  GitStatus,
  LongRunStopReason,
  NightTaskMode,
  NightTaskPushState,
  NightTaskSnapshot,
  NightTaskStatus,
  NightTaskWorkflow,
} from '../../../shared/types/api'
import type { AgentRpcManager, PromptSubagentTrace, UnattendedStartExtras } from '../agent-rpc'
import type { GitService } from '../git'
import { isRecord, requireRecord, requireString } from '../validation'
import { addUsage, emptyUsage, readSessionUsage, type IterationUsage } from './budget'
import { detectVerifyCommand } from './detect-verify'
import { readPlanProgress } from './plan-file'
import {
  changedOutputLocations,
  copyProcedureVersions,
  countFiles,
  diffProcedures,
  findProcedureRoots,
  HOLDOUT_DIRECTORY,
  loadProcedureSnapshot,
  outsideWrites,
  overfitCandidates,
  PROCEDURE_BEFORE_DIRECTORY,
  PROCEDURE_REJECTED_DIRECTORY,
  type ProcedureSnapshot,
  resnapshotProcedures,
  restoreProcedures,
  type RoundChecks,
  roundOutputFiles,
  saveProcedureSnapshot,
  sessionFileActivity,
  type SkillReference,
  snapshotProcedures,
} from './procedure-guard'
import { parseVerifyCommand, runVerifyCommand } from './verify'

const STORAGE_VERSION = 1
const MIN_BUDGET_MS = 5 * 60_000
const MAX_BUDGET_MS = 12 * 60 * 60_000
const MIN_ITERATIONS = 1
const MAX_ITERATIONS = 200
const DEFAULT_MAX_ITERATIONS = 20
const MAX_COST_USD = 10_000
/**
 * One round may run a whole skill or procedure end to end, write tests, run
 * them, and spawn a reviewer subagent per finding. A full skill run alone can
 * take close to half an hour, and a round cut short invites the next one to
 * skip steps, so this is a hang guard rather than a work budget.
 */
const ITERATION_TIMEOUT_MS = 60 * 60_000
const VERIFY_TIMEOUT_MS = 10 * 60_000
const MAX_TASKS = 256
const MAX_TASK_PROMPT_CHARS = 1024 * 1024
const MAX_TASK_PATH_CHARS = 4_096
const MAX_TRACKED_PATHS = 1_000
const MAX_COMMIT_PATHS = 500
const MAX_SESSION_FILES = 512
const MAX_FEEDBACK_CHARS = 4_000
const MAX_COMMIT_MESSAGE_CHARS = 4_000
const MAX_PROTECTED_PATHS_IN_PROMPT = 20
const MAX_AUDIT_LEDGER_BYTES = 1024 * 1024
const MAX_AUDIT_FINDINGS = 512
const MAX_AUDIT_EVIDENCE_CHARS = 8_000
const MAX_AUDIT_REPAIR_PATHS = 64
const ROUND_REPORT_FILE = 'round-report.md'
/** Written only by the separate method-audit runtime; removed before each audit so a round cannot pre-fill it. */
const METHOD_AUDIT_FILE = 'method-audit.json'
/** Written by the main process after the round: what changed in its procedures and where. */
const ROUND_CHECKS_FILE = 'round-checks.json'
const METHOD_AUDIT_TIMEOUT_MS = 20 * 60_000
const MAX_METHOD_AUDIT_FINDINGS = 10
const MAX_METHOD_AUDIT_BYTES = 256 * 1024
const MAX_ROUND_REPORT_BYTES = 256 * 1024
const MAX_ROUND_REPORT_STEPS_IN_FEEDBACK = 5
/** Beyond this many files the earlier-round write check is skipped rather than slowing every round. */
const MAX_ROUND_HISTORY_FILES = 20_000
/** Consecutive non-quota failures (network, 5xx, crashed runtime) tolerated before asking a person: about two hours of backoff. */
const MAX_RETRY_ATTEMPTS = 8
const RETRY_DELAYS_MS = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 30 * 60_000] as const
/**
 * Rechecks used while the provider does not say when its quota resets. A
 * quota wait never gives up on its own: the provider window (e.g. five hours)
 * decides when work resumes, and the round cap is untouched while waiting.
 */
const QUOTA_RECHECK_DELAYS_MS = [5 * 60_000, 10 * 60_000, 15 * 60_000, 30 * 60_000] as const
const MAX_QUOTA_HINT_MS = 12 * 60 * 60_000
const NO_PROGRESS_LIMIT = 3
/** OMP retries a throttled request itself; a 429 that survives that is a quota window, not a blip. */
const PERSISTENT_RATE_LIMIT = /\b429\b|rate[ _-]?limit|too many requests/i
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

type NightTaskGitService = Pick<GitService, 'status' | 'branch' | 'headCommit' | 'commitsSince' | 'changedFilesSince' | 'isAncestor' | 'stage' | 'commit' | 'pushBranch' | 'excludeLocally'>

interface ParsedCreateOptions {
  cwd: string
  prompt: string
  mode: NightTaskMode
  workflow: NightTaskWorkflow
  auditTargetPath?: string
  startAt: number
  repeatIntervalMs?: number
  budgetMs?: number
  maxIterations: number
  maxCostUsd?: number
  model?: string
  executionModel?: string
  /** `null` explicitly disables verification; `undefined` infers it from the project. */
  verifyCommand?: string | null
  autoPush: boolean
}

interface AuditProgress {
  issueCount: number
  confirmedCount: number
  rejectedCount: number
  inconclusiveCount: number
  complete: boolean
  /** Ledger-only progress heuristic. */
  marker: string
}

type AuditVerdict = 'confirmed' | 'rejected' | 'inconclusive'

/** Main-process record of an independently reviewed finding; the editable ledger mirrors it. */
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
  /** Files the reviewer expected a repair to touch; informational only. */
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
  /** Legacy execution-time cap. New tasks stop only on completion or the round cap. */
  budgetMs?: number
  /** Counted rounds. Quota rechecks and failed attempts never consume one. */
  maxIterations: number
  /** Legacy spend cap, honored only for tasks that were created with one. */
  maxCostUsd?: number
  model?: string
  executionModel?: string
  verifyCommand?: string
  verifyArgv?: string[]
  /** A configured or inferred command could not be started; it is dropped rather than blocking every commit. */
  verificationUnavailable: boolean
  autoPush: boolean
  createdAt: number
  startedAt?: number
  nextRunAt?: number
  status: NightTaskStatus
  stopReason?: LongRunStopReason
  /** The branch the task commits (and pushes) to: the checkout's branch at creation. */
  branch: string
  baselineHead: string
  /** Git HEAD at the last safe boundary; every later HEAD must fast-forward from it. */
  lastKnownHead: string
  /** The task HEAD most recently pushed, if any. */
  pushedHead?: string
  /** The task has committed since its last successful push. */
  unpushedCommits: boolean
  pushError?: string
  /** Paths changed by this task and not committed yet. Everything else dirty belongs to the user. */
  ownedPaths: string[]
  /** User-dirty paths this task edited anyway; never committed by the task. */
  skippedPaths: string[]
  /**
   * Dirty paths when the current attempt began, persisted until the attempt
   * is reconciled. If the app dies mid-round, whatever became dirty since is
   * still recognized as the task's own work on resume.
   */
  attemptDirtyPaths?: string[]
  /** Set by an explicit Resume after a history check failed: adopt the current HEAD once. */
  acknowledgeHead: boolean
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
  /** Carried into the next counted round: failed verification, a timeout, or a stall nudge. */
  feedback?: string
  retryAttempts: number
  quotaRecheckAttempts: number
  /** Model whose provider quota blocked the current wait, if known. */
  quotaModel?: string
  noProgressStreak: number
  pauseRequested: boolean
  cancelRequested: boolean
  planMarker?: string
  auditIssueCount: number
  auditConfirmedCount: number
  auditRejectedCount: number
  auditInconclusiveCount: number
  auditFindings: AuditFindingRecord[]
  /** Last ledger coverage marker, used only for the no-progress heuristic. */
  auditCoverageMarker?: string
  /** Independent method audit of the last round that finished its work. */
  lastMethodAudit?: MethodAuditResult
}

interface PersistedTaskStore {
  version: number
  tasks: TaskRecord[]
}

/** Checkout state captured just before one attempt, used to attribute its changes. */
interface AttemptBaseline {
  /** Dirty path → change fingerprint, before the attempt. */
  dirty: Map<string, string>
  /** Paths the task already owned before the attempt. */
  owned: Set<string>
  /** Earlier rounds' output files → size and mtime, to catch a round writing into them. */
  roundHistory?: Map<string, string>
}

/** Where one round keeps its outputs, and whether an interrupted attempt of it left some behind. */
interface RoundContext {
  directory: string
  resumingAttempt: boolean
}

type MethodAuditVerdict = 'pass' | 'fail' | 'unavailable'

/** Verdict of the independent method audit AncoderWork runs after a round, in its own runtime. */
interface MethodAuditResult {
  round: number
  verdict: MethodAuditVerdict
  /** Blocking findings: results produced by a forbidden method. Any one of them fails the audit. */
  findings: string[]
  /** Rule breaks that left the results trustworthy; reported to the next round, never blocking. */
  advisories: string[]
}

/** The round's procedure checks, and the post-round snapshot they were computed from. */
interface CollectedChecks {
  checks: RoundChecks
  after: ProcedureSnapshot
}

interface RoundReport {
  exists: boolean
  checked: number
  /** Unchecked step titles, in report order. */
  open: string[]
}

export interface NightTaskServiceOptions {
  storagePath: string
  playbookPath?: string
  auditPlaybookPath?: string
  methodAuditPlaybookPath?: string
  /** Skills OMP can load for a checkout, so a task that names one has it guarded. */
  listSkills?: (cwd: string) => Promise<SkillReference[]>
  quota?: NightTaskQuotaService
  renameSession?: (filePath: string, title: string) => Promise<boolean>
  onTray?: (label: string | null) => void
}

/**
 * Durable serial scheduler for unattended tasks. Tasks run one at a time
 * directly in the user's checkout and commit to its current branch; a goal or
 * loop keeps the single execution slot through its quota and retry waits, so a
 * later task starts only after the earlier one has finished or needs a person.
 * Every model round gets a fresh OMP runtime and keeps its durable progress in
 * the checkout.
 */
export class NightTaskService {
  private readonly tasks = new Map<string, TaskRecord>()
  private readonly listeners = new Set<(tasks: NightTaskSnapshot[]) => void>()
  private activeTaskId: string | undefined
  /** A goal/continuous loop owns the serial slot between its rounds, including quota and retry waits. */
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
    if (!baselineHead) throw new Error('The selected project has no commits yet; commit at least once before scheduling a night task')
    const branch = await this.git.branch(input.cwd)
    if (!branch || branch.startsWith('HEAD')) throw new Error('Check out a branch before scheduling a night task: its fixes are committed to the current branch')
    const verifyCommand = input.verifyCommand === null
      ? undefined
      : input.verifyCommand ?? (await detectVerifyCommand(input.cwd))?.command
    const now = Date.now()
    const status: NightTaskStatus = input.startAt <= now ? 'queued' : 'scheduled'
    const record: TaskRecord = {
      taskId: randomUUID(),
      cwd: input.cwd,
      prompt: input.prompt,
      mode: input.mode,
      workflow: input.workflow,
      startAt: input.startAt,
      maxIterations: input.maxIterations,
      verificationUnavailable: false,
      autoPush: input.autoPush,
      createdAt: now,
      nextRunAt: input.startAt,
      status,
      branch,
      baselineHead,
      lastKnownHead: baselineHead,
      unpushedCommits: false,
      ownedPaths: [],
      skippedPaths: [],
      acknowledgeHead: false,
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
    if (input.budgetMs !== undefined) record.budgetMs = input.budgetMs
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

  /**
   * Resuming is the user's acknowledgement of whatever made the task stop: the
   * next round re-checks the branch, and adopts the current HEAD once even if
   * the recorded history was rewritten in the meantime.
   */
  async resume(taskIdValue: unknown): Promise<NightTaskSnapshot> {
    const task = this.requireTask(taskIdValue)
    if (isTerminal(task.status)) throw new Error('This night task has already reached a terminal state')
    if (task.status === 'running') return snapshot(task)
    task.pauseRequested = false
    task.cancelRequested = false
    task.acknowledgeHead = task.startedAt !== undefined
    task.retryAttempts = 0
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

  /**
   * Forgets a finished task. Only its record goes: the round outputs it left
   * under .ancoder/rounds/ and the commits it made stay in the checkout.
   */
  async delete(taskIdValue: unknown): Promise<void> {
    const task = this.requireTask(taskIdValue)
    // A cancel requested mid-round only becomes terminal once that round has
    // wound down; until then the record still owns a runtime.
    if (!isTerminal(task.status) || this.activeTaskId === task.taskId) {
      throw new Error('Only a finished night task can be deleted. Cancel it first and wait for it to stop.')
    }
    this.tasks.delete(task.taskId)
    if (this.heldTaskId === task.taskId) this.heldTaskId = undefined
    await this.persistAndPublish()
    await rm(join(task.cwd, '.ancoder', `night-task-${task.taskId}.json`), { force: true }).catch(() => undefined)
    await rm(this.procedureStore(task), { recursive: true, force: true }).catch(() => undefined)
  }

  async recheckQuota(taskIdValue: unknown): Promise<NightTaskSnapshot> {
    const task = this.requireTask(taskIdValue)
    if (isTerminal(task.status)) return snapshot(task)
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
        const held = this.heldTask()
        // One task at a time: while a goal/loop is between rounds (even when
        // it is waiting hours for quota), no other task may start.
        const next = held
          ? (runnable(held, now) ? held : undefined)
          : [...this.tasks.values()]
            .filter((task) => runnable(task, now))
            .sort((left, right) => (left.nextRunAt ?? left.startAt) - (right.nextRunAt ?? right.startAt) || left.createdAt - right.createdAt)[0]
        if (!next) break
        if (next.status === 'waiting_quota') {
          await this.applyQuotaProbe(next, false)
          await this.persistAndPublish()
          this.heldTaskId = holdsExecutionSlot(next) ? next.taskId : undefined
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

  private heldTask(): TaskRecord | undefined {
    const held = this.heldTaskId ? this.tasks.get(this.heldTaskId) : undefined
    if (held && holdsExecutionSlot(held)) return held
    this.heldTaskId = undefined
    return undefined
  }

  private async runTaskCycle(task: TaskRecord): Promise<void> {
    if (task.pauseRequested) { this.setStatus(task, 'paused'); await this.persistAndPublish(); return }
    if (task.cancelRequested) { this.finish(task, 'cancelled', 'user-stopped'); await this.persistAndPublish(); return }
    if (budgetExhausted(task)) { this.finish(task, 'budget_exhausted', budgetStopReason(task)); await this.persistAndPublish(); return }

    this.activeTaskId = task.taskId
    const round = task.iteration + 1
    let runtimeId: string | undefined
    let cycleStartedAt: number | undefined
    let usageRecorded = false
    let baseline: AttemptBaseline | undefined
    let procedures: ProcedureSnapshot | undefined
    let roundContext: RoundContext | undefined
    const chargeExecution = (): void => {
      if (cycleStartedAt === undefined) return
      const now = Date.now()
      task.executionElapsedMs += Math.max(0, now - cycleStartedAt)
      cycleStartedAt = now
    }
    try {
      const firstStart = task.startedAt === undefined
      this.setStatus(task, 'running')
      task.startedAt ??= Date.now()
      task.waitStartedAt = undefined
      // A task must be durable before it can own an OMP runtime. Keeping this
      // write inside the try/finally also guarantees a failed write releases
      // the serial slot rather than permanently wedging the scheduler.
      await this.persistAndPublish()
      if (this.applyControlRequest(task)) return
      baseline = await this.prepareCheckout(task, firstStart)
      if (!baseline || this.applyControlRequest(task)) return
      await this.persistAndPublish()

      const model = modelForIteration(task, round)
      const startProbe = await this.probeQuota(false, model)
      if (this.applyControlRequest(task)) return
      if (startProbe?.exhausted) {
        this.enterQuotaWait(task, { message: startProbe.message, resumeAt: startProbe.resumeAt }, model)
        return
      }
      task.latestError = undefined
      // A retry of the same round keeps its directory and continues that
      // attempt; a new round always starts from an empty one.
      const roundDir = roundDirectory(task, round)
      await mkdir(roundDir, { recursive: true })
      roundContext = { directory: roundDir, resumingAttempt: (await readdir(roundDir)).length > 0 }
      baseline.roundHistory = await fingerprintRoundHistory(roundsRoot(task), roundDirectoryName(round))
      procedures = await this.procedureBaseline(task, round)
      cycleStartedAt = Date.now()
      const runtime = await this.manager.startUnattended(model ? { cwd: task.cwd, model } : { cwd: task.cwd }, 'yolo', {
        ...UNATTENDED_EXTRAS,
        appendSystemPromptPath: task.workflow === 'skill-audit' ? this.options.auditPlaybookPath ?? this.options.playbookPath : this.options.playbookPath,
      })
      runtimeId = runtime.runtimeId
      activeRuntime.set(task.taskId, runtimeId)
      if (this.applyControlRequest(task)) return
      if (!runtime.sessionFile) throw new Error('Long-run runtime did not report a session file')
      task.currentSessionFile = runtime.sessionFile
      if (!task.sessionFiles.includes(runtime.sessionFile)) task.sessionFiles = [...task.sessionFiles, runtime.sessionFile].slice(-MAX_SESSION_FILES)
      const outcome = await this.executePrompt(runtimeId, iterationPrompt(task, round, baseline, roundContext, Boolean(procedures)), this.roundTimeoutMs(task))
      if (this.options.renameSession) await this.options.renameSession(runtime.sessionFile, sessionTitle(task, round, outcome.kind)).catch(() => false)
      if (task.currentSessionFile) {
        task.usage = addUsage(task.usage, await readSessionUsage(task.currentSessionFile).catch(() => emptyUsage()))
        usageRecorded = true
      }
      chargeExecution()
      let methodAudit: MethodAuditResult | undefined
      let checks: CollectedChecks | undefined
      if (outcome.kind === 'success' && !task.pauseRequested && !task.cancelRequested) {
        // The round's own runtime is done; the auditor gets a fresh one.
        await this.manager.stop(runtimeId).catch(() => false)
        runtimeId = undefined
        checks = procedures ? await collectRoundChecks(task, roundContext, procedures, runtime.sessionFile).catch(() => undefined) : undefined
        methodAudit = enforceRoundChecks(await this.runMethodAudit(task, round, roundContext, model, runtime.sessionFile, checks?.checks), checks?.checks, task)
        // Procedures that were recorded but could not be compared are never taken on trust.
        if (procedures && !checks) methodAudit = { round, verdict: 'unavailable', findings: ['AncoderWork could not measure what the round changed in its skills and procedures.'], advisories: methodAudit.advisories }
        chargeExecution()
      }
      const guardNote = await this.guardProcedures(task, round, roundContext, outcome, procedures, checks, methodAudit)
      await this.handleOutcome(task, outcome, round, baseline, methodAudit, guardNote)
    } catch (error) {
      chargeExecution()
      if (task.currentSessionFile && !usageRecorded && runtimeId) task.usage = addUsage(task.usage, await readSessionUsage(task.currentSessionFile).catch(() => emptyUsage()))
      // persistAndPublish marks every unsafely persisted task as needing
      // attention. Do not overwrite that state with a retry that would run
      // without a durable record.
      if (task.status !== 'needs_attention' && !isTerminal(task.status)) {
        const outcome = classifyThrownError(error)
        const guardNote = await this.guardProcedures(task, round, roundContext, outcome, procedures, undefined, undefined)
        await this.handleOutcome(task, outcome, round, baseline, undefined, guardNote)
      }
    } finally {
      chargeExecution()
      if (runtimeId) await this.manager.stop(runtimeId).catch(() => false)
      activeRuntime.delete(task.taskId)
      if (this.activeTaskId === task.taskId) this.activeTaskId = undefined
      await this.persistAndPublish().catch(() => undefined)
    }
  }

  /**
   * Checks how the round did its steps, not what it produced: a separate,
   * fresh runtime compares the round's tool-call log and files against the
   * method rules of the procedure the task names. The worker cannot skip it
   * or write its verdict, and an auditor that changes the checkout is not
   * trusted.
   */
  private async runMethodAudit(task: TaskRecord, round: number, context: RoundContext, model: string | undefined, roundSessionFile: string, checks?: RoundChecks): Promise<MethodAuditResult> {
    const verdictPath = join(context.directory, METHOD_AUDIT_FILE)
    const unavailable = (reason: string): MethodAuditResult => ({ round, verdict: 'unavailable', findings: [reason.slice(0, 500)], advisories: [] })
    await rm(verdictPath, { force: true }).catch(() => undefined)
    const before = await this.git.status(task.cwd).catch(() => undefined)
    let auditRuntimeId: string | undefined
    try {
      const runtime = await this.manager.startUnattended(model ? { cwd: task.cwd, model } : { cwd: task.cwd }, 'yolo', {
        ...UNATTENDED_EXTRAS,
        appendSystemPromptPath: this.options.methodAuditPlaybookPath,
      })
      auditRuntimeId = runtime.runtimeId
      activeRuntime.set(task.taskId, auditRuntimeId)
      if (task.pauseRequested || task.cancelRequested) return unavailable('The task was paused or cancelled before the method audit ran.')
      const outcome = await this.executePrompt(auditRuntimeId, methodAuditPrompt(task, round, context, roundSessionFile, checks), METHOD_AUDIT_TIMEOUT_MS)
      if (runtime.sessionFile) {
        task.usage = addUsage(task.usage, await readSessionUsage(runtime.sessionFile).catch(() => emptyUsage()))
        if (!task.sessionFiles.includes(runtime.sessionFile)) task.sessionFiles = [...task.sessionFiles, runtime.sessionFile].slice(-MAX_SESSION_FILES)
        if (this.options.renameSession) await this.options.renameSession(runtime.sessionFile, `${sessionTitle(task, round, 'success')} · 方法审核`).catch(() => false)
      }
      if (outcome.kind !== 'success') return unavailable(`The method audit did not finish (${outcome.kind}${outcome.message ? `: ${outcome.message}` : ''}).`)
    } catch (error) {
      return unavailable(`The method audit could not run: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      if (auditRuntimeId) await this.manager.stop(auditRuntimeId).catch(() => false)
    }
    const after = await this.git.status(task.cwd).catch(() => undefined)
    if (!before || !after || !usableStatus(before) || !usableStatus(after) || !sameFingerprints(dirtyFingerprints(before), dirtyFingerprints(after))) {
      return unavailable('The checkout changed while the method audit ran, so its verdict is not trusted.')
    }
    return readMethodAudit(verdictPath, round)
  }

  /** Where a round's procedure baseline is kept: outside the checkout, beyond the round's reach. */
  private procedureStore(task: Pick<TaskRecord, 'taskId'>, round?: number): string {
    const root = join(dirname(this.options.storagePath), 'night-task-procedures', task.taskId)
    return round === undefined ? root : join(root, roundDirectoryName(round))
  }

  /**
   * The skills and procedures as they stood before this round. A retried or
   * resumed attempt of the same round reuses the baseline its first attempt
   * recorded, so edits an unfinished attempt left behind are still judged.
   */
  private async procedureBaseline(task: TaskRecord, round: number): Promise<ProcedureSnapshot | undefined> {
    const store = this.procedureStore(task, round)
    try {
      const saved = await loadProcedureSnapshot(store)
      if (saved) return saved
      const skills = this.options.listSkills ? await this.options.listSkills(task.cwd).catch(() => []) : []
      const roots = await findProcedureRoots({ cwd: task.cwd, prompt: task.prompt, auditTargetPath: task.auditTargetPath, skills })
      const snapshot = await snapshotProcedures(roots, task.cwd)
      await rm(this.procedureStore(task), { recursive: true, force: true })
      await saveProcedureSnapshot(snapshot, store)
      return snapshot
    } catch {
      return undefined
    }
  }

  /**
   * A procedure change survives only a round that is counted and whose method
   * audit passed. Otherwise — a failed or missing verdict, a timeout, or a
   * cancel — every procedure file goes back to the round's baseline, with the
   * rejected version kept in the round directory. A paused, retried, or
   * interrupted attempt keeps its edits: the same baseline judges its retry.
   */
  private async guardProcedures(task: TaskRecord, round: number, context: RoundContext | undefined, outcome: PromptExecutionOutcome, before: ProcedureSnapshot | undefined, checks: CollectedChecks | undefined, methodAudit: MethodAuditResult | undefined): Promise<string | undefined> {
    if (!before || !context) return undefined
    const counted = (outcome.kind === 'success' || outcome.kind === 'timeout') && !task.pauseRequested && !task.cancelRequested && !this.disposed
    if (!counted && !task.cancelRequested) return undefined
    const notes: string[] = []
    const fixed = checks?.checks.fixedOutputWrites ?? []
    const outside = checks?.checks.outsideWrites ?? []
    if (fixed.length || outside.length) {
      notes.push(`Round ${round} wrote outside its round directory: ${summarizePaths([...fixed, ...outside])}. A later round that finds those files may skip work it never did. Give every skill this round's directory as its output directory; if a skill writes to a fixed location, change it to take an output directory.`)
    }
    try {
      if (counted && methodAudit?.verdict === 'pass') return notes.join('\n\n') || undefined
      const after = checks?.after ?? await resnapshotProcedures(before)
      const changes = diffProcedures(before, after)
      if (!changes.length) return notes.join('\n\n') || undefined
      const rejectedDirectory = join(context.directory, PROCEDURE_REJECTED_DIRECTORY)
      await copyProcedureVersions(after, changes.filter((change) => change.status !== 'removed'), rejectedDirectory)
      const { restored, skipped } = await restoreProcedures(before, after, changes)
      const why = outcome.kind === 'timeout' ? 'the round timed out before it could be audited' : task.cancelRequested ? 'the task was cancelled' : 'its method audit did not pass'
      const kept = skipped.length ? ` ${summarizePaths(skipped)} changed again after the round and were left as they are.` : ''
      notes.unshift(`Round ${round} changed ${changes.length} skill or procedure file(s), and ${why}, so ${restored.length ? `${summarizePaths(restored)} ${restored.length === 1 ? 'was' : 'were'} restored to how the round found ${restored.length === 1 ? 'it' : 'them'}` : 'none could be restored'}.${kept} The rejected versions are in ${rejectedDirectory}. Redo a change only with a reason that holds for every target, and validate it on a held-out target.`)
      return notes.join('\n\n')
    } catch {
      return notes.join('\n\n') || undefined
    } finally {
      await rm(this.procedureStore(task), { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private roundTimeoutMs(task: TaskRecord): number {
    if (task.budgetMs === undefined) return ITERATION_TIMEOUT_MS
    return Math.min(ITERATION_TIMEOUT_MS, Math.max(1_000, task.budgetMs - task.executionElapsedMs))
  }

  private async executePrompt(runtimeId: string, prompt: string, timeoutMs: number): Promise<PromptExecutionOutcome> {
    if (this.manager.runPromptWithOutcome) return this.manager.runPromptWithOutcome(runtimeId, prompt, timeoutMs)
    await this.manager.runPromptToCompletion(runtimeId, prompt, timeoutMs)
    return { kind: 'success' }
  }

  /**
   * Fails closed before any model work if the checkout is not where this task
   * left it, then records which dirty paths already exist. Anything dirty
   * that the task did not create is the user's and is never committed.
   */
  private async prepareCheckout(task: TaskRecord, firstStart: boolean): Promise<AttemptBaseline | undefined> {
    const [branch, head, status] = await Promise.all([
      this.git.branch(task.cwd).catch(() => undefined),
      this.git.headCommit(task.cwd).catch(() => undefined),
      this.git.status(task.cwd).catch((): GitStatus => ({ isRepo: true, files: [], error: 'Git status could not be read' })),
    ])
    const current = branch ?? 'HEAD'
    if (current !== task.branch) {
      this.attention(task, `The checkout is on ${current}, but this task commits to ${task.branch}. Switch back to ${task.branch}, then resume.`)
      return undefined
    }
    if (!head) { this.attention(task, 'Git HEAD could not be read before the round.'); return undefined }
    if (!usableStatus(status)) {
      this.attention(task, 'Git status could not be read completely, so the task cannot tell your uncommitted files from its own. Inspect the checkout, then resume.')
      return undefined
    }
    if (firstStart) {
      await this.git.excludeLocally(task.cwd, '.ancoder/').catch(() => undefined)
      // The task may have been scheduled hours ago: measure its own work from now.
      task.baselineHead = head
      task.lastKnownHead = head
      task.commits = 0
      task.pushedHead = undefined
      task.unpushedCommits = false
      task.pushError = undefined
      task.ownedPaths = []
      task.skippedPaths = []
    } else if (head !== task.lastKnownHead) {
      const fastForward = await this.git.isAncestor(task.cwd, task.lastKnownHead, head).catch(() => false)
      if (!fastForward && !task.acknowledgeHead) {
        this.attention(task, `The history of ${task.branch} changed since the last round (it no longer contains ${task.lastKnownHead.slice(0, 12)}). Nothing was pushed. Inspect the history, then resume to continue from the current HEAD.`)
        return undefined
      }
      // Commits made by someone else between rounds are adopted, never pushed on their own.
      task.lastKnownHead = head
    }
    task.acknowledgeHead = false
    const dirty = dirtyFingerprints(status)
    const owned = new Set(task.ownedPaths.filter((path) => dirty.has(path)))
    if (task.attemptDirtyPaths) {
      // The previous attempt never finished (the app exited mid-round): what
      // became dirty during it is the task's unfinished work, not the user's.
      const before = new Set(task.attemptDirtyPaths)
      for (const path of dirty.keys()) if (!before.has(path)) owned.add(path)
    }
    task.ownedPaths = [...owned].slice(0, MAX_TRACKED_PATHS)
    task.skippedPaths = task.skippedPaths.filter((path) => dirty.has(path))
    task.attemptDirtyPaths = [...dirty.keys()].slice(0, MAX_TRACKED_PATHS)
    return { dirty, owned }
  }

  /**
   * Attributes the attempt's file changes: a path that became dirty during the
   * attempt is the task's; a path that was already dirty stays the user's,
   * and if the attempt changed it anyway it is reported instead of committed.
   */
  private async reconcileOwnership(task: TaskRecord, baseline: AttemptBaseline): Promise<boolean> {
    const status = await this.git.status(task.cwd)
      .catch((): GitStatus => ({ isRepo: true, files: [], error: 'Git status could not be read' }))
    if (!usableStatus(status)) return false
    const now = dirtyFingerprints(status)
    const owned = new Set(task.ownedPaths.filter((path) => now.has(path)))
    const skipped = new Set(task.skippedPaths.filter((path) => now.has(path)))
    for (const [path, print] of now) {
      if (owned.has(path)) continue
      const before = baseline.dirty.get(path)
      if (before === undefined) owned.add(path)
      else if (before !== print) skipped.add(path)
    }
    task.ownedPaths = [...owned].slice(0, MAX_TRACKED_PATHS)
    task.skippedPaths = [...skipped].slice(0, MAX_TRACKED_PATHS)
    task.attemptDirtyPaths = undefined
    return true
  }

  private async handleOutcome(task: TaskRecord, outcome: PromptExecutionOutcome, round: number, baseline: AttemptBaseline | undefined, methodAudit?: MethodAuditResult, guardNote?: string): Promise<void> {
    if (this.disposed) { this.finish(task, 'interrupted', 'interrupted'); return }
    // Whatever the outcome — even a pause mid-round — attribute the files this
    // attempt touched now, before the user can edit anything in the meantime.
    const reconciled = baseline ? await this.reconcileOwnership(task, baseline) : true
    if (task.cancelRequested || outcome.kind === 'cancelled') {
      if (task.cancelRequested) this.finish(task, 'cancelled', 'user-stopped')
      else this.setStatus(task, 'paused')
      return
    }
    if (task.pauseRequested) { this.setStatus(task, 'paused'); return }
    if (!reconciled) {
      this.attention(task, 'Git status could not be read after the round, so its changes cannot be attributed safely. Inspect the checkout, then resume.')
      return
    }
    if (outcome.kind === 'quota' || (outcome.kind === 'retry' && PERSISTENT_RATE_LIMIT.test(outcome.message ?? ''))) {
      const model = modelForIteration(task, round)
      const probe = await this.probeQuota(true, model)
      // Quota calls can be slow. A user pause/cancel during it is authoritative
      // and must never be overwritten by this stale completion callback.
      if (this.applyControlRequest(task) || isTerminal(task.status)) return
      this.enterQuotaWait(task, {
        message: outcome.message ?? probe?.message,
        resumeAt: probe?.exhausted ? probe.resumeAt : undefined,
        hintMs: outcome.retryAfterMs,
      }, model)
      return
    }
    if (outcome.kind === 'attention') {
      this.attention(task, outcome.message ?? 'Task requires attention before it can continue.')
      return
    }
    if (outcome.kind === 'retry' || outcome.kind === 'runtime-failure') {
      task.retryAttempts += 1
      task.latestError = outcome.message ?? 'The task runtime failed before the round completed.'
      if (task.retryAttempts >= MAX_RETRY_ATTEMPTS) {
        this.attention(task, `${task.latestError} (failed ${task.retryAttempts} times in a row)`)
        return
      }
      task.nextRunAt = retryAt(outcome.retryAfterMs ?? retryDelay(task.retryAttempts))
      this.setStatus(task, 'waiting_retry')
      return
    }

    // `success` or `timeout`: the model worked through a round, so it counts.
    task.iteration = round
    task.retryAttempts = 0
    task.quotaRecheckAttempts = 0
    task.quotaModel = undefined
    task.feedback = undefined
    if (outcome.kind === 'timeout') {
      addFeedback(task, `The previous round hit the ${Math.round(this.roundTimeoutMs(task) / 60_000)}-minute limit before it finished. Its unfinished edits are still in the checkout and were not committed; complete or revert them first. If the work does not fit in one round, narrow what a round covers (for example, fewer targets), never the steps performed on it.`)
    }
    if (task.workflow === 'skill-audit') this.recordAuditReviewTraces(task, outcome.subagentTraces ?? [])
    if (methodAudit) task.lastMethodAudit = methodAudit
    if (guardNote) addFeedback(task, guardNote)
    await this.afterRound(task, round, baseline ?? { dirty: new Map(), owned: new Set() }, outcome.kind === 'success', methodAudit)
  }

  private async afterRound(task: TaskRecord, round: number, baseline: AttemptBaseline, allowCommit: boolean, methodAudit?: MethodAuditResult): Promise<void> {
    if (this.applyControlRequest(task)) return
    const previousAudit = auditFindingFingerprint(task)
    const [branch, head] = await Promise.all([
      this.git.branch(task.cwd).catch(() => undefined),
      this.git.headCommit(task.cwd).catch(() => undefined),
    ])
    if ((branch ?? 'HEAD') !== task.branch) {
      this.attention(task, `Round ${round} left the checkout on ${branch ?? 'a detached HEAD'} instead of ${task.branch}; nothing was committed or pushed. Switch back to ${task.branch}, then resume.`)
      return
    }
    if (!head) { this.attention(task, 'Git HEAD could not be read after the round.'); return }
    let madeNewCommits = false
    if (head !== task.lastKnownHead) {
      // The agent committed on its own despite the instructions. Accept that
      // only as a plain fast-forward that leaves the user's files alone.
      if (!await this.git.isAncestor(task.cwd, task.lastKnownHead, head).catch(() => false)) {
        this.attention(task, `Round ${round} rewrote the history of ${task.branch}; nothing was pushed. Inspect the history, then resume to continue from the current HEAD.`)
        return
      }
      const touched = await this.git.changedFilesSince(task.cwd, task.lastKnownHead).catch(() => undefined)
      if (!touched) { this.attention(task, 'The files in the agent-made commit could not be inspected; nothing was pushed.'); return }
      const userFiles = touched.filter((path) => baseline.dirty.has(path) && !baseline.owned.has(path))
      if (userFiles.length) {
        this.attention(task, `Round ${round} committed files that already had your uncommitted changes (${summarizePaths(userFiles)}); nothing was pushed. Inspect the commit, then resume.`)
        return
      }
      task.commits += await this.git.commitsSince(task.cwd, task.lastKnownHead).catch(() => 1)
      task.lastKnownHead = head
      task.unpushedCommits = true
      madeNewCommits = true
    }

    const [plan, audit, report, history] = await Promise.all([
      readPlanProgress(task.cwd),
      task.workflow === 'skill-audit' ? readAuditProgress(task.cwd) : Promise.resolve(undefined),
      readRoundReport(roundDirectory(task, round)),
      baseline.roundHistory ? fingerprintRoundHistory(roundsRoot(task), roundDirectoryName(round)) : Promise.resolve(undefined),
    ])
    const planComplete = plan.exists && plan.total > 0 && plan.checked === plan.total
    const workflowComplete = task.workflow === 'skill-audit' ? audit?.complete === true : planComplete

    // Main-process verification gates every commit and push. Without a
    // command, the agent's own testing (required by the playbook) is all there is.
    let verificationPassed = true
    const pendingWork = task.ownedPaths.length > 0 || madeNewCommits || this.hasUnpushedCommits(task)
    if (task.verifyArgv && (pendingWork || workflowComplete)) {
      const verify = await runVerifyCommand(task.cwd, task.verifyArgv, VERIFY_TIMEOUT_MS)
        .catch((error) => ({ ok: false, output: error instanceof Error ? error.message : String(error), timedOut: false, spawnFailed: true }))
      if (verify.spawnFailed) {
        task.latestError = `The verification command \`${task.verifyCommand}\` could not be started and was turned off for this task: ${verify.output.slice(-500)}`
        task.verifyArgv = undefined
        task.verifyCommand = undefined
        task.verificationUnavailable = true
      } else if (!verify.ok) {
        verificationPassed = false
        task.latestError = `Verification did not pass after round ${round}; nothing was committed or pushed.`
        addFeedback(task, `The verification command \`${task.verifyCommand}\` failed after the previous round, so its changes were not committed. Fix the failure first. Output tail:\n${verify.output.slice(-1_500)}`)
      } else {
        recordFindingVerification(task, verify.output)
      }
    }
    if (this.applyControlRequest(task)) return

    // A round whose steps broke the procedure's method rules, or whose method
    // could not be checked, keeps its changes uncommitted like a failed test run.
    const methodPassed = methodAudit?.verdict === 'pass'
    if (allowCommit && methodAudit && !methodPassed) {
      const findings = methodAudit.findings.slice(0, 5).join('; ') || 'no details'
      task.latestError = methodAudit.verdict === 'fail'
        ? `The independent method audit found round ${round} broke the procedure's method rules; nothing was committed.`
        : `The independent method audit of round ${round} reached no verdict; nothing was committed.`
      addFeedback(task, methodAudit.verdict === 'fail'
        ? `The independent method audit of round ${round} found steps done in a way the procedure forbids, so the round's changes were not committed: ${findings}. Redo those steps with the prescribed method; a helper script may check results but must not produce them.`
        : `The independent method audit of round ${round} could not reach a verdict (${findings}), so the round's changes were not committed. They are still in the checkout.`)
    }
    if (allowCommit && methodAudit?.advisories.length) {
      addFeedback(task, `The independent method audit of round ${round} noted rules that were not followed, though the results still stand: ${methodAudit.advisories.slice(0, 5).join('; ')}. Follow them this round.`)
    }
    if (verificationPassed && allowCommit && methodPassed && task.ownedPaths.length) {
      if (!await this.commitOwnedChanges(task, round)) return
      madeNewCommits = true
    }
    if (verificationPassed) await this.pushIfNeeded(task)
    if (this.applyControlRequest(task)) return

    if (task.skippedPaths.length) {
      addFeedback(task, `These files had the user's uncommitted changes before this task, so your edits to them were not committed: ${summarizePaths(task.skippedPaths)}. Leave them alone.`)
    }
    const touchedRounds = baseline.roundHistory && history ? changedRoundDirectories(baseline.roundHistory, history) : []
    if (touchedRounds.length) {
      addFeedback(task, `Round ${round} changed files in earlier rounds' directories (${summarizePaths(touchedRounds)}). Earlier rounds' outputs are read-only history: write only to your own round directory, and never resume from another round's progress or state files.`)
    }
    const reportPath = join(roundDirectory(task, round), ROUND_REPORT_FILE)
    if (!report.exists) {
      addFeedback(task, `Round ${round} did not write ${reportPath}, so nothing records which steps it actually performed.${task.mode === 'goal' ? ' The goal cannot complete until a round reports every one of its steps done.' : ''}`)
    } else if (report.open.length) {
      const steps = report.open.slice(0, MAX_ROUND_REPORT_STEPS_IN_FEEDBACK).join('; ')
      const more = report.open.length > MAX_ROUND_REPORT_STEPS_IN_FEEDBACK ? ` and ${report.open.length - MAX_ROUND_REPORT_STEPS_IN_FEEDBACK} more` : ''
      addFeedback(task, `Round ${round} ended with steps its report leaves unfinished: ${steps}${more}. ${task.mode === 'goal' ? 'The work they belong to is not done: finish those steps in full, reopening the item in the plan or ledger if it was checked off.' : 'Treat that round\'s results as incomplete; this round runs its own cycle in full.'}`)
    }

    const planMarker = plan.exists ? `${plan.checked}/${plan.total}` : undefined
    const planChanged = planMarker !== task.planMarker
    task.planMarker = planMarker
    const auditCoverageChanged = audit !== undefined && audit.marker !== task.auditCoverageMarker
    if (audit) task.auditCoverageMarker = audit.marker
    const auditProgressChanged = auditFindingFingerprint(task) !== previousAudit || auditCoverageChanged
    const progressed = madeNewCommits || task.ownedPaths.length > 0 || planChanged || auditProgressChanged
    task.noProgressStreak = progressed ? 0 : task.noProgressStreak + 1

    // A checked-off plan is the agent's own claim; the round that closes the
    // goal must also account for every step it set out to do.
    if (task.mode === 'goal' && workflowComplete && roundReportComplete(report) && methodPassed && verificationPassed && task.ownedPaths.length === 0) {
      this.finish(task, 'completed', 'completed')
      return
    }
    if (task.noProgressStreak >= NO_PROGRESS_LIMIT) {
      if (task.mode === 'goal') {
        // A goal stops only when it is met or out of rounds. A stall is a nudge, not a stop.
        addFeedback(task, `The last ${task.noProgressStreak} rounds made no durable progress. If the remaining work is genuinely done and you can cite its evidence, ${task.workflow === 'skill-audit' ? 'write `Audit complete: yes` in .ancoder/night-audit.md' : 'check off the remaining items in .ancoder/plan.md'}; otherwise take a different approach. Never mark work done that no round actually performed.`)
      } else if (task.workflow === 'skill-audit') {
        task.latestError ??= 'The audit made no new coverage or finding-state progress for three complete rounds.'
        this.finish(task, 'completed', 'no-progress')
        return
      }
    }
    if (budgetExhausted(task)) { this.finish(task, 'budget_exhausted', budgetStopReason(task)); return }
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
   * The agent never stages or commits: the main process commits exactly the
   * paths this task changed (`git commit --only`), so neither the user's
   * dirty files nor anything they staged can ride along.
   */
  private async commitOwnedChanges(task: TaskRecord, round: number): Promise<boolean> {
    const paths = task.ownedPaths.filter((path) => !isRuntimePath(path))
    if (!paths.length) return true
    if (paths.length > MAX_COMMIT_PATHS) {
      return this.attention(task, `Round ${round} changed ${paths.length} files, more than the ${MAX_COMMIT_PATHS} an unattended commit may include. Inspect the checkout, then resume.`)
    }
    const message = (await takeCommitMessage(task.cwd)) ?? defaultCommitMessage(task, round)
    try {
      if (!await this.git.stage(task.cwd, paths)) throw new Error('Git did not confirm staging the task changes')
      const result = await this.git.commit(task.cwd, message, paths)
      if (!result.ok) return this.attention(task, `Committing round ${round} failed: ${result.output.slice(-1_000)}`)
      const commit = await this.git.headCommit(task.cwd)
      if (!commit) return this.attention(task, 'The round was committed, but its HEAD could not be recorded; inspect Git before resuming.')
      task.lastKnownHead = commit
      task.commits += 1
      task.unpushedCommits = true
      task.ownedPaths = []
      await rm(join(task.cwd, '.ancoder', 'commit-message.txt'), { force: true }).catch(() => undefined)
      if (task.workflow === 'skill-audit') {
        for (const finding of task.auditFindings) {
          if (finding.verdict === 'confirmed' && !finding.commit) finding.commit = commit
        }
        await appendAuditCommit(task.cwd, round, commit).catch(() => undefined)
      }
      return true
    } catch (error) {
      return this.attention(task, `Committing round ${round} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Task commits that a push has not delivered yet. Commits adopted from someone else never start a push. */
  private hasUnpushedCommits(task: TaskRecord): boolean {
    return task.autoPush && task.unpushedCommits
  }

  /** Push failures never stop the task: the commits stay local and every later round tries again. */
  private async pushIfNeeded(task: TaskRecord): Promise<void> {
    if (!this.hasUnpushedCommits(task)) return
    const result = await this.git.pushBranch(task.cwd, task.branch)
      .catch((error) => ({ ok: false, output: error instanceof Error ? error.message : String(error) }))
    if (result.ok) {
      task.pushedHead = task.lastKnownHead
      task.unpushedCommits = false
      task.pushError = undefined
    } else {
      task.pushError = result.output.slice(-1_000) || 'Git push failed.'
    }
  }

  private async applyQuotaProbe(task: TaskRecord, manual: boolean): Promise<void> {
    const result = await this.probeQuota(true, task.quotaModel ?? modelForIteration(task, task.iteration + 1))
    // A stale probe must not revive a task the user paused or cancelled while
    // the provider command was still running.
    if (this.applyControlRequest(task) || isTerminal(task.status)) return
    if (result?.exhausted) {
      this.enterQuotaWait(task, { message: result.message, resumeAt: result.resumeAt }, task.quotaModel)
      if (manual) task.latestError = result.message ?? task.latestError
      return
    }
    // "Unknown" (e.g. a relay with no usage report) is not "available": make
    // one real attempt, but keep the backoff until a round actually runs.
    if (result && !result.unknown) task.quotaRecheckAttempts = 0
    task.nextRunAt = Date.now()
    this.setStatus(task, 'queued')
  }

  private async probeQuota(force: boolean, model?: string): Promise<QuotaProbeResult | undefined> {
    if (!this.options.quota) return undefined
    try { return await this.options.quota.probe(model, { force }) }
    catch (error) { return { exhausted: false, unknown: true, message: error instanceof Error ? error.message : String(error) } }
  }

  private enterQuotaWait(task: TaskRecord, wait: { message?: string; resumeAt?: number; hintMs?: number }, model?: string): void {
    task.latestError = wait.message ?? 'The model provider reported that its quota is exhausted.'
    task.quotaModel = model
    if (validEpoch(wait.resumeAt)) {
      task.nextRunAt = wait.resumeAt
    } else if (wait.hintMs !== undefined && Number.isFinite(wait.hintMs) && wait.hintMs >= 1_000 && wait.hintMs <= MAX_QUOTA_HINT_MS) {
      task.nextRunAt = Date.now() + wait.hintMs
    } else {
      task.quotaRecheckAttempts += 1
      task.nextRunAt = Date.now() + quotaRecheckDelay(task.quotaRecheckAttempts)
    }
    this.setStatus(task, 'waiting_quota')
  }

  /**
   * Records completed reviewer subagent calls as the evidence behind the
   * finding counts. A malformed review never stops the night; it is noted for
   * the next round to redo.
   */
  private recordAuditReviewTraces(task: TaskRecord, traces: readonly PromptSubagentTrace[]): void {
    const findings = new Map(task.auditFindings.map((finding) => [finding.issueId, finding]))
    const unreviewed: string[] = []
    for (const trace of traces) {
      const issueId = auditReviewerIssueId(trace.args)
      if (!issueId) continue
      const review = trace.isError ? undefined : parseAuditReviewResult(trace.result)
      if (!review || review.issueId !== issueId) {
        unreviewed.push(issueId)
        continue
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
      if (previous && previous.verdict === finding.verdict) {
        if (previous.verification) finding.verification = previous.verification
        if (previous.commit) finding.commit = previous.commit
      }
      findings.set(finding.issueId, finding)
    }
    task.auditFindings = [...findings.values()]
      .sort((left, right) => left.issueId.localeCompare(right.issueId))
      .slice(0, MAX_AUDIT_FINDINGS)
    refreshAuditFindingCounts(task)
    if (unreviewed.length) {
      addFeedback(task, `The independent review for ${[...new Set(unreviewed)].join(', ')} did not return the reviewer's structured result. Review ${unreviewed.length === 1 ? 'it' : 'them'} again with the night-audit-reviewer agent before repairing.`)
    }
  }

  private finish(task: TaskRecord, status: NightTaskStatus, reason: LongRunStopReason): void {
    task.stopReason = reason
    this.setStatus(task, status)
  }

  private attention(task: TaskRecord, message: string): false {
    task.latestError = message
    this.setStatus(task, 'needs_attention')
    return false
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

  private setStatus(task: TaskRecord, status: NightTaskStatus): void {
    const was = task.status
    if (this.heldTaskId === task.taskId && !SLOT_HOLDING_STATUSES.has(status) && status !== 'running') this.heldTaskId = undefined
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
    // While a task holds the slot, only its own next run matters; waking for
    // another task's due time would just spin.
    const held = this.heldTask()
    const due = (held ? [held] : [...this.tasks.values()])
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
          ? 'used all its rounds'
          : 'needs attention'
      new Notification({
        title: `AncoderWork: night task ${label}`,
        body: `${task.prompt.slice(0, 180)} · round ${task.iteration}/${task.maxIterations}`,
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
const SLOT_HOLDING_STATUSES = new Set<NightTaskStatus>(['queued', 'waiting_quota', 'waiting_retry'])

function parseCreateOptions(raw: unknown): ParsedCreateOptions {
  const options = requireRecord(raw, 'options')
  const cwd = requireString(options.cwd, 'cwd', { min: 1, max: MAX_TASK_PATH_CHARS, trim: true })
  const prompt = requireString(options.prompt, 'prompt', { min: 1, max: MAX_TASK_PROMPT_CHARS })
  const mode = options.mode === 'goal' || options.mode === 'loop' || options.mode === 'interval-loop' ? options.mode : 'goal'
  const workflow = options.workflow === 'skill-audit' ? 'skill-audit' : 'general'
  const startAt = parseStartAt(options.startAt)
  const repeatIntervalMs = options.repeatIntervalMs === undefined || options.repeatIntervalMs === null ? undefined : boundedInteger(options.repeatIntervalMs, 'repeatIntervalMs', 60_000, 365 * 24 * 60 * 60_000)
  if (mode === 'interval-loop' && repeatIntervalMs === undefined) throw new TypeError('repeatIntervalMs is required for interval-loop tasks')
  const budgetMs = options.budgetMs === undefined || options.budgetMs === null ? undefined : boundedInteger(options.budgetMs, 'budgetMs', MIN_BUDGET_MS, MAX_BUDGET_MS)
  const maxIterations = options.maxIterations === undefined ? DEFAULT_MAX_ITERATIONS : boundedInteger(options.maxIterations, 'maxIterations', MIN_ITERATIONS, MAX_ITERATIONS)
  const maxCostUsd = optionalCost(options.maxCostUsd)
  const model = concreteModel(optionalString(options.model, 'model', 256))
  const executionModel = concreteModel(optionalString(options.executionModel, 'executionModel', 256))
  const verifyCommand = options.verifyCommand === null ? null : optionalString(options.verifyCommand, 'verifyCommand', 2_000)
  if (verifyCommand) parseVerifyCommand(verifyCommand)
  if (options.autoPush !== undefined && typeof options.autoPush !== 'boolean') throw new TypeError('autoPush must be a boolean')
  const auditTargetPath = normalizeAuditTarget(optionalString(options.auditTargetPath, 'auditTargetPath', MAX_TASK_PATH_CHARS))
  return { cwd, prompt, mode, workflow, startAt, repeatIntervalMs, budgetMs, maxIterations, maxCostUsd, model, executionModel, verifyCommand, auditTargetPath, autoPush: options.autoPush === true }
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
    const lastKnownHead = optionalString(value.lastKnownHead, 'lastKnownHead', 512) ?? baselineHead
    const task: TaskRecord = {
      taskId, cwd, prompt, mode, workflow,
      startAt,
      maxIterations: boundedInteger(value.maxIterations, 'maxIterations', MIN_ITERATIONS, MAX_ITERATIONS),
      verificationUnavailable: value.verificationUnavailable === true,
      autoPush: value.autoPush === true,
      createdAt: finiteNumber(value.createdAt) ?? Date.now(),
      status,
      branch: optionalString(value.branch, 'branch', 512) ?? 'HEAD',
      baselineHead,
      lastKnownHead,
      unpushedCommits: value.unpushedCommits === true,
      ownedPaths: parsePathList(value.ownedPaths),
      skippedPaths: parsePathList(value.skippedPaths),
      acknowledgeHead: value.acknowledgeHead === true,
      ...(Array.isArray(value.attemptDirtyPaths) ? { attemptDirtyPaths: parsePathList(value.attemptDirtyPaths) } : {}),
      iteration: nonNegativeInteger(value.iteration),
      commits: nonNegativeInteger(value.commits),
      usage: parseUsage(value.usage),
      executionElapsedMs: nonNegativeInteger(value.executionElapsedMs),
      waitingQuotaMs: nonNegativeInteger(value.waitingQuotaMs),
      waitingIntervalMs: nonNegativeInteger(value.waitingIntervalMs),
      sessionFiles: Array.isArray(value.sessionFiles) ? value.sessionFiles.filter((entry): entry is string => typeof entry === 'string' && entry.length <= MAX_TASK_PATH_CHARS).slice(-MAX_SESSION_FILES) : [],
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
    const budgetMs = value.budgetMs === undefined || value.budgetMs === null ? undefined : boundedInteger(value.budgetMs, 'budgetMs', MIN_BUDGET_MS, MAX_BUDGET_MS)
    const maxCostUsd = optionalCost(value.maxCostUsd)
    const model = concreteModel(optionalString(value.model, 'model', 256))
    const executionModel = concreteModel(optionalString(value.executionModel, 'executionModel', 256))
    const startedAt = finiteNumber(value.startedAt)
    const nextRunAt = finiteNumber(value.nextRunAt)
    const stopReason = validStopReason(value.stopReason) ? value.stopReason : undefined
    const waitStartedAt = finiteNumber(value.waitStartedAt)
    const currentSessionFile = optionalString(value.currentSessionFile, 'currentSessionFile', MAX_TASK_PATH_CHARS)
    const latestError = optionalString(value.latestError, 'latestError', 4_000)
    const feedback = optionalString(value.feedback, 'feedback', MAX_FEEDBACK_CHARS * 2)
    const pushedHead = optionalString(value.pushedHead, 'pushedHead', 512)
    const pushError = optionalString(value.pushError, 'pushError', 4_000)
    const quotaModel = optionalString(value.quotaModel, 'quotaModel', 256)
    const planMarker = optionalString(value.planMarker, 'planMarker', 64)
    const auditCoverageMarker = optionalString(value.auditCoverageMarker, 'auditCoverageMarker', 4_000)
    const lastMethodAudit = parseStoredMethodAudit(value.lastMethodAudit)
    if (lastMethodAudit) task.lastMethodAudit = lastMethodAudit
    if (auditTargetPath) task.auditTargetPath = auditTargetPath
    if (repeatIntervalMs !== undefined) task.repeatIntervalMs = repeatIntervalMs
    if (budgetMs !== undefined) task.budgetMs = budgetMs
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
    if (feedback) task.feedback = feedback
    if (pushedHead) task.pushedHead = pushedHead
    if (pushError) task.pushError = pushError
    if (quotaModel) task.quotaModel = quotaModel
    if (planMarker) task.planMarker = planMarker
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
    commits: task.commits,
    autoPush: task.autoPush,
    pushState: pushState(task),
    pushError: task.pushError,
    skippedPaths: task.skippedPaths.slice(0, MAX_PROTECTED_PATHS_IN_PROMPT),
    verifyCommand: task.verifyCommand,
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
    roundDirectory: latestRoundDirectory(task),
    methodAudit: task.lastMethodAudit ? { round: task.lastMethodAudit.round, verdict: task.lastMethodAudit.verdict } : undefined,
    currentPhase: phaseForTask(task),
    latestError: task.latestError,
    auditTargetPath: task.auditTargetPath,
    auditIssueCount: task.auditIssueCount,
    auditConfirmedCount: task.auditConfirmedCount,
    auditRejectedCount: task.auditRejectedCount,
    auditInconclusiveCount: task.auditInconclusiveCount,
    stopReason: task.stopReason,
  }
}

function pushState(task: TaskRecord): NightTaskPushState {
  if (!task.autoPush) return 'off'
  if (task.commits === 0) return 'idle'
  if (!task.unpushedCommits) return 'pushed'
  return task.pushError ? 'failed' : 'pending'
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

/** Main-process record of a commit, appended to the (never committed) audit ledger. */
async function appendAuditCommit(cwd: string, round: number, commit: string): Promise<void> {
  if (!/^[0-9a-f]{4,64}$/i.test(commit)) throw new Error('Git returned an invalid commit id')
  const line = `\nCommit: ${commit}\nCommit round: ${round}\n`
  await mkdir(join(cwd, '.ancoder'), { recursive: true })
  await appendFile(join(cwd, '.ancoder', 'night-audit.md'), line, 'utf8')
}

/** The agent's message for this round's commit, if it left one; runtime state is never committed. */
async function takeCommitMessage(cwd: string): Promise<string | undefined> {
  let text: string
  try { text = await readFile(join(cwd, '.ancoder', 'commit-message.txt'), 'utf8') } catch { return undefined }
  const cleaned = text.replace(/\0/g, '').replace(/\r\n?/g, '\n').trim().slice(0, MAX_COMMIT_MESSAGE_CHARS)
  const [subject = '', ...body] = cleaned.split('\n')
  const line = subject.trim().slice(0, 200)
  if (!line) return undefined
  const rest = body.join('\n').trim()
  return rest ? `${line}\n\n${rest}` : line
}

function defaultCommitMessage(task: TaskRecord, round: number): string {
  const short = task.prompt.replace(/\s+/g, ' ').trim().slice(0, 60)
  return task.workflow === 'skill-audit'
    ? `audit: 修复第 ${round} 轮确认的问题`
    : `夜间任务第 ${round} 轮：${short}`
}

/** The composer's "Auto" choice means OMP's own default model, as it does for chat sessions. */
function concreteModel(model: string | undefined): string | undefined {
  return model === 'auto' ? undefined : model
}

/** The first round uses the planner model; later rounds use the execution model. */
function modelForIteration(task: Pick<TaskRecord, 'model' | 'executionModel'>, round: number): string | undefined {
  return round <= 1 ? task.model : task.executionModel ?? task.model
}

/**
 * The per-round instructions. Every round is a fresh runtime that knows only
 * this text and the checkout, so it carries no round cap or "do as little as
 * possible" framing: the scope of a round is set here, and the steps within
 * it are never negotiable.
 */
function iterationPrompt(task: TaskRecord, round: number, baseline: AttemptBaseline, context: RoundContext, proceduresGuarded = true): string {
  const userFiles = [...baseline.dirty.keys()].filter((path) => !baseline.owned.has(path) && !isRuntimePath(path))
  const protectedFiles = userFiles.length
    ? `\n\nThese files already had the user's own uncommitted changes before this task. Do not edit them: ${userFiles.slice(0, MAX_PROTECTED_PATHS_IN_PROMPT).join(', ')}${userFiles.length > MAX_PROTECTED_PATHS_IN_PROMPT ? ` and ${userFiles.length - MAX_PROTECTED_PATHS_IN_PROMPT} more` : ''}.`
    : ''
  const verification = task.verifyCommand ? `runs \`${task.verifyCommand}\` and, if it passes, ` : ''
  const git = `You are working directly in the user's checkout at ${task.cwd}, on branch ${task.branch}. Do not stage, commit, push, switch branches, or rewrite Git history, even if the task description asks you to commit: after this round AncoderWork ${verification}commits your changes to ${task.branch}${task.autoPush ? ' and pushes them' : ''}. Write a concise commit message for this round's change to .ancoder/commit-message.txt (a subject line under 72 characters, optionally a blank line and a short body). Files under .ancoder/ are task state and are never committed.${protectedFiles}`
  const rules = roundRules(context, task.workflow, proceduresGuarded)
  const feedback = task.feedback ? `\n\nNotes from the previous round:\n${task.feedback}` : ''
  if (task.workflow === 'skill-audit') {
    const target = task.auditTargetPath ? `Audit target (relative to the checkout): ${task.auditTargetPath}` : 'Audit the target described in the task.'
    return `The persistent task objective is:\n\n${task.prompt}\n\n${target}\n\nThis is round ${round} of an unattended skill audit. Cover one audit area, or repair one confirmed issue, completely, then stop.\n\n${git}\n\n${rules}\n\nUse .ancoder/night-audit.md as the durable audit ledger. Record every suspected issue in its own section headed \`Issue ID: ISSUE-<number>\`. Where practical, write a test case that demonstrates the issue. For every suspected issue, call a separate native OMP task subagent using the named night-audit-reviewer agent; its task text must contain the exact marker AUDIT_ISSUE_ID: ISSUE-<number> and it must return the agent's declared structured result. The reviewer independently reproduces and classifies the finding (it may run tests, but does not edit files). Repair only issues the reviewer confirmed, keep each repair minimal, and run the relevant tests. Record the reviewer's verdict and your test evidence in the issue section. When the stated audit scope is fully covered, write \`Audit complete: yes\` in the ledger. Do not claim broad standards compliance; report only the evidence you actually collected.${feedback}`
  }
  if (task.mode === 'goal') {
    return `The task is:\n\n${task.prompt}\n\nThis is round ${round} of an unattended goal task. Complete one item of the plan in full, then stop.\n\n${git}\n\n${rules}\n\nRead .ancoder/plan.md. If it does not exist, write a checklist of independently verifiable items that together reach the goal (\`- [ ] \` items) and stop. Size each item so one round can finish it: one run of a skill or other multi-step procedure is a single item, from its first step to its last, and is never split across items or rounds. Otherwise complete the first unchecked item in full, run the relevant tests, check it off only when it is actually done, and stop. When every item is checked, the goal is complete. Do not ask questions; this task is unattended.${feedback}`
  }
  const scheduled = task.mode === 'interval-loop' ? 'scheduled ' : ''
  return `The task is:\n\n${task.prompt}\n\nThis is ${scheduled}round ${round} of an unattended loop task. Run one complete cycle of the task, then stop.\n\n${git}\n\n${rules}\n\nEach round is one complete, independent cycle: carry out the whole task, from its first step to its last. Earlier cycles are history, not progress. Run every step again in this round, including any skill the task uses, and write its outputs to this round's directory. Fixes that earlier rounds committed are already in the checkout. Do not use .ancoder/plan.md. Do not ask questions; this task is unattended.${feedback}`
}

/** Instructions for the separate method-audit runtime; its playbook carries the full procedure. */
function methodAuditPrompt(task: TaskRecord, round: number, context: RoundContext, roundSessionFile: string, checks?: RoundChecks): string {
  return `METHOD AUDIT for round ${round} of an unattended night task.

The task description the round was given:

${task.prompt}

Checkout: ${task.cwd}
Round directory: ${context.directory}
Round report: ${join(context.directory, ROUND_REPORT_FILE)}
Round session log (JSONL of every tool call the round made): ${roundSessionFile}

Check how the round carried out each step against the method rules of the task and of every skill, playbook, or procedure it names. A step fails when its result was produced in a way the procedure forbids, such as a script generating conclusions the procedure says must come from reading and reasoning; helper scripts that only check, count, search, or reformat are allowed. Trust the session log over the round's own report. Rate each finding: "blocking" when a result was produced by a forbidden method or its evidence cannot be trusted, "advisory" when the results were still derived as prescribed but an ordering, bookkeeping, or quality rule was not followed; only blocking findings fail the audit. Write your verdict as JSON ({"verdict": "pass" | "fail", "requirements": [...], "findings": [{"severity": "blocking" | "advisory", "step", "requirement", "evidence"}]}) to ${join(context.directory, METHOD_AUDIT_FILE)} and change nothing else.${procedureCheckSection(context, checks)}`
}

/** What the main process measured about the round's procedures, for the auditor to judge. */
function procedureCheckSection(context: RoundContext, checks: RoundChecks | undefined): string {
  if (!checks) return ''
  const lines: string[] = [`\n\nPROCEDURE CHECKS (measured by AncoderWork, also in ${join(context.directory, ROUND_CHECKS_FILE)}):`]
  if (checks.procedureChanges.length) {
    lines.push('The round changed these skill or procedure files. Judge how the round did its steps against the pre-round copies, never against the edited files, and review each change as the playbook\'s "Procedure changes" section says:')
    for (const change of checks.procedureChanges.slice(0, 40)) {
      const copy = checks.beforeCopies[change.path]
      const kind = change.data ? 'test data' : change.instruction ? 'instructions' : 'code'
      lines.push(`- ${change.path} (${change.status}, ${kind})${copy ? `; before the round: ${copy}` : ''}`)
    }
    if (checks.procedureChanges.length > 40) lines.push(`- and ${checks.procedureChanges.length - 40} more`)
    lines.push(checks.overfitCandidates.length
      ? `Names the round added to the instructions that also occur in its own outputs or the files it read (possible overfitting to this target): ${checks.overfitCandidates.join(', ')}`
      : 'No name added to the instructions also occurs in the round\'s outputs or the files it read.')
    lines.push(`Files under ${join(context.directory, HOLDOUT_DIRECTORY)} (held-out validation): ${checks.holdoutFiles}`)
  } else {
    lines.push('The round changed no skill or procedure file.')
  }
  if (checks.snapshotIncomplete) lines.push('Some procedure files were too large or too many to record, so changes to them were not measured.')
  if (checks.fixedOutputWrites.length) lines.push(`Fixed output locations the procedure names that changed during the round (outputs belong in the round directory): ${checks.fixedOutputWrites.join(', ')}`)
  if (checks.outsideWrites.length) lines.push(`Files the round wrote outside the checkout: ${checks.outsideWrites.join(', ')}`)
  return lines.join('\n')
}

/**
 * Measures what the round did to its procedures, from outside the round:
 * changed files and their pre-round copies, names taken from the target,
 * held-out validation outputs, and writes to fixed or outside locations.
 */
async function collectRoundChecks(task: TaskRecord, context: RoundContext, before: ProcedureSnapshot, sessionFile: string): Promise<CollectedChecks> {
  const after = await resnapshotProcedures(before)
  const procedureChanges = diffProcedures(before, after)
  const beforeCopies = await copyProcedureVersions(before, procedureChanges.filter((change) => change.status !== 'added'), join(context.directory, PROCEDURE_BEFORE_DIRECTORY))
  const activity = await sessionFileActivity(sessionFile, task.cwd)
  const corpus = [...await roundOutputFiles(context.directory), ...activity.reads]
  const checks: RoundChecks = {
    procedureRoots: before.roots,
    procedureChanges,
    beforeCopies,
    snapshotIncomplete: after.incomplete,
    overfitCandidates: procedureChanges.length ? await overfitCandidates(before, after, procedureChanges, corpus) : [],
    holdoutFiles: await countFiles(join(context.directory, HOLDOUT_DIRECTORY)),
    fixedOutputWrites: changedOutputLocations(before, after),
    outsideWrites: outsideWrites(activity.writes, task.cwd, before.roots),
  }
  await writeFile(join(context.directory, ROUND_CHECKS_FILE), `${JSON.stringify(checks, null, 2)}\n`, 'utf8').catch(() => undefined)
  return { checks, after }
}

/**
 * Checks the main process decides itself rather than trusting the auditor
 * with: a round that changed what a procedure does must have run the changed
 * procedure on a held-out target. Skill audits validate repairs with tests.
 */
function enforceRoundChecks(audit: MethodAuditResult, checks: RoundChecks | undefined, task: Pick<TaskRecord, 'workflow'>): MethodAuditResult {
  if (!checks || task.workflow === 'skill-audit') return audit
  const behaviorChanges = checks.procedureChanges.filter((change) => !change.data)
  if (!behaviorChanges.length || checks.holdoutFiles > 0) return audit
  const finding = `Held-out validation — a changed procedure must be run on a target it was not tuned on — the round changed ${summarizePaths(behaviorChanges.map((change) => change.path))} but wrote nothing under ${HOLDOUT_DIRECTORY}/ in its round directory`
  return {
    ...audit,
    verdict: audit.verdict === 'unavailable' ? 'unavailable' : 'fail',
    findings: [finding, ...audit.findings].slice(0, MAX_METHOD_AUDIT_FINDINGS),
  }
}

/** Output isolation, step completeness, and the round report: the same for every workflow. */
function roundRules(context: RoundContext, workflow: NightTaskWorkflow, proceduresGuarded: boolean): string {
  const resuming = context.resumingAttempt
    ? '\n\nThis directory already holds files from an interrupted attempt of this same round. Continue that attempt, re-checking which of its steps are really finished.'
    : ''
  return `Round directory: ${context.directory}

This directory belongs to this round alone. Everything the round produces as output goes under it: generated reports and files, logs, intermediate results, and any progress or state files a skill or tool keeps. When a skill or tool takes an output directory, give it this directory or a subdirectory of it, never a fixed or shared location. Changes to the project itself (source, skills, tests) still go where they belong in the checkout. The other round-* folders beside it belong to earlier rounds and are read-only history. You may read them to compare results, but never write into them, and never resume from, continue, or copy their progress or state files. A step is done only if this round did it.${resuming}

Carry out every step the task defines, and every step of any skill, playbook, or procedure it tells you to use, completely and in order. Do not skip, merge, sample, or shorten steps. Do not substitute an earlier result or an estimate for a step's actual work, and do not mark a step done without its evidence. If the work is too large for one round, narrow what the round covers (for example, fewer targets), never the steps performed on it. If your context is compacted or you lose track, re-read the task, the skill's instructions, and your round report before continuing.

Use the method each step prescribes. When the task, a skill, or a playbook says how a step must be done (for example, that conclusions must come from reading the code and reasoning rather than from a script), do it that way. A helper script may check, count, search, or reformat results; it must not produce results the procedure says to derive yourself. After the round, AncoderWork runs a separate, independent auditor that compares how each step was actually done, from this round's files and its tool-call log, against the procedure's method rules. The round's changes are committed only if that audit passes.

Keep ${join(context.directory, ROUND_REPORT_FILE)} current while you work. Before starting, list the steps this round will perform (the task's steps and the stages of any skill it runs) as \`- [ ] \` items, in order. Change an item to \`- [x] \` only once it is done, and add its evidence: files written, commands run, and what they showed. If a step cannot be finished, leave it unchecked and say why. AncoderWork reads this report after the round, and a goal cannot complete while the latest round's report is missing or has unchecked steps.

${procedureChangeRules(context, workflow, proceduresGuarded)}`
}

/** How a round may change a skill or procedure, including one it is told to fix. */
function procedureChangeRules(context: RoundContext, workflow: NightTaskWorkflow, proceduresGuarded: boolean): string {
  const guard = proceduresGuarded
    ? 'AncoderWork recorded every skill and procedure before this round. The auditor judges this round against that recorded version, not your edits, and any change you make to a skill or procedure is put back unless the audit passes.'
    : 'The auditor judges this round against each procedure as it stood when the round began, not against your edits.'
  const holdout = workflow === 'skill-audit'
    ? 'Validate every repair with a test that fails without it.'
    : `If this round changes what a skill or procedure does, then before finishing, run the changed procedure end to end, every step, on a held-out target: one the task does not name, that you did not tune it on, and of the same kind (for example, another module under the same source root; if the task lists held-out targets, use one of those). Write that run's outputs under ${join(context.directory, HOLDOUT_DIRECTORY)} and record the held-out target, its steps, and how its results compare in the round report. A procedure change with nothing under that directory is not committed.`
  return `Changing a skill or procedure. ${guard} A change must make the procedure right for every target it is meant for, not for the one in front of you. Do not add names, paths, values, or examples taken from the target you ran it on: describe the pattern generically or use a placeholder such as <Module>. Do not special-case one target. Do not drop, merge, shorten, sample, or make optional any step or method rule, or lower a quality bar, unless it is wrong for every target; then state why in the round report. Test data and eval cases may name their own fixtures; instructions may not. ${holdout}`
}

function sessionTitle(task: TaskRecord, round: number, outcome: PromptExecutionKind): string {
  const short = task.prompt.trim().split(/\s+/).slice(0, 6).join(' ').slice(0, 40) || 'night task'
  const suffix = outcome === 'quota' ? ' · 等待额度' : outcome === 'retry' || outcome === 'runtime-failure' ? ' · 重试' : ''
  return `${short} · 夜间第 ${round} 轮${suffix}`
}

function addFeedback(task: TaskRecord, note: string): void {
  task.feedback = (task.feedback ? `${task.feedback}\n\n${note}` : note).slice(-MAX_FEEDBACK_CHARS)
}

function isTerminal(status: NightTaskStatus): boolean {
  return status === 'completed' || status === 'budget_exhausted' || status === 'cancelled'
}

function runnable(task: TaskRecord, now: number): boolean {
  if (!['scheduled', 'queued', 'waiting_quota', 'waiting_retry', 'waiting_interval'].includes(task.status)) return false
  return task.nextRunAt !== undefined && task.nextRunAt <= now
}

function holdsExecutionSlot(task: TaskRecord): boolean {
  return task.mode !== 'interval-loop' && task.startedAt !== undefined && SLOT_HOLDING_STATUSES.has(task.status)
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
  if (task.status === 'interrupted') return 'Interrupted; resume manually after checking the checkout'
  if (task.status === 'needs_attention') return 'Needs manual attention before it can continue'
  if (task.workflow === 'skill-audit' && task.status === 'running') return 'Auditing, independently reviewing findings, and repairing'
  if (task.status === 'running') return 'Executing the next round'
  return undefined
}

/** Rounds are the budget. Legacy time/spend caps apply only to tasks that were created with one. */
function budgetExhausted(task: TaskRecord): boolean {
  if (task.iteration >= task.maxIterations) return true
  if (task.budgetMs !== undefined && task.executionElapsedMs >= task.budgetMs) return true
  return task.maxCostUsd !== undefined && task.usage.unpricedRequests === 0 && task.usage.costUsd >= task.maxCostUsd
}

function nextIntervalAt(anchor: number, interval: number, now: number): number {
  const elapsed = Math.max(0, now - anchor)
  return anchor + (Math.floor(elapsed / interval) + 1) * interval
}

function usableStatus(status: GitStatus): boolean {
  return status.isRepo && status.truncated !== true && !status.error
}

/** Dirty path → a cheap change fingerprint, so a later edit to an already-dirty file is noticed. */
function dirtyFingerprints(status: GitStatus): Map<string, string> {
  const prints = new Map<string, string>()
  for (const file of status.files) {
    if (isRuntimePath(file.path) || file.path.length > MAX_TASK_PATH_CHARS) continue
    const part = `${file.staged ? 'I' : 'W'}${file.status}:${file.additions}:${file.deletions}`
    prints.set(file.path, prints.has(file.path) ? `${prints.get(file.path)}|${part}` : part)
  }
  return prints
}

function retryDelay(attempt: number): number { return RETRY_DELAYS_MS[Math.min(Math.max(0, attempt - 1), RETRY_DELAYS_MS.length - 1)] }
function quotaRecheckDelay(attempt: number): number { return QUOTA_RECHECK_DELAYS_MS[Math.min(Math.max(0, attempt - 1), QUOTA_RECHECK_DELAYS_MS.length - 1)] }
function retryAt(delayMs: number): number { return Date.now() + Math.max(1_000, Math.min(delayMs, 30 * 60_000)) }
function validEpoch(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value) && value > Date.now() + 1_000 && value < Date.now() + 400 * 24 * 60 * 60_000 }
function finiteNumber(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) ? value : undefined }
function nonNegativeInteger(value: unknown): number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0 }
function boundedInteger(value: unknown, label: string, min: number, max: number): number { if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) throw new TypeError(`${label} must be an integer between ${min} and ${max}`); return Number(value) }
function optionalString(value: unknown, label: string, max: number): string | undefined { if (value === undefined || value === null || value === '') return undefined; return requireString(value, label, { min: 1, max, trim: true }) }
function parsePathList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0 && entry.length <= MAX_TASK_PATH_CHARS))].slice(0, MAX_TRACKED_PATHS)
}
function normalizeAuditTarget(value: string | undefined): string | undefined {
  if (!value) return undefined
  const normalized = value.replace(/\\/g, '/')
  if (/^(?:\/|[A-Za-z]:\/)/.test(normalized)) throw new TypeError('auditTargetPath must be relative to the project')
  const segments = normalized.split('/').filter((segment) => segment && segment !== '.')
  if (segments.some((segment) => segment === '..')) throw new TypeError('auditTargetPath must not leave the project')
  return segments.join('/') || undefined
}
function optionalCost(value: unknown): number | undefined { if (value === undefined || value === null) return undefined; if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_COST_USD) throw new TypeError(`maxCostUsd must be a number between 0 and ${MAX_COST_USD}`); return value }
function parseStartAt(value: unknown): number { if (value === undefined || value === null) return Date.now(); if (typeof value === 'number' && Number.isFinite(value)) return Math.max(Date.now(), value); if (typeof value === 'string') { const parsed = Date.parse(value); if (Number.isFinite(parsed)) return Math.max(Date.now(), parsed) } throw new TypeError('startAt must be a valid ISO timestamp or epoch milliseconds') }
function validStatus(value: unknown): value is NightTaskStatus { return value === 'scheduled' || value === 'queued' || value === 'running' || value === 'waiting_interval' || value === 'waiting_quota' || value === 'waiting_retry' || value === 'paused' || value === 'interrupted' || value === 'needs_attention' || value === 'completed' || value === 'budget_exhausted' || value === 'cancelled' }
function validStopReason(value: unknown): value is LongRunStopReason { return value === 'completed' || value === 'budget' || value === 'cost-budget' || value === 'no-progress' || value === 'same-error' || value === 'test-only-loop' || value === 'runtime-failure' || value === 'user-stopped' || value === 'interrupted' }
function parseUsage(value: unknown): IterationUsage { const raw = isRecord(value) ? value : {}; return { costUsd: nonNegativeNumber(raw.costUsd), inputTokens: nonNegativeNumber(raw.inputTokens), outputTokens: nonNegativeNumber(raw.outputTokens), cacheReadTokens: nonNegativeNumber(raw.cacheReadTokens), cacheWriteTokens: nonNegativeNumber(raw.cacheWriteTokens), unpricedRequests: nonNegativeInteger(raw.unpricedRequests) } }
function nonNegativeNumber(value: unknown): number { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0 }
function classifyThrownError(error: unknown): PromptExecutionOutcome { const message = error instanceof Error ? error.message : String(error); const normalized = message.toLowerCase(); if (/(rate.?limit|quota|usage limit|too many requests|429)/.test(normalized)) return { kind: 'quota', message }; if (/(auth|login|permission|forbidden|unauthori[sz]ed|billing)/.test(normalized)) return { kind: 'attention', message }; return { kind: 'runtime-failure', message } }

/** Task bookkeeping (`.ancoder/`, at any depth) is never attributed to or committed by a task. */
function isRuntimePath(path: string): boolean {
  return /(?:^|\/)\.ancoder(?:\/|$)/.test(path.replace(/\\/g, '/'))
}

/**
 * Each counted round writes its outputs to its own directory under
 * `.ancoder/` (never committed), so no round can resume, overwrite, or mix
 * with another round's results.
 */
function roundsRoot(task: Pick<TaskRecord, 'cwd' | 'taskId'>): string {
  return join(task.cwd, '.ancoder', 'rounds', task.taskId.slice(0, 8))
}

function roundDirectoryName(round: number): string {
  return `round-${String(round).padStart(3, '0')}`
}

function roundDirectory(task: Pick<TaskRecord, 'cwd' | 'taskId'>, round: number): string {
  return join(roundsRoot(task), roundDirectoryName(round))
}

/** The round whose outputs the task card links to: the running one, else the last counted one. */
function latestRoundDirectory(task: TaskRecord): string | undefined {
  const round = task.status === 'running' ? task.iteration + 1 : task.iteration
  return round > 0 ? roundDirectory(task, round) : undefined
}

/** `round-NNN/relative/path` → size and mtime for every file outside the current round's directory. */
async function fingerprintRoundHistory(root: string, currentRound: string): Promise<Map<string, string> | undefined> {
  const prints = new Map<string, string>()
  let rounds: Dirent[]
  try { rounds = await readdir(root, { withFileTypes: true }) } catch { return prints }
  const pending = rounds.filter((entry) => entry.isDirectory() && entry.name !== currentRound).map((entry) => entry.name)
  while (pending.length) {
    const relative = pending.pop()!
    let entries: Dirent[]
    try { entries = await readdir(join(root, relative), { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const path = `${relative}/${entry.name}`
      if (entry.isDirectory()) { pending.push(path); continue }
      if (!entry.isFile()) continue
      const info = await stat(join(root, path)).catch(() => undefined)
      if (!info) continue
      prints.set(path, `${info.size}:${Math.trunc(info.mtimeMs)}`)
      if (prints.size > MAX_ROUND_HISTORY_FILES) return undefined
    }
  }
  return prints
}

/** Earlier round directories with a file added, removed, or rewritten. */
function changedRoundDirectories(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
  const changed = new Set<string>()
  for (const [path, print] of after) if (before.get(path) !== print) changed.add(path.split('/')[0])
  for (const path of before.keys()) if (!after.has(path)) changed.add(path.split('/')[0])
  return [...changed].sort()
}

/** Reads the round's own step checklist; absence means the round left no record of what it did. */
async function readRoundReport(directory: string): Promise<RoundReport> {
  let text: string
  try { text = await readFile(join(directory, ROUND_REPORT_FILE), 'utf8') } catch { return { exists: false, checked: 0, open: [] } }
  if (Buffer.byteLength(text) > MAX_ROUND_REPORT_BYTES) text = text.slice(0, MAX_ROUND_REPORT_BYTES)
  let checked = 0
  const open: string[] = []
  for (const match of text.matchAll(/^\s*[-*]\s*\[([ xX])\]\s*(.*)$/gm)) {
    if (match[1] === ' ') open.push(match[2].trim().slice(0, 160) || '(untitled step)')
    else checked += 1
  }
  return { exists: true, checked, open }
}

/** A malformed or missing verdict is never a pass. */
async function readMethodAudit(path: string, round: number): Promise<MethodAuditResult> {
  let raw: unknown
  try {
    const text = await readFile(path, 'utf8')
    raw = JSON.parse(text.slice(0, MAX_METHOD_AUDIT_BYTES))
  } catch {
    return { round, verdict: 'unavailable', findings: ['The method auditor did not write a readable verdict.'], advisories: [] }
  }
  if (!isRecord(raw) || (raw.verdict !== 'pass' && raw.verdict !== 'fail')) {
    return { round, verdict: 'unavailable', findings: ['The method auditor wrote a verdict without "pass" or "fail".'], advisories: [] }
  }
  const entries = (Array.isArray(raw.findings) ? raw.findings : []).slice(0, MAX_METHOD_AUDIT_FINDINGS * 2)
  // A finding without an explicit advisory rating counts as blocking.
  const advisory = (entry: unknown) => isRecord(entry) && entry.severity === 'advisory'
  const describe = (list: unknown[]) => list.map(describeMethodFinding).filter((finding): finding is string => Boolean(finding)).slice(0, MAX_METHOD_AUDIT_FINDINGS)
  const findings = describe(entries.filter((entry) => !advisory(entry)))
  const advisories = describe(entries.filter(advisory))
  // The verdict follows the blocking findings, whatever the auditor wrote next
  // to them. A bare "fail" with no findings at all is taken at its word.
  const verdict = findings.length || (raw.verdict === 'fail' && !advisories.length) ? 'fail' : 'pass'
  return { round, verdict, findings, advisories }
}

function describeMethodFinding(value: unknown): string | undefined {
  if (typeof value === 'string') return boundedAuditText(value, 400)
  if (!isRecord(value)) return undefined
  const parts = [value.step, value.requirement, value.evidence].map((part) => boundedAuditText(part, 200)).filter(Boolean)
  return parts.length ? parts.join(' — ').slice(0, 600) : undefined
}

function parseStoredMethodAudit(value: unknown): MethodAuditResult | undefined {
  if (!isRecord(value)) return undefined
  const verdict = value.verdict === 'pass' || value.verdict === 'fail' || value.verdict === 'unavailable' ? value.verdict : undefined
  if (!verdict) return undefined
  const strings = (list: unknown) => Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === 'string').map((entry) => entry.slice(0, 600)).slice(0, MAX_METHOD_AUDIT_FINDINGS) : []
  return { round: nonNegativeInteger(value.round), verdict, findings: strings(value.findings), advisories: strings(value.advisories) }
}

function sameFingerprints(left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>): boolean {
  if (left.size !== right.size) return false
  for (const [path, print] of left) if (right.get(path) !== print) return false
  return true
}

function roundReportComplete(report: RoundReport): boolean {
  return report.exists && report.checked > 0 && report.open.length === 0
}

function summarizePaths(paths: readonly string[]): string {
  const unique = [...new Set(paths)].slice(0, 5)
  const suffix = paths.length > unique.length ? ` and ${paths.length - unique.length} more` : ''
  return `${unique.join(', ')}${suffix}`.slice(0, 1_000)
}

function keepsAppAwake(status: NightTaskStatus): boolean {
  return status === 'scheduled' || status === 'queued' || status === 'running'
    || status === 'waiting_interval' || status === 'waiting_quota' || status === 'waiting_retry'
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
function auditReviewerIssueId(value: PromptSubagentTrace['args']): string | undefined {
  const marked = traceStrings(value).map((text) => /\bAUDIT_ISSUE_ID\s*:\s*(ISSUE-[A-Za-z0-9_-]{1,96})\b/i.exec(text)?.[1]).find(Boolean)
  const direct = isRecord(value) ? normalizedAuditIssueId(value.issueId) : undefined
  return normalizedAuditIssueId(marked) ?? direct
}

/** Only accept a whole JSON value or an explicit structured-output object. */
function parseAuditReviewResult(value: PromptSubagentTrace['result']): ParsedAuditReview | undefined {
  const record = structuredAuditResultRecord(value)
  if (!record) return undefined
  const issueId = normalizedAuditIssueId(record.issueId)
  const verdict = record.verdict === 'confirmed' || record.verdict === 'rejected' || record.verdict === 'inconclusive' ? record.verdict : undefined
  const evidence = boundedAuditText(record.evidence, MAX_AUDIT_EVIDENCE_CHARS)
  if (!issueId || !verdict || !evidence) return undefined
  const repairPaths = parseRepairPaths(record.repairPaths ?? []) ?? []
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

function refreshAuditFindingCounts(task: Pick<TaskRecord, 'auditFindings' | 'auditIssueCount' | 'auditConfirmedCount' | 'auditRejectedCount' | 'auditInconclusiveCount'>): void {
  task.auditIssueCount = task.auditFindings.length
  task.auditConfirmedCount = task.auditFindings.filter((finding) => finding.verdict === 'confirmed').length
  task.auditRejectedCount = task.auditFindings.filter((finding) => finding.verdict === 'rejected').length
  task.auditInconclusiveCount = task.auditFindings.filter((finding) => finding.verdict === 'inconclusive').length
}

function recordFindingVerification(task: Pick<TaskRecord, 'auditFindings' | 'verifyCommand'>, output: string): void {
  const summary = boundedAuditText(output, 4_000) ?? 'Verification command completed successfully.'
  const evidence = `${task.verifyCommand ?? 'Automatic verification'}: ${summary}`.slice(0, MAX_AUDIT_EVIDENCE_CHARS)
  for (const finding of task.auditFindings) {
    if (finding.verdict === 'confirmed' && !finding.verification) finding.verification = evidence
  }
}

function auditFindingFingerprint(task: Pick<TaskRecord, 'auditFindings'>): string {
  return task.auditFindings
    .map((finding) => `${finding.issueId}:${finding.verdict}:${finding.reviewToolCallId}:${finding.verification ?? ''}:${finding.commit ?? ''}`)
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
    const repairPaths = parseRepairPaths(raw.repairPaths ?? []) ?? []
    if (!issueId || !verdict || !reviewToolCallId || !reviewToolName || !evidence) continue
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
  catch { return { issueCount: 0, confirmedCount: 0, rejectedCount: 0, inconclusiveCount: 0, complete: false, marker: 'missing' } }
  if (Buffer.byteLength(text) > MAX_AUDIT_LEDGER_BYTES) text = text.slice(0, MAX_AUDIT_LEDGER_BYTES)

  const issueMarker = /^(?:\s*#{1,6}\s*)?(?:issue\s*(?:id)?\s*[:#-]\s*|)((?:ISSUE|FINDING|BUG)-[A-Za-z0-9_-]{1,96})\b.*$/gim
  const matches = [...text.matchAll(issueMarker)]
  const issues = new Map<string, 'confirmed' | 'rejected' | 'inconclusive' | undefined>()
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]
    const id = match[1].toUpperCase()
    if (issues.has(id)) continue
    const start = (match.index ?? 0) + match[0].length
    const end = index + 1 < matches.length ? (matches[index + 1].index ?? text.length) : text.length
    const section = text.slice(start, end)
    const status = /\b(?:status|verdict|conclusion)\s*:\s*(confirmed|rejected|inconclusive)\b/i.exec(section)?.[1]?.toLowerCase()
    issues.set(id, status === 'confirmed' || status === 'rejected' || status === 'inconclusive' ? status : undefined)
  }
  let confirmedCount = 0
  let rejectedCount = 0
  let inconclusiveCount = 0
  for (const status of issues.values()) {
    if (status === 'confirmed') confirmedCount += 1
    else if (status === 'rejected') rejectedCount += 1
    else if (status === 'inconclusive') inconclusiveCount += 1
  }
  const complete = /^\s*audit\s+complete\s*:\s*(?:yes|true|complete)\b/im.test(text)
  // This marker only prevents genuine coverage work from being mistaken for a
  // stalled audit; the finding counts shown to the user come from the
  // main-process reviewer records above.
  const marker = `${text.length}:${issues.size}:${confirmedCount}:${rejectedCount}:${inconclusiveCount}:${complete ? 'complete' : 'open'}`
  return { issueCount: issues.size, confirmedCount, rejectedCount, inconclusiveCount, complete, marker }
}
