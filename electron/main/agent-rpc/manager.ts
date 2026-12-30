import type { PrimeEventEnvelope, PrimeModelDescriptor, RuntimeInfo, TerminalAgent } from '../../../src/types/api'
import { summarizeCodingTask } from '../../../src/lib/coding-task-summary'
import { assertNoMcpAuthenticationCommand } from '../../../src/lib/mcp-policy'
import { parseSessionActionSnapshot } from '../../../src/lib/session-actions'
import { noopLogger, type Logger } from '../logging'
import { resolveExecutable, type ExecutableSource } from '../process-utils'
import { canonicalSessionPath } from '../session-paths'
import { isPathWithin, isRecord, rejectUnknownKeys, requireId, requireRecord, requireString } from '../validation'
import { isThinkingLevel, parseOmpOperation, validateRpcCommand } from './command-schema'
import { isSubagentTool } from './events'
import { OMP_RPC_ADAPTER, type HarnessRpcAdapter } from './harness-adapter'
import { RpcRuntime } from './runtime'
import type { RpcObject } from './types'

/**
 * Structural slice of the provider catalog the manager needs; OmpModelCatalogService
 * satisfies it today.
 */
export interface ProviderCatalog {
  requireAvailableModel(rawKey: unknown, disabledProviders?: ReadonlySet<string>, disabledModels?: ReadonlySet<string>): Promise<PrimeModelDescriptor>
  capabilities(provider: string | undefined, modelId: string | undefined): Promise<PrimeModelDescriptor | undefined>
}

/** Same-process-only spawn flags for unattended children. Not part of the renderer `agent:start` schema. */
export interface UnattendedStartExtras {
  noTitle?: boolean
  appendSystemPromptPath?: string
  /** Trusted OMP configuration overlay for this unattended process only. */
  configOverlayPath?: string
  promptOnly?: boolean
  /** Trusted, same-process-only environment additions. Never renderer input. */
  environment?: NodeJS.ProcessEnv
  /**
   * When false, a new unattended runtime will not stop an existing idle
   * interactive session. Defaults to true for ordinary `start()` so the
   * resident-process cap stays in force.
   */
  evictIdle?: boolean
}

/**
 * Terminal result for one unattended prompt. This is deliberately a
 * main-process type: callers use it to decide whether to queue, wait for a
 * provider quota, or ask the user to intervene; it is never sent over IPC.
 */
export type PromptExecutionOutcomeKind =
  | 'success'
  | 'quota'
  | 'retry'
  | 'attention'
  | 'cancelled'
  | 'timeout'
  | 'runtime-failure'

/**
 * JSON-safe, size-bounded values retained from native OMP task-tool events.
 * They stay in the main process and can be saved with a durable task record.
 */
export type PromptSubagentTraceValue =
  | null
  | boolean
  | number
  | string
  | PromptSubagentTraceValue[]
  | { [key: string]: PromptSubagentTraceValue }

/** A completed native task/subagent tool invocation observed during one prompt. */
export interface PromptSubagentTrace {
  toolCallId: string
  toolName: string
  /** Arguments from tool_execution_start; null means OMP did not provide them. */
  args: PromptSubagentTraceValue
  /** Result from tool_execution_end; null means OMP did not provide one. */
  result: PromptSubagentTraceValue
  isError: boolean
}

export interface PromptExecutionOutcome {
  kind: PromptExecutionOutcomeKind
  /** Bounded provider/runtime diagnostic suitable for durable task state. */
  message?: string
  /** A provider retry hint or OMP auto-retry delay, in milliseconds. */
  retryAfterMs?: number
  /** The last known runtime snapshot. It is absent only after an early exit. */
  runtime?: RuntimeInfo
  /**
   * Completed native OMP task/subagent calls from this prompt. Starts without
   * a matching end are deliberately excluded so callers never treat a partial
   * child invocation as verification evidence.
   */
  subagentTraces: PromptSubagentTrace[]
}

interface PromptTerminalObservation {
  message?: string
  retryAfterMs?: number
  cancelled?: boolean
}

const PROMPT_POLL_MS = 200
// OMP can emit agent_end immediately before auto_retry_start. Wait briefly so
// that retry lifecycle edge arrives before classifying the turn as complete.
const PROMPT_TERMINAL_SETTLE_MS = 750
const PROMPT_IDLE_GRACE_MS = 750
const PROMPT_ERROR_MESSAGE_LIMIT = 4_000
const MAX_SUBAGENT_TRACES = 32
const MAX_PENDING_SUBAGENT_TRACES = 32
const MAX_SUBAGENT_TRACE_ID_LENGTH = 512
const MAX_SUBAGENT_TRACE_TOOL_NAME_LENGTH = 256
const MAX_SUBAGENT_TRACE_VALUE_DEPTH = 6
const MAX_SUBAGENT_TRACE_VALUE_NODES = 96
const MAX_SUBAGENT_TRACE_VALUE_TEXT = 8_000
const MAX_SUBAGENT_TRACE_COLLECTION_ITEMS = 32
/** Commands a user action produces directly; their dispatch is worth a log line, unlike polling traffic. */
const USER_VISIBLE_COMMANDS = new Set(['prompt', 'steer', 'follow_up', 'abort', 'compact'])

type PromptExecutionTerminalOutcome = Omit<PromptExecutionOutcome, 'subagentTraces'>

interface PendingSubagentTrace {
  toolCallId: string
  toolName: string
  args: PromptSubagentTraceValue
}

