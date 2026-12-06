import type { LlmGatewayCandidate, LlmGatewayConfig, LlmGatewayGroupNameMode } from '@/types/api'

export interface GatewayAutoGroup {
  model: string
  name: string
  providers: string[]
  candidates: LlmGatewayCandidate[]
}

/** Auto group names follow the user's catalog naming choice. */
export function autoGroupName(model: string, mode: LlmGatewayGroupNameMode = 'off'): string {
  if (mode === 'on') return `${model} · routing group`
  if (mode === 'own') return model
  return `auto-${model}`
}

/**
 * Finds models served by two or more configured providers and turns each into
 * a route group. User-created groups win on a name collision.
 */
export function gatewayAutoGroups(config: LlmGatewayConfig): GatewayAutoGroup[] {
  if (config.autoGroups?.enabled === false) return []
  const excluded = new Set(config.autoGroups?.exclude ?? [])
  const providersByModel = new Map<string, string[]>()
  for (const upstream of config.upstreams) {
    if (excluded.has(upstream.id)) continue
    for (const model of upstream.models ?? []) {
      const providers = providersByModel.get(model)
      if (providers) providers.push(upstream.id)
      else providersByModel.set(model, [upstream.id])
    }
  }
  const mode = config.groupNames ?? 'off'
  return [...providersByModel.entries()]
    .filter(([, providers]) => providers.length >= 2)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([model, providers]) => ({
      model,
      name: autoGroupName(model, mode),
      providers,
      candidates: providers.map((provider) => ({ provider, model })),
    }))
    .filter((group) => !Object.hasOwn(config.routes, group.name))
}

/** The routes the gateway serves: user groups plus automatic groups. */
export function withGatewayAutoGroups(config: LlmGatewayConfig): LlmGatewayConfig {
  const groups = gatewayAutoGroups(config)
  if (!groups.length) return config
  return {
    ...config,
    routes: {
      ...config.routes,
      ...Object.fromEntries(groups.map((group) => [group.name, group.candidates])),
    },
  }
}
