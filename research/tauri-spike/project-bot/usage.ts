import type { UsageQuery, UsageRequest, UsageSummary } from '../../../src/types/usage'

export type UsageScope = { task: string; agent: string; session: string; generation: number; excluded?: boolean }[]

export function usageQuery(data: Record<string, unknown>): UsageQuery {
  const { range = '24h', page = 1, pageSize = 50, task } = data
  if ((range !== '24h' && range !== '7d' && range !== '30d' && range !== 'all')
    || typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1
    || typeof pageSize !== 'number' || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200
    || (task !== undefined && (typeof task !== 'string' || !task.trim()))) throw new TypeError('Invalid usage query')
  return { range, page, pageSize, refresh: true }
}

export function scopedUsage(scope: UsageScope, empty: () => UsageSummary,
  add: (summary: UsageSummary, row: UsageRequest) => void) {
  const sessions = new Map<string, UsageScope[number] | null>()
  const tasks = new Map<string, UsageSummary>()
  const agents = new Map<string, UsageSummary>()
  let partialRequests = 0
  for (const entry of scope) {
    // Only these parsers namespace request IDs with the native session ID.
    if (!['codex', 'pi', 'omp', 'grok-build'].includes(entry.agent)
      || !/^[a-zA-Z0-9_-]+$/.test(entry.session)) continue
    const key = entry.agent + ':' + entry.session
    sessions.set(key, sessions.has(key) || entry.excluded ? null : entry)
  }
  function accumulate(groups: Map<string, UsageSummary>, key: string, row: UsageRequest) {
    const summary = groups.get(key) ?? empty()
    add(summary, row)
    groups.set(key, summary)
  }
  return {
    owner(row: UsageRequest, matched: unknown) {
      const native: UsageRequest = matched ? JSON.parse(String(matched)) : row
      // Global deduplication also uses time/token similarity. Never use that for attribution.
      if (matched && (!row.requestId || ![native.requestId, native.id, native.id.slice(native.app.length + 1)].includes(row.requestId))) return
      if (native.source !== 'session' || native.app !== row.app) return
      const [agent, session, suffix] = native.id.split(':', 3)
      if (agent !== native.app || !suffix) return
      return sessions.get(agent + ':' + session)
    },
    include(owner: UsageScope[number], row: UsageRequest) {
      accumulate(tasks, owner.task, row)
      accumulate(agents, owner.agent, row)
      if (row.costIsPartial) partialRequests++
    },
    summary: () => ({
      coverage: 'Only verified session matches. Task totals span continuations. Unlinked usage is unknown.',
      partialRequests, tasks: Object.fromEntries(tasks), agents: Object.fromEntries(agents),
    }),
  }
}
