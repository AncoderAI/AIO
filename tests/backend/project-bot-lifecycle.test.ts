import { mkdir, mkdtemp, rename, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProjectBotLifecycle, type ProjectBotLifecycleScope } from '../../research/tauri-spike/project-bot/lifecycle'
import type { HeadlessJob, HeadlessSessionSummary, HeadlessStartOptions } from '../../src/types/api'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

async function fixture(existing: HeadlessSessionSummary[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'project-bot-lifecycle-'))
  roots.push(root)
  const scope: ProjectBotLifecycleScope = { projectId: 'project', cwd: root, ownerId: 'coordinator' }
  let serial = 0
  const active: HeadlessJob[] = []
  const start = vi.fn(async (options: HeadlessStartOptions): Promise<HeadlessJob> => {
    const job = {
      id: `job-${++serial}`, pluginId: options.pluginId, projectId: options.projectId, cwd: options.cwd,
      prompt: options.prompt, model: options.model, role: options.role, botConversationId: options.botConversationId,
      resume: `native-${serial}`, status: 'running', text: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    } as HeadlessJob
    active.push(job)
    return job
  })
  const cancel = vi.fn(async (id: string) => active.some((job) => job.id === id))
  const sessions = vi.fn(async () => existing)
  const service = new ProjectBotLifecycle(join(root, 'state.json'), {
    start, waitForSession: async (job) => job as HeadlessJob & { resume: string },
    cancel, active: () => active, sessions, sessionId: ({ resume }) => `coding:${resume}`,
  })
  return { root, scope, active, start, cancel, sessions, service }
}

const signal = () => new AbortController().signal
const create = { action: 'create' as const, name: 'Frontend', agent: 'codex' as const,
  model: 'gpt-exact', reason: 'Requested frontend owner', prompt: 'Fix the login form' }

