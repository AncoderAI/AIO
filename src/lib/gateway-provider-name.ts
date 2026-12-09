import type { LlmGatewayUpstream } from '@/types/api'

export function gatewayProviderName(upstreams: readonly LlmGatewayUpstream[], id: string): string {
  return upstreams.find((upstream) => upstream.id === id)?.label?.trim() || id
}
