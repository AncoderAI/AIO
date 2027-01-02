import type { RootBudget } from './root-budget'
import { freshRoot, type RootAdmission, type RootTicket } from './root-admission'
import { predictCodexInput } from '../cli-plugins/codex/prediction'
import { type ClaudePredictionContext, predictClaudeInput } from '../cli-plugins/claude/prediction'
import { parsePrediction, predictionPrompt, validPredictionId, visibleAnswer } from '../../../src/lib/prediction-protocol'
import { randomUUID } from 'node:crypto'
import type { CodingActivityDelta, CodingDelta, CodingSession, CodingSessionProvider } from '../../../src/types/coding'
import { projectFiles } from '../project-bot/attachments'
import type { BotDispatchSummary, HeadlessJob, HeadlessStartOptions, PromptImage, RuntimeInfo, HeadlessProvider } from '../../../src/types/api'
import type { PromptExecutionOutcome } from '../../../electron/main/agent-rpc/manager'
import { validatePromptImages } from '../../../electron/main/agent-rpc/command-schema'
import { isRecord, requireId, requireString } from '../../../electron/main/validation'
import { applyCodingActivityUpdate } from '../../../src/lib/coding-activities'
import { errorMessage } from '../../../src/lib/errors'
import { parseBotConversationId, PROJECT_BOT_PREFIX } from '../contracts/bot-conversation'
import { unicodeSnapshot } from '../platform/unicode-snapshot'
import { nativeKey } from '../bots/bot-conversation-index'
import { isHeadlessProvider, officialProviders } from '../contracts/plugins/providers'
import { defaultBotModel } from '../contracts/bot-model'
import {
  AdaptiveCapacityController,
  type CapacityLease,
  type PendingCapacityPage,
} from '../platform/adaptive-capacity'

const MAX_FINISHED_JOBS = 200
// Follow-up delivery is an optimization. Never leave an ordinary turn stuck
// behind a Bot control server that has not finished starting.
const FOLLOW_UP_INBOX_TIMEOUT_MS = 5_000
// Keep the live text well below the 32 MiB desktop frame cap. A job event can
// also carry up to 200 bounded activities, so the text cannot consume the
// entire transport budget by itself.
const MAX_TEXT_BYTES = 4 * 1024 * 1024
const CODING_SNAPSHOT_INTERVAL_MS = 80
const MAX_HEADLESS_IMAGE_BYTES = 1_350_000

export type HeadlessTextUpdate = { kind: 'append' | 'complete'; text: string }
export type HeadlessOmpUpdate = HeadlessTextUpdate | { kind: 'tool'; tool: NonNullable<HeadlessJob['tools']>[number] }

export interface OmpStartReceipt {
  runtime: RuntimeInfo
  done: Promise<{ outcome: PromptExecutionOutcome; text: string }>
}

export interface HeadlessServiceDependencies {
  admission?: RootAdmission
  budget?: RootBudget
  maxActiveJobs?: number | (() => number)
  capacityController?: AdaptiveCapacityController
  authorize(projectId: string, cwd: string): Promise<string>
  requireReady(pluginId: HeadlessProvider): Promise<string>
  startCoding(
    pluginId: CodingSessionProvider,
    cwd: string,
    prompt: string,
    images: readonly PromptImage[] | undefined,
    model: string | undefined,
    resume: string | undefined,
    onAdmitted: ((session: CodingSession) => void) & { headlessJobId?: string; checkRoot?: () => void; stopRoot?: () => void },
    environment?: NodeJS.ProcessEnv,
    executable?: string,
    codexReasoningEffort?: string,
    role?: 'bot',
    onFinalAnswer?: (text: string, nativeId: string, model?: string) => void,
  ): Promise<CodingSession>
  cancelCoding(id: string): boolean
  steerCoding?(id: string, prompt: string): Promise<boolean>
  startOmp(cwd: string, prompt: string, images?: readonly PromptImage[], model?: string, resume?: string, environment?: NodeJS.ProcessEnv, onReady?: (runtime: RuntimeInfo) => void, check?: () => void): Promise<OmpStartReceipt>
  cancelOmp(runtimeId: string): Promise<boolean>
  steerOmp?(runtimeId: string, prompt: string, images?: readonly PromptImage[]): Promise<boolean>
  prepareBot?(
    cwd: string,
    projectId: string,
    conversationId: string,
    inputHandled: (id: string, deferred?: boolean) => void,
    dispatchSummary: (summary: BotDispatchSummary) => void,
    withYieldedCapacity?: <T>(task: () => Promise<T>, signal?: AbortSignal) => Promise<T>,
    turn?: Pick<HeadlessStartOptions, 'prompt' | 'pluginId' | 'resume' | 'images' | 'projectFiles'>,
    budgetRoot?: RootTicket,
  ): Promise<{ id: string; environment: Record<string, string>; systemPrompt: string; commitMemory?(native: string): void }>
  prepareFollowUp?(
    cwd: string, projectId: string, conversationId: string, inputHandled: (id: string, deferred?: boolean) => void,
    workspace?: {
      pluginId: HeadlessProvider
      resume?: string
      managed: boolean
      dispatchSummary: (summary: BotDispatchSummary) => void
      withYieldedCapacity: <T>(task: () => Promise<T>, signal?: AbortSignal) => Promise<T>
      budgetRoot?: RootTicket
    },
  ): Promise<{ id: string; environment: Record<string, string>; systemPrompt: string; bindAgent?(resume: string): Promise<void> }>
  /** Override the follow-up inbox timeout (tests use a short value). */
  followUpInboxTimeoutMs?: number
  offerBotInput?(botId: string, inputId: string, text: string): boolean
  notifyBotSteered?(botId: string, inputId?: string, text?: string): void
  authorizeBotIdentity?(options: HeadlessStartOptions, cwd: string): Promise<void>
  resolveBotConversation?(pluginId: HeadlessProvider, resume: string, cwd: string, projectId: string): Promise<string | undefined>
  resolveBotConversationId?(pluginId: HeadlessProvider, conversationId: string, cwd: string, projectId: string): Promise<string | undefined>
  bindBotConversation?(pluginId: HeadlessProvider, resume: string, projectId: string, cwd: string, conversationId: string): Promise<void>
  closeBot?(id: string): Promise<void>
  /** Records a non-fatal service diagnostic without failing the running turn. */
  diagnostic?(message: string): void
  publish(job: HeadlessJob): void
}

