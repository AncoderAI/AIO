import type { RootAdmission, RootTicket } from '../headless/root-admission'
import type { RootBudget } from '../headless/root-budget'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isContinuationId } from '../contracts/continuation-id'

import type { BotRecoveryResult, HeadlessProvider } from '../../../src/types/api'
import type { CodingActivityUpdate } from '../../../src/types/coding'
import type { CodingTurn } from '../coding/types'
import { isRecord } from '../../../electron/main/validation'
import { codingCliAdapter, isTerminalAgent } from '../cli-plugins/adapters'
import { GitCheckUnavailableError } from '../worktrees/git-ancestry'
import { assertNamedBotWorkspace, type NamedBotWorkspaceIdentity } from './named-bot-workspace'
import type { CapacityLease } from '../platform/adaptive-capacity'

export type NamedBotTaskAgent = HeadlessProvider
export type NamedBotTaskStatus = 'running' | 'idle' | 'failed'
export class NamedBotTaskConflict extends Error {}

interface ContinuationReceipt { requestId: string; promptHash: string; generation: number }

interface NamedTaskProgress {
  updatedAt: string
  text?: string
  activity?: string
  phase?: Parameters<NonNullable<CodingTurn['onProgress']>>[0]
}

export interface NamedBotTaskSummary {
  progress?: NamedTaskProgress
  codexReasoningEffort?: string
  replayed?: boolean
  task: string
  agent: NamedBotTaskAgent
  cwd: string
  projectId?: string
  model?: string
  status: NamedBotTaskStatus
  generation: number
  createdAt: string
  updatedAt: string
  lastResult?: string
  error?: string
  closed?: true
  lastAction?: NamedBotTaskAction
  /** Dispatch request that admitted this task. */
  dispatchId?: string
  /** Task name this task replaces in the same conversation. */
  replaces?: string
  /** The previous execution may have started before restart and is not reconciled yet. */
  unconfirmed?: true
}

export interface NamedBotTaskAction {
  action: 'stop' | 'close' | 'restore' | 'reorder'
  actor: string
  at: string
  result: 'applied' | 'already-settled' | 'already-closed' | 'pending'
  reason?: string
}

interface StoredNamedBotTask extends NamedBotTaskSummary {
  budgetRoot?: RootTicket
  ownerId: string
  dispatchHash?: string
  selectionHash?: string
  resume?: string
  workspace?: NamedBotWorkspaceIdentity
  prompt?: string
  round?: number
  startedAt?: string
  recoveryId?: string
  phase?: 'admitted' | 'dispatched' | 'round-completed'
  interrupted?: boolean
  continuationBlocked?: boolean
  previous: StoredOutcome[]
  receipts?: ContinuationReceipt[]
}

type StoredOutcome = Pick<BotRecoveryResult, 'generation' | 'status' | 'updatedAt' | 'result' | 'error'>
interface NamedBotTaskState { version: 2; tasks: StoredNamedBotTask[] }

export interface NamedTaskRecoveryProbe {
  projectOwned?: boolean
  recoveryId?: string
  task: string
  agent: NamedBotTaskAgent
  cwd: string
  projectId?: string
  model?: string
  resume: string
  prompt: string
  generation: number
  startedAt: string
}

interface RecoveryOptions {
  budget?: RootBudget
  admission?: RootAdmission
  checkProjectModel?(agent: NamedBotTaskAgent, model: string, cwd: string, projectId?: string, effort?: string): Promise<void>
  requireReady?(agent: NamedBotTaskAgent): Promise<unknown>
  onResultsChanged?(task: Pick<StoredNamedBotTask, 'ownerId' | 'projectId' | 'task' | 'generation' | 'status' | 'updatedAt' | 'closed' | 'replaces'>): void
  reconcile?(input: NamedTaskRecoveryProbe): Promise<{ result?: string; error?: string }>
  restoreEnvironment?(task: { ownerId: string; task: string; cwd: string; projectId?: string; budgetRoot?: RootTicket }): {
    environment: Record<string, string>; release(): void; bindCapacity?(lease: CapacityLease): void
  } | Promise<{ environment: Record<string, string>; release(): void; bindCapacity?(lease: CapacityLease): void }>
  acquireProjectDirectory?(cwd: string, signal: AbortSignal): Promise<() => void>
}

export interface NamedBotTaskRun extends Required<Pick<CodingTurn, 'onDelta' | 'onActivity' | 'onProgress'>> {
  checkRoot?: () => void
  projectReceipt?: { owner: string; task: string; generation: number }
  codexReasoningEffort?: string
  nativeCommand?: string
  recoveryId?: string
  agent: NamedBotTaskAgent
  cwd: string
  projectId?: string
  prompt: string
  model?: string
  resume?: string
  environment: Record<string, string>
  signal: AbortSignal
  onResume(resume: string): void
}

export interface NamedBotTaskResult { text: string; resume: string }
export type NamedBotTaskRunner = (turn: NamedBotTaskRun) => Promise<NamedBotTaskResult>
export type NamedBotWorkspaceResolver = (cwd: string, projectId?: string) => Promise<NamedBotWorkspaceIdentity>

export interface StartNamedBotTaskInput {
  budgetRoot?: RootTicket
  codexReasoningEffort?: string
  admissionSignal?: AbortSignal
  task: string
  agent: NamedBotTaskAgent
  prompt: string
  model?: string
  dispatchId?: string
  dispatchHash?: string
  selectionHash?: string
  replaces?: string
  replacesGeneration?: number
  environment: Record<string, string>
  trustedEnvironment?: Record<string, string>
  onSettled?(): void | Promise<void>
  onCapacityLease?(lease: CapacityLease): void
}

export interface ContinueNamedBotTaskOptions {
  budgetRoot?: RootTicket
  beforeStart?(): Promise<void>
  requestId?: string
  admissionSignal?: AbortSignal
  environment?: Record<string, string>
  trustedEnvironment?: Record<string, string>
  onSettled?(): void | Promise<void>
  onCapacityLease?(lease: CapacityLease): void
}

export interface NamedBotTaskCapacity {
  acquire(request: { projectId: string; ownerProjectId?: string; signal?: AbortSignal }): Promise<CapacityLease>
}

const TASK_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const MAX_RESULT_BYTES = 1024 * 1024
const MAX_PROGRESS_BYTES = 64 * 1024
const READ_STALL_MINUTES = 2
const STALL_MINUTES = 10
const TOOL_STALL_MINUTES = 30
class NamedTaskStall extends Error {}

// Live snapshots never enter durable checkpoints or recovery history.
const liveProgress = new WeakMap<StoredNamedBotTask, NamedTaskProgress>()

function progressTail(text: string): string {
  if (Buffer.byteLength(text) <= MAX_PROGRESS_BYTES) return text
  const bytes = Buffer.from(text.slice(-MAX_PROGRESS_BYTES))
  let offset = bytes.length - MAX_PROGRESS_BYTES
  while ((bytes[offset] & 0xc0) === 0x80) offset++
  return bytes.toString('utf8', offset)
}

function activityLabel(update: CodingActivityUpdate): string {
  if (update.type === 'reasoning-delta') return 'Thinking'
  if (update.type === 'command-output') return 'Command output'
  const activity = update.activity
  const label = activity.kind === 'tool' ? activity.name.slice(0, 256)
    : activity.kind === 'command' ? 'Command' : 'Thinking'
  return `${label} (${activity.status})`
}
const MAX_WAIT_MS = 24 * 60 * 60_000
const MAX_ROUNDS = 100

