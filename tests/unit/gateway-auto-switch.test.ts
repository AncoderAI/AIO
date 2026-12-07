import { describe, expect, it } from 'vitest'
import { planAutoSwitch } from '../../src/lib/gateway-auto-switch'
import type { LlmGatewayConfig, LlmGatewayTraceEntry } from '../../src/types/api'

const NOW = Date.parse('2026-01-01T12:00:00.000Z')

function config(overrides: Partial<LlmGatewayConfig> = {}): LlmGatewayConfig {
  return {
    autoSwitch: {
      enabled: true,
      strategy: 'health',
      intervalSeconds: 60,
      windowMinutes: 30,
    },
    upstreams: [],
    routes: {
      demo: [
        { provider: 'p', model: 'first' },
        { provider: 'q', model: 'second' },
      ],
    },
    ...overrides,
  }
}

function trace(entries: Array<Partial<LlmGatewayTraceEntry>>): LlmGatewayTraceEntry[] {
  return entries.map((entry, index) => ({
    seq: index + 1,
    routeId: 1,
    at: new Date(NOW - 60_000).toISOString(),
    model: 'demo',
    dialect: 'openai-chat',
    provider: 'p',
    candidateModel: 'first',
    attempt: 0,
    outcome: 'success',
    ...entry,
  }))
}

describe('gateway auto switch', () => {
  it('moves a recently failing candidate behind a healthy one', () => {
    const plan = planAutoSwitch(
      config(),
      trace([
        { provider: 'p', candidateModel: 'first', outcome: 'next' },
        { provider: 'q', candidateModel: 'second', outcome: 'success' },
      ]),
      { now: NOW },
    )
    expect(plan.changed).toEqual(['demo'])
    expect(plan.config.routes.demo.map((candidate) => candidate.model)).toEqual(['second', 'first'])
  })

  it('ignores failures outside the look-back window', () => {
    const plan = planAutoSwitch(config(), trace([{ at: new Date(NOW - 31 * 60_000).toISOString(), outcome: 'next' }]), { now: NOW })
    expect(plan.changed).toEqual([])
    expect(plan.config.routes.demo[0].model).toBe('first')
  })

  it('keeps the configured order for routes without recent signals', () => {
    const plan = planAutoSwitch(
      config({
        autoSwitch: { enabled: true, strategy: 'balanced', windowMinutes: 30 },
      }),
      [],
      { now: NOW },
    )
    expect(plan.changed).toEqual([])
  })

  it('rotates the first candidate on each tick', () => {
    const base = config({
      autoSwitch: { enabled: true, strategy: 'rotate', windowMinutes: 30 },
    })
    expect(planAutoSwitch(base, [], { now: NOW, tick: 0 }).config.routes.demo.map((candidate) => candidate.model)).toEqual(['first', 'second'])
    expect(planAutoSwitch(base, [], { now: NOW, tick: 1 }).config.routes.demo.map((candidate) => candidate.model)).toEqual(['second', 'first'])
    expect(planAutoSwitch(base, [], { now: NOW, tick: 2 }).config.routes.demo.map((candidate) => candidate.model)).toEqual(['first', 'second'])
  })

  it('does nothing while disabled or when the trace belongs to another route', () => {
    expect(planAutoSwitch(config({ autoSwitch: { enabled: false, strategy: 'health' } }), trace([{ outcome: 'next' }]), { now: NOW }).changed).toEqual([])
    const otherRoute = trace([{ model: 'elsewhere', outcome: 'next' }])
    expect(planAutoSwitch(config(), otherRoute, { now: NOW }).changed).toEqual([])
  })
})
