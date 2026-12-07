import type { GatewayAgentId, LlmGatewayCandidate, LlmGatewayConfig, LlmGatewayUpstream } from '@/types/api'

/** Known Anthropic endpoints that also expose an OpenAI-compatible mirror. */
export function openAiCompatibleBaseURL(baseURL: string): string | undefined {
  try {
    const url = new URL(baseURL)
    const path = url.pathname.replace(/\/+$/, '')
    if (url.hostname.toLowerCase() === 'api.deepseek.com' && (path === '/anthropic' || path === '/anthropic/v1')) {
      return 'https://api.deepseek.com/v1'
    }
    if (url.hostname.toLowerCase().endsWith('.aliyuncs.com') && (path === '/apps/anthropic' || path === '/apps/anthropic/v1')) {
      return `${url.origin}/compatible-mode/v1`
    }
    return undefined
  } catch {
    return undefined
  }
}

export function gatewayUpstreamSupportsAgent(upstream: LlmGatewayUpstream, agent: GatewayAgentId): boolean {
  const driver = upstream.driver ?? 'openai-compatible'
  if (agent === 'claude') return driver === 'anthropic-compatible'
  return driver === 'openai-compatible'
    || (driver === 'anthropic-compatible' && Boolean(openAiCompatibleBaseURL(upstream.baseURL)))
}

/** Mirrors GatewayAgentConfig.apply so the picker never offers a route it rejects. */
export function gatewayRouteCandidatesForAgent(
  config: LlmGatewayConfig,
  candidates: readonly LlmGatewayCandidate[],
  agent: GatewayAgentId,
): LlmGatewayCandidate[] {
  const resolved = candidates.flatMap((candidate) => {
    const upstream = config.upstreams.find((entry) => entry.id === candidate.provider)
    return upstream ? [{ candidate, upstream }] : []
  })
  if (!resolved.length) return [...candidates]
  return resolved
    .filter(({ upstream }) => gatewayUpstreamSupportsAgent(upstream, agent))
    .map(({ candidate }) => candidate)
}
