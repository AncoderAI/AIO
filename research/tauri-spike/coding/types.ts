export interface CodingTurn {
  executable: string
  cwd: string
  prompt: string
  nativeId?: string
  signal: AbortSignal
  onDelta(text: string): void
  onProgress?(phase: 'connecting' | 'waiting' | 'reconnecting'): void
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
