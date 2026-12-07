import type { LlmGatewayAutoSwitchStrategy, LlmGatewayCandidate, LlmGatewayConfig, LlmGatewayTraceEntry } from '@/types/api'

export const AUTO_SWITCH_DEFAULT_INTERVAL_SECONDS = 60
export const AUTO_SWITCH_MIN_INTERVAL_SECONDS = 15
export const AUTO_SWITCH_MAX_INTERVAL_SECONDS = 3600
export const AUTO_SWITCH_DEFAULT_WINDOW_MINUTES = 30
export const AUTO_SWITCH_MIN_WINDOW_MINUTES = 5
export const AUTO_SWITCH_MAX_WINDOW_MINUTES = 1440

/** A failure this recent outranks older ones when the next request picks a model. */
const RECENT_FAILURE_MS = 5 * 60_000

interface CandidateHealth {
  successes: number
  failures: number
  lastFailureAt: number
}

export interface AutoSwitchPlan {
  config: LlmGatewayConfig
  /** Routes whose candidate order this plan changed. */
  changed: string[]
}

export interface AutoSwitchOptions {
  /** Clock used for the trace window; injectable for tests. */
  now?: number
  /** Monotonic counter used by the rotate strategy. */
  tick?: number
}

/**
 * Reorders each explicit route's candidates from the gateway trace so the SDK
 * tries the healthiest model first. Auto-generated groups are derived at
 * runtime and intentionally left alone. Pure: the input config is not mutated.
 */
export function planAutoSwitch(config: LlmGatewayConfig, entries: LlmGatewayTraceEntry[], options: AutoSwitchOptions = {}): AutoSwitchPlan {
  const settings = config.autoSwitch
  if (!settings?.enabled) return { config, changed: [] }
  const now = options.now ?? Date.now()
  const windowMs = (settings.windowMinutes ?? AUTO_SWITCH_DEFAULT_WINDOW_MINUTES) * 60_000
  const since = now - windowMs
  const byRoute = new Map<string, Map<string, CandidateHealth>>()
  for (const entry of entries) {
    if (!entry.model || !entry.provider || entry.candidateModel === '') continue
    const at = Date.parse(entry.at)
    if (Number.isFinite(at) && at < since) continue
    if (entry.outcome === 'exhausted' || entry.outcome === 'retry') continue
    const key = candidateKey(entry.provider, entry.candidateModel)
    let candidates = byRoute.get(entry.model)
    if (!candidates) {
      candidates = new Map()
      byRoute.set(entry.model, candidates)
    }
    let health = candidates.get(key)
    if (!health) {
      health = { successes: 0, failures: 0, lastFailureAt: 0 }
      candidates.set(key, health)
    }
    if (entry.outcome === 'success') {
      health.successes += 1
      continue
    }
    health.failures += 1
    if (Number.isFinite(at)) health.lastFailureAt = Math.max(health.lastFailureAt, at)
  }

  const routes: LlmGatewayConfig['routes'] = {}
  const changed: string[] = []
  for (const [name, candidates] of Object.entries(config.routes)) {
    const health = byRoute.get(name)
    const ordered = orderCandidates(candidates, health, settings.strategy, options.tick ?? 0, now)
    routes[name] = ordered
    if (ordered.length !== candidates.length || ordered.some((candidate, index) => candidate.provider !== candidates[index].provider || candidate.model !== candidates[index].model)) {
      changed.push(name)
    }
  }
  if (!changed.length) return { config, changed }
  return { config: { ...config, routes }, changed }
}

export function orderCandidates(
  candidates: LlmGatewayCandidate[],
  health: ReadonlyMap<string, CandidateHealth> | undefined,
  strategy: LlmGatewayAutoSwitchStrategy,
  tick: number,
  now: number,
): LlmGatewayCandidate[] {
  if (candidates.length < 2) return [...candidates]
  const indexed = candidates.map((candidate, index) => ({
    candidate,
    index,
    health: health?.get(candidateKey(candidate.provider, candidate.model)),
  }))
  const recentFailure = (row: (typeof indexed)[number]) => (row.health ? now - row.health.lastFailureAt <= RECENT_FAILURE_MS : false)
  if (strategy === 'rotate') {
    const offset = ((tick % indexed.length) + indexed.length) % indexed.length
    const rotated = [...indexed.slice(offset), ...indexed.slice(0, offset)]
    return [...rotated.filter((row) => !recentFailure(row)), ...rotated.filter(recentFailure)].map((row) => row.candidate)
  }
  const score = (row: (typeof indexed)[number]): number => {
    if (strategy === 'health') {
      const total = (row.health?.successes ?? 0) + (row.health?.failures ?? 0)
      const failureRate = total ? (row.health?.failures ?? 0) / total : 0
      // Failure rate leads; seat order only breaks ties.
      return -failureRate * 1_000 - (row.health?.failures ?? 0) * 10 - (recentFailure(row) ? 5 : 0) - row.index * 0.001
    }
    return (row.health?.successes ?? 0) - (row.health?.failures ?? 0) * 2 - (recentFailure(row) ? 4 : 0) - row.index * 0.1
  }
  return indexed
    .map((row) => ({ row, score: score(row) }))
    .sort((left, right) => right.score - left.score || left.row.index - right.row.index)
    .map(({ row }) => row.candidate)
}

function candidateKey(provider: string, model: string): string {
  return `${provider}\u0000${model}`
}
