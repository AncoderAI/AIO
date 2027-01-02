import { describe, expect, it } from 'vitest'
import { showGatewayAlert } from '../../src/lib/gateway-alert'

const primary = { id: 'primary', baseURL: 'https://primary.test', models: ['shared'] }
const config = {
  upstreams: [primary],
  routes: { demo: [{ provider: primary.id, model: 'shared' }] },
}

describe('gateway rail alert', () => {
  it('stays hidden while loading, starting or running', () => {
    expect(showGatewayAlert(null, config)).toBe(false)
    expect(showGatewayAlert({ phase: 'starting' }, config)).toBe(false)
    expect(showGatewayAlert({ phase: 'running' }, config)).toBe(false)
  })

  it('reports failure even without a loaded config', () => {
    expect(showGatewayAlert({ phase: 'failed' }, null)).toBe(true)
  })

  it('requires both a provider and a route when stopped', () => {
    const stopped = { phase: 'stopped' } as const
    expect(showGatewayAlert(stopped, null)).toBe(false)
    expect(showGatewayAlert(stopped, { ...config, upstreams: [] })).toBe(false)
    expect(showGatewayAlert(stopped, { ...config, routes: {} })).toBe(false)
    expect(showGatewayAlert(stopped, config)).toBe(true)
  })

  it('counts enabled automatic routes', () => {
    const automatic = { upstreams: [primary, { ...primary, id: 'backup' }], routes: {} }
    expect(showGatewayAlert({ phase: 'stopped' }, automatic)).toBe(true)
    expect(showGatewayAlert({ phase: 'stopped' }, { ...automatic, autoGroups: { enabled: false } })).toBe(false)
  })
})