export class AgentRpcManager {
  private readonly runtimes = new Map<string, RpcRuntime>()
  private readonly startingRuntimes = new Set<string>()
  private readonly runtimeEnvironmentRevisions = new Map<string, number>()
  private readonly unattendedRuntimeIds = new Set<string>()
  private runtimeEnvironmentRevision = 0
  private disabledModels: () => ReadonlySet<string> = () => new Set()
  private eventSink: (envelope: PrimeEventEnvelope) => void = () => undefined
  private runtimeEnvironmentProvider: (scope: { cwd: string; sessionPath?: string; interactive: boolean }) => NodeJS.ProcessEnv = () => ({})
  private runtimeStartListener: (environment: NodeJS.ProcessEnv, info: RuntimeInfo) => void = () => undefined
  private runtimeEndListener: (environment: NodeJS.ProcessEnv, info?: RuntimeInfo) => void = () => undefined
  /** Main-process listeners used by unattended orchestration. They receive the
   * same normalized envelope as the renderer, but never cross the IPC boundary. */
  private readonly eventListeners = new Set<(envelope: PrimeEventEnvelope) => void>()
  private readonly taskByRuntime = new Map<string, string>()
  private runtimeAdmission: Promise<void> = Promise.resolve()
  private closed = false

  constructor(
    private readonly executable: ExecutableSource,
    private readonly authorizeCwd: (cwd: string) => Promise<string>,
    private readonly validateSessionPath: (path: string) => Promise<string>,
    private readonly providers?: ProviderCatalog,
    private readonly disabledProviders: () => ReadonlySet<string> = () => new Set(),
    private readonly adapter: HarnessRpcAdapter = OMP_RPC_ADAPTER,
    /** Approval-mode override consumed only by harness arg builders that support it (OMP). */
    private readonly approvalMode: () => string | undefined = () => undefined,
    private readonly logger: Logger = noopLogger,
  ) {}

  setEventSink(sink: (envelope: PrimeEventEnvelope) => void): void { this.eventSink = sink }

  setDisabledModelsProvider(provider: () => ReadonlySet<string>): void { this.disabledModels = provider }

  taskSummaries(): Map<number, { agent: TerminalAgent; summary: string }> {
    const agent = this.adapter.id
    if (agent !== 'omp' && agent !== 'claude' && agent !== 'codex') return new Map()
    const summaries = new Map<number, { agent: TerminalAgent; summary: string }>()
    for (const [runtimeId, summary] of this.taskByRuntime) {
      const pid = this.runtimes.get(runtimeId)?.pid
      if (pid !== undefined) summaries.set(pid, { agent, summary })
    }
    return summaries
  }

  setRuntimeEnvironmentProvider(provider: (scope: { cwd: string; sessionPath?: string; interactive: boolean }) => NodeJS.ProcessEnv): void {
    this.runtimeEnvironmentProvider = provider
  }

  /** Called once per successfully started runtime with the environment it was spawned with, so capability bridges can bind their claims to the runtime's session. */
  setRuntimeStartListener(listener: (environment: NodeJS.ProcessEnv, info: RuntimeInfo) => void): void {
    this.runtimeStartListener = listener
  }

  /** Called once when ownership of a spawned environment ends, including starts that fail before a runtime can be created. */
  setRuntimeEndListener(listener: (environment: NodeJS.ProcessEnv, info?: RuntimeInfo) => void): void {
    this.runtimeEndListener = listener
  }

  beginShutdown(): void { this.closed = true }

  async start(raw: unknown): Promise<RuntimeInfo> {
    return this.startWithMode(raw, true)
  }

  /**
   * Same-process-only flags for an unattended spawn. Never accepted on the
   * renderer-facing `agent:start` IPC path, which calls `start()` without them.
   */
  async startUnattended(
    raw: unknown,
    approvalModeOverride?: 'write' | 'yolo',
    extras?: UnattendedStartExtras,
  ): Promise<RuntimeInfo> {
    return this.startWithMode(raw, false, approvalModeOverride, extras)
  }