function nativeCommand(agent: NamedBotTaskAgent, prompt: string) {
  const match = /^\/([a-z-]+)(?:\s+([\s\S]+))?$/i.exec(prompt.trim())
  if (!match || !isTerminalAgent(match[1].toLowerCase())) return
  if (match[1].toLowerCase() !== agent) throw new TypeError(`/${match[1]} cannot run on a ${agent} task`)
  if (!match[2]) throw new TypeError(`/${agent} requires a command`)
  return match[2]
}

function nativeLoopQuery(agent: NamedBotTaskAgent, command: ReturnType<typeof roundCommand>) {
  if (!command) return
  const query = nativeCommand(agent, command.body)
  if (!query) return
  if (command.goal || !codingCliAdapter(agent).native.queries.includes(query)) {
    throw new TypeError('Native operations in rounds require /loop and a read-only query')
  }
  return query
}

function roundCommand(prompt: string) {
  const match = /^\/(loop|goal)(?=\s|$)(?:\s+(\S+))?(?:\s+([\s\S]+))?$/i.exec(prompt.trim())
  if (!match) return
  const rounds = Number(match[2])
  if (!/^[1-9]\d*$/.test(match[2] ?? '') || rounds > MAX_ROUNDS || !match[3]) {
    throw new TypeError(`Expected /${match[1]} N <prompt> with N from 1 to ${MAX_ROUNDS}`)
  }
  const goal = match[1].toLowerCase() === 'goal'
  const interval = !goal && /^([+-]?[\d.]+)([smh])(?:\s+([\s\S]+))?$/i.exec(match[3])
  if (!interval) return { goal, rounds, body: match[3], intervalMs: 0 }
  const unit = interval[2].toLowerCase()
  const intervalMs = Number(interval[1]) * (unit === 'h' ? 3600000 : unit === 'm' ? 60000 : 1000)
  if (!/^[1-9]\d*$/.test(interval[1]) || intervalMs > MAX_WAIT_MS || !interval[3]) {
    throw new TypeError('Expected /loop N <interval> <prompt> with a positive interval in s, m or h up to 24h')
  }
  return { goal, rounds, body: interval[3], intervalMs }
}

const RESUME_ROUNDS = /^\/resume-rounds(?:\s|$)/i

/** Dispatch metadata is visible outside the child session. Never copy prompt text or schema values. */
export function dispatchFeatures(prompt: string): string[] {
  const features: string[] = []
  let body = prompt.trim()
  if (/^\/(loop|goal)\s/i.test(body)) {
    const rounds = roundCommand(body)
    if (rounds) {
      features.push(`${rounds.goal ? 'Goal ≤' : 'Loop ×'}${rounds.rounds}${rounds.intervalMs ? ' · ' + rounds.intervalMs / 1000 + 's' : ''}`)
      body = rounds.body
    }
  }
  if (body === '/resume-rounds') features.push('Resume')
  const native = /^\/([a-z-]+)\s+([\s\S]+)$/i.exec(body)
  if (native && isTerminalAgent(native[1].toLowerCase())) {
    features.push(...codingCliAdapter(native[1].toLowerCase()).native.describe(native[2]))
  }
  return features
}

function roundPrompt(command: NonNullable<ReturnType<typeof roundCommand>>, round: number) {
  const instruction = command.goal
    ? 'Continue toward the goal. Only when verified, end with a separate line "AIO_GOAL_COMPLETE: " followed by concrete evidence on that line.'
    : 'Perform this iteration once.'
  return `Round ${round} of ${command.rounds}. ${instruction}\n\n${command.body}`
}

function goalComplete(text: string) {
  return /(?:^|\n)AIO_GOAL_COMPLETE:[ \t]+\S[^\r\n]*$/.test(text.trimEnd())
}

function limitedResult(text: string): string {
  if (Buffer.byteLength(text) <= MAX_RESULT_BYTES) return text
  return Buffer.from(text).subarray(0, MAX_RESULT_BYTES).toString('utf8').replace(/\uFFFD$/, '')
}

function isStoredOutcome(value: unknown): value is StoredOutcome {
  return isRecord(value) && typeof value.generation === 'number' && Number.isSafeInteger(value.generation) && value.generation >= 0
    && (value.status === 'completed' || value.status === 'failed' || value.status === 'interrupted')
    && typeof value.updatedAt === 'string' && Number.isFinite(Date.parse(value.updatedAt))
    && (value.result === undefined || typeof value.result === 'string')
    && (value.error === undefined || typeof value.error === 'string')
}

function snapshotRoot(value: unknown): RootTicket | undefined {
  if (value === undefined) return
  if (!isRecord(value) || typeof value.scope !== 'string' || !value.scope || typeof value.id !== 'string' || !value.id
    || typeof value.generation !== 'number' || !Number.isSafeInteger(value.generation) || value.generation < 1) {
    throw new Error('Invalid named task budget root')
  }
  return Object.freeze({ scope: value.scope, id: value.id, generation: value.generation })
}

function parseTask(value: unknown, version: number): StoredNamedBotTask | undefined {
  if (!isRecord(value)
    || typeof value.ownerId !== 'string' || !value.ownerId
    || typeof value.task !== 'string' || !TASK_PATTERN.test(value.task)
    || (!isTerminalAgent(value.agent) && value.agent !== 'grok-build')
    || typeof value.cwd !== 'string' || !isAbsolute(value.cwd)
    || (value.projectId !== undefined && typeof value.projectId !== 'string')
    || (value.model !== undefined && typeof value.model !== 'string')
    || (value.resume !== undefined && typeof value.resume !== 'string')
    || (value.dispatchId !== undefined && !isContinuationId(value.dispatchId))
    || (value.dispatchHash !== undefined && (typeof value.dispatchHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.dispatchHash)))
    || (value.selectionHash !== undefined && (typeof value.selectionHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.selectionHash)))
    || (value.replaces !== undefined && (typeof value.replaces !== 'string' || !TASK_PATTERN.test(value.replaces)))
    || (value.unconfirmed !== undefined && value.unconfirmed !== true)
    || (value.status !== 'running' && value.status !== 'idle' && value.status !== 'failed')
    || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))
    || typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))) return undefined
  const workspace = parseWorkspace(value.workspace)
  if (value.workspace !== undefined && !workspace) return undefined
  const receipts = value.receipts
  if (receipts !== undefined && (!Array.isArray(receipts)
    || receipts.some((item) => !isRecord(item) || !isContinuationId(item.requestId)
      || typeof item.promptHash !== 'string' || !/^[a-f0-9]{64}$/.test(item.promptHash)
      || typeof item.generation !== 'number' || !Number.isSafeInteger(item.generation)
      || item.generation < 2 || typeof value.generation !== 'number' || item.generation > value.generation)
    || new Set(receipts.map((item) => item.requestId)).size !== receipts.length)) return undefined
  const previous = version === 1 ? [] : value.previous
  if (!Array.isArray(previous) || !previous.every(isStoredOutcome)
    || new Set(previous.map((entry) => entry.generation)).size !== previous.length
    || previous.some((entry) => typeof value.generation !== 'number' || entry.generation >= value.generation)) return undefined
  const action = value.lastAction
  if ((value.closed !== undefined && value.closed !== true)
    || (action !== undefined && (!isRecord(action)
    || (action.action !== 'stop' && action.action !== 'close' && action.action !== 'restore' && action.action !== 'reorder')
    || typeof action.actor !== 'string' || !action.actor
    || typeof action.at !== 'string' || !Number.isFinite(Date.parse(action.at))
    || (action.result !== 'applied' && action.result !== 'already-settled'
      && action.result !== 'already-closed' && action.result !== 'pending')
    || (action.reason !== undefined && typeof action.reason !== 'string')))) return undefined
  return {
    ownerId: value.ownerId, task: value.task, agent: value.agent, cwd: value.cwd,
    budgetRoot: snapshotRoot(value.budgetRoot),
    projectId: value.projectId, model: value.model, resume: value.resume,
    codexReasoningEffort: typeof value.codexReasoningEffort === 'string' ? value.codexReasoningEffort : undefined,
    dispatchId: value.dispatchId, dispatchHash: value.dispatchHash, replaces: value.replaces,
    selectionHash: value.selectionHash,
    unconfirmed: value.status === 'running' || value.unconfirmed === true ? true : undefined,
    status: value.status === 'running' ? 'failed' : value.status,
    generation: typeof value.generation === 'number' && Number.isSafeInteger(value.generation) && value.generation >= 0 ? value.generation : 0,
    createdAt: value.createdAt, updatedAt: value.updatedAt,
    lastResult: typeof value.lastResult === 'string' ? value.lastResult : undefined,
    error: value.status === 'running' ? 'AIO stopped while this task was running' : typeof value.error === 'string' ? value.error : undefined,
    workspace,
    previous, receipts,
    prompt: typeof value.prompt === 'string' ? value.prompt : undefined,
    round: typeof value.round === 'number' && Number.isInteger(value.round) && value.round >= 1 && value.round <= MAX_ROUNDS ? value.round : undefined,
    startedAt: typeof value.startedAt === 'string' && Number.isFinite(Date.parse(value.startedAt)) ? value.startedAt : undefined,
    recoveryId: typeof value.recoveryId === 'string' ? value.recoveryId : undefined,
    phase: value.phase === 'admitted' || value.phase === 'dispatched' || value.phase === 'round-completed' ? value.phase : undefined,
    interrupted: value.status === 'running' || value.interrupted === true || value.error === 'AIO stopped while this task was running',
    continuationBlocked: value.continuationBlocked === true,
    closed: value.closed === true ? true : undefined,
    lastAction: action as NamedBotTaskAction | undefined,
  }
}

