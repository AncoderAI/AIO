export type WorkflowAgent = 'codex' | 'omp' | 'claude' | 'grok-build'

export type WorkflowStageName = 'plan' | 'develop' | 'test' | 'review'
export type WorkflowStageStatus = 'pending' | 'running' | 'blocked' | 'failed' | 'completed'

export interface WorkflowAttempt {
  truncated?: boolean
  id: string
  status: string
  startedAt: number
  finishedAt?: number
  summary?: string
  verification?: string
}

export interface WorkflowStage {
  attempts?: WorkflowAttempt[]
  name: WorkflowStageName
  status: WorkflowStageStatus
  attemptId?: string
  summary?: string
}

export interface WorkflowRun {
  id: string
  projectId: string
  cwd: string
  workspace: string
  prompt: string
  agent: WorkflowAgent
  status: 'ready' | 'running' | 'blocked' | 'failed' | 'completed'
  reason?: string
  updatedAt: number
  stages: WorkflowStage[]
}

export interface WorkflowStartInput {
  prompt: string
  agent: WorkflowAgent
}

export interface WorkflowResumeInput {
  verified?: boolean
  action: 'continue' | 'retry' | 'confirm'
  attemptId?: string
  summary?: string
}

export interface WorkflowPageQuery { cursor?: string; revision?: string }
export interface WorkflowIssue { id: string; workspace: string; reason: string }
export interface WorkflowPage {
  runs: WorkflowRun[]
  nextCursor?: string
  revision: string
  unchanged?: boolean
  issues: WorkflowIssue[]
}

export interface WorkflowsApi {
  page?(projectId: string, cwd: string, query: WorkflowPageQuery): Promise<WorkflowPage>
  report?(projectId: string, cwd: string, attemptId: string): Promise<string>
  resolveIssue?(projectId: string, cwd: string, id: string, action: 'retry' | 'acknowledge'): Promise<void>
  list(projectId: string, cwd: string): Promise<WorkflowRun[]>
  start(projectId: string, cwd: string, input: WorkflowStartInput): Promise<WorkflowRun>
  resume(projectId: string, cwd: string, id: string, input: WorkflowResumeInput): Promise<WorkflowRun>
}

export type StartWorkflowInput = WorkflowStartInput
export type ResumeWorkflowInput = WorkflowResumeInput
