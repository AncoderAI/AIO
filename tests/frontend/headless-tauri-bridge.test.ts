import { expect, it, vi } from 'vitest'
import type { PrimeWorkApi } from '../../src/types/api'

vi.mock('../../src/main', () => ({}))

it('forwards Bot input IDs and collects sidebar indicators once across running job pages', async () => {
  const invoke = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    .mockResolvedValueOnce({ jobs: [{ id: 'sidebar:child' }, { id: 'one' }], next: 'one' })
    .mockResolvedValueOnce({ jobs: [{ id: 'two' }] })
    .mockResolvedValueOnce({ jobs: [] })
  const desktop = { __TAURI__: { core: { invoke } }, prime: undefined as PrimeWorkApi | undefined }
  vi.stubGlobal('window', desktop)
  try {
    await import('../../research/tauri-spike/workbench-renderer')
    const api = desktop.prime!.headless!
    await api.steer!('bot', 'update', [], 'input-1')
    await api.steer!('ordinary', 'update')
    expect((await api.listRunningJobs!('sidebar')).map(job => job.id)).toEqual(['sidebar:child', 'one', 'two'])
    expect(await api.listRunningJobs!()).toEqual([])
    expect(invoke.mock.calls).toEqual([
      ['desktop_request', { channel: 'headless:steer', args: ['bot', 'update', [], 'input-1'] }],
      ['desktop_request', { channel: 'headless:steer', args: ['ordinary', 'update'] }],
      ['desktop_request', { channel: 'headless:list-running-jobs', args: [null, 'sidebar'] }],
      ['desktop_request', { channel: 'headless:list-running-jobs', args: ['one'] }],
      ['desktop_request', { channel: 'headless:list-running-jobs', args: [] }],
    ])
  } finally {
    vi.unstubAllGlobals()
  }
})
