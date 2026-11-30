export interface CodingTurn {
  executable: string
  cwd: string
  prompt: string
  model?: string
  images?: import('../../../src/types/api').PromptImage[]
  nativeId?: string
  /** Role assigned by the desktop host after authorizing the project. */
  role?: 'bot'
  /** Trusted, same-process-only environment additions for an isolated run. */
  environment?: NodeJS.ProcessEnv
  signal: AbortSignal
  onDelta(text: string): void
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
}
