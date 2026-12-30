import type { UsageQuery, UsageRequest, UsageSummary } from '../../../src/types/usage'
import type { ProjectUsage } from './contracts'

const fields = ['tool', 'action', 'range', 'task', 'page', 'pageSize', 'snapshot']

export async function projectUsage(data: Record<string, unknown>, help: string, read: ProjectUsage) {
  if (Object.keys(data).some(key => !fields.includes(key))) throw new TypeError('Invalid project tool fields')
  if (data.tool !== 'usage') throw new TypeError('Unavailable project tool action')
  if (data.action === 'help') return { instructions: help }
  if (data.action !== 'query') throw new TypeError('Unavailable project tool action')
  return read(usageQuery(data), typeof data.task === 'string' ? data.task : undefined)
}

export type UsageScope = { task: string; agent: string; session: string; generation: number; excluded?: boolean; foreign?: boolean; cwd?: string; path?: string }[]

export function usageQuery(data: Record<string, unknown>): UsageQuery {
  const { range = '24h', page = 1, pageSize = 50, task, snapshot } = data
  if ((range !== '24h' && range !== '7d' && range !== '30d' && range !== 'all')
    || typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1
    || typeof pageSize !== 'number' || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200
    || (task !== undefined && (typeof task !== 'string' || !task.trim()))) throw new TypeError('Invalid usage query')
  if ((page > 1 || snapshot !== undefined) && (typeof snapshot !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot))) {
    throw new TypeError('Pass the snapshot from the first usage page or restart at page 1')
  }
  return { range, page, pageSize, refresh: true, ...(typeof snapshot === 'string' && { snapshot }) }
}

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
