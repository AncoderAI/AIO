import type { TerminalDataEvent, TerminalExitEvent, TerminalReplay } from '@/types/api'

export class TerminalReplayBuffer {
  private readonly replay = new Map<string, TerminalReplay>()
  private readonly disabled = new Set<string>()
  private readonly paused = new Set<string>()

  remember(event: TerminalDataEvent | TerminalExitEvent): void {
    if (this.disabled.has(event.terminalId)) return
    const current = this.replay.get(event.terminalId) ?? { data: '' }
    if ('data' in event) current.data = `${current.data}${event.data}`.slice(-256 * 1024)
    else current.exit = event
    this.replay.delete(event.terminalId)
    this.replay.set(event.terminalId, current)
    while (this.replay.size > 64) {
      const oldest = this.replay.keys().next().value
      if (!oldest) break
      this.replay.delete(oldest)
    }
  }

  pause(terminalId: string): void {
    this.paused.add(terminalId)
  }

  shouldForward(terminalId: string): boolean {
    return !this.paused.has(terminalId)
  }

  finishRendererCreate(terminalId: string): void {
    this.replay.delete(terminalId)
    this.disabled.add(terminalId)
  }

  adopt(terminalId: string): TerminalReplay {
    const replay = this.replay.get(terminalId) ?? { data: '' }
    this.replay.delete(terminalId)
    this.paused.delete(terminalId)
    this.disabled.add(terminalId)
    return replay
  }
}
