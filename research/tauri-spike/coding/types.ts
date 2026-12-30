import type { CodingActivityUpdate } from '../../../src/types/coding'

export interface CodingTurn {
  /** Host-only stateless review of a supplied diff, with all CLI tools disabled. */
  diffReview?: true
  onApproval?(request: import('../project-bot/approvals').NativeRequest): () => void
  executable: string
  cwd: string
  prompt: string
  model?: string
  codexReasoningEffort?: string
  images?: import('../../../src/types/api').PromptImage[]
  nativeId?: string
  /** Role assigned by the desktop host after authorizing the project. */
  role?: 'bot'
  /** Trusted, same-process-only environment additions for an isolated run. */
  environment?: NodeJS.ProcessEnv
  signal: AbortSignal
  onNativeSession?(nativeId: string): void
  onDelta(text: string): void
  /** Reasoning and command execution updates for providers that expose them. */
  onActivity?(update: CodingActivityUpdate): void
  onProgress?(phase: 'connecting' | 'waiting' | 'reconnecting'): void
  onSteerReady?(send: (text: string) => Promise<boolean>): void
}

export interface CodingCliLaunch {
  agent: 'codex' | 'claude'
  cwd: string
}

export type CodingCliLaunchObserver = (launch: CodingCliLaunch) => void | Promise<void>

export interface CodingReceipt {
  nativeId: string
  text: string
  finalText: string
  actualModel?: string
}