describe('ProjectBotLifecycle', () => {
  it('starts a worktree Bot once and tracks its actual directory under the original coordinator', async () => {
    const { service, scope, start, active, root } = await fixture()
    start.mockImplementationOnce(async options => {
      const job = { ...options, id: 'isolated', ownerProjectId: scope.projectId, projectId: 'child',
        cwd: join(root, 'child'), status: 'running', resume: 'thread', text: '' } as HeadlessJob
      active.push(job)
      return job
    })
    const request = { ...create, workspace: 'worktree' as const }
    await expect(service.manage(scope, request, signal())).resolves.toMatchObject({
      id: 'coding:thread', status: 'running', lastJobId: 'isolated', projectId: scope.projectId,
    })
    await expect(service.manage(scope, request, signal())).rejects.toThrow(/already exists/)
    expect(start).toHaveBeenCalledTimes(1)
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ prompt: create.prompt }), expect.any(AbortSignal),
      create.name, create.reason, 'worktree')
  })

  it('keeps the committed generation usable after a failed close write', async () => {
    const { root, scope, active, service } = await fixture()
    await service.manage(scope, create, signal())
    active.length = 0
    const list = () => service.manage(scope, { action: 'list' }, signal())
    const before = await list() as { bots: Array<{ id: string; generation: string }> }
    const { id, generation } = before.bots[0]
    const close = () => service.manage(scope, { action: 'close', id, generation, reason: 'Done' }, signal())
    const path = join(root, 'state.json')
    await rename(path, path + '.bak')
    await mkdir(path)
    await expect(close()).rejects.toThrow()
    await rmdir(path)
    await rename(path + '.bak', path)
    await expect(list()).resolves.toEqual(before)
    await expect(service.delivery(scope, id)).resolves.toEqual({ model: create.model })
    await expect(close()).resolves.toMatchObject({ status: 'closed' })
    await expect(service.delivery(scope, id)).rejects.toThrow('closed')
  })

  it('creates a durable ordinary Bot with the exact requested agent and model', async () => {
    const { root, scope, start, service } = await fixture()
    const result = await service.manage(scope, create, signal()) as { id: string; generation: string; status: string }
    expect(result).toMatchObject({ id: 'coding:native-1', generation: 'job-1', status: 'running' })
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'codex', model: 'gpt-exact', role: 'bot', projectId: 'project', cwd: root,
      prompt: 'Fix the login form', botConversationId: expect.any(String),
    }), expect.any(AbortSignal), create.name, create.reason, undefined)

    const reopened = new ProjectBotLifecycle(join(root, 'state.json'), {
      start, waitForSession: async (job) => job as HeadlessJob & { resume: string },
      cancel: async () => false, active: () => [], sessions: async () => [],
      sessionId: ({ resume }) => `coding:${resume}`,
    })
    await expect(reopened.manage(scope, { action: 'list' }, signal())).resolves.toMatchObject({
      bots: [{ id: 'coding:native-1', name: 'Frontend', agent: 'codex', model: 'gpt-exact', status: 'open' }],
    })
  })

  it('stops only the exact active generation and rejects stale generations', async () => {
    const { scope, service, cancel } = await fixture()
    const created = await service.manage(scope, create, signal()) as { id: string; generation: string }
    for (const foreign of [{ ...scope, projectId: 'another' }, { ...scope, ownerId: 'other' }]) {
      await expect(service.manage(foreign, {
        action: 'close', id: created.id, generation: created.generation, reason: 'Invalid scope',
      }, signal())).rejects.toThrow('not found')
    }
    await expect(service.manage(scope, {
      action: 'stop', id: created.id, generation: 'job-stale', reason: 'Changed direction',
    }, signal())).rejects.toThrow('generation')
    expect(cancel).not.toHaveBeenCalled()

    await expect(service.manage(scope, {
      action: 'stop', id: created.id, generation: created.generation, reason: 'Changed direction',
    }, signal())).resolves.toMatchObject({ id: created.id, status: 'stopping', stoppedGeneration: 'job-1' })
    expect(cancel).toHaveBeenCalledWith('job-1')
  })

  it('closes idempotently, preserves history, restores and reorders with revision checks', async () => {
    const { scope, active, service } = await fixture()
    const first = await service.manage(scope, create, signal()) as { id: string; generation: string }
    active.length = 0
    const listed = await service.manage(scope, { action: 'list' }, signal()) as { bots: Array<{ generation: string }> }
    const closed = await service.manage(scope, {
      action: 'close', id: first.id, generation: listed.bots[0].generation,
      reason: 'Done',
    }, signal()) as { id: string; generation: string; status: string }
    expect(closed).toMatchObject({ id: first.id, status: 'closed' })
    await expect(service.manage(scope, {
      action: 'close', id: first.id, generation: 'duplicate-old-request', reason: 'Done',
    }, signal())).resolves.toMatchObject({ id: first.id, status: 'closed' })

    const restored = await service.manage(scope, {
      action: 'restore', id: first.id, generation: closed.generation, reason: 'More work',
    }, signal()) as { generation: string }
    const second = await service.manage(scope, { ...create, name: 'Backend', prompt: 'Inspect API' }, signal()) as { id: string }
    active.length = 0
    await expect(service.manage(scope, {
      action: 'reorder', id: first.id, generation: 'stale', position: 2, reason: 'Prioritize backend',
    }, signal())).rejects.toThrow('stale')
    await service.manage(scope, {
      action: 'reorder', id: first.id, generation: restored.generation, position: 2, reason: 'Prioritize backend',
    }, signal())
    await expect(service.manage(scope, { action: 'list' }, signal())).resolves.toMatchObject({
      bots: [{ id: second.id, order: 1 }, { id: first.id, order: 2 }],
    })
  })

  it('adopts existing same-project ordinary Bots and excludes the coordinator', async () => {
    const now = new Date().toISOString()
    const { scope, service } = await fixture([
      { id: 'coding:existing', projectId: 'project', cwd: 'D:/managed/bot', pluginId: 'claude', role: 'bot',
        botConversationId: 'ordinary-bot', title: 'Existing frontend Bot', updatedAt: now, resume: 'existing' },
      { id: 'coding:self', projectId: 'project', cwd: 'D:/project', pluginId: 'codex', role: 'bot',
        botConversationId: 'project-bot-project', title: 'Coordinator', updatedAt: now, resume: 'self' },
    ])
    await expect(service.manage(scope, { action: 'list' }, signal())).resolves.toMatchObject({
      bots: [{ id: 'coding:existing', agent: 'claude', model: 'unknown', status: 'open' }],
    })
    await expect(service.manage(scope, {
      action: 'stop', id: 'coding:self', generation: 'self', reason: 'Invalid target',
    }, signal())).rejects.toThrow('not found')
  })
})
