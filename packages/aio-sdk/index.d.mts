export type AgentId = 'omp' | 'claude' | 'codex' | 'grok-build' | 'pi'

export interface AioAgent {
  id: AgentId
  label: string
  ready: boolean
  reason?: string
  defaultModel?: string
}

export interface AioModel {
  id: string
  label: string
  description?: string
  isDefault?: boolean
  route?: { candidates: number; strategy: 'order' | 'rotate' }
}

export interface AioTask {
  task: string
  agent: AgentId
  cwd: string
  projectId?: string
  model?: string
  status: 'running' | 'idle' | 'failed'
  generation: number
  createdAt: string
  updatedAt: string
  lastResult?: string
  error?: string
}

export interface AioTaskOutcome extends AioTask {
  inputPending?: true
  timedOut?: true
}

export interface StartTaskInput {
  task: string
  agent: AgentId
  prompt: string
  model?: string
  timeoutMs?: number
}

export interface ContinueTaskInput {
  requestId?: string
  task: string
  prompt: string
  timeoutMs?: number
}

export interface PlanTaskInput extends Omit<StartTaskInput, 'timeoutMs'> {
  reason?: string
  replaces?: string
}

export type AioPlanResult =
  | { id: string; status: 'started'; tasks: AioTask[] }
  | { id: string; status: 'failed'; tasks: AioTask[]; error: string }

export interface AioTeamResult {
  id: string
  dispatchStatus: AioPlanResult['status']
  status: 'completed' | 'running' | 'failed'
  tasks: AioTaskOutcome[]
  inputPending?: true
  error?: string
}

export interface AioEvent {
  type: string
  terminalId?: string
  event?: Record<string, unknown>
  [key: string]: unknown
}

export interface AioStatus {
  connected: boolean
  mode: 'bot' | 'desktop'
  expiresAt?: string
  projectId?: string
}

export interface AioClientOptions {
  /** Sent during pairing and checked locally before confirmation and on every session. */
  expectedProjectId?: string
}

export interface AioConnectResult extends AioStatus {
  connected: true
  mode: 'desktop'
  expiresAt: string
}

export interface AioDisconnectResult extends AioStatus {
  connected: false
  mode: 'desktop'
  remoteRevoked: boolean
}

export interface AioClient {
  /** Resolves after confirmation and local publication. Legacy desktops pair immediately. */
  connect(code: string): Promise<AioConnectResult>
  status(): Promise<AioStatus>
  disconnect(): Promise<AioDisconnectResult>
  getTask(task: string): Promise<AioTaskOutcome>
  listAgents(): Promise<{ agents: AioAgent[] }>
  listModels(agent: AgentId): Promise<{ models: AioModel[] }>
  listTasks(): Promise<{ tasks: AioTask[] }>
  startTask(input: StartTaskInput): Promise<AioTaskOutcome>
  continueTask(input: ContinueTaskInput): Promise<AioTaskOutcome>
  waitTask(task: string, timeoutMs?: number): Promise<AioTaskOutcome>
  planTasks(tasks: readonly PlanTaskInput[]): Promise<AioPlanResult>
  runTeam(tasks: readonly PlanTaskInput[]): Promise<AioTeamResult>
  events(): Promise<{ events: AioEvent[]; inputPending?: true }>
}

export function createAioClient(options?: AioClientOptions): AioClient
