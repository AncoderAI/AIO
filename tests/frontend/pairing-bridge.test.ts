import { expect, it, vi } from 'vitest'
import type { PrimeWorkApi } from '../../src/types/api'

vi.mock('../../src/main', () => ({}))

it('sends the selected project and optional desktop recovery owner over the Tauri pairing channels', async () => {
  const result = { code: 'single-use', expiresAt: new Date().toISOString() }
  const invoke = vi.fn().mockResolvedValueOnce(result).mockResolvedValueOnce(true)
  const desktop = { __TAURI__: { core: { invoke } }, prime: undefined as PrimeWorkApi | undefined }
  vi.stubGlobal('window', desktop)
  try {
    await import('../../research/tauri-spike/workbench-renderer')
    await expect(desktop.prime?.projects.issuePairingCode?.('beta')).resolves.toEqual(result)
    await expect(desktop.prime?.projects.revokePairings?.('beta')).resolves.toBe(true)
    await desktop.prime?.projects.listPairingOwners?.('beta')
    await desktop.prime?.projects.issuePairingCode?.('beta', 'cli:previous')
    expect(invoke.mock.calls).toEqual([
      ['desktop_request', { channel: 'projects:issue-pairing-code', args: ['beta'] }],
      ['desktop_request', { channel: 'projects:revoke-pairings', args: ['beta'] }],
      ['desktop_request', { channel: 'projects:list-pairing-owners', args: ['beta'] }],
      ['desktop_request', { channel: 'projects:issue-pairing-code', args: ['beta', 'cli:previous'] }],
    ])
  } finally {
    vi.unstubAllGlobals()
  }
})
