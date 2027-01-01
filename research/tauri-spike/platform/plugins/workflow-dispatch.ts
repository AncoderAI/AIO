import { createHash } from 'node:crypto'
import type { HeadlessJob, HeadlessStartOptions } from '../../../../src/types/api'
import { parseWorkflowNodeRef } from '../../contracts/plugins/platform-workflows'
import type { PluginVersionPin, PluginVersionResolver } from './plugin-version-resolution'
import type { openWorkflowStore, WorkflowAttemptRef } from './workflow-store'
import type { WorkflowNodeRef, WorkflowNodeView } from '../../contracts/plugins/platform-workflows'
import { isHeadlessProvider, officialProviders } from '../../contracts/plugins/providers'
import type { HeadlessService } from '../../headless/headless-service'

export const WORKFLOW_DISPATCH_AGENTS = Object.freeze(['omp', 'claude'] as const)
export type WorkflowDispatchAgent = (typeof WORKFLOW_DISPATCH_AGENTS)[number]
type HeadlessBudget = NonNullable<HeadlessStartOptions['budget']>

function nonEmpty(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${field} is required`)
  const normalized = value.trim()
  if (normalized.length > max) throw new TypeError(`${field} is too long`)
  return normalized
}

export function parseWorkflowDispatchAgent(value: unknown): WorkflowDispatchAgent {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('Workflow node agent is required')
  const agent = value.trim()
  if (!isHeadlessProvider(agent)) throw new TypeError(`Unknown workflow agent: ${agent}`)
  if (!WORKFLOW_DISPATCH_AGENTS.includes(agent as WorkflowDispatchAgent) || !officialProviders.version(agent)) {
    throw new TypeError(`Unsupported workflow agent: ${agent}`)
  }
  return agent as WorkflowDispatchAgent
}

export interface WorkflowDispatchNodeInput {
  agent: unknown
  model: unknown
  pluginVersion: unknown
}

export interface ParsedWorkflowDispatchNode {
  agent: WorkflowDispatchAgent
  model: string
  pluginVersion: string
}

export function parseWorkflowDispatchNode(input: WorkflowDispatchNodeInput): ParsedWorkflowDispatchNode {
  return {
    agent: parseWorkflowDispatchAgent(input.agent),
    model: nonEmpty(input.model, 'Workflow node model', 128),
    pluginVersion: nonEmpty(input.pluginVersion, 'Workflow node plugin version', 256),
  }
}

export interface WorkflowDispatchContext {
  projectId: string
  cwd: string
  prompt: string
  budget?: HeadlessBudget
}

function parseBudget(value: unknown): HeadlessBudget | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid workflow budget')
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => !['mode', 'steps', 'durationMs', 'tokens'].includes(key))) {
    throw new TypeError('Invalid workflow budget')
  }
  const count = (field: 'steps' | 'durationMs' | 'tokens'): number => {
    const number = record[field]
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 0) throw new TypeError('Invalid workflow budget')
    return number
  }
  if (record.mode !== 'strict' && record.mode !== 'observe') throw new TypeError('Invalid workflow budget')
  return { mode: record.mode, steps: count('steps'), durationMs: count('durationMs'), tokens: count('tokens') }
}

function parseContext(input: WorkflowDispatchContext): WorkflowDispatchContext {
  return {
    projectId: nonEmpty(input.projectId, 'Workflow projectId', 256),
    cwd: nonEmpty(input.cwd, 'Workflow cwd', 4_096),
    prompt: nonEmpty(input.prompt, 'Workflow prompt', 1_048_576),
    ...(input.budget === undefined ? {} : { budget: parseBudget(input.budget) }),
  }
}

export interface BuildWorkflowDispatchRequestInput extends WorkflowDispatchContext {
  runId: string
  nodeId: string
  attempt: number
  agent: unknown
  model: unknown
  pluginVersion: unknown
}

export interface WorkflowDispatchMetadata {
  runId: string
  nodeId: string
  pluginVersion: string
  attempt: number
}

export interface WorkflowDispatchRequest {
  projectId: string
  cwd: string
  pluginId: WorkflowDispatchAgent
  model: string
  prompt: string
  metadata: WorkflowDispatchMetadata
  budget?: HeadlessBudget
}

export function buildWorkflowDispatchRequest(input: BuildWorkflowDispatchRequestInput): WorkflowDispatchRequest {
  const context = parseContext(input)
  const node = parseWorkflowDispatchNode(input)
  const runId = nonEmpty(input.runId, 'Workflow runId', 256)
  const nodeId = nonEmpty(input.nodeId, 'Workflow nodeId', 256)
  if (!Number.isSafeInteger(input.attempt) || input.attempt < 1) throw new TypeError('Invalid workflow node attempt')
  return {
    projectId: context.projectId,
    cwd: context.cwd,
    pluginId: node.agent,
    model: node.model,
    prompt: context.prompt,
    metadata: {
      runId,
      nodeId,
      pluginVersion: node.pluginVersion,
      attempt: input.attempt,
    },
    ...(context.budget ? { budget: context.budget } : {}),
  }
}

export function toHeadlessStartOptions(request: WorkflowDispatchRequest): HeadlessStartOptions {
  const options: HeadlessStartOptions = {
    pluginId: request.pluginId,
    projectId: request.projectId,
    cwd: request.cwd,
    prompt: request.prompt,
    model: request.model,
  }
  if (request.budget) options.budget = { ...request.budget }
  return options
}

export type WorkflowDispatchOutcome =
  | { status: 'succeeded'; jobId?: string; output?: unknown }
  | { status: 'failed'; jobId?: string; error: string }
  | { status: 'unknown'; jobId?: string; reason: string }
  | { status: 'running'; jobId?: string }

export function outcomeFromHeadlessJob(job: HeadlessJob): WorkflowDispatchOutcome {
  if (job.status === 'completed') return { status: 'succeeded', jobId: job.id, output: job.text }
  if (job.status === 'failed') return { status: 'failed', jobId: job.id, error: job.text || 'Headless job failed' }
  if (job.status === 'cancelled') return { status: 'failed', jobId: job.id, error: job.text || 'Headless job cancelled' }
  return { status: 'running', jobId: job.id }
}

export type WorkflowHeadlessDispatcher = (request: WorkflowDispatchRequest, signal?: AbortSignal) => Promise<WorkflowDispatchOutcome>

export function createHeadlessWorkflowDispatcher(headless: Pick<HeadlessService, 'start'>, verifyOwnership = false): WorkflowHeadlessDispatcher {
  return async (request, signal) => {
    const job = await headless.start(toHeadlessStartOptions(request), undefined, signal)
    if (verifyOwnership && (job.projectId !== request.projectId || job.pluginId !== request.pluginId)) {
      return { status: 'unknown', reason: 'Workflow job mismatch' }
    }
    return outcomeFromHeadlessJob(job)
  }
}

export interface WorkflowDispatchStore {
  startNode(input: WorkflowNodeRef): WorkflowNodeView
  completeNode(input: WorkflowNodeRef): WorkflowNodeView
  failNode(input: WorkflowNodeRef, error?: string): WorkflowNodeView
  markPendingReconcile(input: WorkflowNodeRef, reason?: string): WorkflowNodeView
  getView(input: { projectId: string; runId: string }): { nodes: WorkflowNodeView[] }
}

export function applyWorkflowDispatchOutcome(store: WorkflowDispatchStore, ref: WorkflowNodeRef, outcome: WorkflowDispatchOutcome): WorkflowNodeView {
  const input: WorkflowNodeRef = { projectId: ref.projectId, runId: ref.runId, nodeId: ref.nodeId }
  switch (outcome.status) {
    case 'succeeded':
      return store.completeNode(input)
    case 'failed':
      return store.failNode(input, outcome.error)
    case 'unknown':
      return store.markPendingReconcile(input, outcome.reason)
    case 'running': {
      const view = store.getView({ projectId: ref.projectId, runId: ref.runId })
      const node = view.nodes.find((item) => item.nodeId === ref.nodeId)
      if (!node) throw Error('Workflow node not found')
      return node
    }
  }
}

export interface WorkflowNodeDispatchInput extends WorkflowDispatchContext {
  runId: string
  nodeId: string
  agent: unknown
  model: unknown
  pluginVersion: unknown
}

export interface DispatchWorkflowNodeOptions {
  store: WorkflowDispatchStore
  dispatcher: WorkflowHeadlessDispatcher
  input: WorkflowNodeDispatchInput
  signal?: AbortSignal
}

export async function dispatchWorkflowNode(options: DispatchWorkflowNodeOptions | ProductionDispatchOptions): Promise<WorkflowNodeView> {
  if ('production' in options) return dispatchProductionNode(options)
  const { store, dispatcher, input, signal } = options
  const context = parseContext(input)
  parseWorkflowDispatchNode(input)
  const ref: WorkflowNodeRef = {
    projectId: context.projectId,
    runId: nonEmpty(input.runId, 'Workflow runId', 256),
    nodeId: nonEmpty(input.nodeId, 'Workflow nodeId', 256),
  }
  const existing = store.getView({ projectId: ref.projectId, runId: ref.runId }).nodes.find((node) => node.nodeId === ref.nodeId)
  if (!existing) throw Error('Workflow node not found')
  parseWorkflowDispatchNode({ agent: existing.agent, model: existing.model, pluginVersion: existing.pluginVersion })
  const started = store.startNode(ref)
  const request = buildWorkflowDispatchRequest({
    projectId: ref.projectId,
    cwd: context.cwd,
    prompt: context.prompt,
    ...(context.budget ? { budget: context.budget } : {}),
    runId: ref.runId,
    nodeId: ref.nodeId,
    attempt: started.attempt,
    agent: started.agent,
    model: started.model,
    pluginVersion: started.pluginVersion,
  })
  let outcome: WorkflowDispatchOutcome
  try {
    outcome = await dispatcher(request, signal)
  } catch (error) {
    outcome = { status: 'failed', error: error instanceof Error ? error.message : String(error) }
  }
  return applyWorkflowDispatchOutcome(store, ref, outcome)
}

type ProductionStore = ReturnType<typeof openWorkflowStore>

export interface WorkflowAuthorization {
  node: WorkflowNodeView
  request: WorkflowDispatchRequest
  inputDigest: string
  pin: PluginVersionPin
  continuation: 'initial' | 'restore' | 'migrate'
}

export interface WorkflowProductionHost {
  headless: Pick<HeadlessService, 'start' | 'get'>
  // Read immutable host locks, never a digest supplied by the renderer.
  pinnedVersion(ref: WorkflowNodeRef): PluginVersionPin | null
  resolveVersion: PluginVersionResolver
  // Consume a separate human decision for this exact lock transition.
  manualContinuation(ref: WorkflowNodeRef, previous: PluginVersionPin): PluginVersionPin | null
  proveBudget(request: WorkflowDispatchRequest): boolean
  // Check project/root, live session, permissions, account, model, prompt,
  // budget and independent approval against host records at every boundary.
  authorize(context: WorkflowAuthorization): boolean
}

export interface ProductionDispatchOptions {
  store: ProductionStore
  production: WorkflowProductionHost
  input: WorkflowNodeDispatchInput
  resumeMissing?: boolean
  signal?: AbortSignal
}

function validJobId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= 256 && id.trim().length > 0
}

// Expiring the caller's wait never cancels a committed attempt or schedules
// another start. The original promise still records a late job id.
async function waitForReceipt(work: Promise<WorkflowNodeView>, fallback: WorkflowNodeView, remaining: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<WorkflowNodeView>((resolve) => {
        timer = setTimeout(() => resolve(fallback), Math.max(0, remaining))
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function dispatchProductionNode(options: ProductionDispatchOptions): Promise<WorkflowNodeView> {
  const deadline = performance.now() + 5_000
  const { store, production: host, input, signal } = options
  const context = parseContext(input)
  const ref = parseWorkflowNodeRef({ projectId: context.projectId, runId: input.runId, nodeId: input.nodeId })
  store.recoverProject({ projectId: ref.projectId })
  const run = store.getView({ projectId: ref.projectId, runId: ref.runId })
  const node = run.nodes.find((item) => item.nodeId === ref.nodeId)
  if (!node || run.state !== 'active') throw Error('Workflow unavailable')
  if (node.state === 'succeeded') return node
  const manual = node.state === 'missing_dependency'
  if (manual !== (options.resumeMissing === true) || (!manual && node.state !== 'waiting' && node.state !== 'pending_approval')) {
    throw Error('Workflow node cannot dispatch')
  }
  const supplied = parseWorkflowDispatchNode(input)
  if (supplied.agent !== node.agent || supplied.model !== node.model || supplied.pluginVersion !== node.pluginVersion) {
    throw Error('Workflow node lock mismatch')
  }
  if (typeof host.resolveVersion !== 'function') throw Error('Workflow version resolver required')
  const lock = host.pinnedVersion({ ...ref })
  if (!lock || lock.version !== node.pluginVersion || typeof lock.digest !== 'string' || !/^[a-f0-9]{64}$/.test(lock.digest)) {
    throw Error('Workflow version lock unavailable')
  }
  const previous = { version: lock.version, digest: lock.digest }
  if (manual) {
    const missing = run.events.slice().reverse().find((event) => event.kind === 'node_missing_dependency' && event.nodeId === ref.nodeId)
    const detail = missing?.detail as { digest?: string } | undefined
    if (detail?.digest && detail.digest !== previous.digest) throw Error('Workflow version digest changed')
  }
  const selected = manual ? host.manualContinuation({ ...ref }, { ...previous }) : previous
  if (!selected || typeof selected.digest !== 'string' || !/^[a-f0-9]{64}$/.test(selected.digest) ||
    (selected.version === previous.version && selected.digest !== previous.digest)) {
    throw Error('Workflow continuation denied')
  }
  const pin = { version: selected.version, digest: selected.digest }
  const continuation = manual ? pin.version === previous.version ? 'restore' : 'migrate' : 'initial'
  const attempt = node.attempt + 1
  const request = buildWorkflowDispatchRequest({ ...context, ...ref, attempt, agent: node.agent, model: node.model, pluginVersion: pin.version })
  if (request.metadata.pluginVersion !== pin.version) throw Error('Invalid workflow version')
  const inputDigest = createHash('sha256').update(node.inputsJson).digest('hex')
  const authorize = (current: WorkflowNodeView) => {
    signal?.throwIfAborted()
    const budget = request.budget
    if (budget?.mode === 'strict' && (!budget.steps || !budget.durationMs || !budget.tokens || host.proveBudget(structuredClone(request)) !== true)) {
      throw Error('Unproven workflow budget')
    }
    if (host.authorize(structuredClone({ node: current, request, pin, inputDigest, continuation })) !== true) throw Error('Workflow dispatch denied')
    if (performance.now() >= deadline) throw Error('Workflow dispatch expired')
  }
  authorize(node)
  let timer: ReturnType<typeof setTimeout> | undefined
  let evidence: PluginVersionPin | null
  try {
    evidence = await Promise.race([
      host.resolveVersion({ ...pin }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('Workflow resolution expired')), Math.max(0, deadline - performance.now()))
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  const available = evidence?.version === pin.version && evidence.digest === pin.digest
  const currentLock = host.pinnedVersion({ ...ref })
  if (currentLock?.version !== previous.version || currentLock.digest !== previous.digest) throw Error('Workflow lock changed')
  authorize(node)
  const started = store.beginDispatch(ref, { attempt, pin, available, manual, inputDigest })
  const operation = { ...ref, attempt }
  const start = async () => {
    let result: WorkflowDispatchOutcome
    try {
      authorize(started)
      store.checkDispatch(operation)
      const dispatch = createHeadlessWorkflowDispatcher(host.headless, true)
      result = await dispatch(request, signal)
    } catch {
      return store.recordJob(operation, null, 'unknown')
    }
    return store.recordJob(operation, validJobId(result.jobId) ? result.jobId : null, result.status)
  }
  return waitForReceipt(start(), started, deadline - performance.now())
}

/** Pass the project plus runId/nodeId/attempt from the returned node.
 * One status lookup, no polling or replay. Host must authorize reads separately. */
export function refreshWorkflowAttempt(store: ProductionStore, host: WorkflowProductionHost, ref: WorkflowAttemptRef, reconcile = false) {
  const current = store.dispatchStatus(ref)
  const manual = reconcile && current.node.state === 'pending_reconcile'
  if (!manual && current.node.state !== 'executing') return current
  store.recoverProject({ projectId: ref.projectId })
  const refreshed = store.dispatchStatus(ref)
  if (!refreshed.jobId || (!manual && refreshed.node.state !== 'executing')) return refreshed
  let job: HeadlessJob
  try {
    job = host.headless.get(refreshed.jobId)
  } catch {
    store.recordJob(ref, refreshed.jobId, 'unknown')
    return store.dispatchStatus(ref)
  }
  const owned = job.id === refreshed.jobId && job.projectId === ref.projectId && job.pluginId === refreshed.node.agent
  store.recordJob(ref, refreshed.jobId, owned ? outcomeFromHeadlessJob(job).status : 'unknown', manual)
  return store.dispatchStatus(ref)
}
