import type { UsageQuery, UsageResult } from '../../src/types/usage'
import { projectUsage, type UsageScope } from './project-bot/usage'

interface UsageHost {
  authorize(): Promise<void>
  sessions(): Promise<UsageScope>
  query(query: UsageQuery, scope: UsageScope): Promise<UsageResult>
}

export function projectUsageAdapter(data: Record<string, unknown>, help: string, signal: AbortSignal, host: UsageHost) {
  return projectUsage(data, help, async (query, task) => {
    signal.throwIfAborted()
    const sessions = await host.sessions()
    signal.throwIfAborted()
    const snapshot = JSON.stringify(sessions)
    // Retain excluded and foreign claims so ambiguous session IDs stay unattributable.
    const result = await host.query(query, sessions.map(row => ({
      ...row, excluded: task !== undefined && task !== row.task,
    })))
    signal.throwIfAborted()
    await host.authorize()
    signal.throwIfAborted()
    const current = await host.sessions()
    signal.throwIfAborted()
    if (snapshot !== JSON.stringify(current)) throw new Error('Project usage scope changed. Refresh usage.')
    return result
  })
}
