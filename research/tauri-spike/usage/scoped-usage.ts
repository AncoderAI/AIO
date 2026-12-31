import type { UsageRequest, UsageSummary } from '../../../src/types/usage'

export type UsageScope = { task: string; agent: string; session: string; generation: number; excluded?: boolean; foreign?: boolean; cwd?: string; path?: string }[]

export function scopedUsage(scope: UsageScope, empty: () => UsageSummary,
  add: (summary: UsageSummary, row: UsageRequest) => void) {
  const sessions = new Map<string, UsageScope[number] | null>()
  const tasks = new Map<string, UsageSummary>()
  const agents = new Map<string, UsageSummary>()
  let partialRequests = 0
  let ambiguous = false
  const local = new Set<string>()
  for (const entry of scope) {
    // Only these parsers namespace request IDs with the native session ID.
    if (!['codex', 'pi', 'omp', 'grok-build'].includes(entry.agent)
      || !/^[a-zA-Z0-9_-]+$/.test(entry.session)) continue
    const key = entry.agent + ':' + entry.session
    if (!entry.foreign && !entry.excluded) local.add(key)
    sessions.set(key, sessions.has(key) || entry.excluded || entry.foreign ? null : entry)
  }
  for (const key of local) if (!sessions.get(key)) ambiguous = true
  function accumulate(groups: Map<string, UsageSummary>, key: string, row: UsageRequest) {
    const summary = groups.get(key) ?? empty()
    add(summary, row)
    groups.set(key, summary)
  }
  return {
    owner(row: UsageRequest, matched: unknown, path: unknown) {
      const native: UsageRequest = matched ? JSON.parse(String(matched)) : row
      // Global deduplication also uses time/token similarity. Never use that for attribution.
      if (matched && (!row.requestId || ![native.requestId, native.id, native.id.slice(native.app.length + 1)].includes(row.requestId))) return
      if (native.source !== 'session' || native.app !== row.app) return
      const [agent, session, suffix] = native.id.split(':', 3)
      if (agent !== native.app || !suffix) return
      const owner = sessions.get(agent + ':' + session)
      if (owner?.path && owner.path !== path) return
      return owner
    },
    include(owner: UsageScope[number], row: UsageRequest) {
      accumulate(tasks, owner.task, row)
      accumulate(agents, owner.agent, row)
      if (row.costIsPartial) partialRequests++
    },
    summary: () => ({
      coverage: 'Only verified session matches. Task totals span continuations. Unlinked usage is unknown.'
        + (ambiguous ? ' Conflicting session claims excluded.' : ''),
      partialRequests, tasks: Object.fromEntries(tasks), agents: Object.fromEntries(agents),
    }),
  }
}
