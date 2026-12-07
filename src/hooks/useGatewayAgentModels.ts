import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { errorMessage } from '@/lib/errors'
import { withGatewayAutoGroups } from '@/lib/gateway-auto-groups'
import { gatewayRouteCandidatesForAgent } from '@/lib/gateway-agent-routes'
import { gatewayProviderName } from '@/lib/gateway-provider-name'
import type { GatewayAgentId, GatewayAgentWiringState, LlmGatewayConfig, LlmGatewayStatus, PrimeWorkApi } from '@/types/api'

export interface GatewayModelRoute {
  id: string
  /** The candidate currently preferred by the gateway, including after auto-switch. */
  preferredModel?: string
  preferredProvider?: string
  preferredProviderLabel?: string
}

function providerDetails(config: LlmGatewayConfig, provider?: string) {
  if (!provider) return {}
  const label = gatewayProviderName(config.upstreams, provider)
  return { preferredProvider: provider, ...(label !== provider ? { preferredProviderLabel: label } : {}) }
}

export interface GatewayAgentModelsState {
  status: LlmGatewayStatus | null
  config: LlmGatewayConfig | null
  wiring: GatewayAgentWiringState | null
  routes: GatewayModelRoute[]
  routesByAgent: Record<GatewayAgentId, GatewayModelRoute[]>
  loading: boolean
  applying: GatewayAgentId | null
  error: string
  refresh(): Promise<void>
  applyModel(agent: GatewayAgentId, route: string): Promise<GatewayAgentWiringState>
}

/**
 * Shared renderer view of gateway routes and the routes applied to coding agents.
 * Gateway config changes, automatic candidate reordering, and changes made by any
 * model picker all converge through the gateway event streams.
 */
export function useGatewayAgentModels(bridge: PrimeWorkApi | null): GatewayAgentModelsState {
  const gateway = bridge?.gateway
  const [status, setStatus] = useState<LlmGatewayStatus | null>(null)
  const [config, setConfig] = useState<LlmGatewayConfig | null>(null)
  const [wiring, setWiring] = useState<GatewayAgentWiringState | null>(null)
  const [loading, setLoading] = useState(Boolean(gateway))
  const [applying, setApplying] = useState<GatewayAgentId | null>(null)
  const [error, setError] = useState('')
  const refreshId = useRef(0)
  const wiringRevision = useRef(0)

  const refresh = useCallback(async () => {
    if (!gateway) return
    const id = ++refreshId.current
    const initialWiringRevision = wiringRevision.current
    setLoading(true)
    try {
      const [nextStatus, nextConfig, nextWiring] = await Promise.all([
        gateway.status(),
        gateway.config(),
        gateway.agents(),
      ])
      if (id !== refreshId.current) return
      setStatus(nextStatus)
      setConfig(nextConfig)
      if (initialWiringRevision === wiringRevision.current) setWiring(nextWiring)
      setError('')
    } catch (failure) {
      if (id === refreshId.current) setError(errorMessage(failure))
    } finally {
      if (id === refreshId.current) setLoading(false)
    }
  }, [gateway])

  useEffect(() => {
    if (!gateway) {
      setLoading(false)
      return
    }
    void refresh()
    const offStatus = gateway.onChanged((nextStatus) => {
      setStatus(nextStatus)
      void refresh()
    })
    const offAgents = gateway.onAgentsChanged?.((nextWiring) => {
      wiringRevision.current += 1
      setWiring(nextWiring)
      setError('')
    })
    return () => {
      offStatus()
      offAgents?.()
    }
  }, [gateway, refresh])

  const applyModel = useCallback(async (agent: GatewayAgentId, route: string) => {
    if (!gateway) throw new Error('LLM gateway is unavailable')
    setApplying(agent)
    setError('')
    try {
      const next = await gateway.applyAgent(agent, route)
      wiringRevision.current += 1
      setWiring(next)
      return next
    } catch (failure) {
      setError(errorMessage(failure))
      throw failure
    } finally {
      setApplying(null)
    }
  }, [gateway])

  const routes = useMemo<GatewayModelRoute[]>(() => {
    if (!config) return []
    return Object.entries(withGatewayAutoGroups(config).routes)
      .map(([id, candidates]) => ({
        id,
        ...(candidates[0]?.model ? { preferredModel: candidates[0].model } : {}),
        ...providerDetails(config, candidates[0]?.provider),
      }))
      .sort((left, right) => left.id.localeCompare(right.id))
  }, [config])

  const routesByAgent = useMemo<Record<GatewayAgentId, GatewayModelRoute[]>>(() => {
    if (!config) return { omp: [], claude: [], pi: [] }
    const configuredRoutes = withGatewayAutoGroups(config).routes
    const forAgent = (agent: GatewayAgentId) => Object.entries(configuredRoutes).flatMap(([id, candidates]) => {
      const compatible = gatewayRouteCandidatesForAgent(config, candidates, agent)
      if (candidates.length && !compatible.length) return []
      const preferred = compatible[0] ?? candidates[0]
      return [{
        id,
        ...(preferred?.model ? { preferredModel: preferred.model } : {}),
        ...providerDetails(config, preferred?.provider),
      }]
    }).sort((left, right) => left.id.localeCompare(right.id))
    return { omp: forAgent('omp'), claude: forAgent('claude'), pi: forAgent('pi') }
  }, [config])

  return { status, config, wiring, routes, routesByAgent, loading, applying, error, refresh, applyModel }
}
