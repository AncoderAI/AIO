export type UsageApp = 'codex' | 'claude' | 'omp' | 'pi' | 'grok-build'
export type UsageSource = 'session' | 'gateway' | 'grok-sdk'

/** One completed request. Unix milliseconds, exclusive token counts, USD. */
export interface UsageMeasurement extends Omit<UsageTokens, 'totalTokens'> {
  id: string
  timestamp: number
  app: UsageApp
  provider: string
  model: string
  source: Exclude<UsageSource, 'session'>
  costUsd?: number | null
}
export interface UsageQuery {
  snapshot?: string
  /** Dashboard navigation may move to a newer complete view with the same filters. */
  followLatest?: boolean
  refresh?: boolean
  range?: '24h' | '7d' | '30d' | 'all'
  app?: UsageApp
  provider?: string
  model?: string
  page?: number
  pageSize?: number
}

export interface UsageTokens {
  inputTokens: number // uncached, excluding cache writes
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
}

export interface UsageRequest extends UsageTokens {
  source: UsageSource
  requestId?: string
  costIsPartial?: boolean
  id: string
  timestamp: number // Unix milliseconds
  app: UsageApp
  provider: string
  model: string
  costUsd: number | null
  costSource: 'original' | 'estimated' | 'unknown'
}

export interface UsageSummary extends UsageTokens {
  requests: number
  cacheHitRate: number // 0..1
  costUsd: number | null // known subtotal, null if no priced requests
  estimatedRequests: number
  unpricedRequests: number
}

export interface UsageResult {
  snapshot?: string
  project?: {
    coverage: string
    partialRequests: number
    tasks: Record<string, UsageSummary>
    agents: Record<string, UsageSummary>
  }
  /** End of the statistics window, in Unix milliseconds. */
  asOf?: number
  options: { apps: UsageApp[]; providers: string[]; models: string[] }
  overview: UsageSummary
  intervalMs: number
  trend: (UsageSummary & { timestamp: number })[]
  providers: (UsageSummary & { provider: string })[]
  models: (UsageSummary & { model: string })[]
  requests: { page: number; pageSize: number; total: number; items: UsageRequest[] }
  skippedFiles: number
}
