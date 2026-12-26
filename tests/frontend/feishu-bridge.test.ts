import { expect, it, vi } from 'vitest'
import type { PrimeWorkApi } from '../../src/types/api'

vi.mock('../../src/main', () => ({}))

it('routes Feishu calls and positional arguments through Tauri', async () => {
  const state = { appId: '', status: 'disabled' }
  const invoke = vi.fn().mockResolvedValue(state)
  const desktop = { __TAURI__: { core: { invoke } }, prime: undefined as PrimeWorkApi | undefined }
  vi.stubGlobal('window', desktop)
  try {
    await import('../../research/tauri-spike/workbench-renderer')
    const api = desktop.prime?.feishu
    if (!api) throw new Error('Missing Feishu bridge')
    expect(await api.status()).toBe(state)
    await api.configure('app', 'dummy')
    await api.pair('job')
    await api.confirm('request-1')
    await api.disable()
    expect(invoke.mock.calls).toEqual([
      ['desktop_request', { channel: 'feishu:status', args: [] }],
      ['desktop_request', { channel: 'feishu:configure', args: ['app', 'dummy'] }],
      ['desktop_request', { channel: 'feishu:pair', args: ['job'] }],
      ['desktop_request', { channel: 'feishu:confirm', args: ['request-1'] }],
      ['desktop_request', { channel: 'feishu:disable', args: [] }],
    ])
  } finally {
    vi.unstubAllGlobals()
  }
})
