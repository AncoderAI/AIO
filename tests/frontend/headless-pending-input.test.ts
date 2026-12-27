import { describe, expect, it, vi } from 'vitest'
import {
  buildPendingInputStorageKey,
  findPendingInputCandidates,
  getPendingInputActivityVersion,
  loadPendingInputs,
  loadPendingInputState,
  registerActivePendingInput,
  removePendingInput,
  removePendingInputQueue,
  savePendingInputs,
  subscribePendingInputActivity,
} from '../../src/lib/headless-pending-input'

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>()

  get length(): number { return this.values.size }

  clear(): void { this.values.clear() }

  getItem(key: string): string | null { return this.values.get(key) ?? null }

  key(index: number): string | null { return [...this.values.keys()][index] ?? null }

  removeItem(key: string): void { this.values.delete(key) }

  setItem(key: string, value: string): void { this.values.set(key, value) }
}

describe('headless pending input storage', () => {
  it('keeps Bot and ordinary queues in separate namespaces', () => {
    const storage = new MemoryStorage()
    const botKey = buildPendingInputStorageKey('bot', 'project-a', 'bot-conversation', 'claude')
    const ordinaryKey = buildPendingInputStorageKey('ordinary', 'project-a', 'workspace:/repo', 'claude')
    expect(botKey).toBe('aio.bot-pending-input.v1:project-a:bot-conversation:claude')
    expect(ordinaryKey).toBe('aio.headless-pending-input.v1:project-a:workspace%3A%2Frepo:claude')

    savePendingInputs(storage, botKey, 'claude', [{ id: 'bot-1', text: 'bot work', status: 'pending' }])
    savePendingInputs(storage, ordinaryKey, 'claude', [{ id: 'ordinary-1', text: 'ordinary work', status: 'pending' }])

    expect(findPendingInputCandidates(storage, 'bot', 'project-a', 'claude')).toEqual([
      expect.objectContaining({ identity: 'bot-conversation', entries: [expect.objectContaining({ id: 'bot-1' })] }),
    ])
    expect(findPendingInputCandidates(storage, 'ordinary', 'project-a', 'claude')).toEqual([
      expect.objectContaining({ identity: 'workspace:/repo', entries: [expect.objectContaining({ id: 'ordinary-1' })] }),
    ])
  })

  it('filters candidates by provider and identity and sorts by latest submission', () => {
    const storage = new MemoryStorage()
    const olderKey = buildPendingInputStorageKey('ordinary', 'project-a', 'workspace:/one', 'claude')
    const newerKey = buildPendingInputStorageKey('ordinary', 'project-a', 'workspace:/two', 'claude')
    const otherProviderKey = buildPendingInputStorageKey('ordinary', 'project-a', 'workspace:/three', 'codex')
    const otherProjectKey = buildPendingInputStorageKey('ordinary', 'project-b', 'workspace:/four', 'claude')
    savePendingInputs(storage, olderKey, 'claude', [{ id: 'one', text: 'one', status: 'pending', submittedAt: 10 }])
    savePendingInputs(storage, newerKey, 'claude', [{ id: 'two', text: 'two', status: 'pending', submittedAt: 20 }])
    savePendingInputs(storage, otherProviderKey, 'codex', [{ id: 'three', text: 'three', status: 'pending', submittedAt: 30 }])
    savePendingInputs(storage, otherProjectKey, 'claude', [{ id: 'four', text: 'four', status: 'pending', submittedAt: 40 }])

    expect(findPendingInputCandidates(storage, 'ordinary', 'project-a', 'claude').map(({ identity }) => identity))
      .toEqual(['workspace:/two', 'workspace:/one'])
    expect(findPendingInputCandidates(storage, 'ordinary', 'project-a', 'claude', 'workspace:/two'))
      .toEqual([expect.objectContaining({ identity: 'workspace:/one' })])
  })

  it('does not offer a candidate while its workspace is active', () => {
    const storage = new MemoryStorage()
    const key = buildPendingInputStorageKey('ordinary', 'project-a', 'workspace:/repo', 'claude')
    savePendingInputs(storage, key, 'claude', [{ id: 'one', text: 'one', status: 'pending' }])

    const release = registerActivePendingInput(key)
    expect(findPendingInputCandidates(storage, 'ordinary', 'project-a', 'claude')).toEqual([])
    release()
    expect(findPendingInputCandidates(storage, 'ordinary', 'project-a', 'claude')).toHaveLength(1)
  })

  it('notifies subscribers when active keys change', () => {
    const storage = new MemoryStorage()
    const key = buildPendingInputStorageKey('bot', 'project-a', 'conversation', 'claude')
    savePendingInputs(storage, key, 'claude', [{ id: 'one', text: 'one', status: 'pending' }])
    const listener = vi.fn()
    const unsubscribe = subscribePendingInputActivity(listener)
    const version = getPendingInputActivityVersion()

    const release = registerActivePendingInput(key)
    expect(listener).toHaveBeenCalled()
    expect(getPendingInputActivityVersion()).toBeGreaterThan(version)
    release()
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
  })

  it('removes an id only from the requested role namespace', () => {
    const storage = new MemoryStorage()
    const botKey = buildPendingInputStorageKey('bot', 'project-a', 'conversation', 'claude')
    const ordinaryKey = buildPendingInputStorageKey('ordinary', 'project-a', 'conversation', 'claude')
    savePendingInputs(storage, botKey, 'claude', [{ id: 'shared', text: 'bot', status: 'pending' }])
    savePendingInputs(storage, ordinaryKey, 'claude', [{ id: 'shared', text: 'ordinary', status: 'pending' }])

    removePendingInput(storage, 'ordinary', 'project-a', 'claude', 'shared')
    expect(loadPendingInputs(storage, ordinaryKey, 'claude')).toEqual([])
    expect(loadPendingInputs(storage, botKey, 'claude')).toEqual([expect.objectContaining({ text: 'bot' })])
  })

  it('round-trips entries with source metadata and drops malformed data', () => {
    const storage = new MemoryStorage()
    const key = buildPendingInputStorageKey('ordinary', 'project-a', 'workspace:/repo', 'claude')
    const saved = savePendingInputs(storage, key, 'claude', [
      { id: 'one', text: 'keep me', status: 'uncertain', submittedAt: 5, attachmentNames: ['notes.txt'] },
    ], { cwd: '/repo', branch: 'feature', runCwd: '/repo/.worktrees/tab-1', resume: 'resume-1', jobId: 'job-1', paused: true })
    expect(saved).toBe(true)
    expect(findPendingInputCandidates(storage, 'ordinary', 'project-a', 'claude')).toEqual([
      expect.objectContaining({
        sourceCwd: '/repo', sourceBranch: 'feature', runCwd: '/repo/.worktrees/tab-1',
        resume: 'resume-1', jobId: 'job-1', paused: true,
      }),
    ])
    expect(loadPendingInputState(storage, key, 'claude')).toMatchObject({
      runCwd: '/repo/.worktrees/tab-1', resume: 'resume-1', jobId: 'job-1', paused: true,
    })

    storage.setItem(key, JSON.stringify({
      version: 1,
      provider: 'claude',
      entries: [
        { id: 'valid', text: 'valid', status: 'pending' },
        { id: '', text: 'missing id', status: 'pending' },
        { id: 'blank', text: '   ', status: 'pending' },
        { id: 'bad-status', text: 'bad', status: 'sent' },
        null,
      ],
    }))
    expect(loadPendingInputs(storage, key, 'claude')).toEqual([
      { id: 'valid', text: 'valid', status: 'pending', submittedAt: undefined, attachmentNames: undefined },
    ])
    expect(loadPendingInputs(storage, key, 'codex')).toEqual([])
  })

  it('clears the storage key when the last entry is saved away', () => {
    const storage = new MemoryStorage()
    const key = buildPendingInputStorageKey('ordinary', 'project-a', 'workspace:/repo', 'claude')
    savePendingInputs(storage, key, 'claude', [{ id: 'one', text: 'one', status: 'pending' }])
    expect(savePendingInputs(storage, key, 'claude', [])).toBe(true)
    expect(storage.getItem(key)).toBeNull()
  })

  it('bounds a queue and lets a candidate be dismissed without recovering it', () => {
    const storage = new MemoryStorage()
    const key = buildPendingInputStorageKey('ordinary', 'project-a', 'workspace:/repo', 'claude')
    const batch = Array.from({ length: 50 }, (_, index) => ({ id: `entry-${index}`, text: `entry ${index}`, status: 'pending' as const }))
    expect(savePendingInputs(storage, key, 'claude', batch)).toBe(true)
    expect(savePendingInputs(storage, key, 'claude', [...batch, { id: 'extra', text: 'extra', status: 'pending' }])).toBe(false)
    const entries = loadPendingInputs(storage, key, 'claude')
    expect(entries).toHaveLength(50)
    expect(entries[0]?.id).toBe('entry-0')
    expect(findPendingInputCandidates(storage, 'ordinary', 'project-a', 'claude')).toHaveLength(1)

    removePendingInputQueue(storage, key)
    expect(storage.getItem(key)).toBeNull()
    expect(findPendingInputCandidates(storage, 'ordinary', 'project-a', 'claude')).toEqual([])
  })
})