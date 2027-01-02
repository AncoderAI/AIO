import type { CodingTurn } from '../../coding/types'

export interface GrokBuildStatus {
  status: 'logged-out' | 'waiting' | 'logged-in' | 'expired' | 'failed'
  email?: string
  expiresAt?: number
  url?: string
  error?: string
}

export type WireTurn = Pick<CodingTurn, 'cwd' | 'prompt' | 'model' | 'images' | 'nativeId'>

const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')
const CONTROL_CHARACTERS = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`, 'g')

// Keep only the diagnostic headline. SDK payloads may include request dumps and stacks.
export function diagnosticLine(message: string, credential?: string): string {
  const headline = message.slice(0, 8192).split(/[\r\n\u2028\u2029]/, 1)[0]
  return (credential ? headline.replaceAll(credential, '[redacted]') : headline)
    .replace(ANSI_ESCAPE, '')
    .replace(CONTROL_CHARACTERS, ' ')
    .replace(/(?:\{|\[\s*["'{]|(?:^|\s)at\s+\S+\s*\().*$/, '')
    .replace(/["']?\b(?:[\w-]*headers?|(?:proxy-)?authorization|authentication|(?:set-)?cookie|x-[\w-]+)["']?\s*[:=].*$/i, '')
    .replace(/["']?\b(?:[\w-]*(?:api[-_]?key|token|secret|password|capability)|key|session[-_]?id)["']?\s*[:=].*$/i, '')
    .replace(/\b(?:bearer|basic)\s+\S+|\b(?:sk|xai|key|crsr|cursor)[-_][\w.=-]+|[\w+/=-]{48,}/gi, '[redacted]')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .trim().slice(0, 500)
}

export function sdkExecutionFailure(stage: string, error: unknown, credential?: string, fallback?: string): string {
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
  // SDK 1.4.2 returns a plain RunError from wait(), and persists a string.
  const message = typeof error === 'object' && error && 'message' in error && typeof error.message === 'string'
    ? error.message : typeof error === 'string' && fallback ? error : ''
  const detail = Object.hasOwn(category, name) ? category[name as keyof typeof category]
    : diagnosticLine(message, credential).replace(/\.$/, '') || diagnosticLine(fallback ?? '', credential).replace(/\.$/, '') || 'unknown SDK error'
  const status = error instanceof Error && 'status' in error ? error.status : undefined
  const http = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? ` (HTTP ${status})` : ''
  return `Grok Build SDK failed while ${stage}: ${detail}${http}.`
}
export type WorkerRequest = { id: number } & (
  { method: 'status' | 'listModels' | 'login' | 'cancelLogin' | 'logout' | 'close' }
  | { method: 'run'; turn: WireTurn }
  | { method: 'receipt'; nativeId: string; runId: string; cwd: string; model?: string }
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