  private async startWithMode(
    raw: unknown,
    interactive: boolean,
    approvalModeOverride?: 'write' | 'yolo',
    extras?: UnattendedStartExtras,
  ): Promise<RuntimeInfo> {
    this.requireOpen()
    const executable = resolveExecutable(this.executable)
    if (!executable) throw new Error(`${this.adapter.agentName} executable was not found`)
    const options = requireRecord(raw, 'options')
    rejectUnknownKeys(options, ['cwd', 'sessionPath', 'model', 'thinking', 'fast'], 'options')
    const cwd = await this.authorizeCwd(requireString(options.cwd, 'cwd', { min: 1, max: 4096 }))
    this.requireOpen()
    const sessionPath = options.sessionPath === undefined
      ? undefined
      : await this.validateSessionPath(requireString(options.sessionPath, 'sessionPath', { max: 4096 }))
    let selectedModel: PrimeModelDescriptor | undefined
    let modelId: string | undefined
    if (options.model !== undefined) {
      selectedModel = this.providers
        ? await this.providers.requireAvailableModel(options.model, this.disabledProviders(), this.disabledModels())
        : undefined
      modelId = selectedModel?.id ?? requireString(options.model, 'model', { min: 1, max: 256, trim: true })
    }
    let thinking: string | undefined
    if (options.thinking !== undefined) {
      thinking = requireString(options.thinking, 'thinking', { min: 1, max: 16, trim: true })
      if (!isThinkingLevel(thinking)) throw new TypeError('Invalid thinking level')
      if (selectedModel && !selectedModel.availableThinkingLevels.includes(thinking)) throw new TypeError(`${selectedModel.name} does not support ${thinking} reasoning`)
    }
    if (options.fast !== undefined && typeof options.fast !== 'boolean') throw new TypeError('fast must be a boolean')
    this.requireOpen()
    const runtimeEnvironmentRevision = this.runtimeEnvironmentRevision
    const providedEnvironment = this.runtimeEnvironmentProvider({ cwd, sessionPath, interactive })
    const runtimeEnvironment = extras?.environment
      ? { ...providedEnvironment, ...extras.environment }
      : providedEnvironment
    let runtime: RpcRuntime | undefined
    let environmentEnded = false
    const notifyRuntimeEnd = (info?: RuntimeInfo): void => {
      if (environmentEnded) return
      environmentEnded = true
      try { this.runtimeEndListener(runtimeEnvironment, info) } catch { /* capability cleanup must never fail runtime cleanup */ }
    }
    try {
      const args = this.adapter.buildStartArgs({
        cwd,
        sessionPath,
        providerId: selectedModel?.provider,
        modelId,
        thinking,
        approvalMode: approvalModeOverride ?? this.approvalMode(),
        noTitle: extras?.noTitle,
        appendSystemPromptPath: extras?.appendSystemPromptPath,
        configOverlayPath: extras?.configOverlayPath,
        environment: runtimeEnvironment,
      })
      runtime = await this.admitRuntime(() => {
        const created = new RpcRuntime(
          executable,
          args,
          cwd,
          (event) => this.forwardEvent(event),
          (closed) => {
            this.startingRuntimes.delete(closed.runtimeId)
            this.runtimes.delete(closed.runtimeId)
            this.runtimeEnvironmentRevisions.delete(closed.runtimeId)
            this.unattendedRuntimeIds.delete(closed.runtimeId)
            this.taskByRuntime.delete(closed.runtimeId)
            notifyRuntimeEnd(closed.snapshot())
          },
          runtimeEnvironment,
          {},
          this.adapter,
          undefined,
          this.logger,
        )
        // Record the environment generation before admission resolves so a
        // concurrent settings refresh cannot mistake this child for a new one.
        this.runtimeEnvironmentRevisions.set(created.runtimeId, runtimeEnvironmentRevision)
        if (!interactive) this.unattendedRuntimeIds.add(created.runtimeId)
        return created
      }, extras?.evictIdle !== false)
      if (runtimeEnvironmentRevision < this.runtimeEnvironmentRevision) void this.retireWhenIdle(runtime)
      await runtime.handshake({ includeContextUsage: !extras?.promptOnly })
      if (!extras?.promptOnly) await this.decorate(runtime)
      if (runtime.snapshot().fastModeSupported && options.fast === true) await runtime.setServiceTier('priority', true)
      try { this.runtimeStartListener(runtimeEnvironment, runtime.snapshot()) } catch { /* capability binding must never fail a start */ }
      this.startingRuntimes.delete(runtime.runtimeId)
      // The model/provider actually in force for this runtime; the spawn
      // record only carries argv length, which hides exactly this.
      this.logger.info('runtime ready', {
        runtimeId: runtime.runtimeId,
        provider: selectedModel?.provider ?? null,
        model: modelId ?? null,
        thinking: thinking ?? null,
        fast: options.fast === true,
        serviceTier: runtime.snapshot().serviceTier ?? null,
        interactive,
        resumedSession: sessionPath !== undefined,
      })
      return runtime.snapshot()
    } catch (error) {
      this.logger.error('runtime start failed', {
        runtimeId: runtime?.runtimeId,
        provider: selectedModel?.provider ?? null,
        model: modelId ?? null,
        interactive,
        reason: error instanceof Error ? error.message : String(error),
      })
      if (runtime) {
        // Release the runtime slot explicitly: the close-event cleanup may never
        // fire if the child cannot be reaped, and a failed start must not remain
        // in the resident-process catalog.
        this.startingRuntimes.delete(runtime.runtimeId)
        this.runtimes.delete(runtime.runtimeId)
        this.runtimeEnvironmentRevisions.delete(runtime.runtimeId)
        await runtime.stop().catch(() => false)
      }
      // Admission/constructor failures have no close event; failed handshakes
      // can also leave an unreapable child. The once guard joins all paths.
      notifyRuntimeEnd(runtime?.snapshot())
      throw error
    }
  }

  /**
   * Retire children launched with stale capability settings. Idle runtimes are
   * stopped now; busy runtimes are polled until their current turn settles.
   */
  async requestRuntimeEnvironmentRefresh(): Promise<void> {
    this.runtimeEnvironmentRevision += 1
    await Promise.all([...this.runtimes.values()].map((runtime) => this.retireWhenIdle(runtime)))
  }

  async ompOperation(runtimeId: string, sessionPath: string, input: string): Promise<RpcObject> {
    this.requireOpen()
    const runtime = this.requireRuntime(runtimeId)
    if (this.adapter.id !== 'omp' || !this.unattendedRuntimeIds.has(runtimeId)
      || runtime.snapshot().sessionFile !== canonicalSessionPath(sessionPath)) {
      throw new Error('Expected an unattended OMP runtime for the requested session')
    }
    const command = parseOmpOperation(input)
    if (command.type === 'compact' && !this.isIdle(runtime)) throw new Error('Compaction requires an idle OMP session')
    if (typeof command.message === 'string') assertNoMcpAuthenticationCommand(command.message, this.adapter.id)
    return runtime.command(command)
  }

  async command(runtimeId: unknown, rawCommand: unknown): Promise<RpcObject> {
    // Message length only, never the message: enough to see that a turn was
    // dispatched at all, and to pair it with the turn lifecycle that follows.
    if (isRecord(rawCommand) && USER_VISIBLE_COMMANDS.has(String(rawCommand.type))) {
      this.logger.info('command dispatched', {
        type: String(rawCommand.type),
        runtimeId: typeof runtimeId === 'string' ? runtimeId : undefined,
        messageChars: typeof rawCommand.message === 'string' ? rawCommand.message.length : 0,
      })
    }
    try {
      return await this.dispatchCommand(runtimeId, rawCommand)
    } catch (error) {
      // Delivery failures for user-visible commands (steer, prompt, follow_up)
      // are otherwise only surfaced as a transient renderer toast; keep a
      // durable trace in the main-process log for diagnosis.
      const type = isRecord(rawCommand) && typeof rawCommand.type === 'string' ? rawCommand.type : 'invalid'
      this.logger.error('command failed', { type, runtimeId: typeof runtimeId === 'string' ? runtimeId : undefined, reason: error instanceof Error ? error.message : String(error) })
      throw error
    }
  }

