import { expect, it, vi } from 'vitest'
import type { PrimeWorkApi } from '../../src/types/api'

vi.mock('../../src/main', () => ({}))

it('forwards usage filters and results through the Tauri desktop request channel', async () => {
  const result = { overview: { requests: 27, costUsd: null } }
  const invoke = vi.fn().mockResolvedValue(result)
  const desktop = { __TAURI__: { core: { invoke } }, prime: undefined as PrimeWorkApi | undefined }
  vi.stubGlobal('window', desktop)
  try {
    await import('../../research/tauri-spike/workbench-renderer')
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