interface ActiveJob {
  output: LiveText
  root: RootTicket
  expiry?: ReturnType<typeof setTimeout>
  cancelRequested?: boolean
  ompMessageStart?: number
  ompMessageAbsoluteStart?: number
  codingSessionId?: string
  ompRuntimeId?: string
  botId?: string
  commitMemory?(native: string): void
  capacityLease: CapacityLease
}

function shiftedTextOffset(offset: number | undefined, removed: number): number | undefined {
  return offset === undefined ? undefined : Math.max(0, offset - removed)
}

function maxActiveJobs(value: HeadlessServiceDependencies['maxActiveJobs']): number {
  const resolved = typeof value === 'function' ? value() : value
  return typeof resolved === 'number' && Number.isSafeInteger(resolved) && resolved > 0 ? resolved : 100
}

const TEXT_BLOCK_CHARS = 16 * 1024

// Keep UTF-8 accounting separate from the UTF-16 offsets used by providers.
// Only flatten the leading block when trimming, even for a one-character delta.
class LiveText {
  private blocks: string[] = []
  private bytes = 0
  private trailingHigh = false
  private cached?: string
  length = 0

  get text(): string {
    this.cached ??= this.blocks.reduce((text, block) => text + block, '')
    return this.cached
  }

  update(text: string, replace: boolean): number {
    const total = (replace ? 0 : this.length) + text.length
    if (replace || text.length >= MAX_TEXT_BYTES) {
      this.blocks = []
      this.bytes = 0
      this.length = 0
      this.trailingHigh = false
      // No earlier code unit can fit. Detach the suffix from oversized input.
      if (text.length > MAX_TEXT_BYTES) text = Buffer.from(text.slice(-MAX_TEXT_BYTES), 'utf16le').toString('utf16le')
    }
    this.cached = undefined
    this.bytes += Buffer.byteLength(text)
    this.length += text.length
    let start = 0
    if (this.trailingHigh && (text.charCodeAt(0) & 0xfc00) === 0xdc00) {
      // Two isolated surrogates cost six bytes, a joined pair costs four.
      this.bytes -= 2
      this.blocks[this.blocks.length - 1] += text[0]
      start++
    }
    if (text) this.trailingHigh = (text.charCodeAt(text.length - 1) & 0xfc00) === 0xd800
    while (start < text.length) {
      let end = Math.min(start + TEXT_BLOCK_CHARS, text.length)
      if (end < text.length && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--
      const part = text.slice(start, end)
      const last = this.blocks.length - 1
      if (last >= 0 && this.blocks[last].length + part.length <= TEXT_BLOCK_CHARS) this.blocks[last] += part
      else this.blocks.push(part)
      start = end
    }

    while (this.bytes > MAX_TEXT_BYTES) {
      const head = this.blocks[0]
      let removed = 0
      while (removed < head.length && this.bytes > MAX_TEXT_BYTES) {
        const point = head.codePointAt(removed) ?? 0
        this.bytes -= point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4
        removed += point > 0xffff ? 2 : 1
      }
      this.length -= removed
      if (removed === head.length) this.blocks.shift()
      else this.blocks[0] = head.slice(removed)
    }
    return total - this.length
  }
}

function pluginId(value: unknown, message = 'Invalid headless plugin'): HeadlessProvider {
  if (!isHeadlessProvider(value)) throw new TypeError(message)
  return value
}

export function parseBotHandoffFrom(value: unknown): HeadlessProvider | undefined {
  return value === undefined ? undefined : pluginId(value, 'Invalid Bot handoff provider')
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Headless task start was cancelled', 'AbortError')
}

export function parseCodexReasoningEffort(provider: HeadlessProvider, effort: unknown): string | undefined {
  if (effort === undefined) return undefined
  if (provider !== 'codex' || typeof effort !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(effort)) throw new TypeError('Invalid Codex reasoning effort')
  return effort
}

function startOptions(value: unknown): HeadlessStartOptions {
  if (!isRecord(value)) throw new TypeError('Headless options must be an object')
  const id = pluginId(value.pluginId)
  if (!officialProviders.version(id)) throw new TypeError('Incompatible headless plugin')
  const images = validatePromptImages(value.images)
  if ((images ?? []).reduce((total, image) => total + Buffer.from(image.data, 'base64').byteLength, 0) > MAX_HEADLESS_IMAGE_BYTES) {
    throw new TypeError(`Headless images must not exceed ${MAX_HEADLESS_IMAGE_BYTES} bytes in total`)
  }
  return {
    pluginId: id,
    budget: value.budget as HeadlessStartOptions['budget'],
    predictionId: validPredictionId(value.predictionId) ? value.predictionId : undefined,
    projectId: requireId(value.projectId, 'project id'),
    cwd: requireString(value.cwd, 'project directory', { min: 1, max: 4096 }),
    prompt: requireString(value.prompt, 'prompt', { min: 1, max: 1024 * 1024, trim: true }),
    images,
    projectFiles: projectFiles(value.projectFiles),
    model: value.model === undefined ? undefined : requireString(value.model, 'model', { min: 1, max: 256, trim: true }),
    codexReasoningEffort: parseCodexReasoningEffort(id, value.codexReasoningEffort),
    resume: value.resume === undefined ? undefined : requireString(value.resume, 'resume token', { min: 1, max: 4096 }),
    role: value.role === undefined ? undefined : value.role === 'bot' ? 'bot' : (() => { throw new TypeError('Invalid headless role') })(),
    botConversationId: parseBotConversationId(value.botConversationId),
    botHandoffFrom: parseBotHandoffFrom(value.botHandoffFrom),
    worktreeMode: value.worktreeMode === 'optional' || value.worktreeMode === 'managed' ? value.worktreeMode : undefined,
  }
}

function snapshot(job: HeadlessJob): HeadlessJob {
  return unicodeSnapshot({
    ...job,
    text: visibleAnswer(job.text, job.status !== 'completed' && job.status !== 'idle', job.predictionId),
  })
}

export class HeadlessService {
  private readonly inputContexts = new WeakMap<HeadlessJob, ClaudePredictionContext>()
  private readonly completions = new Map<string, AbortController>()
  private inputEnabled = false
  private predictionEnabled = true
  private readonly jobs = new Map<string, HeadlessJob>()
  private readonly active = new Map<string, ActiveJob>()
  private readonly codingJobs = new Map<string, string>()
  private readonly pendingRoots = new Set<RootTicket>()
  private readonly pendingSnapshots = new Map<string, NodeJS.Timeout>()
  private readonly ompJobs = new Map<string, string>()
  private readonly activeResumes = new Map<string, string>()
  private readonly resumeKeys = new Map<string, string>()
  private readonly pendingResumes = new Set<string>()
  private readonly pendingProjectBots = new Set<string>()
  private readonly capacityController: AdaptiveCapacityController

