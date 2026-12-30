import { stripVTControlCharacters } from 'node:util'
import type { TerminalAgent, TerminalDataEvent, TerminalExitEvent } from '../../../src/types/api'

interface TerminalIdentity {
  cwd: string
  projectId?: string
  agent?: TerminalAgent
  role?: 'bot'
}

/** Bounded in-process excerpts of registered workspace terminals. */
export class ProjectBotTerminalView {
  private readonly terminals = new Map<string, TerminalIdentity & {
    tail: string
    truncated: boolean
    exit?: Pick<TerminalExitEvent, 'exitCode' | 'signal' | 'diagnostic'>
  }>()
  private readonly finished = new Set<string>()

  register(id: string, identity: TerminalIdentity): void {
    this.finished.delete(id)
    this.terminals.set(id, { ...identity, tail: '', truncated: false })
  }

  output({ terminalId, data }: TerminalDataEvent): void {
    const row = this.terminals.get(terminalId)
    if (!row) return
    row.truncated ||= row.tail.length + data.length > 4096
    // Copy the suffix so a sliced string cannot retain a large output chunk.
    row.tail = data.length > 4096
      ? Buffer.from(data.slice(-4096), 'utf16le').toString('utf16le')
      : (row.tail + data).slice(-4096)
  }

  exit({ terminalId, ...exit }: TerminalExitEvent): void {
    const row = this.terminals.get(terminalId)
    if (!row) return
    row.exit = exit
    this.finished.add(terminalId)
    if (this.finished.size > 100) {
      const oldest = this.finished.values().next().value!
      this.finished.delete(oldest)
      this.terminals.delete(oldest)
    }
  }

  list() {
    return [...this.terminals].map(([id, { tail: _tail, truncated: _truncated, ...row }]) => ({ id, ...row }))
  }

  excerpt(id: string) {
    const row = this.terminals.get(id)
    if (!row?.tail) return { available: false }
    const text = [...stripVTControlCharacters(row.tail)].filter((char) =>
      char === '\n' || char === '\r' || char === '\t' || (char >= ' ' && char !== '\x7f')).join('')
    return { available: true, text, truncated: row.truncated }
  }
}