function parseWorkspace(value: unknown): NamedBotWorkspaceIdentity | undefined {
  if (!isRecord(value) || value.version !== 1 || (value.kind !== 'directory' && value.kind !== 'git')
    || typeof value.realPath !== 'string' || !isAbsolute(value.realPath)
    || typeof value.device !== 'string' || typeof value.inode !== 'string'
    || typeof value.birthtimeMs !== 'number' || !Number.isFinite(value.birthtimeMs)) return undefined
  const git = value.git
  if (value.kind === 'git' && (!isRecord(git)
    || typeof git.root !== 'string' || !isAbsolute(git.root)
    || typeof git.gitDir !== 'string' || !isAbsolute(git.gitDir)
    || typeof git.commonDir !== 'string' || !isAbsolute(git.commonDir)
    || ((typeof git.branch !== 'string' || !git.branch) && (typeof git.detachedHead !== 'string' || !/^[0-9a-f]{40,64}$/i.test(git.detachedHead))))) return undefined
  const managed = value.managed
  if (managed !== undefined && (!isRecord(managed)
    || typeof managed.id !== 'string' || !managed.id
    || typeof managed.ownerProjectId !== 'string' || !managed.ownerProjectId
    || typeof managed.projectId !== 'string' || !managed.projectId
    || typeof managed.cwd !== 'string' || !isAbsolute(managed.cwd))) return undefined
  return {
    version: 1, kind: value.kind, realPath: value.realPath,
    device: value.device, inode: value.inode, birthtimeMs: value.birthtimeMs,
    ...(value.kind === 'git' ? { git: {
      root: (git as Record<string, unknown>).root as string,
      gitDir: (git as Record<string, unknown>).gitDir as string,
      commonDir: (git as Record<string, unknown>).commonDir as string,
      ...((git as Record<string, unknown>).branch ? { branch: (git as Record<string, unknown>).branch as string }
        : { detachedHead: (git as Record<string, unknown>).detachedHead as string }),
    } } : {}),
    ...(isRecord(managed) ? { managed: {
      id: managed.id as string, ownerProjectId: managed.ownerProjectId as string,
      projectId: managed.projectId as string, cwd: managed.cwd as string,
    } } : {}),
  }
}

function summary(task: StoredNamedBotTask): NamedBotTaskSummary {
  const { ownerId: _ownerId, dispatchHash: _dispatchHash, resume: _resume, workspace: _workspace, previous: _previous, receipts: _receipts,
    prompt: _prompt, round: _round, interrupted: _interrupted, continuationBlocked: _blocked, startedAt: _startedAt, recoveryId: _recoveryId,
    phase: _phase, selectionHash: _selectionHash, budgetRoot: _budgetRoot, ...visible } = task
  const progress = liveProgress.get(task)
  return { ...visible, ...(progress && { progress: { ...progress } }) }
}

// The execution summary describes a session. A receipt describes one turn.
// Keep confirmation separate from the outcome, and never expose a prior turn's text while running.
function outcome(task: StoredNamedBotTask): StoredOutcome {
  if (task.status === 'running') {
    return { generation: task.generation, updatedAt: task.updatedAt, status: 'running' }
  }
  return {
    generation: task.generation, updatedAt: task.updatedAt, result: task.lastResult, error: task.error,
    status: task.interrupted ? 'interrupted' : task.status === 'idle' ? 'completed' : 'failed',
  }
}

export class NamedBotTaskService {
  private state: NamedBotTaskState = { version: 2, tasks: [] }
  private loaded?: Promise<void>
  private writes = Promise.resolve()
  private closing = false
  private recoveryRun?: Promise<void>
  private readonly active = new Map<string, AbortController>()
  private readonly waiters = new Map<string, Set<() => void>>()
  private readonly admissions = new Map<Promise<void>, () => string | undefined>()
  private readonly turns = new Map<Promise<NamedBotTaskSummary>, string | undefined>()

  constructor(
    private readonly statePath: string,
    private readonly runners: Record<NamedBotTaskAgent, NamedBotTaskRunner>,
    private readonly resolveWorkspace?: NamedBotWorkspaceResolver,
    private readonly recovery: RecoveryOptions = {},
    private readonly capacity?: NamedBotTaskCapacity,
  ) {}

  async usageSessions(ownerId: string) {
    await this.load()
    await this.writes
    const includeOmp = this.state.tasks.some(task => task.ownerId === ownerId && task.agent === 'omp' && task.resume)
    const foreign = new Set(this.state.tasks.flatMap(task =>
      task.ownerId !== ownerId && task.agent !== 'omp' && task.resume ? [task.agent + ':' + task.resume] : []))
    return this.state.tasks.flatMap(task => {
      const { agent, resume: session } = task
      if (!session) return []
      const other = task.ownerId !== ownerId
      // Only the index can tell whether different OMP paths share a session ID.
      if (agent === 'omp' ? !includeOmp : other || foreign.has(agent + ':' + session)) return []
      return [{
        agent, session,
        ...(agent === 'omp' && { cwd: task.cwd }),
        ...(other ? { task: '', generation: 0, foreign: true } : { task: task.task, generation: task.generation }),
      }]
    })
  }