  private async dispatchCommand(runtimeId: unknown, rawCommand: unknown): Promise<RpcObject> {
    this.requireOpen()
    const runtime = this.requireRuntime(runtimeId)
    const command = await validateRpcCommand(rawCommand, this.validateSessionPath)
    this.requireOpen()
    const policyPrompt = command.type === 'prompt' || command.type === 'steer' || command.type === 'follow_up'
      ? command.message
      : command.type === 'set_heartbeat' ? command.prompt : undefined
    if (typeof policyPrompt === 'string') assertNoMcpAuthenticationCommand(policyPrompt, this.adapter.id)
    // Validation is harness-independent; the harness vocabulary applies after
    // it. set_service_tier passes through untranslated because the fast-mode
    // interception below routes it via runtime.setServiceTier instead.
    const translated = this.adapter.translateCommand(command)
    if (command.type === 'set_model' && this.providers) {
      await this.providers.requireAvailableModel(`${String(command.provider)}/${String(command.modelId)}`, this.disabledProviders(), this.disabledModels())
    }
    if (command.type === 'set_service_tier') {
      const serviceTier = command.serviceTier === 'priority' ? 'priority' : 'default'
      const supported = await runtime.setServiceTier(serviceTier)
      if (!supported) throw new Error('Fast mode is not supported by the selected model')
      return { type: 'response', command: 'set_service_tier', success: true }
    }
    if (Array.isArray(command.images) && command.images.length > 0 && runtime.snapshot().imageInputSupported === false) {
      throw new Error('The active model does not accept images. Choose a vision model and try again.')
    }
    const taskMessage = command.type === 'prompt' || command.type === 'steer' ? command.message : undefined
    const taskSummary = typeof taskMessage === 'string' ? summarizeCodingTask(taskMessage) : ''
    const previousTaskSummary = this.taskByRuntime.get(runtime.runtimeId)
    if (taskSummary) this.taskByRuntime.set(runtime.runtimeId, taskSummary)
    let response: RpcObject
    try {
      response = await runtime.command(translated)
    } catch (error) {
      if (taskSummary && this.taskByRuntime.get(runtime.runtimeId) === taskSummary) {
        if (previousTaskSummary) this.taskByRuntime.set(runtime.runtimeId, previousTaskSummary)
        else this.taskByRuntime.delete(runtime.runtimeId)
      }
      throw error
    }
    if (command.type === 'abort') this.taskByRuntime.delete(runtime.runtimeId)
    if (command.type === 'steer') {
      // A steer can be admitted and consumed before its two action-update
      // edges cross IPC. Refresh after the admission response and attach the
      // authoritative scheduler state so the renderer can settle its
      // optimistic row even when both events raced the response.
      try {
        const state = await runtime.command({ type: 'get_state' })
        const sessionActions = isRecord(state.data) ? parseSessionActionSnapshot(state.data.sessionActions) : null
        // Do not expose RpcRuntime's default empty snapshot when an older
        // harness omits sessionActions: absence is not proof of pickup.
        if (sessionActions) return { ...response, sessionActions }
      } catch { /* action events remain the fallback */ }
      return response
    }
    if (command.type === 'set_model' || command.type === 'cycle_model') {
      const preference = runtime.serviceTierPreference()
      await this.decorate(runtime)
      if (runtime.snapshot().fastModeSupported) await runtime.setServiceTier(preference, true)
    } else if (command.type === 'set_thinking_level' || command.type === 'cycle_thinking_level') await this.decorate(runtime)
    return response
  }

