import type { CodingProvider, CodingSessionProvider } from '../../research/tauri-spike/contracts/plugins/providers'

export type { CodingProvider, CodingSessionProvider }

export type CodingActivityStatus = 'running' | 'completed' | 'failed' | 'interrupted'

export interface CodingReasoningActivity {
  id: string
  kind: 'reasoning'
  text: string
  status: CodingActivityStatus
}

export interface CodingCommandActivity {
  id: string
  kind: 'command'
  command: string
  output: string
  status: CodingActivityStatus
  exitCode?: number
}

export interface CodingToolActivity {
  id: string
  kind: 'tool'
  name: string
  status: CodingActivityStatus
  filePaths?: string[]
  pattern?: string
}

export type CodingActivity = (CodingReasoningActivity | CodingCommandActivity | CodingToolActivity) & { textOffset?: number }

export type CodingActivityUpdate =
  | { type: 'upsert'; activity: CodingActivity }
  | { type: 'reasoning-delta'; id: string; delta: string }
  | { type: 'command-output'; id: string; delta: string }

export interface CodingMessage {
  /** Text already streamed when a follow-up was submitted. */
  assistantOffset?: number
  role: 'user' | 'assistant'
  text: string
  /** Validated source images attached to this user turn. */
  images?: Array<{ type: 'image'; mimeType: string; data: string }>
  timestamp?: number
  durationMs?: number
  activities?: CodingActivity[]
}

export interface CodingSession {
  id: string
  provider: CodingSessionProvider
  cwd: string
  status: 'running' | 'idle' | 'failed' | 'cancelled'
  messages: CodingMessage[]
  error?: string
  progress?: 'connecting' | 'waiting' | 'reconnecting'
  revision: number
  role?: 'bot'
}

export interface CodingSessionSummary {
  id: string
  provider: CodingSessionProvider
  cwd: string
  status: CodingSession['status']
  error?: string
  progress?: CodingSession['progress']
  revision: number
  title: string
}

/** Lightweight append-only assistant text update between full session snapshots. */
export interface CodingDelta {
  id: string
  provider: CodingSessionProvider
  cwd: string
  revision: number
  messageIndex: number
  offset: number
  chunk: string
  role?: 'bot'
}

/** Batched reasoning and command updates for the active assistant message. */
export interface CodingActivityDelta {
  id: string
  provider: CodingSessionProvider
  cwd: string
  revision: number
  messageIndex: number
  updates: CodingActivityUpdate[]
  role?: 'bot'
}

export type CodingAvailability = Record<CodingProvider, { available: boolean }>

export interface CodingStart {
  cwd: string
  provider: CodingProvider
  sessionId?: string
  prompt: string
}
