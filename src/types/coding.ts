export type CodingProvider = 'codex' | 'claude'

export interface CodingSession {
  id: string
  provider: CodingProvider
  cwd: string
  status: 'running' | 'idle' | 'failed' | 'cancelled'
  messages: { role: 'user' | 'assistant'; text: string }[]
  error?: string
  progress?: 'connecting' | 'waiting' | 'reconnecting'
  revision: number
}

/** Lightweight append-only assistant text update between full session snapshots. */
export interface CodingDelta {
  id: string
  provider: CodingProvider
  cwd: string
  revision: number
  messageIndex: number
  offset: number
  chunk: string
}

export type CodingAvailability = Record<CodingProvider, { available: boolean }>

export interface CodingStart {
  cwd: string
  provider: CodingProvider
  sessionId?: string
  prompt: string
}