  /**
   * Sends an unattended prompt and waits for its own lifecycle to settle.
   *
   * A plain idle snapshot is not enough to call a turn successful: OMP can
   * emit agent_end and then enter its provider auto-retry backoff. The scoped
   * event listener is attached before the prompt is sent, observes that retry
   * lifecycle, and is always removed before this method settles.
   */
  async runPromptWithOutcome(runtimeId: unknown, prompt: unknown, timeoutMs?: number): Promise<PromptExecutionOutcome> {
    const id = requireId(runtimeId, 'runtimeId')
    const command = isRecord(prompt) && prompt.type === 'prompt'
      ? prompt
      : { type: 'prompt', message: requireString(prompt, 'message', { min: 1, max: 1024 * 1024 }) }
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 60 * 60_000)) {
      throw new TypeError('Invalid scheduled run timeout')
    }
    const runtime = this.requireRuntime(id)
    const startedAt = Date.now()
    const deadline = timeoutMs === undefined ? undefined : startedAt + timeoutMs
    let observedBusy = runtime.snapshot().isStreaming || runtime.snapshot().isCompacting === true
    let retryPending = false
    let retryFailed = false
    let terminalAt: number | undefined
    let terminal: PromptTerminalObservation | undefined
    let subagentQuota: PromptTerminalObservation | undefined
    let immediate: PromptExecutionTerminalOutcome | undefined
    const pendingSubagentTraces = new Map<string, PendingSubagentTrace>()
    const completedSubagentTraces: PromptSubagentTrace[] = []
    const withSubagentTraces = (outcome: PromptExecutionTerminalOutcome): PromptExecutionOutcome => ({
      ...outcome,
      // Do not leak the mutable collector outside the scoped listener. Each
      // outcome gets a stable, completed-only snapshot of its child evidence.
      subagentTraces: completedSubagentTraces.map((trace) => ({ ...trace })),
    })

    const unsubscribe = this.subscribeRuntimeEvents(id, (envelope) => {
      const event = envelope.event
      const type = typeof event.type === 'string' ? event.type : ''
      if (type === 'agent_start') {
        observedBusy = true
        retryPending = false
        retryFailed = false
        terminalAt = undefined
        terminal = undefined
        subagentQuota = undefined
        return
      }
      if (type === 'auto_retry_start') {
        observedBusy = true
        retryPending = true
        retryFailed = false
        terminalAt = undefined
        terminal = undefined
        subagentQuota = undefined
        return
      }
      if (type === 'auto_retry_end') {
        retryPending = false
        if (event.success !== true) {
          retryFailed = true
          terminalAt = Date.now()
          terminal = terminalObservationFromEvent(event)
        }
        return
      }
      if (type === 'agent_end') {
        // OMP's adapter drops non-terminal boundaries today; retain the guard
        // here so a future adapter cannot finalize a continuing run early.
        if (event.isTerminal === false) return
        terminalAt = Date.now()
        const observed = terminalObservationFromEvent(event)
        // A native task/subagent call can exhaust its own provider quota and
        // still let the parent turn finish with a prose summary. Do not lose
        // that strong, structured failure as a normal successful cycle.
        terminal = observed.message ? observed : subagentQuota ?? observed
        return
      }
      if (type === 'tool_execution_start' && isSubagentTool(event.toolName)) {
        recordSubagentTraceStart(event, pendingSubagentTraces)
        return
      }
      if (type === 'tool_execution_end' && isSubagentTool(event.toolName)) {
        recordSubagentTraceEnd(event, pendingSubagentTraces, completedSubagentTraces)
        if (event.isError === true) {
          const message = toolErrorDiagnostic(event.result)
          if (message && isQuotaFailure(message)) {
            subagentQuota = { message, retryAfterMs: retryAfterMsFromText(message) }
          }
        }
        return
      }
      if (type === 'runtime_exit') {
        immediate = event.expected === true
          ? { kind: 'cancelled', message: 'Scheduled runtime was stopped', runtime: runtime.snapshot() }
          : { kind: 'runtime-failure', message: 'Scheduled runtime exited before the prompt completed', runtime: runtime.snapshot() }
        return
      }
      if (type === 'transport_error') {
        immediate = {
          kind: 'runtime-failure',
          message: boundedDiagnostic(event.error) ?? 'The agent RPC transport failed',
          runtime: runtime.snapshot(),
        }
      }
    })

    try {
      try {
        await this.command(id, command)
      } catch (error) {
        return withSubagentTraces(outcomeForFailure(error instanceof Error ? error.message : String(error), runtime.snapshot()))
      }

      for (;;) {
        if (immediate) return withSubagentTraces(immediate)
        if (this.closed) return withSubagentTraces({ kind: 'cancelled', message: 'Agent manager is shutting down', runtime: runtime.snapshot() })
        if (deadline !== undefined && Date.now() >= deadline) {
          try { await runtime.command({ type: 'abort' }) } catch { /* timeout remains authoritative */ }
          return withSubagentTraces({ kind: 'timeout', message: 'Scheduled run timed out', runtime: runtime.snapshot() })
        }
        if (!this.runtimes.has(id)) {
          return withSubagentTraces({ kind: 'runtime-failure', message: 'Scheduled runtime exited before the prompt completed' })
        }

        try { await runtime.command({ type: 'get_state' }) } catch { /* lifecycle events can still settle the result */ }
        if (immediate) return withSubagentTraces(immediate)
        const current = runtime.snapshot()
        const busy = current.isStreaming || current.isCompacting === true
        if (busy) observedBusy = true

        if (terminalAt !== undefined && !retryPending && !busy && Date.now() - terminalAt >= PROMPT_TERMINAL_SETTLE_MS) {
          if (terminal?.cancelled) return withSubagentTraces({ kind: 'cancelled', message: terminal.message ?? 'Scheduled run was cancelled', runtime: current })
          if (terminal?.message) return withSubagentTraces(outcomeForFailure(terminal.message, current, terminal.retryAfterMs))
          if (retryFailed) return withSubagentTraces({ kind: 'retry', message: 'OMP automatic retry failed', runtime: current })
          return withSubagentTraces({ kind: 'success', runtime: current })
        }
        // Compatibility fallback for older harnesses that do not publish turn
        // lifecycle events. The grace period avoids declaring an admitted
        // prompt complete while its first event is still in transit.
        if (!busy && !retryPending && terminalAt === undefined
          && (observedBusy || Date.now() - startedAt >= PROMPT_IDLE_GRACE_MS)) {
          return withSubagentTraces({ kind: 'success', runtime: current })
        }
        await waitForPromptPoll(deadline === undefined ? PROMPT_POLL_MS : Math.min(PROMPT_POLL_MS, Math.max(1, deadline - Date.now())))
      }
    } finally {
      unsubscribe()
    }
  }

  /** Legacy throwing API retained for the existing long-run service and IPC callers. */
  async runPromptToCompletion(runtimeId: unknown, messageValue: unknown, timeoutMs?: number): Promise<RuntimeInfo> {
    const outcome = await this.runPromptWithOutcome(runtimeId, messageValue, timeoutMs)
    if (outcome.kind === 'success' && outcome.runtime) return outcome.runtime
    throw new Error(outcome.message ?? `Scheduled run ended with ${outcome.kind}`)
  }

  async stop(runtimeId: unknown): Promise<boolean> {
    const id = requireId(runtimeId, 'runtimeId')
    const runtime = this.runtimes.get(id)
    if (!runtime) return false
    return runtime.stop()
  }

  list(): RuntimeInfo[] { return [...this.runtimes.values()].map((runtime) => runtime.snapshot()) }

  listInteractive(): RuntimeInfo[] {
    return [...this.runtimes.values()]
      .filter((runtime) => !this.unattendedRuntimeIds.has(runtime.runtimeId))
      .map((runtime) => runtime.snapshot())
  }

  /** Cheap ownership probe for IPC routing; requireRuntime keeps the authoritative not-found error. */
  has(runtimeId: string): boolean { return this.runtimes.has(runtimeId) }

  getForSession(filePath: string): RuntimeInfo | undefined {
    const wanted = canonicalSessionPath(filePath)
    return this.listInteractive().find((runtime) => runtime.sessionFile && canonicalSessionPath(runtime.sessionFile) === wanted)
  }

  async stopForSession(filePath: string): Promise<void> {
    const wanted = canonicalSessionPath(filePath)
    const matches = [...this.runtimes.values()].filter((runtime) => {
      const path = runtime.snapshot().sessionFile
      return path !== undefined && canonicalSessionPath(path) === wanted
    })
    await Promise.all(matches.map((runtime) => runtime.stop()))
  }

  async stopForProjectRoots(roots: string[]): Promise<void> {
    const matches = [...this.runtimes.values()].filter((runtime) => roots.some((root) => isPathWithin(root, runtime.snapshot().cwd)))
    await Promise.all(matches.map((runtime) => runtime.stop()))
  }

  async renameForSession(filePath: string, title: string): Promise<boolean> {
    this.requireOpen()
    const wanted = canonicalSessionPath(filePath)
    const runtime = [...this.runtimes.values()].find((candidate) => {
      const path = candidate.snapshot().sessionFile
      return path !== undefined && canonicalSessionPath(path) === wanted
    })
    if (!runtime) return false
    const response = await runtime.command({ type: 'set_session_name', name: title })
    return response.success === true
  }

  async stopAll(): Promise<void> {
    this.beginShutdown()
    const runtimes = [...this.runtimes.values()]
    await Promise.all(runtimes.map((runtime) => runtime.stop()))
  }

  private async retireWhenIdle(runtime: RpcRuntime): Promise<void> {
    const wantedRevision = this.runtimeEnvironmentRevision
    if (!this.runtimes.has(runtime.runtimeId)
      || (this.runtimeEnvironmentRevisions.get(runtime.runtimeId) ?? wantedRevision) >= wantedRevision) return
    if (this.isIdle(runtime)) {
      await runtime.stop()
      return
    }
    const timer = setTimeout(() => { void this.retireWhenIdle(runtime) }, 250)
    timer.unref()
  }

  private isIdle(runtime: RpcRuntime): boolean {
    if (this.startingRuntimes.has(runtime.runtimeId)) return false
    const snapshot = runtime.snapshot()
    const actions = snapshot.sessionActions
    return !snapshot.isStreaming && !snapshot.isCompacting && !actions?.active
      && (actions?.queuedCount ?? 0) === 0
  }

  private requireOpen(): void {
    if (this.closed) throw new Error(`${this.adapter.agentName} manager is shutting down`)
  }

  private async admitRuntime(createRuntime: () => RpcRuntime, evictIdle = true): Promise<RpcRuntime> {
    let releaseAdmission!: () => void
    const previousAdmission = this.runtimeAdmission
    this.runtimeAdmission = new Promise<void>((resolveAdmission) => { releaseAdmission = resolveAdmission })
    await previousAdmission
    try {
      this.requireOpen()
      // A new session replaces the oldest safely idle child instead of
      // accumulating resident processes. Busy, queued, compacting, and
      // still-starting runtimes remain alive, with no numeric concurrency cap.
      // Long-run iterations pass evictIdle=false so a daytime idle chat is not
      // killed every round.
      if (evictIdle) {
        const idle = [...this.runtimes.values()].find((runtime) => this.isIdle(runtime))
        if (idle) {
          const stopped = await idle.stop()
          if (stopped && this.runtimes.get(idle.runtimeId) === idle) this.runtimes.delete(idle.runtimeId)
        }
      }
      this.requireOpen()
      const runtime = createRuntime()
      this.runtimes.set(runtime.runtimeId, runtime)
      this.startingRuntimes.add(runtime.runtimeId)
      return runtime
    } finally {
      releaseAdmission()
    }
  }

  private async decorate(runtime: RpcRuntime): Promise<void> {
    if (!this.providers) return
    const snapshot = runtime.snapshot()
    runtime.applyCapabilities(await this.providers.capabilities(snapshot.model?.provider, snapshot.model?.id))
  }

  private forwardEvent(envelope: PrimeEventEnvelope): void {
    // Renderer delivery and unattended bookkeeping are independent. A closed
    // webContents (or an observer bug) must not prevent lifecycle cleanup.
    if (envelope.event.type === 'agent_end' || envelope.event.type === 'runtime_exit') this.taskByRuntime.delete(envelope.runtimeId)
    try { this.eventSink(envelope) } catch { /* event sinks are best effort */ }
    for (const listener of this.eventListeners) {
      try { listener(envelope) } catch { /* one observer cannot break another */ }
    }
  }

  /** Registers an in-process listener scoped to one runtime. Callers must
   * dispose it; runPromptWithOutcome does so in a finally block. */
  private subscribeRuntimeEvents(runtimeId: string, listener: (envelope: PrimeEventEnvelope) => void): () => void {
    const scoped = (envelope: PrimeEventEnvelope): void => {
      if (envelope.runtimeId === runtimeId) listener(envelope)
    }
    this.eventListeners.add(scoped)
    return () => { this.eventListeners.delete(scoped) }
  }

  private requireRuntime(value: unknown): RpcRuntime {
    const id = requireId(value, 'runtimeId')
    const runtime = this.runtimes.get(id)
    if (!runtime) throw new Error('Runtime was not found')
    return runtime
  }
}

