import { expect, it, vi } from 'vitest'
import type { PrimeWorkApi } from '../../src/types/api'

vi.mock('../../src/main', () => ({}))

it('forwards usage filters and results through the Tauri desktop request channel', async () => {
  const result = { overview: { requests: 27, costUsd: null } }
  const invoke = vi.fn().mockResolvedValue(result)
  const dispose = vi.fn()
  const listen = vi.fn().mockResolvedValue(dispose)
  const desktop = { __TAURI__: { core: { invoke }, event: { listen } }, prime: undefined as PrimeWorkApi | undefined }
  vi.stubGlobal('window', desktop)
  try {
    await import('../../research/tauri-spike/workbench-renderer')
    const receive = vi.fn()
    const unsubscribe = desktop.prime?.usage?.onRecent?.(receive)
    expect(listen).toHaveBeenCalledWith('desktop-event', expect.any(Function))
    const event = { payload: { event: 'usage:recent', payload: [{ id: 'new' }] } }
    listen.mock.calls.at(-1)![1](event)
    expect(receive).toHaveBeenCalledWith(event.payload.payload)
    unsubscribe?.()
    await Promise.resolve()
    expect(dispose).toHaveBeenCalledOnce()
    invoke.mockResolvedValueOnce(null)
    await expect(desktop.prime?.usage?.snapshot?.()).resolves.toBeNull()
    expect(invoke).toHaveBeenCalledWith('desktop_request', { channel: 'usage:snapshot', args: [] })
    const query = { range: '7d', app: 'pi', model: 'm', provider: 'p', page: 2, pageSize: 25, refresh: false } as const
    await expect(desktop.prime?.usage?.query(query)).resolves.toBe(result)
    expect(invoke).toHaveBeenCalledWith('desktop_request', { channel: 'usage:query', args: [query] })
    invoke.mockRejectedValueOnce(new Error('read failed'))
    await expect(desktop.prime?.usage?.query()).rejects.toThrow('read failed')
  } finally {
    vi.unstubAllGlobals()
  }
})
