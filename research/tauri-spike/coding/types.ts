export interface CodingTurn {
  executable: string
  cwd: string
  prompt: string
  nativeId?: string
  signal: AbortSignal
  onDelta(text: string): void
  onProgress?(phase: 'connecting' | 'waiting' | 'reconnecting'): void
}

export interface CodingReceipt {
  nativeId: string
  text: string
}