function waitForPromptPoll(delayMs: number): Promise<void> {
  return new Promise<void>((resolveDelay) => {
    const timer = setTimeout(resolveDelay, delayMs)
    timer.unref()
  })
}

function terminalObservationFromEvent(event: RpcObject): PromptTerminalObservation {
  const messages = Array.isArray(event.messages) ? event.messages : []
  let cancelled = false
  const details: string[] = []
  const add = (value: unknown): void => {
    const text = boundedDiagnostic(value)
    if (text && !details.includes(text)) details.push(text)
  }

  add(event.finalError)
  add(event.errorMessage)
  if (typeof event.error === 'string') add(event.error)
  const inspectMessage = (value: unknown): void => {
    if (!isRecord(value)) return
    if (value.stopReason === 'aborted') cancelled = true
    if (value.stopReason !== 'error' && value.stopReason !== 'aborted') return
    add(value.errorMessage)
    const stopDetails = isRecord(value.stopDetails) ? value.stopDetails : undefined
    add(stopDetails?.explanation)
    // Some harnesses only retain the terminal tool-result text in content.
    if (Array.isArray(value.content)) {
      for (const part of value.content) {
        if (!isRecord(part) || part.type !== 'text') continue
        add(part.text)
      }
    }
  }
  inspectMessage(event.message)
  for (const value of messages) inspectMessage(value)
  return {
    message: details.length > 0 ? details.join('\n').slice(0, PROMPT_ERROR_MESSAGE_LIMIT) : undefined,
    retryAfterMs: retryAfterMsFromEvent(event, details),
    cancelled,
  }
}