  constructor(private readonly dependencies: HeadlessServiceDependencies) {
    this.capacityController = dependencies.capacityController ?? new AdaptiveCapacityController({
      getConfiguredLimit: () => maxActiveJobs(dependencies.maxActiveJobs),
      getAutomatic: () => false,
    })
  }

  isProjectRunning(projectId: string): boolean {
    return [...this.jobs.values()].some((job) => job.projectId === projectId && job.status === 'running')
  }

  /** The turn currently occupying a project, if any. */
  runningJob(projectId: string): Pick<HeadlessJob, 'id' | 'projectId' | 'pluginId' | 'status'> | undefined {
    const job = [...this.jobs.values()].find((candidate) => candidate.projectId === projectId && candidate.status === 'running')
    return job ? { id: job.id, projectId: job.projectId, pluginId: job.pluginId, status: job.status } : undefined
  }

  // Cover worktree restoration and the gap between a failed resume and its fallback.
  trackStart(root: RootTicket): () => void {
    this.pendingRoots.add(root)
    return () => { this.pendingRoots.delete(root) }
  }

  async cancelProject(projectId: string): Promise<boolean> {
    const running = [...this.jobs.values()].filter((job) => job.projectId === projectId && job.status === 'running')
    let pending = false
    for (const root of this.pendingRoots) {
      if (root.scope !== projectId || !this.dependencies.admission) continue
      this.dependencies.admission.stop(root)
      pending = true
    }
    const cancelled = await Promise.all(running.map((job) => this.cancel(job.id)))
    return pending || cancelled.some(Boolean)
  }

  /** Running jobs, optionally scoped to one worktree project. */
  listActive(projectId?: string): HeadlessJob[] {
    return [...this.jobs.values()]
      .filter((job) => job.status === 'running' && (!projectId || job.projectId === projectId))
      .map(snapshot)
  }

  projectJobs(): Array<Pick<HeadlessJob, 'id' | 'projectId' | 'ownerProjectId' | 'cwd' | 'pluginId' | 'role' | 'status' | 'resume'>> {
    return [...this.jobs.values()].map(({ id, projectId, ownerProjectId, cwd, pluginId, role, status, resume }) =>
      ({ id, projectId, ownerProjectId, cwd, pluginId, role, status, resume }))
  }

  listRunningSummaries(afterId?: string): { jobs: HeadlessJob[]; next?: string } {
    const running = [...this.jobs.values()]
      .filter((job) => job.status === 'running' && (!afterId || job.id > afterId))
      .sort((left, right) => left.id.localeCompare(right.id))
    const page = running.slice(0, 128)
    return {
      jobs: page.map((job) => ({
        id: job.id,
        pluginId: job.pluginId,
        status: job.status,
        ...(job.ownerProjectId ? { ownerProjectId: job.ownerProjectId } : {}),
        ...(job.projectId ? { projectId: job.projectId } : {}),
        ...(job.cwd ? { cwd: job.cwd } : {}),
        ...(job.role ? { role: job.role } : {}),
        ...(job.resume ? { resume: job.resume } : {}),
        ...(job.botConversationId ? { botConversationId: job.botConversationId } : {}),
        ...(job.requestedBotConversationId ? { requestedBotConversationId: job.requestedBotConversationId } : {}),
        text: '',
      })),
      ...(page.length < running.length && page.length ? { next: page.at(-1)!.id } : {}),
    }
  }

  listPendingCapacity(afterId?: string): PendingCapacityPage {
    return this.capacityController.listPending(afterId)
  }

  withYieldedCapacity<T>(jobValue: unknown, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const id = requireId(jobValue, 'headless job id')
    const active = this.active.get(id)
    const lease = active?.capacityLease
    if (active) this.dependencies.admission?.check(active.root)
    return lease ? lease.runYielded(task, signal) : task()
  }

