import { withGatewayAutoGroups } from './gateway-auto-groups'
import type { LlmGatewayConfig, LlmGatewayStatus } from '@/types/api'

export function showGatewayAlert(status: Pick<LlmGatewayStatus, 'phase'> | null, config: LlmGatewayConfig | null): boolean {
  if (status?.phase === 'failed') return true
  if (status?.phase !== 'stopped' || !config?.upstreams.length) return false
  return Object.keys(withGatewayAutoGroups(config).routes).length > 0
}
