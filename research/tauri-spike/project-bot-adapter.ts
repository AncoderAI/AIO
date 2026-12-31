import type { UsageQuery, UsageResult } from '../../src/types/usage'
import type { UsageScope } from './usage/scoped-usage'
import { projectUsage } from './project-bot/usage'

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

export async function projectGitRefresh<T extends { cwd?: string }, R>(receipt: () => Promise<T>,
  track: (row: T, verify: () => Promise<void>) => Promise<R>) {
  const row = await receipt()
  const cwd = row.cwd
  if (!cwd) throw new Error('Unknown project worktree receipt')
  const verify = async () => {
    if ((await receipt()).cwd !== cwd) throw new Error('Worktree changed')
  }
  const report = await track(row, verify)
  await verify()
  return report
}
