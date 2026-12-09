import type { CodingTurn } from '../../coding/types'

export interface GrokBuildStatus {
  status: 'logged-out' | 'waiting' | 'logged-in' | 'expired' | 'failed'
  email?: string
  expiresAt?: number
  url?: string
  error?: string
}

export type WireTurn = Pick<CodingTurn, 'cwd' | 'prompt' | 'model' | 'images' | 'nativeId'>

export function sdkExecutionFailure(stage: string, error: unknown): string {
  const name = error instanceof Error ? error.name : ''
  const category = {
    AuthenticationError: 'authentication failed',
    RateLimitError: 'rate or usage limit reached',
    ConfigurationError: 'invalid request or SDK configuration',
    NetworkError: 'network request failed',
    AgentBusyError: 'agent already running',
    AgentNotFoundError: 'agent not found',
    FeatureUnavailableError: 'feature unavailable',
  } as const
  const detail = Object.hasOwn(category, name) ? category[name as keyof typeof category] : 'unknown SDK error'
  const status = error instanceof Error && 'status' in error ? error.status : undefined
  const http = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? ` (HTTP ${status})` : ''
  return `Grok Build SDK failed while ${stage}: ${detail}${http}.`
}
export type WorkerRequest = { id: number } & (
  { method: 'status' | 'listModels' | 'login' | 'cancelLogin' | 'logout' | 'close' }
  | { method: 'run'; turn: WireTurn }
  | { method: 'cancel'; runId: number }
  | { method: 'steer'; runId: number; text: string }
)

const loginHosts = new Set(['cursor.com', 'www.cursor.com', 'grok.com', 'www.grok.com', 'build.grok.com'])

export function isGrokBuildLoginUrl(input: string): boolean {
  try {
    const url = new URL(input)
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && loginHosts.has(url.hostname)
  } catch {
    return false
  }
}