/**
 * Keep only paired task-tool events. OMP can emit a result without a start
 * after reconnecting, and treating that orphan as independent verification
 * would be misleading. The two bounded maps also prevent a faulty extension
 * from retaining an unbounded tool stream in the main process.
 */
function recordSubagentTraceStart(event: RpcObject, pending: Map<string, PendingSubagentTrace>): void {
  const identity = subagentTraceIdentity(event)
  if (!identity) return
  if (!pending.has(identity.toolCallId) && pending.size >= MAX_PENDING_SUBAGENT_TRACES) return
  pending.set(identity.toolCallId, {
    ...identity,
    args: boundedSubagentTraceValue(event.args),
  })
}

function recordSubagentTraceEnd(
  event: RpcObject,
  pending: Map<string, PendingSubagentTrace>,
  completed: PromptSubagentTrace[],
): void {
  const identity = subagentTraceIdentity(event)
  if (!identity) return
  const started = pending.get(identity.toolCallId)
  if (!started) return
  pending.delete(identity.toolCallId)
  if (completed.length >= MAX_SUBAGENT_TRACES) return
  completed.push({
    toolCallId: started.toolCallId,
    toolName: started.toolName,
    args: started.args,
    result: boundedSubagentTraceValue(event.result),
    isError: event.isError === true,
  })
}

function subagentTraceIdentity(event: RpcObject): Pick<PendingSubagentTrace, 'toolCallId' | 'toolName'> | undefined {
  const toolCallId = boundedSubagentTraceText(event.toolCallId, MAX_SUBAGENT_TRACE_ID_LENGTH)
  const toolName = boundedSubagentTraceText(event.toolName, MAX_SUBAGENT_TRACE_TOOL_NAME_LENGTH)
  return toolCallId && toolName ? { toolCallId, toolName } : undefined
}

/** Convert an untrusted RPC value into a small, JSON-safe durable value. */
function boundedSubagentTraceValue(value: unknown): PromptSubagentTraceValue {
  const budget = { nodes: MAX_SUBAGENT_TRACE_VALUE_NODES, text: MAX_SUBAGENT_TRACE_VALUE_TEXT }
  return normalizeSubagentTraceValue(value, budget, new WeakSet<object>(), 0)
}

function normalizeSubagentTraceValue(
  value: unknown,
  budget: { nodes: number; text: number },
  seen: WeakSet<object>,
  depth: number,
): PromptSubagentTraceValue {
  if (budget.nodes-- <= 0 || depth > MAX_SUBAGENT_TRACE_VALUE_DEPTH) return '[truncated]'
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : boundedSubagentTraceText(String(value), budget.text) ?? '[unavailable]'
  if (typeof value === 'string') return consumeSubagentTraceText(value, budget)
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[circular]'
    seen.add(value)
    const result: PromptSubagentTraceValue[] = []
    const count = Math.min(value.length, MAX_SUBAGENT_TRACE_COLLECTION_ITEMS)
    for (let index = 0; index < count; index += 1) result.push(normalizeSubagentTraceValue(value[index], budget, seen, depth + 1))
    if (value.length > count) result.push('[truncated]')
    return result
  }
  if (isRecord(value)) {
    if (seen.has(value)) return '[circular]'
    seen.add(value)
    const result: { [key: string]: PromptSubagentTraceValue } = {}
    let entries: [string, unknown][]
    try { entries = Object.entries(value) } catch { return '[unreadable]' }
    const count = Math.min(entries.length, MAX_SUBAGENT_TRACE_COLLECTION_ITEMS)
    for (let index = 0; index < count; index += 1) {
      const [key, nested] = entries[index]
      const safeKey = boundedSubagentTraceText(key, MAX_SUBAGENT_TRACE_TOOL_NAME_LENGTH)
      if (safeKey) result[safeKey] = normalizeSubagentTraceValue(nested, budget, seen, depth + 1)
    }
    if (entries.length > count) result._truncated = '[truncated]'
    return result
  }
  return null
}

function consumeSubagentTraceText(value: string, budget: { text: number }): string {
  const normalized = value.replace(/\0/g, '')
  if (budget.text <= 0) return '[truncated]'
  const limit = Math.min(normalized.length, budget.text)
  budget.text -= limit
  return normalized.length > limit ? `${normalized.slice(0, Math.max(0, limit - 1))}…` : normalized
}

function boundedSubagentTraceText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.replace(/\0/g, '').trim()
  return normalized ? normalized.slice(0, maxLength) : undefined
}