  async listResults(ownerId: string, includeRunning = false): Promise<Array<BotRecoveryResult & Pick<NamedBotTaskSummary, 'progress'>>> {
    await this.load()
    const results = this.state.tasks.filter((task) => task.ownerId === ownerId).flatMap((task) => {
      const turn = outcome(task)
      const entries = includeRunning || turn.status !== 'running' ? [...task.previous, turn] : task.previous
      return entries.map((entry) => {
        const current = entry.generation === task.generation
        const progress = current && entry.status === 'running' && liveProgress.get(task)
        return {
          id: JSON.stringify([ownerId, task.task, entry.generation]), task: task.task, agent: task.agent, model: task.model,
          ...entry,
          ...(progress && { progress: { ...progress } }),
          ...(includeRunning ? { source: 'agent' as const, cwd: task.cwd } : {}),
          ...(current && task.dispatchId ? { dispatchId: task.dispatchId } : {}),
          ...(current && task.replaces ? { replaces: task.replaces } : {}),
          ...(current && task.unconfirmed ? { unconfirmed: true as const } : {}),
          canContinue: current && task.status !== 'running' && Boolean(task.resume) && !task.continuationBlocked
            && !task.closed && !this.projectBlocked(task),
        }
      })
    })
    await this.writes.catch(() => this.persist())
    return results.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id))
  }

  async findDispatch(ownerId: string, requestId: string): Promise<{
    hash?: string; selectionHash?: string; tasks: NamedBotTaskSummary[]
  } | undefined> {
    await this.load()
    if (!isContinuationId(requestId)) throw new TypeError('Invalid dispatch request ID')
    const tasks = this.state.tasks.filter((task) => task.ownerId === ownerId && task.dispatchId === requestId)
    if (!tasks.length) return
    await this.writes
    return { hash: tasks[0]?.dispatchHash, selectionHash: tasks[0]?.selectionHash, tasks: tasks.map(summary) }
  }

  private root(task: StoredNamedBotTask): RootTicket {
    return {
      scope: JSON.stringify(['named', task.projectId, task.ownerId]),
      id: JSON.stringify([task.task, task.createdAt]),
      generation: task.generation,
    }
  }

  recoverInterrupted(): Promise<void> {
    this.recoveryRun ??= this.scanInterrupted().finally(() => { this.recoveryRun = undefined })
    return this.recoveryRun
  }

  private async scanInterrupted(): Promise<void> {
    await this.load()
    for (const task of this.state.tasks) {
      if (!task.interrupted || !task.resume || !task.prompt || !task.startedAt || !task.workspace
        || !this.resolveWorkspace || this.closing) continue
      const generation = task.generation
      let receipt: { result?: string; error?: string }
      let continuationBlocked = true
      let requireExplicitRetry = false
      try {
        await assertNamedBotWorkspace(task.workspace, await this.resolveWorkspace(task.cwd, task.projectId))
        continuationBlocked = false
        if (this.closing || task.generation !== generation || !task.interrupted) continue
        if (task.ownerId.startsWith('project:') && task.phase === 'admitted') {
          // Restoring credentials cannot revalidate current project admission.
          continue
        }
        if (task.phase === 'round-completed') {
          if (!task.ownerId.startsWith('project:') || !task.unconfirmed || !task.round || !task.recoveryId
            || !task.resume.trim() || task.round >= (roundCommand(task.prompt)?.rounds ?? 0)) continue
          // The checkpoint was saved after the previous runner returned and before the next dispatch.
          delete task.unconfirmed
          receipt = { error: 'Completed round verified. Continue with /resume-rounds.' }
        } else {
          if (task.phase === 'admitted' && task.ownerId.startsWith('cli:')) {
            throw new Error('Continue this CLI task explicitly to authorize execution after restart')
          }
          if (task.phase === 'admitted' && task.generation > 1 && task.recoveryId && this.recovery.restoreEnvironment) {
            this.recovery.admission?.check(this.root(task))
            if (task.budgetRoot) {
              this.recovery.admission?.check(task.budgetRoot)
              if (this.recovery.budget?.admitCli(task.budgetRoot) === undefined) throw new Error('Missing root budget')
            }
            const { ownerId, task: name, cwd, projectId, budgetRoot } = task
            const capability = await this.recovery.restoreEnvironment({ ownerId, task: name, cwd, projectId, budgetRoot })
            if (this.closing || task.generation !== generation || !task.interrupted) {
              capability.release()
              continue
            }
            task.status = 'running'
            delete task.interrupted
            delete task.unconfirmed
            delete task.error
            this.launch(task, task.prompt, {
              trustedEnvironment: capability.environment, onSettled: capability.release, onCapacityLease: capability.bindCapacity,
            })
            continue
          }
          if (!this.recovery.reconcile || task.phase === 'admitted') continue
          const command = roundCommand(task.prompt)
          const round = task.round ?? 1
          receipt = await this.recovery.reconcile({
            task: task.task, agent: task.agent, cwd: task.cwd, projectId: task.projectId, model: task.model,
            generation, startedAt: task.startedAt, resume: task.resume, recoveryId: task.recoveryId,
            ...(task.ownerId.startsWith('project:') ? { projectOwned: true } : {}),
            prompt: command ? roundPrompt(command, round) : task.prompt,
          })
          if (command && receipt.result !== undefined && !(command.goal ? goalComplete(receipt.result) : round === command.rounds)) {
            if (this.closing || task.generation !== generation || !task.interrupted) continue
            if (task.phase === 'dispatched' && task.recoveryId && !receipt.error && round < command.rounds) {
              delete task.unconfirmed
              task.phase = 'round-completed'
              task.round = round
              receipt = { error: `Round ${round} of ${command.rounds} completed. Continue with /resume-rounds.` }
            } else {
              receipt = { error: `Round ${round} of ${command.rounds} ended without completing the task. Continue explicitly.` }
            }
          }
        }
      } catch (error) {
        if (error instanceof GitCheckUnavailableError) {
          continuationBlocked = Boolean(task.continuationBlocked)
          requireExplicitRetry = task.phase === 'admitted'
        }
        receipt = { error: error instanceof Error ? error.message : String(error) }
      }
      if (this.closing || task.generation !== generation || !task.interrupted) continue
      if (receipt.result !== undefined) {
        task.lastResult = receipt.result
        task.status = 'idle'
        delete task.prompt
        delete task.round
        delete task.error
        delete task.interrupted
        delete task.unconfirmed
      } else {
        // A later startup scan must not dispatch a turn whose verification failed.
        if (requireExplicitRetry) delete task.prompt
        const error = receipt.error?.slice(0, 500) ?? (task.continuationBlocked && !continuationBlocked
          ? 'AIO stopped while this task was running' : task.error)
        if (!requireExplicitRetry && error === task.error && Boolean(task.continuationBlocked) === continuationBlocked) continue
        task.error = error
      }
      task.continuationBlocked = continuationBlocked
      task.updatedAt = new Date().toISOString()
      try { await this.persist() } finally { this.recovery.onResultsChanged?.(task) }
    }
  }

  async list(ownerId: string): Promise<NamedBotTaskSummary[]> {
    await this.load()
    const tasks = this.state.tasks.filter((task) => task.ownerId === ownerId).map(summary)
    if (tasks.length) await this.writes
    return tasks
  }

  async projectTasks(owns: (cwd: string, projectId?: string) => Promise<boolean>) {
    await this.load()
    const tasks = this.state.tasks.map((task) => ({ ownerId: task.ownerId, ...summary(task) }))
    const allowed = await Promise.all(tasks.map(({ cwd, projectId }) => owns(cwd, projectId)))
    return tasks.filter((_, index) => allowed[index])
  }

  async get(ownerId: string, taskName: string): Promise<NamedBotTaskSummary | undefined> {
    await this.load()
    const task = this.find(ownerId, taskName)
    const result = task ? summary(task) : undefined
    if (result) await this.writes
    return result
  }

  async wait(ownerId: string, taskName: string, generation: number, waitMs: number, signal?: AbortSignal): Promise<NamedBotTaskSummary | undefined> {
    await this.load()
    if (!Number.isSafeInteger(generation) || generation < 1) throw new TypeError('Named Bot task generation is invalid')
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS) throw new TypeError('Named Bot task wait is invalid')
    const task = this.find(ownerId, taskName)
    if (!task) return undefined
    if (task.generation !== generation) throw new NamedBotTaskConflict('Named Bot task changed while waiting for this turn')
    if (task.status !== 'running') return summary(task)
    const key = this.key(ownerId, taskName)
    await new Promise<void>((resolve) => {
      const waiters = this.waiters.get(key) ?? new Set<() => void>()
      this.waiters.set(key, waiters)
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = () => {
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        waiters.delete(done)
        if (!waiters.size) this.waiters.delete(key)
        resolve()
      }
      waiters.add(done)
      if (waitMs > 0) timer = setTimeout(done, waitMs)
      signal?.addEventListener('abort', done, { once: true })
      if (signal?.aborted || task.status !== 'running' || task.generation !== generation) done()
    })
    signal?.throwIfAborted()
    if (task.generation !== generation) throw new NamedBotTaskConflict('Named Bot task changed while waiting for this turn')
    return summary(task)
  }

  async stop(ownerId: string, taskName: string, generation: number, waitMs = 5_000, reason?: string): Promise<NamedBotTaskSummary> {
    await this.load()
    this.validateLifecycleInput(generation, waitMs, reason)
    const task = this.lifecycleTask(ownerId, taskName, generation)
    const wasRunning = task.status === 'running' || this.active.has(this.key(ownerId, taskName))
    this.recovery.admission?.stop(this.root(task))
    this.active.get(this.key(ownerId, taskName))?.abort()
    if (wasRunning && task.status === 'running') await this.wait(ownerId, taskName, generation, waitMs)
    this.lifecycleTask(ownerId, taskName, generation)
    task.lastAction = this.action(ownerId, 'stop', reason, task.status === 'running' ? 'pending'
      : wasRunning ? 'applied' : 'already-settled')
    task.updatedAt = new Date().toISOString()
    await this.persist()
    return summary(task)
  }

  async closeTask(ownerId: string, taskName: string, generation: number, waitMs = 5_000, reason?: string): Promise<NamedBotTaskSummary> {
    await this.load()
    this.validateLifecycleInput(generation, waitMs, reason)
    const task = this.lifecycleTask(ownerId, taskName, generation)
    const wasClosed = task.closed === true
    this.recovery.admission?.stop(this.root(task))
    this.active.get(this.key(ownerId, taskName))?.abort()
    if (task.status === 'running') await this.wait(ownerId, taskName, generation, waitMs)
    this.lifecycleTask(ownerId, taskName, generation)
    const pending = task.status === 'running'
    if (!pending) task.closed = true
    task.lastAction = this.action(ownerId, 'close', reason, pending ? 'pending' : wasClosed ? 'already-closed' : 'applied')
    task.updatedAt = new Date().toISOString()
    await this.persist()
    if (ownerId.startsWith('project:')) this.recovery.onResultsChanged?.(task)
    return summary(task)
  }

  async restoreTask(ownerId: string, taskName: string, generation: number, reason?: string): Promise<NamedBotTaskSummary> {
    await this.load()
    this.validateLifecycleInput(generation, 0, reason)
    const task = this.lifecycleTask(ownerId, taskName, generation)
    if (task.status === 'running') throw new NamedBotTaskConflict('A running named Bot task cannot be restored')
    delete task.closed
    task.lastAction = this.action(ownerId, 'restore', reason, 'applied')
    task.updatedAt = new Date().toISOString()
    await this.persist()
    if (ownerId.startsWith('project:')) this.recovery.onResultsChanged?.(task)
    return summary(task)
  }

  async reorder(ownerId: string, taskName: string, generation: number, position: number, reason?: string): Promise<NamedBotTaskSummary> {
    await this.load()
    this.validateLifecycleInput(generation, 0, reason)
    const task = this.lifecycleTask(ownerId, taskName, generation)
    const owned = this.state.tasks.filter((candidate) => candidate.ownerId === ownerId)
    if (!Number.isSafeInteger(position) || position < 1 || position > owned.length) {
      throw new TypeError('Named Bot task position is invalid')
    }
    const desired = owned.filter((candidate) => candidate !== task)
    desired.splice(position - 1, 0, task)
    const original = [...this.state.tasks]
    const saved = { lastAction: task.lastAction, updatedAt: task.updatedAt }
    let ownedIndex = 0
    this.state.tasks = this.state.tasks.map((candidate) => candidate.ownerId === ownerId
      ? desired[ownedIndex++] ?? candidate
      : candidate)
    task.lastAction = this.action(ownerId, 'reorder', reason, 'applied')
    task.updatedAt = new Date().toISOString()
    try { await this.persist() }
    catch (error) {
      this.state.tasks = original
      task.lastAction = saved.lastAction
      task.updatedAt = saved.updatedAt
      throw error
    }
    return summary(task)
  }

  start(ownerId: string, cwd: string, projectId: string | undefined, input: StartNamedBotTaskInput): Promise<NamedBotTaskSummary> {
    const operation = this.startInternal(ownerId, cwd, projectId, input)
    return this.trackAdmission(operation.catch(async (error) => {
      await input.onSettled?.()
      throw error
    }), () => projectId)
  }

  private async startInternal(ownerId: string, cwd: string, projectId: string | undefined, input: StartNamedBotTaskInput): Promise<NamedBotTaskSummary> {
    await this.load()
    this.validateOwner(ownerId, cwd)
    if (!TASK_PATTERN.test(input.task)) throw new TypeError('Task name must contain only letters, digits, underscores, or hyphens')
    if (!input.prompt.trim()) throw new TypeError('Task prompt must not be empty')
    if (RESUME_ROUNDS.test(input.prompt.trim())) throw new TypeError('/resume-rounds requires an interrupted task')
    nativeCommand(input.agent, input.prompt)
    if (nativeLoopQuery(input.agent, roundCommand(input.prompt))) {
      throw new TypeError('Native query loops require task-continue on an existing session')
    }
    if (this.find(ownerId, input.task)) throw new NamedBotTaskConflict('A named Bot task with this name already exists')
    if (input.dispatchId !== undefined && !isContinuationId(input.dispatchId)) throw new TypeError('Invalid dispatch request ID')
    if ([input.dispatchHash, input.selectionHash].some(hash =>
      hash !== undefined && (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)))) {
      throw new TypeError('Invalid dispatch fingerprint')
    }
    let prior: StoredNamedBotTask | undefined
    if (input.replaces !== undefined) {
      if (!TASK_PATTERN.test(input.replaces)) throw new TypeError('Invalid previous task name')
      prior = this.find(ownerId, input.replaces)
      if (!prior) throw new TypeError(`Previous task ${input.replaces} was not found in this conversation`)
      if (prior.status === 'running') throw new NamedBotTaskConflict(`Previous task ${input.replaces} is still running`)
    }
    const generation = input.replacesGeneration ?? prior?.generation
    const status = prior?.status
    const workspace = await this.resolveWorkspace?.(cwd, projectId)
    if (prior && ownerId.startsWith('project:')) {
      if (status === 'failed') {
        if (!prior.workspace || !workspace || prior.projectId !== projectId || prior.cwd !== cwd) {
          throw new NamedBotTaskConflict('Recovery workspace unavailable')
        }
        await assertNamedBotWorkspace(prior.workspace, workspace)
      }
      if (prior.generation !== generation || prior.status !== status || this.projectBlocked(prior)) {
        throw new NamedBotTaskConflict('Project predecessor changed, unconfirmed or already replaced')
      }
    }
    if (this.find(ownerId, input.task)) throw new NamedBotTaskConflict('A named Bot task with this name already exists')
    const now = new Date().toISOString()
    const task: StoredNamedBotTask = {
      ownerId, task: input.task, agent: input.agent, cwd, projectId, model: input.model,
      budgetRoot: snapshotRoot(input.budgetRoot),
      codexReasoningEffort: input.codexReasoningEffort,
      ...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
      ...(input.dispatchHash ? { dispatchHash: input.dispatchHash } : {}),
      ...(input.selectionHash ? { selectionHash: input.selectionHash } : {}),
      ...(input.replaces ? { replaces: input.replaces } : {}),
      status: 'running', generation: 1, createdAt: now, updatedAt: now, workspace, previous: [], startedAt: now,
      prompt: input.prompt, recoveryId: randomUUID(), phase: 'dispatched',
    }
    this.state.tasks.push(task)
    try { await this.persist() }
    catch (error) {
      this.state.tasks.splice(this.state.tasks.indexOf(task), 1)
      throw error
    }
    this.launch(task, input.prompt, input)
    if (task.ownerId.startsWith('project:')) this.recovery.onResultsChanged?.(task)
    return summary(task)
  }

  continue(ownerId: string, taskName: string, prompt: string, options: ContinueNamedBotTaskOptions = {}): Promise<NamedBotTaskSummary> {
    const operation = this.continueInternal(ownerId, taskName, prompt, options)
    return this.trackAdmission(operation.catch(async (error) => {
      await options.onSettled?.()
      throw error
    }), () => this.find(ownerId, taskName)?.projectId)
  }

  private async continueInternal(ownerId: string, taskName: string, prompt: string, options: ContinueNamedBotTaskOptions): Promise<NamedBotTaskSummary> {
    await this.load()
    if (!prompt.trim()) throw new TypeError('Task prompt must not be empty')
    const rounds = roundCommand(prompt)
    const task = this.find(ownerId, taskName)
    if (!task) throw new Error('Named Bot task was not found')
    const { requestId } = options
    if (requestId !== undefined && !isContinuationId(requestId)) throw new TypeError('Invalid task request ID')
    // Fingerprint the original input before /resume-rounds expands the saved prompt.
    const promptHash = requestId && createHash('sha256').update(prompt, 'utf16le').digest('hex')
    const replay = async (receipt: ContinuationReceipt) => {
      if (receipt.promptHash !== promptHash) throw new NamedBotTaskConflict('Request ID already used with a different prompt')
      await this.writes
      if (receipt.generation !== task.generation || !task.receipts?.includes(receipt)) {
        throw new NamedBotTaskConflict('Request ID belongs to an earlier task generation')
      }
      const result = { ...summary(task), replayed: true }
      await options.onSettled?.()
      return result
    }
    const findReceipt = () => requestId ? task.receipts?.find((entry) => entry.requestId === requestId) : undefined
    const existing = findReceipt()
    if (existing) return replay(existing)
    const generationAtAdmission = task.generation
    const interruptedAtAdmission = task.interrupted
    await options.beforeStart?.()
    const admitted = findReceipt()
    if (admitted) return replay(admitted)
    this.assertAvailable(task, ownerId, taskName)
    if (!task.resume) throw new Error('This named Bot task has no saved continuation point')
    nativeCommand(task.agent, prompt)
    nativeLoopQuery(task.agent, rounds)
    const resuming = RESUME_ROUNDS.test(prompt.trim())
    if (resuming) {
      if (!task.prompt) throw new Error('/resume-rounds requires a saved round prompt')
      const command = roundCommand(task.prompt)
      if (prompt.trim().toLowerCase() !== '/resume-rounds' || !task.interrupted || task.phase !== 'round-completed'
        || !task.round || !command || task.round >= command.rounds || !task.workspace || !this.resolveWorkspace
        || !task.recoveryId || !task.resume.trim()) {
        throw new Error('/resume-rounds requires a verified completed round with rounds remaining')
      }
      prompt = task.prompt
    }
    if (task.workspace && !this.resolveWorkspace) throw new Error('Cannot revalidate the saved task workspace')
    const currentWorkspace = this.resolveWorkspace ? await this.resolveWorkspace(task.cwd, task.projectId) : undefined
    if (task.workspace && currentWorkspace) await assertNamedBotWorkspace(task.workspace, currentWorkspace)
    const concurrent = findReceipt()
    if (concurrent) return replay(concurrent)
    this.assertAvailable(task, ownerId, taskName)
    if (task.generation !== generationAtAdmission || task.interrupted !== interruptedAtAdmission) {
      throw new NamedBotTaskConflict('The named task changed during continuation checks')
    }
    const previousStatus = task.status
    const previousError = task.error
    const previousGeneration = task.generation
    const previousResult = task.lastResult
    const saved = { budgetRoot: task.budgetRoot, workspace: task.workspace, startedAt: task.startedAt, prompt: task.prompt, round: task.round, interrupted: task.interrupted,
      unconfirmed: task.unconfirmed, updatedAt: task.updatedAt, recoveryId: task.recoveryId, phase: task.phase,
      continuationBlocked: task.continuationBlocked }
    // Only recovery may reuse an admitted ticket. A new turn needs its own host authorization.
    if (task.budgetRoot && !options.budgetRoot) throw new Error('Missing host budget root for continuation')
    task.budgetRoot = snapshotRoot(options.budgetRoot)
    if (currentWorkspace) task.workspace = currentWorkspace
    if (!resuming) delete task.round
    task.previous.push(outcome(task))
    task.status = 'running'
    task.generation += 1
    if (requestId && promptHash) {
      task.receipts ??= []
      task.receipts.push({ requestId, promptHash, generation: task.generation })
    }
    task.updatedAt = new Date().toISOString()
    if (!resuming) {
      task.startedAt = task.updatedAt
      task.recoveryId = randomUUID()
      task.phase = 'admitted'
    }
    task.prompt = prompt
    delete task.interrupted
    delete task.unconfirmed
    delete task.continuationBlocked
    delete task.error
    delete task.lastResult
    try { await this.persist() }
    catch (error) {
      task.status = previousStatus
      task.error = previousError
      task.generation = previousGeneration
      task.lastResult = previousResult
      task.previous.pop()
      if (requestId) task.receipts?.pop()
      Object.assign(task, saved)
      throw error
    }
    try { this.recovery.admission?.advance(this.root(task)) }
    catch (error) {
      task.status = 'failed'
      task.error = 'Root admission failed before dispatch'
      delete task.prompt
      await this.persist()
      throw error
    }
    this.launch(task, prompt, options)
    if (task.ownerId.startsWith('project:')) this.recovery.onResultsChanged?.(task)
    return summary(task)
  }

  async close(): Promise<void> {
    this.closing = true
    while (this.admissions.size || this.turns.size) {
      await Promise.allSettled(this.admissions.keys())
      for (const controller of this.active.values()) controller.abort()
      await Promise.allSettled([...this.turns.keys()])
    }
    await this.writes
  }

  async waitForProject(projectId: string): Promise<void> {
    await this.load()
    while (true) {
      const admissions = [...this.admissions].filter(([, project]) => project() === projectId).map(([admission]) => admission)
      const turns = [...this.turns].filter(([, ownerProjectId]) => ownerProjectId === projectId).map(([turn]) => turn)
      if (!turns.length && !admissions.length) return
      await Promise.allSettled([...admissions, ...turns])
    }
  }

  activeBotOwners(): Set<string> {
    const owners = new Set<string>()
    if (this.active.size) for (const task of this.state.tasks) {
      if (task.status === 'running' && this.active.has(this.key(task.ownerId, task.task))) owners.add(task.ownerId)
    }
    return owners
  }

  activeTaskName(projectId: string): string | undefined {
    return this.state.tasks.find(task => task.projectId === projectId && task.status === 'running'
      && this.active.has(this.key(task.ownerId, task.task)))?.task
  }

  hasActiveProject(projectId: string): boolean {
    return [...this.admissions.values()].some((project) => project() === projectId)
      || [...this.turns.values()].includes(projectId)
  }

  private launch(
    task: StoredNamedBotTask,
    prompt: string,
    options: ContinueNamedBotTaskOptions,
  ): void {
    const turn = this.run(task, prompt, options)
    this.turns.set(turn, task.projectId)
    void turn.finally(() => this.turns.delete(turn)).catch(() => undefined)
  }

  private trackAdmission<T>(operation: Promise<T>, project: () => string | undefined): Promise<T> {
    const admission = operation.then(() => undefined, () => undefined)
    this.admissions.set(admission, project)
    void admission.finally(() => this.admissions.delete(admission))
    return operation
  }

  private async runRound(task: StoredNamedBotTask, controller: AbortController,
    input: Omit<NamedBotTaskRun, 'onDelta' | 'onActivity' | 'onProgress' | 'signal'>): Promise<NamedBotTaskResult> {
    const { signal } = controller
    let rejectStalled!: (error: Error) => void
    const tools = new Map<string, boolean>()
    const readOnlyWait = () => tools.size > 0 && [...tools.values()].every(Boolean)
    let lastPhase: NamedTaskProgress['phase']
    let lastResume = input.resume
    let quietMinutes = 0
    const stalled = new Promise<never>((_, reject) => { rejectStalled = reject })
    let timer: ReturnType<typeof setTimeout> | undefined
    let finished = false
    const clear = () => {
      finished = true
      clearTimeout(timer)
      liveProgress.delete(task)
    }
    const report = (change: Partial<NamedTaskProgress>) => {
      if (finished) return
      liveProgress.set(task, { ...liveProgress.get(task), ...change, updatedAt: new Date().toISOString() })
      const limit = readOnlyWait() ? READ_STALL_MINUTES : tools.size ? TOOL_STALL_MINUTES : STALL_MINUTES
      if (timer && quietMinutes === limit) {
        timer.refresh()
        return
      }
      clearTimeout(timer)
      quietMinutes = limit
      timer = setTimeout(() => {
        const name = task.agent === 'grok-build' ? 'Grok Build' : task.agent
        const error = new NamedTaskStall(`${name}${readOnlyWait() ? ' read' : ''} produced no progress for ${limit} minutes. Check the provider and retry.`)
        rejectStalled(error)
        controller.abort(error)
      }, limit * 60_000)
      timer.unref()
    }
    signal.addEventListener('abort', clear, { once: true })
    try {
      const running = this.runners[task.agent]({
        ...input, signal,
        onProgress: (phase) => {
          // Connection churn is not evidence that an outstanding read advanced.
          if (finished || (timer && (phase === 'reconnecting' || (readOnlyWait() && phase === 'waiting')))) return
          if (phase !== 'waiting' && phase === lastPhase) return
          lastPhase = phase
          report({ phase })
        },
        onActivity: (update) => {
          if (finished) return
          if (update.type === 'upsert') {
            const activity = update.activity
            if (activity.id.endsWith(':status') && activity.status === 'running' && tools.size) return
            if (activity.kind !== 'reasoning' && !activity.id.endsWith(':status')) {
              if (activity.status === 'running') {
                // Replayed start frames have the same call ID. Only actual command
                // output, new tool IDs and terminal transitions extend the deadline.
                if (tools.has(activity.id)) return
                tools.set(activity.id, activity.kind === 'tool' && /^(?:read|read_file|readfile)$/i.test(activity.name))
              } else tools.delete(activity.id)
            }
          }
          report({ activity: activityLabel(update), phase: undefined })
        },
        onDelta: (delta) => {
          if (delta) report({ text: progressTail((liveProgress.get(task)?.text ?? '') + delta), phase: undefined })
        },
        onResume: (resume) => {
          if (finished) return
          if (timer && resume !== lastResume) report({})
          lastResume = resume
          input.onResume(resume)
        },
      })
      return await Promise.race([running, stalled])
    } finally {
      signal.removeEventListener('abort', clear)
      clear()
    }
  }

  private async run(
    task: StoredNamedBotTask,
    prompt: string,
    { environment = {}, trustedEnvironment, onSettled, onCapacityLease, admissionSignal }: ContinueNamedBotTaskOptions,
  ): Promise<NamedBotTaskSummary> {
    const key = this.key(task.ownerId, task.task)
    const root = this.root(task)
    const { budgetRoot } = task
    const controller = new AbortController()
    const admission = admissionSignal ? AbortSignal.any([controller.signal, admissionSignal]) : controller.signal
    const checkRoot = (signal = admission) => {
      signal.throwIfAborted()
      if (task.generation !== root.generation) throw new NamedBotTaskConflict('Named Bot task generation is stale')
      this.recovery.admission?.check(root)
      if (budgetRoot) this.recovery.admission?.check(budgetRoot)
    }
    let capacityLease: CapacityLease | undefined
    let unwatch: (() => void) | undefined
    let expiry: ReturnType<typeof setTimeout> | undefined
    let releaseProjectDirectory: (() => void) | undefined
    this.active.set(key, controller)
    const checkpoint = (resume: string): void => {
      if (this.active.get(key) !== controller || !resume || task.resume === resume) return
      if (task.resume) throw new Error('The Agent returned a different continuation point for this named Bot task')
      task.resume = resume
      task.updatedAt = new Date().toISOString()
      void this.persist().catch(() => undefined)
    }
    try {
      checkRoot()
      if (budgetRoot) {
        const deadline = this.recovery.budget?.deadline(budgetRoot)
        if (deadline === undefined || !this.recovery.admission) throw new Error('Missing root budget')
        const remaining = deadline - Date.now()
        if (remaining <= 0) throw new Error('Root deadline reached')
        unwatch = this.recovery.admission.onStop(budgetRoot, () => controller.abort())
        expiry = setTimeout(() => controller.abort(), remaining)
        expiry.unref()
      }
      if (task.ownerId.startsWith('project:') && this.recovery.acquireProjectDirectory) {
        releaseProjectDirectory = await this.recovery.acquireProjectDirectory(task.cwd, admission)
        admission.throwIfAborted()
      }
      const isolatedEnvironment = Object.fromEntries(Object.entries(environment).filter(([name]) => !name.startsWith('AIO_BOT_')))
      if (trustedEnvironment) Object.assign(isolatedEnvironment, trustedEnvironment)
      const command = roundCommand(prompt)
      const operation = command ? nativeLoopQuery(task.agent, command) : nativeCommand(task.agent, prompt)
      const rounds = command?.rounds ?? 1
      const firstRound = task.phase === 'round-completed' && task.round ? task.round + 1 : 1
      for (let round = firstRound; round <= rounds; round++) {
        checkRoot()
        if (!capacityLease && this.capacity) {
          capacityLease = await this.capacity.acquire({
            projectId: task.projectId ?? task.ownerId,
            ...(task.workspace?.managed?.ownerProjectId ? { ownerProjectId: task.workspace.managed.ownerProjectId } : {}),
            signal: admission,
          })
          admission.throwIfAborted()
          onCapacityLease?.(capacityLease)
        }
        admission.throwIfAborted()
        if (task.workspace && this.resolveWorkspace) {
          try {
            await assertNamedBotWorkspace(task.workspace, await this.resolveWorkspace(task.cwd, task.projectId))
          } catch (error) {
            task.continuationBlocked = !(error instanceof GitCheckUnavailableError)
            if (error instanceof GitCheckUnavailableError && !task.resume) {
              throw new Error(`${error.message} No Agent started. Retry explicitly with a new task name and request ID once Git is available.`)
            }
            throw error
          }
        }
        admission.throwIfAborted()
        if (this.recovery.requireReady) {
          await this.recovery.requireReady(task.agent)
          admission.throwIfAborted()
        }
        if (!task.resume && task.ownerId.startsWith('project:') && task.model && this.recovery.checkProjectModel) {
          await this.recovery.checkProjectModel(task.agent, task.model, task.cwd, task.projectId, task.codexReasoningEffort)
          admission.throwIfAborted()
        }
        if (round > 1) {
          task.round = round
          task.recoveryId = randomUUID()
          task.startedAt = new Date().toISOString()
        }
        checkRoot()
        if (task.phase !== 'dispatched') {
          // Invalidate the completed checkpoint durably before any new side effects.
          task.phase = 'dispatched'
          await this.persist()
        }
        checkRoot()
        const payload = {
          ...(task.ownerId.startsWith('project:') ? {
            projectReceipt: { owner: task.ownerId, task: task.task, generation: task.generation },
            codexReasoningEffort: task.codexReasoningEffort,
          } : {}),
          agent: task.agent, cwd: task.cwd, projectId: task.projectId, model: task.model,
          prompt: command ? roundPrompt(command, round) : prompt,
          nativeCommand: operation,
          resume: task.resume, recoveryId: task.recoveryId, environment: isolatedEnvironment,
        }
        const hooks = { checkRoot, signal: controller.signal, onResume: checkpoint }
        let turn: Omit<NamedBotTaskRun, 'onDelta' | 'onActivity' | 'onProgress'> = { ...payload, ...hooks }
        if (budgetRoot) {
          const budget = this.recovery.budget
          if (!budget || !task.recoveryId) throw new Error('Missing root budget or turn identity')
          const request = {
            id: task.recoveryId, kind: 'delegate' as const, controlled: false, input: null, output: null,
            payload: JSON.stringify(payload),
          }
          budget.reserve(budgetRoot, request)
          const permit = budget.claim(budgetRoot, request)
          // The opaque CLI exposes no token receipt. Only the claimed host step is known.
          const frozen = JSON.parse(permit.payload) as typeof payload
          Object.freeze(frozen.environment)
          if (frozen.projectReceipt) Object.freeze(frozen.projectReceipt)
          turn = Object.freeze({ ...frozen, ...hooks })
        }
        const result = await this.runRound(task, controller, turn)
        // Revoking admission prevents the next turn, but preserves a result already delivered.
        checkRoot(controller.signal)
        if (task.resume && result.resume !== task.resume) throw new Error('The Agent returned a different continuation point for this named Bot task')
        if (command && !result.resume?.trim()) throw new Error('The Agent returned no continuation point for this named Bot task')
        task.resume = result.resume
        const complete = command?.goal && goalComplete(result.text)
        if (complete || round === rounds) {
          task.lastResult = limitedResult(result.text)
          if (command?.goal && !complete) throw new Error(`/goal exhausted ${rounds} rounds without AIO_GOAL_COMPLETE evidence`)
          break
        }
        task.round = round
        task.phase = 'round-completed'
        if (command?.intervalMs) {
          capacityLease?.release()
          capacityLease = undefined
          await this.persist()
          await delay(command.intervalMs, undefined, { signal: admission })
        }
      }
      task.status = 'idle'
      delete task.error
    } catch (error) {
      task.status = 'failed'
      // Readiness can fail before the next round starts. Preserve the last verified checkpoint.
      task.interrupted = task.phase === 'round-completed' || (controller.signal.aborted
        && !(error instanceof NamedTaskStall) && !(error instanceof GitCheckUnavailableError))
      task.error = (error instanceof Error ? error.message : String(error)).slice(0, 500)
    } finally {
      unwatch?.()
      clearTimeout(expiry)
      releaseProjectDirectory?.()
      capacityLease?.release()
      this.active.delete(key)
      delete task.unconfirmed
      if (!task.interrupted) {
        delete task.prompt
        delete task.round
      }
      task.updatedAt = new Date().toISOString()
      try { await this.persist() }
      finally {
        for (const wake of [...(this.waiters.get(key) ?? [])]) wake()
        try { this.recovery.onResultsChanged?.(task) } finally { await onSettled?.() }
      }
    }
    return summary(task)
  }

  private find(ownerId: string, task: string): StoredNamedBotTask | undefined {
    return this.state.tasks.find((candidate) => candidate.ownerId === ownerId && candidate.task === task)
  }

  private projectBlocked(task: StoredNamedBotTask): boolean {
    return task.ownerId.startsWith('project:') && (task.unconfirmed === true
      || this.state.tasks.some(row => row.ownerId === task.ownerId && row.replaces === task.task))
  }

  private assertAvailable(task: StoredNamedBotTask, ownerId: string, taskName: string): void {
    if (this.projectBlocked(task)) throw new NamedBotTaskConflict('Project task is unconfirmed or already replaced')
    if (task.closed) throw new NamedBotTaskConflict('This named Bot task is closed')
    if (task.status === 'running' || this.active.has(this.key(ownerId, taskName))) {
      throw new NamedBotTaskConflict('A turn is already running for this named Bot task')
    }
  }

  private key(ownerId: string, task: string): string { return `${ownerId}\0${task}` }

  private lifecycleTask(ownerId: string, taskName: string, generation: number): StoredNamedBotTask {
    const task = this.find(ownerId, taskName)
    if (!task) throw new Error('Named Bot task was not found')
    if (task.generation !== generation) throw new NamedBotTaskConflict('Named Bot task generation is stale')
    return task
  }

  private validateLifecycleInput(generation: number, waitMs: number, reason?: string): void {
    if (!Number.isSafeInteger(generation) || generation < 1) throw new TypeError('Named Bot task generation is invalid')
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS) throw new TypeError('Named Bot task wait is invalid')
    if (reason !== undefined && (!reason.trim() || reason.length > 512)) throw new TypeError('Named Bot task action reason is invalid')
  }

  private action(
    actor: string,
    action: NamedBotTaskAction['action'],
    reason: string | undefined,
    result: NamedBotTaskAction['result'],
  ): NamedBotTaskAction {
    return { action, actor, at: new Date().toISOString(), result, ...(reason ? { reason } : {}) }
  }

  private validateOwner(ownerId: string, cwd: string): void {
    if (!ownerId) throw new TypeError('Bot conversation id must not be empty')
    if (!isAbsolute(cwd)) throw new TypeError('Project directory must be absolute')
  }

  private async load(): Promise<void> {
    this.loaded ??= readFile(this.statePath, 'utf8').then(async (text) => {
      const parsed: unknown = JSON.parse(text)
      if (!isRecord(parsed) || (parsed.version !== 1 && parsed.version !== 2) || !Array.isArray(parsed.tasks)) throw new Error('Named Bot task state is invalid')
      const version = parsed.version
      const tasks = parsed.tasks.map((task) => parseTask(task, version))
      if (tasks.some((task) => !task)) throw new Error('Named Bot task state contains an invalid record')
      this.state = { version: 2, tasks: tasks as StoredNamedBotTask[] }
      for (const task of this.state.tasks) this.recovery.admission?.restore(this.root(task))
      if (version === 1 || parsed.tasks.some((task) => task.status === 'running')) await this.persist()
    }, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    try { await this.loaded } catch (error) { this.loaded = undefined; throw error }
  }

  private async persist(): Promise<void> {
    this.writes = this.writes.catch(() => undefined).then(async () => {
      // Capture the snapshot when this queued write runs so a rolled-back
      // admission cannot be resurrected by an older queued snapshot.
      const text = `${JSON.stringify(this.state, null, 2)}\n`
      await mkdir(dirname(this.statePath), { recursive: true })
      const temporary = `${this.statePath}.${randomUUID()}.tmp`
      await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.statePath)
    })
    await this.writes
  }
}
