import { expect, it, vi } from 'vitest'

vi.mock('../../src/main', () => ({}))

it('replays scoped receipts after disconnect and replaces stale pages on cursor reset', async () => {
  const bot = { id: 'job:one', status: 'idle' }
  const agent = { id: 'two', status: 'failed' }
  const invoke = vi.fn()
    .mockResolvedValueOnce({ rows: [bot], cursor: 4, reset: true })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ rows: [agent, agent], cursor: 7, reset: false })
    .mockResolvedValueOnce({ rows: [agent], cursor: 1, reset: true })
    .mockResolvedValueOnce({ rows: [], cursor: 2, reset: true })
  vi.stubGlobal('window', { __TAURI__: { core: { invoke } } })
  try {
    await import('../../research/tauri-spike/workbench-renderer')
    const read = (id = 'p') => window.prime.headless!.listBotResults!(id, '/repo', 'project-bot-' + id)
    expect(await read()).toEqual([bot])
    await expect(read()).rejects.toThrow('offline')
    expect(await read()).toEqual([bot, agent])
    expect(await read()).toEqual([agent])
    expect(await read('q')).toEqual([])
    expect(invoke.mock.calls.map(([, request]) => request.args[4])).toEqual([0, 4, 4, 7, 0])
  } finally {
    vi.unstubAllGlobals()
  }
})

it('keeps terminal results across reordered pages and stops obsolete or unstable pagination', async () => {
  vi.resetModules()
  const failed = { id: 'job:x', generation: 1, source: 'bot', status: 'failed', updatedAt: '02' }
  const stale = { ...failed, status: 'running', updatedAt: '01' }
  const done = { id: 'y', generation: 1, source: 'agent', status: 'completed', updatedAt: '03' }
  const invoke = vi.fn()
    .mockResolvedValueOnce({ rows: [failed], cursor: 8, reset: true, next: 1 })
    .mockResolvedValueOnce({ rows: [stale, done, done], cursor: 8 })
    .mockResolvedValueOnce({ rows: [stale], activeIds: [failed.id, done.id], cursor: 9 })
  vi.stubGlobal('window', { __TAURI__: { core: { invoke } } })
  try {
    await import('../../research/tauri-spike/workbench-renderer')
    const read = (id: string) => window.prime.headless!.listBotResults!(id, '/repo', 'project-bot-' + id)
    expect(await read('p')).toEqual([failed, done])
    expect(await read('p')).toEqual([failed, done])
    let resolvePage!: (page: unknown) => void
    const pending = new Promise<unknown>((resolve) => { resolvePage = resolve })
    invoke.mockReturnValueOnce(pending).mockResolvedValueOnce({ rows: [], cursor: 1, reset: true })
    const obsolete = read('p')
    expect(await read('q')).toEqual([])
    resolvePage({ rows: [failed], cursor: 10, next: 1 })
    await expect(obsolete).rejects.toThrow('superseded')
    expect(invoke).toHaveBeenCalledTimes(5)
    let cursor = 10
    invoke.mockImplementation(async () => {
      if (cursor > 20) throw new Error('unbounded retry')
      return { rows: [], cursor: ++cursor, next: 1 }
    })
    await expect(read('q')).rejects.toThrow('changed during pagination')
    invoke.mockResolvedValueOnce({ rows: [done], cursor: 30, reset: true })
    expect(await read('q')).toEqual([done])
    expect(invoke.mock.calls.at(-1)?.[1].args[4]).toBe(1)
  } finally {
    vi.unstubAllGlobals()
  }
})