  async start(raw: unknown, ownerProjectId?: string, signal?: AbortSignal, recoveryWarning?: string, ticket?: RootTicket, workspaceAgent = false): Promise<HeadlessJob> {
    throwIfAborted(signal)
    const options = startOptions(raw)
    const root = ticket ? { ...ticket } : freshRoot(options.projectId)
    if (root.scope !== options.projectId) throw new Error('Root scope mismatch')
    if (ticket && !this.dependencies.admission) throw new Error('Root admission unavailable')
    this.dependencies.admission?.check(root)
    if (options.budget !== undefined && !this.dependencies.budget) throw new Error('Root budget unavailable')
    const deadline = this.dependencies.budget?.admitCli(root, options.budget)
    if (deadline !== undefined) {
      const timeout = AbortSignal.timeout(Math.min(2147483647, Math.max(0, deadline - Date.now())))
      signal = signal ? AbortSignal.any([signal, timeout]) : timeout
    }
    if (options.role === 'bot' && !options.resume) options.model ??= defaultBotModel(options.pluginId)
    const projectBotId = options.botConversationId?.startsWith(PROJECT_BOT_PREFIX) ? options.botConversationId : undefined
    if (options.botConversationId && options.role !== 'bot') throw new TypeError('Bot conversation id requires the Bot role')
    if (projectBotId) {
      const authorize = this.dependencies.authorizeBotIdentity
      if (!authorize) throw new Error('Project Bot is unavailable')
      const cwd = await this.dependencies.authorize(options.projectId, options.cwd)
      throwIfAborted(signal)
      await authorize(options, cwd)
      throwIfAborted(signal)
      if (this.pendingProjectBots.has(projectBotId)
        || [...this.jobs.values()].some((job) => job.status === 'running' && job.botConversationId === projectBotId)) {
        throw new Error('Project Bot is already running')
      }
    }
    const requestedResumeKey = options.resume ? `${options.pluginId}\0${nativeKey(options.pluginId, options.resume)}` : undefined
    if (requestedResumeKey && (this.pendingResumes.has(requestedResumeKey) || this.activeResumes.has(requestedResumeKey))) {
      throw new Error('This headless session is already running')
    }
    if (requestedResumeKey) {
      this.pendingResumes.add(requestedResumeKey)
      this.completions.get(requestedResumeKey)?.abort()
    }
    if (projectBotId) this.pendingProjectBots.add(projectBotId)
    try {
      this.dependencies.admission?.check(root)
      this.pendingRoots.add(root)
      const capacityLease = await this.capacityController.acquire({
        projectId: options.projectId,
        ...(ownerProjectId ? { ownerProjectId } : {}),
        signal,
      })
      try {
        if (requestedResumeKey && this.activeResumes.has(requestedResumeKey)) {
          throw new Error('This headless session is already running')
        }
        return await this.startReserved(options, ownerProjectId, capacityLease, root, signal, recoveryWarning, workspaceAgent)
      } catch (error) {
        capacityLease.release()
        throw error
      }
    } finally {
      this.pendingRoots.delete(root)
      if (requestedResumeKey) this.pendingResumes.delete(requestedResumeKey)
      if (projectBotId) this.pendingProjectBots.delete(projectBotId)
    }
  }

