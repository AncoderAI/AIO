import { expect, it, vi } from 'vitest'
import type { HeadlessJob } from '../../src/types/api'
import { waitForConflictResolver } from '../../research/tauri-spike/worktrees/worktree-conflict-resolver'

const job: HeadlessJob = { id: 'resolver', pluginId: 'pi', role: 'bot', status: 'running', text: '' }

it('accepts a PI Bot turn that settles to idle after resolving conflicts', async () => {
  const get = vi.fn((): HeadlessJob => ({ ...job, status: 'idle' }))
  const cancel = vi.fn()
  await expect(waitForConflictResolver({ get, cancel }, job)).resolves.toBeUndefined()
  expect(get).toHaveBeenCalledWith(job.id)
  expect(cancel).not.toHaveBeenCalled()
})

it('accepts completed non-Bot resolvers and rejects unexpected idle', async () => {
  const headless = { get: vi.fn(), cancel: vi.fn() }
  const resolver = { ...job, role: undefined, pluginId: 'codex' as const }
  await expect(waitForConflictResolver(headless, { ...resolver, status: 'completed' })).resolves.toBeUndefined()
  await expect(waitForConflictResolver(headless, { ...resolver, status: 'idle' })).rejects.toThrow('did not complete')
})

it.each(['failed', 'cancelled'] as const)('propagates a %s PI Bot resolution', async (status) => {
  await expect(waitForConflictResolver({ get: vi.fn(), cancel: vi.fn() }, {
    ...job, status, error: 'resolution stopped',
  })).rejects.toThrow('resolution stopped')
})