/** Pull a bounded diagnostic from OMP's structured tool-result shape. */
function toolErrorDiagnostic(value: unknown): string | undefined {
  const texts: string[] = []
  const add = (candidate: unknown): void => {
    const text = boundedDiagnostic(candidate)
    if (text && !texts.includes(text) && texts.length < 4) texts.push(text)
  }
  const inspect = (candidate: unknown, depth = 0): void => {
    if (depth > 3 || texts.length >= 4) return
    if (typeof candidate === 'string') { add(candidate); return }
    if (!isRecord(candidate)) return
    add(candidate.errorMessage)
    add(candidate.error)
    add(candidate.text)
    const content = Array.isArray(candidate.content) ? candidate.content : []
    for (const part of content) {
      if (!isRecord(part)) continue
      add(part.text)
      inspect(part.content, depth + 1)
    }
    inspect(candidate.result, depth + 1)
  }
  inspect(value)
  return texts.length > 0 ? texts.join('\n').slice(0, PROMPT_ERROR_MESSAGE_LIMIT) : undefined
}

function outcomeForFailure(rawMessage: string, runtime?: RuntimeInfo, hintedRetryAfterMs?: number): PromptExecutionTerminalOutcome {
  const message = boundedDiagnostic(rawMessage) ?? 'The unattended prompt failed'
  const retryAfterMs = hintedRetryAfterMs ?? retryAfterMsFromText(message)
  if (isQuotaFailure(message)) return { kind: 'quota', message, retryAfterMs, runtime }
  if (isAttentionFailure(message)) return { kind: 'attention', message, runtime }
  if (isCancelledFailure(message)) return { kind: 'cancelled', message, runtime }
  if (isRetryableFailure(message)) return { kind: 'retry', message, retryAfterMs, runtime }
  return { kind: 'runtime-failure', message, runtime }
}

function boundedDiagnostic(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/\0/g, '').trim()
  return text ? text.slice(0, PROMPT_ERROR_MESSAGE_LIMIT) : undefined
}

function retryAfterMsFromEvent(event: RpcObject, messages: readonly string[]): number | undefined {
  const delay = event.delayMs
  if (typeof delay === 'number' && Number.isSafeInteger(delay) && delay >= 0 && delay <= 31 * 24 * 60 * 60_000) return delay
  return messages.map(retryAfterMsFromText).find((value): value is number => value !== undefined)
}

/** Parse only explicit provider hints; plain prose such as "try later" remains unknown. */
function retryAfterMsFromText(message: string): number | undefined {
  const now = Date.now()
  const bounded = (value: number): number | undefined => {
    if (!Number.isFinite(value) || value < 0 || value > 31 * 24 * 60 * 60_000) return undefined
    return Math.round(value)
  }
  const retryAfterMs = /retry-after-ms\s*[:=]\s*(\d+)/i.exec(message)?.[1]
  if (retryAfterMs !== undefined) return bounded(Number(retryAfterMs))
  const retryAfter = /retry-after\s*[:=]\s*([^\s,;]+)/i.exec(message)?.[1]
  if (retryAfter !== undefined) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds)) return bounded(seconds * 1_000)
    const date = Date.parse(retryAfter)
    if (Number.isFinite(date)) return bounded(date - now)
  }
  const resetMs = /x-ratelimit-reset-ms\s*[:=]\s*(\d+)/i.exec(message)?.[1]
  if (resetMs !== undefined) {
    const value = Number(resetMs)
    return bounded(value > 1_000_000_000_000 ? value - now : value)
  }
  const resetSeconds = /x-ratelimit-reset\s*[:=]\s*(\d+)/i.exec(message)?.[1]
  if (resetSeconds !== undefined) {
    const value = Number(resetSeconds)
    return bounded(value > 1_000_000_000 ? value * 1_000 - now : value * 1_000)
  }
  return undefined
}

// These patterns intentionally require account/window wording for persistent
// quota. A bare 429 or "rate limit" is usually a seconds-scale throttle and
// must remain in the retry lane.
const QUOTA_FAILURE_PATTERN = /usage[ _-]?limit|usage_limit_reached|quota[ _-]?(?:exceeded|reached|exhausted|limit|insufficient)|quota\s+will\s+reset|(?:account|subscription|plan|membership)[^\n]{0,80}(?:rate[ _-]?limit|quota|cap)|(?:rate[ _-]?limit|quota|cap)[^\n]{0,80}(?:account|subscription|plan|membership)|insufficient[ _-]?(?:balance|quota)|(?:balance|credits?)[ _-]?(?:exhausted|depleted)|(?:run out of|out of) credits|spending[ _-]?limit|personal-team-blocked|resource[ _-]?exhausted|exhausted your capacity|(?:额度|配额)已?(?:用|耗)(?:完|尽)|使用.{0,30}?上限|限额.{0,30}重置|余额不足/i
const ATTENTION_FAILURE_PATTERN = /\b(?:401|403|unauthori[sz]ed|forbidden|authentication|auth[ _-]?unavailable|no auth available|(?:invalid|no)[ _-]?api[ _-]?key|oauth(?:\s+token)?(?:\s+expired|\s+invalid)?|login required|re-?login|permission denied|access denied|subscription required|payment required|billing(?:\s+(?:error|required|disabled))?)\b/i
const CANCELLED_FAILURE_PATTERN = /\b(?:cancelled|canceled|aborted|user interrupt(?:ed)?|stopped by user)\b/i
const RETRYABLE_FAILURE_PATTERN = /\b(?:408|429|500|502|503|504)\b|rate[ _-]?limit|too many requests|retry(?:ing)?(?:\s+your request)?|(?:network|connection|socket|stream|transport)[ _-]?(?:error|failed|failure|closed|reset)|fetch failed|service[ _-]?unavailable|overloaded|internal(?:\s+server)? error|server error|timed? out|timeout|capacity(?:\s+(?:exceeded|exhausted))?|no capacity|peak (?:load|demand)|upstream/i

function isQuotaFailure(message: string): boolean { return QUOTA_FAILURE_PATTERN.test(message) }
function isAttentionFailure(message: string): boolean { return ATTENTION_FAILURE_PATTERN.test(message) }
function isCancelledFailure(message: string): boolean { return CANCELLED_FAILURE_PATTERN.test(message) }
function isRetryableFailure(message: string): boolean { return RETRYABLE_FAILURE_PATTERN.test(message) }
