import type { TerminalAgent } from '../../src/types/api'
import type { SavedTerminalRestore } from '../../electron/main/store'

export function terminalInteractiveArgs(agent: TerminalAgent, args: readonly string[]): string[] {
  // WebView input crosses an async IPC boundary before reaching ConPTY. Codex can
  // otherwise classify ordinary typing followed by Enter as one paste burst and
  // insert a newline instead of submitting the prompt.
  return agent === 'codex' ? ['-c', 'disable_paste_burst=true', ...args] : [...args]
}

export function terminalSessionArgs(entry: SavedTerminalRestore, sessionDirectory: string, restoring: boolean): string[] {
  if (entry.agent === 'omp') return ['--session-dir', sessionDirectory, ...(restoring ? ['--continue'] : [])]
  if (entry.agent === 'claude' && entry.sessionId) return [restoring ? '--resume' : '--session-id', entry.sessionId]
  if (entry.agent === 'claude' && restoring) return ['--resume']
  if (entry.agent === 'codex' && restoring) return ['resume', ...(entry.sessionId ? [entry.sessionId] : [])]
  return []
}

export function reconcileTerminalRestores(input: {
  saved: readonly SavedTerminalRestore[]
  running: readonly SavedTerminalRestore[]
  unavailablePlugins: ReadonlySet<TerminalAgent>
  restored: ReadonlySet<string>
  projects: ReadonlySet<string>
}): SavedTerminalRestore[] {
  const entries = new Map<string, SavedTerminalRestore>()
  for (const entry of input.running) {
    if (!input.projects.has(entry.projectId)) continue
    const { dormant: _dormant, ...active } = entry
    entries.set(entry.id, input.unavailablePlugins.has(entry.agent) ? { ...active, dormant: true } : active)
  }
  for (const entry of input.saved) {
    if (!input.projects.has(entry.projectId) || entries.has(entry.id) || input.restored.has(entry.id)) continue
    if (entry.dormant || input.unavailablePlugins.has(entry.agent)) entries.set(entry.id, { ...entry, dormant: true })
  }
  return [...entries.values()]
}
