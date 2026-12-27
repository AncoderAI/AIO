import { expect, it, vi } from 'vitest'

vi.mock('../../src/main', () => ({}))

it('forwards project memory requests through window.prime and returns the Tauri response', async () => {
  const result = { items: [{ version: 2, updatedAt: 123, content: null }], hasMore: true }
  const invoke = vi.fn().mockResolvedValue(result)
  vi.stubGlobal('window', { __TAURI__: { core: { invoke } } })
  try {
    await import('../../research/tauri-spike/workbench-renderer')
    const data = { action: 'history', path: 'notes/a b.md', offset: 10 }
    await expect(window.prime.projects.memory?.('beta', data)).resolves.toEqual(result)
    expect(invoke).toHaveBeenCalledWith('desktop_request', { channel: 'projects:memory', args: ['beta', data] })
  } finally {
    vi.unstubAllGlobals()
  }
})
