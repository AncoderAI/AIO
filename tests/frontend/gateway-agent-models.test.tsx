// @vitest-environment jsdom

import { act, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useGatewayAgentModels, type GatewayAgentModelsState } from '../../src/hooks/useGatewayAgentModels'
import type { GatewayAgentWiringState, LlmGatewayConfig, LlmGatewayStatus, PrimeWorkApi } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const status: LlmGatewayStatus = {
  phase: 'running',
  url: 'http://127.0.0.1:3425',
  port: 3425,
  configPath: 'C:/data/llm-gateway.json',
  runtimeConfigPath: 'C:/data/llm-gateway.runtime.json',
  tracePath: 'C:/data/llm-gateway-trace.jsonl',
  tokenEnv: 'AIO_GATEWAY_TOKEN',
  tokenReady: true,
  tokenSource: 'environment',
  restartRequired: false,
  credentials: { primary: true, backup: true },
  sdkAvailable: true,
}

const config: LlmGatewayConfig = {
  upstreams: [
    { id: 'primary', label: 'Primary', baseURL: 'https://primary.test/v1', driver: 'openai-compatible', models: ['shared', 'alpha'] },
    { id: 'backup', label: 'Backup', baseURL: 'https://backup.test/v1', driver: 'openai-compatible', models: ['shared', 'beta'] },
  ],
  routes: {
    balanced: [
      { provider: 'primary', model: 'alpha' },
      { provider: 'backup', model: 'beta' },
    ],
  },
}

const wiring = (ompModel = 'balanced', claudeModel = 'auto-shared'): GatewayAgentWiringState => ({
  omp: { agent: 'omp', applied: true, model: ompModel, configPath: 'C:/home/.omp/agent' },
  claude: { agent: 'claude', applied: true, model: claudeModel, configPath: 'C:/home/.claude/settings.json' },
})

describe('useGatewayAgentModels', () => {
  let container: HTMLDivElement
  let root: Root
  let currentConfig: LlmGatewayConfig
  let currentWiring: GatewayAgentWiringState
  let latest: GatewayAgentModelsState | undefined
  let statusChanged: ((value: LlmGatewayStatus) => void) | undefined
  let agentsChanged: ((value: GatewayAgentWiringState) => void) | undefined
  let applyAgent: ReturnType<typeof vi.fn>

  beforeEach(() => {
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    currentConfig = structuredClone(config)
    currentWiring = wiring()
    latest = undefined
    statusChanged = undefined
    agentsChanged = undefined
    applyAgent = vi.fn(async (agent: 'omp' | 'claude', model: string) => {
      currentWiring = { ...currentWiring, [agent]: { ...currentWiring[agent], applied: true, model } }
      return currentWiring
    })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  function bridge(): PrimeWorkApi {
    return {
      gateway: {
        status: async () => status,
        config: async () => currentConfig,
        agents: async () => currentWiring,
        applyAgent,
        onChanged: (callback: (value: LlmGatewayStatus) => void) => {
          statusChanged = callback
          return () => { statusChanged = undefined }
        },
        onAgentsChanged: (callback: (value: GatewayAgentWiringState) => void) => {
          agentsChanged = callback
          return () => { agentsChanged = undefined }
        },
      },
    } as unknown as PrimeWorkApi
  }

  function Harness({ api }: { api: PrimeWorkApi }) {
    const state = useGatewayAgentModels(api)
    useEffect(() => { latest = state }, [state])
    return null
  }

  it('loads explicit and automatic gateway routes with their preferred candidates', async () => {
    await act(async () => root.render(<Harness api={bridge()} />))
    await vi.waitFor(() => expect(latest?.loading).toBe(false))

    expect(latest?.wiring).toEqual(wiring())
    expect(latest?.routes).toEqual([
      { id: 'auto-shared', preferredModel: 'shared', preferredProvider: 'primary', preferredProviderLabel: 'Primary' },
      { id: 'balanced', preferredModel: 'alpha', preferredProvider: 'primary', preferredProviderLabel: 'Primary' },
    ])
  })

  it('only exposes protocol-compatible routes and preferred candidates for each agent', async () => {
    currentConfig = {
      upstreams: [
        { id: 'openai', label: 'OpenAI', baseURL: 'https://openai.test/v1', driver: 'openai-compatible', models: ['chat'] },
        { id: 'anthropic', label: 'Anthropic', baseURL: 'https://anthropic.test/v1', driver: 'anthropic-compatible', models: ['sonnet'] },
      ],
      routes: {
        'openai-only': [{ provider: 'openai', model: 'chat' }],
        'anthropic-only': [{ provider: 'anthropic', model: 'sonnet' }],
        mixed: [
          { provider: 'anthropic', model: 'sonnet' },
          { provider: 'openai', model: 'chat' },
        ],
      },
    }
    await act(async () => root.render(<Harness api={bridge()} />))
    await vi.waitFor(() => expect(latest?.loading).toBe(false))

    expect(latest?.routesByAgent.omp).toEqual([
      { id: 'mixed', preferredModel: 'chat', preferredProvider: 'openai', preferredProviderLabel: 'OpenAI' },
      { id: 'openai-only', preferredModel: 'chat', preferredProvider: 'openai', preferredProviderLabel: 'OpenAI' },
    ])
    expect(latest?.routesByAgent.claude).toEqual([
      { id: 'anthropic-only', preferredModel: 'sonnet', preferredProvider: 'anthropic', preferredProviderLabel: 'Anthropic' },
      { id: 'mixed', preferredModel: 'sonnet', preferredProvider: 'anthropic', preferredProviderLabel: 'Anthropic' },
    ])
  })

  it('refreshes route preference after gateway settings or automatic switching changes', async () => {
    await act(async () => root.render(<Harness api={bridge()} />))
    await vi.waitFor(() => expect(latest?.loading).toBe(false))

    currentConfig = {
      ...currentConfig,
      upstreams: currentConfig.upstreams.map((provider) => provider.id === 'backup' ? { ...provider, label: 'Company backup' } : provider),
      routes: {
        balanced: [
          { provider: 'backup', model: 'beta' },
          { provider: 'primary', model: 'alpha' },
        ],
      },
    }
    await act(async () => statusChanged?.({ ...status, autoSwitch: { enabled: true, strategy: 'health', changed: ['balanced'] } }))
    await vi.waitFor(() => expect(latest?.routes.find(({ id }) => id === 'balanced')).toEqual({
      id: 'balanced', preferredModel: 'beta', preferredProvider: 'backup', preferredProviderLabel: 'Company backup',
    }))
  })

  it('writes a manual selection to the gateway and accepts wiring updates from elsewhere', async () => {
    await act(async () => root.render(<Harness api={bridge()} />))
    await vi.waitFor(() => expect(latest?.loading).toBe(false))

    await act(async () => { await latest?.applyModel('omp', 'auto-shared') })
    expect(applyAgent).toHaveBeenCalledExactlyOnceWith('omp', 'auto-shared')
    expect(latest?.wiring?.omp.model).toBe('auto-shared')

    await act(async () => agentsChanged?.(wiring('balanced', 'balanced')))
    expect(latest?.wiring?.claude.model).toBe('balanced')
  })
})
