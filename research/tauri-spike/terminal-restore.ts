import type { SavedTerminalRestore } from '../../electron/main/store'

export function terminalSessionArgs(entry: SavedTerminalRestore, sessionDirectory: string, restoring: boolean): string[] {
  if (entry.agent === 'omp') return ['--session-dir', sessionDirectory, ...(restoring ? ['--continue'] : [])]
  if (entry.agent === 'claude' && entry.sessionId) return [restoring ? '--resume' : '--session-id', entry.sessionId]
  if (entry.agent === 'claude' && restoring) return ['--resume']
  if (entry.agent === 'codex' && restoring) return ['resume', ...(entry.sessionId ? [entry.sessionId] : [])]
  return []
}