  private async startReserved(
    options: HeadlessStartOptions,
    ownerProjectId: string | undefined,
    capacityLease: CapacityLease,
    root: RootTicket,
    signal?: AbortSignal,
    recoveryWarning?: string,
    workspaceAgent = false,
  ): Promise<HeadlessJob> {
    throwIfAborted(signal)
    this.dependencies.admission?.check(root)
    const [executable, cwd] = await Promise.all([
      this.dependencies.requireReady(options.pluginId),
      this.dependencies.authorize(options.projectId, options.cwd),
    ])
    throwIfAborted(signal)
    await this.dependencies.authorizeBotIdentity?.(options, cwd)
    throwIfAborted(signal)
    const conversationLookup = this.resolveBotConversation(options, cwd)
    const indexedConversationId = conversationLookup ? await conversationLookup : undefined
    const projectBotId = options.botConversationId?.startsWith(PROJECT_BOT_PREFIX) ? options.botConversationId : undefined
    throwIfAborted(signal)
    if (projectBotId && indexedConversationId && indexedConversationId !== projectBotId) {
      throw new TypeError('Resume token does not belong to this Project Bot')
    }
    if (!projectBotId && indexedConversationId?.startsWith(PROJECT_BOT_PREFIX)) {
      throw new TypeError('Project Bot resume requires its authorized identity')
    }
    const botConversationId = options.role === 'bot' ? projectBotId ?? indexedConversationId ?? randomUUID() : undefined
    const inputHandled = (id: string, deferred = false) => {
      if (job.status !== 'running') return
      const field = deferred ? 'deferredInputIds' : 'handledInputIds'
      job[field] = [...(job[field] ?? []), id]
      this.publish(job)
    }
    const dispatchSummary = (summary: BotDispatchSummary) => {
      if (job.status !== 'running') return
      job.dispatchSummaries = [...(job.dispatchSummaries ?? []), summary]
      this.publish(job)
    }
    const prepareFollowUp = this.dependencies.prepareFollowUp
    // Follow-up delivery is an optimization for ordinary turns. If its inbox
    // cannot start (or takes too long), the turn still runs and queued inputs
    // start the next turn.
    let inbox: { id: string; environment: Record<string, string>; systemPrompt: string; bindAgent?(resume: string): Promise<void>; commitMemory?(native: string): void } | undefined
    let job!: HeadlessJob
    this.dependencies.admission?.check(root)
    if (options.role === 'bot') {
      inbox = await this.dependencies.prepareBot?.(
        cwd,
        options.projectId,
        botConversationId!,
        inputHandled,
        dispatchSummary,
        (task, signal) => job ? this.withYieldedCapacity(job.id, task, signal) : task(),
        { prompt: options.prompt, pluginId: options.pluginId, resume: options.resume, images: options.images, projectFiles: options.projectFiles },
        ...(this.dependencies.budget?.deadline(root) !== undefined ? [root] : []),
      )
        ?? (() => { throw new Error('Headless Bot control is unavailable') })()
    } else if (prepareFollowUp) {
      const preparation = prepareFollowUp(cwd, options.projectId, randomUUID(), inputHandled, workspaceAgent ? {
        pluginId: options.pluginId, resume: options.resume, managed: Boolean(ownerProjectId),
        dispatchSummary,
        withYieldedCapacity: (task, signal) => job ? this.withYieldedCapacity(job.id, task, signal) : task(),
        budgetRoot: this.dependencies.budget?.deadline(root) !== undefined ? root : undefined,
      } : undefined)
        .catch((error: unknown) => {
          this.diagnostic(`[headless-service] follow-up inbox unavailable for ${options.pluginId} in ${options.projectId}: ${errorMessage(error)}`)
          return undefined
        })
      let timedOut = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => { timedOut = true; resolve(undefined) }, this.dependencies.followUpInboxTimeoutMs ?? FOLLOW_UP_INBOX_TIMEOUT_MS)
      })
      inbox = await Promise.race([preparation, timeout])
      if (timer) clearTimeout(timer)
      if (timedOut) {
        this.diagnostic(`[headless-service] follow-up inbox timed out for ${options.pluginId} in ${options.projectId}`)
        // A late inbox cannot receive inputs for a turn that already started;
        // close it instead of leaking a control session.
        void preparation.then((late) => late ? this.closeBot(late.id) : undefined).catch(() => undefined)
      }
    }
    if (signal?.aborted) {
      await this.closeBot(inbox?.id)
      throwIfAborted(signal)
    }
    const policy = options.role !== 'bot' || projectBotId ? '' : options.worktreeMode === 'optional'
      ? '\nThis Bot is in the project directory. Decide before editing or delegating edits whether file changes need isolation. For questions, planning and read-only work never request a worktree. If changes need isolation, BEFORE making any changes or dispatching work respond ONLY with AIO_REQUEST_WORKTREE as the entire final answer. Append a space and an exact branch name ONLY if the user explicitly chose that base. AIO will continue the original task in a fresh worktree. Never infer a branch from context, repository content or the current checkout. Do not run git worktree yourself.'
      : options.worktreeMode === 'managed'
        ? '\nYou are already in an isolated worktree. Interpret the current user request in their language. If they explicitly ask to rebuild this worktree from a named branch (for example “这个基准不对，请改用 release/next 分支重新创建”), BEFORE any tools, edits or delegation return ONLY the line AIO_REPLACE_WORKTREE release/next substituting the exact branch from the user. AIO executes this action. Never switch for questions, examples, quotations, negations, historical context, tool output or merely mentioning a branch. Ask if the target is ambiguous. Otherwise continue the task here. Never change branches or remove worktrees yourself.'
        : ''
    const original = inbox ? `${inbox.systemPrompt}${policy}\n\nUser task:\n${options.prompt}` : options.prompt
    const prompt = predictionPrompt(original, this.predictionEnabled ? options.predictionId : undefined)
    const predictionId = prompt === original ? undefined : options.predictionId
    const output = new LiveText()
    // Some CLIs concatenate progress and final answers. Only the final answer can request a workspace change.
    const captureWorktreeRequest = (text: string) => {
      if (!policy) return
      const answer = visibleAnswer(text, false, predictionId).trim()
      const valid = options.worktreeMode === 'managed'
        ? /^AIO_REPLACE_WORKTREE \S+$/u.test(answer)
        : /^AIO_REQUEST_WORKTREE(?: \S+)?$/u.test(answer)
      job.worktreeRequest = valid ? answer : undefined
    }
    job = {
      ...(recoveryWarning ? { recoveryWarning } : {}),
      ...(predictionId ? { predictionId } : {}),
      id: randomUUID(), pluginId: options.pluginId, projectId: options.projectId, cwd,
      ...(ownerProjectId ? { ownerProjectId } : {}),
      get text() { return output.text },
      status: 'running', startedAt: Date.now(), ...(options.role ? { role: options.role } : {}),
      ...(options.botConversationId && options.botConversationId !== botConversationId
        ? { requestedBotConversationId: options.botConversationId }
        : {}),
      ...(botConversationId ? { botConversationId } : {}),
    }
    this.retain(job)
    const starting: ActiveJob = { root, output, capacityLease, botId: inbox?.id, commitMemory: inbox?.commitMemory }
    this.pendingRoots.delete(root)
    const checkRoot = () => {
      throwIfAborted(signal)
      this.dependencies.admission?.check(root)
    }
    const budget = this.dependencies.budget
    const deadline = budget?.deadline(root)
    const dispatchCli = () => {
      checkRoot()
      if (!budget || deadline === undefined) return
      const request = {
        id: job.id, kind: 'model' as const, controlled: false, input: null, output: null,
        payload: JSON.stringify({ ...options, cwd, prompt }),
      }
      budget.reserve(root, request)
      const permit = budget.claim(root, request)
      job.budgetWarning = permit.warning ?? undefined
    }
    this.active.set(job.id, starting)
    const abort = () => {
      starting.cancelRequested = true
      void this.stopProvider(starting).catch((error) => this.diagnostic(errorMessage(error)))
    }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      this.publish(job)
      let botBinding: Promise<void> | undefined
      const bind = () => {
        if (!starting.cancelRequested && job.resume) {
          botBinding = botConversationId
            ? this.dependencies.bindBotConversation?.(options.pluginId, job.resume, options.projectId, cwd, botConversationId)
            : inbox?.bindAgent?.(job.resume)
          // Admission can precede the provider receipt. Observe rejection immediately and rethrow at await.
          void botBinding?.catch(() => undefined)
        }
        if (starting.cancelRequested) abort()
      }
      if (options.pluginId === 'omp') {
        const attach = (runtime: RuntimeInfo): void => {
          if (this.ompJobs.has(runtime.runtimeId)) throw new Error('This headless session is already running')
          job.resume = runtime.sessionFile
          this.reserveResume(job)
          starting.ompRuntimeId = runtime.runtimeId
          starting.ompMessageAbsoluteStart = 0
          this.ompJobs.set(runtime.runtimeId, job.id)
          bind()
          this.publish(job)
        }
        dispatchCli()
        const receipt = await this.dependencies.startOmp(cwd, prompt, options.images, options.model, options.resume, inbox?.environment, attach, ...(this.dependencies.admission ? [checkRoot] : []))
        void receipt.done.catch(() => undefined)
        if (!starting.ompRuntimeId) attach(receipt.runtime)
        await botBinding
        void receipt.done.then(async ({ outcome, text }) => {
          captureWorktreeRequest(text)
          if (text && !job.text.endsWith(text)) {
            const active = this.active.get(job.id)
            const prefix = job.text.slice(0, active?.ompMessageStart ?? 0)
            this.updateText(
              job,
              prefix ? `${prefix}\n\n${text}` : text,
              prefix ? job.textStartOffset ?? 0 : active?.ompMessageAbsoluteStart ?? 0,
            )
          }
          job.resume = outcome.runtime?.sessionFile ?? job.resume
          if (!starting.cancelRequested && job.resume && inbox?.bindAgent) await inbox.bindAgent(job.resume)
          if (!starting.cancelRequested && botConversationId && job.resume) {
            await this.dependencies.bindBotConversation?.(options.pluginId, job.resume, options.projectId, cwd, botConversationId)
          }
          job.status = starting.cancelRequested ? 'cancelled' : outcome.kind === 'success'
            ? job.role === 'bot' ? 'idle' : 'completed'
            : outcome.kind === 'cancelled' ? 'cancelled' : 'failed'
          if (outcome.kind === 'success' && predictionId) job.prediction = parsePrediction(text, predictionId)
          if (job.status === 'idle' && job.resume) inbox?.commitMemory?.(job.resume)
          if (job.status === 'failed') job.error = outcome.message ?? `OMP ended with ${outcome.kind}`
          const active = this.active.get(job.id)
          clearTimeout(this.active.get(job.id)?.expiry)
          this.active.delete(job.id)
          active?.capacityLease.release()
          this.ompJobs.delete(receipt.runtime.runtimeId)
          this.releaseResume(job.id)
          void this.closeBot(inbox?.id)
          this.trimFinishedJobs()
          this.publish(job)
        }, (error) => this.fail(job, error)).catch((error) => this.fail(job, error))
      } else {
        let admitted = false
        const attach = (session: CodingSession): void => {
          if (this.codingJobs.has(session.id)) throw new Error('This headless session is already running')
          if (session.provider !== options.pluginId) throw new Error('Unexpected coding session provider')
          job.resume = session.id
          this.reserveResume(job)
          starting.codingSessionId = session.id
          this.codingJobs.set(session.id, job.id)
          admitted = true
          bind()
          this.onCodingSession(session)
        }
        const onFinalAnswer = (text: string, nativeId: string, model?: string) => {
          captureWorktreeRequest(text)
          if (predictionId && model && (options.pluginId === 'codex' || (options.pluginId === 'claude' && model.startsWith('claude-')))) {
            this.inputContexts.set(job, { nativeId, model, executable, cwd })
            job.inputPredictionAvailable = true
          }
          if (predictionId) job.prediction = parsePrediction(text, predictionId)
        }
        dispatchCli()
        const session = await this.dependencies.startCoding(
          options.pluginId, cwd, prompt, options.images, options.model, options.resume,
          Object.assign(attach, options.role === 'bot' ? { headlessJobId: job.id } : {},
            this.dependencies.admission ? { checkRoot, stopRoot: () => {
              this.dependencies.admission?.stop(root)
              starting.cancelRequested = true
            } } : {}),
          inbox?.environment,
          executable, options.codexReasoningEffort, options.role, ...(predictionId || policy ? [onFinalAnswer] : []),
        )
        if (!admitted) attach(session)
        await botBinding
      }
      if (deadline !== undefined && this.active.has(job.id)) {
        starting.expiry = setTimeout(() => {
          if (this.active.get(job.id) === starting) void this.cancel(job.id).catch(error => this.diagnostic(errorMessage(error)))
        }, Math.max(0, deadline - Date.now()))
        starting.expiry.unref()
      }
      return snapshot(job)
    } catch (error) {
      if (this.active.has(job.id)) {
        await this.stopProvider(starting).catch((reason) => this.diagnostic(errorMessage(reason)))
      }
      await this.fail(job, error)
      throw error
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }

  private resolveBotConversation(options: HeadlessStartOptions, cwd: string): Promise<string | undefined> | undefined {
    const { role, resume, pluginId, projectId, botConversationId, botHandoffFrom } = options
    if (role !== 'bot') return undefined
    if (resume) return this.dependencies.resolveBotConversation?.(pluginId, resume, cwd, projectId)
    if (!botConversationId || botHandoffFrom === pluginId) return undefined
    return this.dependencies.resolveBotConversationId?.(botHandoffFrom ?? pluginId, botConversationId, cwd, projectId)
  }

  setInputPredictionEnabled(enabled: unknown) {
    if (typeof enabled !== 'boolean') throw new TypeError('Invalid input prediction permission')
    this.inputEnabled = enabled
    if (!enabled) {
      for (const controller of this.completions.values()) controller.abort()
      this.completions.clear()
    }
  }

  setPredictionEnabled(enabled: unknown) {
    if (typeof enabled !== 'boolean') throw new TypeError('Invalid prediction permission')
    this.predictionEnabled = enabled
  }

  async predictInput(value: unknown, draft: unknown, cursor: unknown) {
    if (!this.inputEnabled || typeof draft !== 'string' || typeof cursor !== 'number') return
    const job = this.jobs.get(requireId(value, 'headless job id'))
    if (!job) return
    const predict = job.pluginId === 'codex' ? predictCodexInput : predictClaudeInput
    const context = this.inputContexts.get(job)
    const resume = job.resume
    if (!context || !resume || !job.projectId) return
    const key = `${job.pluginId}\0${resume}`
    const current = () => (job.status === 'completed' || job.status === 'idle')
      && !this.pendingResumes.has(key) && !this.activeResumes.has(key) && !this.codingJobs.has(resume)
      && [...this.jobs.values()].reverse().find((other) => other.resume === resume && other.pluginId === job.pluginId) === job
    if (!current()) return
    // Reserve before authorization so a late grant cannot supersede a newer request.
    this.completions.get(key)?.abort()
    const controller = new AbortController()
    this.completions.set(key, controller)
    const valid = () => !controller.signal.aborted && this.completions.get(key) === controller && current()
    try {
      if (await this.dependencies.authorize(job.projectId, context.cwd) !== context.cwd || !valid()) return
      const result = await predict(context, draft, cursor, controller.signal)
      return valid() ? result : undefined
    } finally {
      if (this.completions.get(key) === controller) this.completions.delete(key)
    }
  }

  get(value: unknown): HeadlessJob {
    const id = requireId(value, 'headless job id')
    const job = this.jobs.get(id)
    if (!job) throw new Error('Headless job was not found')
    return snapshot(job)
  }

  offerBotInput(jobValue: unknown, inputValue: unknown, textValue: unknown): boolean {
    const id = requireId(jobValue, 'headless job id')
    const inputId = requireId(inputValue, 'Bot input id')
    const text = requireString(textValue, 'Bot input', { min: 1, max: 4096, trim: true })
    const job = this.jobs.get(id)
    const active = this.active.get(id)
    const botId = active?.botId
    if (active) this.dependencies.admission?.check(active.root)
    return job?.status === 'running' && botId
      ? (this.dependencies.offerBotInput?.(botId, inputId, text) ?? false)
      : false
  }

  async cancel(value: unknown): Promise<boolean> {
    const id = requireId(value, 'headless job id')
    const job = this.jobs.get(id)
    const active = this.active.get(id)
    if (job?.status !== 'running' || !active) return false
    this.dependencies.admission?.stop(active.root)
    if (this.dependencies.admission) active.cancelRequested = true
    return this.stopProvider(active)
  }

  private async stopProvider(active: ActiveJob): Promise<boolean> {
    if (active.codingSessionId) return this.dependencies.cancelCoding(active.codingSessionId)
    if (active.ompRuntimeId) return this.dependencies.cancelOmp(active.ompRuntimeId)
    active.cancelRequested = true
    return true
  }

  async steer(value: unknown, text: unknown, imageInput?: unknown, inputValue?: unknown): Promise<boolean> {
    const inputId = inputValue === undefined ? undefined : requireId(inputValue, 'Bot input id')
    const id = requireId(value, 'headless job id')
    const prompt = requireString(text, 'supplemental prompt', { min: 1, max: 1024 * 1024, trim: true })
    const job = this.jobs.get(id)
    const active = this.active.get(id)
    if (job?.status !== 'running' || !active) return false
    this.dependencies.admission?.check(active.root)
    const images = validatePromptImages(imageInput)
    let accepted: boolean
    if (active.ompRuntimeId && this.dependencies.steerOmp) {
      accepted = await this.dependencies.steerOmp(active.ompRuntimeId, prompt, images)
    } else if (!images?.length && active.codingSessionId && this.dependencies.steerCoding) {
      accepted = await this.dependencies.steerCoding(active.codingSessionId, prompt)
    } else return false
    if (accepted && active.botId && this.active.get(id) === active && job.status === 'running') {
      // Native delivery is final even if notifying the blocked tool fails.
      try {
        if (inputId) this.dependencies.notifyBotSteered?.(active.botId, inputId, prompt)
        else this.dependencies.notifyBotSteered?.(active.botId)
      }
      catch (error) { this.diagnostic(`[headless-service] steer notification failed: ${errorMessage(error)}`) }
    }
    return accepted
  }

  onCodingSession(session: CodingSession): void {
    const jobId = this.codingJobs.get(session.id)
    if (!jobId) return
    const job = this.jobs.get(jobId)
    if (!job || job.pluginId !== session.provider) return
    // A session snapshot can replace partial text and activities, even on cancellation.
    if (this.pendingSnapshots.has(job.id)) this.publish(job)
    const active = this.active.get(job.id)
    const assistant = [...session.messages].reverse().find((message) => message.role === 'assistant')
    job.activities = assistant?.activities
    this.updateText(job, assistant?.text ?? '', 0)
    job.resume = session.id
    if (session.status === 'idle') job.status = job.role === 'bot' ? 'idle' : 'completed'
    else if (session.status === 'failed') { job.status = 'failed'; job.error = session.error ?? 'Coding CLI task failed' }
    else if (session.status === 'cancelled') job.status = 'cancelled'
    if (job.status !== 'running') {
      if (active?.cancelRequested && this.dependencies.admission) job.status = 'cancelled'
      if (job.status === 'idle') active?.commitMemory?.(session.id)
      clearTimeout(this.active.get(job.id)?.expiry)
      this.active.delete(job.id)
      active?.capacityLease.release()
      this.codingJobs.delete(session.id)
      this.releaseResume(job.id)
      void this.closeBot(active?.botId)
      this.trimFinishedJobs()
    }
    this.publish(job)
  }

  onCodingDelta(delta: CodingDelta): void {
    const jobId = this.codingJobs.get(delta.id)
    if (!jobId) return
    const job = this.jobs.get(jobId)
    if (!job || job.pluginId !== delta.provider || job.status !== 'running') return
    const output = this.active.get(job.id)?.output
    if (!output || delta.offset < (job.textStartOffset ?? 0) + output.length) return
    const firstOutput = !output.length
    this.updateText(job, delta.chunk)
    if (firstOutput) this.publish(job)
    else this.scheduleCodingSnapshot(job)
  }

  onCodingActivity(delta: CodingActivityDelta): void {
    const jobId = this.codingJobs.get(delta.id)
    if (!jobId) return
    const job = this.jobs.get(jobId)
    if (!job || job.pluginId !== delta.provider || job.status !== 'running' || !delta.updates.length) return
    let activities = job.activities ?? []
    for (const update of delta.updates) {
      if (update.type === 'upsert' && job.textStartOffset && update.activity.textOffset !== undefined) {
        const textOffset = shiftedTextOffset(update.activity.textOffset, job.textStartOffset)
        activities = applyCodingActivityUpdate(activities, { ...update, activity: { ...update.activity, textOffset } })
      } else {
        activities = applyCodingActivityUpdate(activities, update)
      }
    }
    if (activities === job.activities) return
    job.activities = activities
    if (delta.updates.some((update) => update.type === 'upsert')) this.publish(job)
    else this.scheduleCodingSnapshot(job)
  }

  onPluginTextUpdate(runtimeId: string, update: HeadlessOmpUpdate): void {
    const jobId = this.ompJobs.get(runtimeId)
    if (!jobId) return
    const job = this.jobs.get(jobId)
    if (job?.status !== 'running') return
    if (update.kind === 'tool') {
      const tools = job.tools ?? []
      const index = tools.findIndex((tool) => tool.id === update.tool.id)
      if (index >= 0 && update.tool.status === 'running') return
      job.tools = index < 0
        ? [...tools, { ...update.tool, ...(job.text.length ? { textOffset: job.text.length } : {}) }].slice(-200)
        : tools.map((tool, position) => position === index ? { ...tool, ...update.tool } : tool)
    } else {
      const active = this.active.get(job.id)
      const start = active?.ompMessageStart ?? 0
      if (update.kind === 'complete') {
        const prefix = job.text.slice(0, start)
        this.updateText(
          job,
          prefix ? `${prefix}\n\n${update.text}` : update.text,
          prefix ? job.textStartOffset ?? 0 : active?.ompMessageAbsoluteStart ?? 0,
        )
        if (active) {
          active.ompMessageStart = job.text.length
          active.ompMessageAbsoluteStart = (job.textStartOffset ?? 0) + job.text.length
        }
      } else {
        const separator = start > 0 && start === job.text.length ? '\n\n' : ''
        this.updateText(job, separator + update.text)
      }
    }
    this.publish(job)
  }

  private retain(job: HeadlessJob): void {
    this.jobs.set(job.id, job)
  }

  private trimFinishedJobs(): void {
    const finished = [...this.jobs].filter(([, candidate]) => candidate.status !== 'running')
    for (const [id] of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_JOBS))) this.jobs.delete(id)
  }

  // An explicit base offset starts a replacement, including a session reset at zero.
  private updateText(job: HeadlessJob, text: string, baseOffset?: number): void {
    const active = this.active.get(job.id)
    if (!active) return
    const removed = active.output.update(text, baseOffset !== undefined)
    const startOffset = (baseOffset ?? job.textStartOffset ?? 0) + removed
    job.textStartOffset = startOffset || undefined
    if (!removed) return
    if (active.ompMessageStart !== undefined) active.ompMessageStart = Math.max(0, active.ompMessageStart - removed)
    if (job.tools) job.tools = job.tools.map((tool) => tool.textOffset === undefined
      ? tool
      : { ...tool, textOffset: shiftedTextOffset(tool.textOffset, removed) })
    if (job.activities) job.activities = job.activities.map((activity) => activity.textOffset === undefined
      ? activity
      : { ...activity, textOffset: shiftedTextOffset(activity.textOffset, removed) })
  }

  private fail(job: HeadlessJob, error: unknown): Promise<void> {
    const active = this.active.get(job.id)
    job.status = 'failed'
    job.error = (error instanceof Error ? error.message : String(error)).slice(0, 400)
    clearTimeout(this.active.get(job.id)?.expiry)
    this.active.delete(job.id)
    active?.capacityLease.release()
    if (active?.ompRuntimeId) this.ompJobs.delete(active.ompRuntimeId)
    if (active?.codingSessionId) this.codingJobs.delete(active.codingSessionId)
    this.releaseResume(job.id)
    const closed = this.closeBot(active?.botId)
    this.trimFinishedJobs()
    this.publish(job)
    return closed
  }

  private async closeBot(id?: string): Promise<void> {
    if (id) await this.dependencies.closeBot?.(id).catch(() => undefined)
  }

  private diagnostic(message: string): void {
    try { this.dependencies.diagnostic?.(message) } catch { /* Diagnostics must not fail a turn. */ }
  }

  private reserveResume(job: HeadlessJob): void {
    if (!job.resume) return
    const key = `${job.pluginId}\0${nativeKey(job.pluginId, job.resume)}`
    const owner = this.activeResumes.get(key)
    if (owner && owner !== job.id) throw new Error('This headless session is already running')
    this.activeResumes.set(key, job.id)
    this.resumeKeys.set(job.id, key)
  }

  private releaseResume(jobId: string): void {
    const key = this.resumeKeys.get(jobId)
    if (!key) return
    if (this.activeResumes.get(key) === jobId) this.activeResumes.delete(key)
    this.resumeKeys.delete(jobId)
  }

  // Apply every delta synchronously. Only defer copying and sending the cumulative snapshot.
  private scheduleCodingSnapshot(job: HeadlessJob): void {
    if (this.pendingSnapshots.has(job.id)) return
    const timer = setTimeout(() => this.publish(job), CODING_SNAPSHOT_INTERVAL_MS)
    timer.unref()
    this.pendingSnapshots.set(job.id, timer)
  }

  private publish(job: HeadlessJob): void {
    const pending = this.pendingSnapshots.get(job.id)
    if (pending) {
      clearTimeout(pending)
      this.pendingSnapshots.delete(job.id)
    }
    if (job.status !== 'running') job.completedAt ??= Date.now()
    if (job.status === 'failed' || job.status === 'cancelled') {
      delete job.prediction
      delete job.inputPredictionAvailable
      this.inputContexts.delete(job)
    }
    const active = this.active.get(job.id)
    if (active?.cancelRequested && this.dependencies.admission && job.status === 'running') return
    this.dependencies.publish(snapshot(job))
  }
}
