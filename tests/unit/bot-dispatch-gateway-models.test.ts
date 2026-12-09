import { expect, it } from 'vitest'
import { gatewayDispatchModels } from '../../src/lib/gateway-agent-routes'
import type { LlmGatewayConfig } from '../../src/types/api'

it('lists only compatible Gateway route IDs and exposes configured routing evidence', () => {
  const config: LlmGatewayConfig = {
    strategy: 'rotate',
    upstreams: [
      { id: 'anthropic', label: 'Anthropic', driver: 'anthropic-compatible', baseURL: 'https://example.com/anthropic', models: ['m'] },
      { id: 'openai', label: 'OpenAI', driver: 'openai-compatible', baseURL: 'https://example.com/v1', models: ['m'] },
      { id: 'mirror', label: 'Mirror', driver: 'anthropic-compatible', baseURL: 'https://example.aliyuncs.com/apps/anthropic', models: ['m'] },
    ],
    routes: {
      shared: [{ provider: 'anthropic', model: 'm' }, { provider: 'openai', model: 'm' }, { provider: 'mirror', model: 'm' }],
      'claude-only': [{ provider: 'anthropic', model: 'm' }],
    },
  }
  expect(gatewayDispatchModels(config, 'claude')).toEqual(expect.arrayContaining([
    { id: 'shared', label: 'shared', description: 'Anthropic/m → Mirror/m', route: { candidates: 2, strategy: 'rotate' } },
    expect.objectContaining({ id: 'claude-only' }),
    expect.objectContaining({ id: 'auto-m' }),
  ]))
  for (const agent of ['omp', 'pi'] as const) {
    expect(gatewayDispatchModels(config, agent)).toEqual([
      { id: 'magpie/shared', label: 'shared', description: 'OpenAI/m → Mirror/m', route: { candidates: 2, strategy: 'rotate' } },
      expect.objectContaining({ id: 'magpie/auto-m' }),
    ])
  }
  expect(gatewayDispatchModels(config, 'pi', { openai: false, mirror: false })).toEqual([])
  expect(gatewayDispatchModels(config, 'claude', { anthropic: false })).toContainEqual({
    id: 'shared', label: 'shared', description: 'Mirror/m', route: { candidates: 1, strategy: 'rotate' },
  })
})
