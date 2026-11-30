import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { AgentWorktreeRecord } from '../../src/types/api'
import { HeadlessWorktreeRecovery } from '../../research/tauri-spike/headless-worktree-recovery'

const roots: string[] = []

afterEach(async () => {
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true, maxRetries: 3 })
})

const record = (cwd: string): AgentWorktreeRecord => ({
  id: 'worktree-1', ownerProjectId: 'owner', projectId: 'grant', cwd,
  branch: 'aio/session/claude-12345678', baseCommit: '1'.repeat(40), targetBranch: 'main',
  kind: 'headless', agent: 'claude', status: 'ready',
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), dirty: false, changeCount: 0,
})

describe('HeadlessWorktreeRecovery', () => {
  it('persists one resumable turn per managed worktree across service instances', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-headless-recovery-'))
    roots.push(root)
    const statePath = join(root, 'profile', 'headless-worktree-recovery-v1.json')
    const first = new HeadlessWorktreeRecovery(statePath)
    await first.checkpoint(record(root), {
      pluginId: 'claude', projectId: 'grant', cwd: root, prompt: 'continue the task', role: 'bot', model: 'vision-model',
      images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
    })
    await first.updateResume('grant', 'provider-session')

    await expect(first.checkpoint(record(root), {
      pluginId: 'claude', projectId: 'grant', cwd: root, prompt: 'overlap',
    })).rejects.toThrow(/already has a pending/)
    await expect(new HeadlessWorktreeRecovery(statePath).list()).resolves.toEqual([
      expect.objectContaining({
        worktreeId: 'worktree-1', projectId: 'grant', prompt: 'continue the task',
        resume: 'provider-session', role: 'bot', model: 'vision-model',
        images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
      }),
    ])
  })

  it('retains restart failures and clears only an explicitly completed or cancelled project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-headless-recovery-'))
    roots.push(root)
    const recovery = new HeadlessWorktreeRecovery(join(root, 'state.json'))
    await recovery.checkpoint(record(root), { pluginId: 'claude', projectId: 'grant', cwd: root, prompt: 'task' })
    await recovery.recordRestartFailure('worktree-1', new Error('provider unavailable'))
    expect(await recovery.list()).toEqual([expect.objectContaining({ lastError: 'provider unavailable' })])

    await recovery.clearProject('other')
    expect(await recovery.list()).toHaveLength(1)
    await recovery.clearProject('grant')
    expect(await recovery.list()).toEqual([])
  })
})
