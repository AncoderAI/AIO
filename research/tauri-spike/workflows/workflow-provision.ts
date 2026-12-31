import type { AgentWorktreeCreateIntent, AgentWorktreeManager } from '../worktrees/agent-worktrees'
import type { WorkflowProvision } from './workflow-engine'

interface WorkflowWorkspaceIntent {
  version: 1
  workflowId: string
  worktree: AgentWorktreeCreateIntent
}

function parseIntent(data: string, workflowId: string): WorkflowWorkspaceIntent {
  let value: unknown
  try {
    value = JSON.parse(data)
  } catch {
    throw new Error('Workflow workspace intent is invalid')
  }
  if (!value || typeof value !== 'object') throw new Error('Workflow workspace intent is invalid')
  const intent = value as Partial<WorkflowWorkspaceIntent>
  if (intent.version !== 1 || intent.workflowId !== workflowId || !intent.worktree
    || typeof intent.worktree !== 'object') throw new Error('Workflow workspace intent does not match this workflow')
  return intent as WorkflowWorkspaceIntent
}

/** Creates and compensates the managed worktree used by a persisted workflow. */
export function workflowProvision(manager: AgentWorktreeManager): WorkflowProvision {
  return {
    async create(scope, workflowId, record) {
      const worktree = await manager.create(scope.cwd, { kind: 'terminal', agent: 'omp' }, (intent) => {
        const data: WorkflowWorkspaceIntent = { version: 1, workflowId, worktree: intent }
        record(JSON.stringify(data))
      })
      if (worktree.ownerProjectId !== scope.projectId) {
        throw new Error('Workflow workspace owner changed during creation')
      }
      return { cwd: worktree.cwd, projectId: worktree.projectId }
    },

    async rollback(scope, workflowId, data) {
      const intent = parseIntent(data, workflowId)
      if (intent.worktree.ownerProjectId !== scope.projectId
        || !await manager.rollbackCreate(scope.cwd, intent.worktree)) {
        throw new Error('Workflow workspace is modified or no longer matches its creation intent')
      }
    },
  }
}
