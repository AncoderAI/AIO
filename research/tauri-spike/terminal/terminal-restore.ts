import type { TerminalAgent } from '../../../src/types/api'
import type { SavedTerminalRestore } from '../../../electron/main/store'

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
