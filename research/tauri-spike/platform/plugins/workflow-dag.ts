import { parseCreateWorkflowRunInput, type ValidatedCreateWorkflowRunInput, type WorkflowNodeState, type WorkflowNodeView } from '../../contracts/plugins/platform-workflows'

export function validateWorkflowGraph(input: unknown): ValidatedCreateWorkflowRunInput {
  return parseCreateWorkflowRunInput(input)
}

export interface WorkflowNodeExecutionOptions {
  pluginVersionAvailable?: boolean
  approved?: boolean
}

export type WorkflowNodeExecutionReason = 'ready' | 'succeeded' | 'pending_approval' | 'missing_dependency' | 'waiting_dependencies' | 'needs_reconcile' | 'already_executing' | 'blocked'

export interface WorkflowNodeExecutionDecision {
  executable: boolean
  effectiveState: WorkflowNodeState
  reason: WorkflowNodeExecutionReason
}

export function dependenciesSucceeded(dependencies: ReadonlyArray<Pick<WorkflowNodeView, 'state'>>): boolean {
  return dependencies.every((dependency) => dependency.state === 'succeeded')
}

export function evaluateNodeExecution(
  node: Pick<WorkflowNodeView, 'state' | 'pluginVersion'>,
  dependencies: ReadonlyArray<Pick<WorkflowNodeView, 'state'>>,
  options: WorkflowNodeExecutionOptions = {},
): WorkflowNodeExecutionDecision {
  if (node.state === 'succeeded') return { executable: false, effectiveState: 'succeeded', reason: 'succeeded' }
  if (options.pluginVersionAvailable === false || node.state === 'missing_dependency') {
    return { executable: false, effectiveState: 'missing_dependency', reason: 'missing_dependency' }
  }
  if (node.state === 'pending_approval' && options.approved !== true) {
    return { executable: false, effectiveState: 'pending_approval', reason: 'pending_approval' }
  }
  if (node.state === 'pending_reconcile') {
    return { executable: false, effectiveState: 'pending_reconcile', reason: 'needs_reconcile' }
  }
  if (node.state === 'executing') {
    return { executable: false, effectiveState: 'executing', reason: 'already_executing' }
  }
  if (node.state === 'cancelled') {
    return { executable: false, effectiveState: 'cancelled', reason: 'blocked' }
  }
  if (node.state !== 'waiting' && node.state !== 'failed' && node.state !== 'pending_approval') {
    return { executable: false, effectiveState: node.state, reason: 'blocked' }
  }
  if (!dependenciesSucceeded(dependencies)) {
    return { executable: false, effectiveState: 'waiting', reason: 'waiting_dependencies' }
  }
  return { executable: true, effectiveState: 'executing', reason: 'ready' }
}
