export interface AcpAgentConfig {
  id: string
  name: string
  executable: string
  args: string[]
  envAllowlist: string[]
  enabled: boolean
}

export interface AcpPermission {
  requestId: string
  title: string
  details: string
}

export interface AcpSession {
  id: string
  agentId: string
  nativeId?: string
  status: 'starting' | 'ready' | 'running' | 'cancelling' | 'cancelled' | 'failed' | 'closed'
  output: string
  activities: string[]
  permissions: AcpPermission[]
  reason?: string
}

export interface AcpSnapshot {
  agents: AcpAgentConfig[]
  sessions: AcpSession[]
}
