import { describe, expect, it, vi } from 'vitest'
import { autoStartGateway } from '../../research/tauri-spike/gateway/gateway-autostart'

describe('gateway auto-start', () => {
  it('starts the gateway and refreshes connected agents', async () => {
    const start = vi.fn(async () => ({ phase: 'running' }))
    const refresh = vi.fn(async () => undefined)
    await autoStartGateway({ smoke: false, gateway: { start }, agents: { refresh }, onError: vi.fn() })
    expect(start).toHaveBeenCalledOnce()
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('does nothing in smoke mode', async () => {
    const start = vi.fn(async () => ({ phase: 'running' }))
    await autoStartGateway({ smoke: true, gateway: { start }, agents: { refresh: vi.fn() }, onError: vi.fn() })
    expect(start).not.toHaveBeenCalled()
  })

  it('stays quiet when the gateway has no providers or routes', async () => {
    const onError = vi.fn()
    await autoStartGateway({
      smoke: false,
      gateway: { start: async () => { throw new Error('Add at least one provider before starting the gateway') } },
      agents: { refresh: vi.fn() },
      onError,
    })
    expect(onError).not.toHaveBeenCalled()
  })

  it('reports other start failures without throwing', async () => {
    const onError = vi.fn()
    await autoStartGateway({
      smoke: false,
      gateway: { start: async () => { throw new Error('port unavailable') } },
      agents: { refresh: vi.fn() },
      onError,
    })
    expect(onError).toHaveBeenCalledWith('port unavailable')
  })
})
