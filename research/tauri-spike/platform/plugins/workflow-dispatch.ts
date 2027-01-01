import type { HeadlessJob, HeadlessStartOptions } from '../../../../src/types/api'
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

export function createHeadlessWorkflowDispatcher(headless: Pick<HeadlessService, 'start'>): WorkflowHeadlessDispatcher {
  return async (request, signal) => {
    const job = await headless.start(toHeadlessStartOptions(request), undefined, signal)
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

export async function dispatchWorkflowNode(options: DispatchWorkflowNodeOptions): Promise<WorkflowNodeView> {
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
