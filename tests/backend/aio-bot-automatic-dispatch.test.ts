import { afterEach, describe, expect, it, vi } from 'vitest'
import { BotControlService } from '../../research/tauri-spike/bot-control'
import type { NamedBotTaskSummary, StartNamedBotTaskInput } from '../../research/tauri-spike/named-bot-tasks'
import type { BotDispatchAgent } from '../../src/types/api'

const controls: BotControlService[] = []
afterEach(async () => { await Promise.all(controls.splice(0).map((control) => control.stop())) })

const agents: BotDispatchAgent[] = [
  { id: 'omp', label: 'OMP', ready: true, defaultModel: 'magpie/reliable' },
  { id: 'claude', label: 'Claude Code', ready: false, reason: 'Plugin is disabled' },
  { id: 'codex', label: 'Codex', ready: true },
  { id: 'grok-build', label: 'Grok Build', ready: true, defaultModel: 'grok-4.7' },
  { id: 'pi', label: 'PI', ready: true, defaultModel: 'magpie/reliable' },
]

async function fixture() {
  const stored = new Map<string, NamedBotTaskSummary[]>()
  const listModels = vi.fn(async (_agent: string, _cwd: string, _projectId?: string) => [{ id: 'analysis', label: 'Analysis' }])
  const start = vi.fn(async (owner: string, cwd: string, projectId: string | undefined, input: StartNamedBotTaskInput): Promise<NamedBotTaskSummary> => {
    const row = { task: input.task, agent: input.agent, model: input.model, cwd, projectId,
      status: 'running' as const, generation: 1, createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:00Z' }
    stored.set(owner, [...(stored.get(owner) ?? []), row])
    return row
  })
  const control = new BotControlService(undefined, {
    directory: '', createWorkspace: vi.fn(),
    catalog: { listAgents: async () => agents, listModels },
    namedTasks: { start, list: async (id) => stored.get(id) ?? [], get: vi.fn(), wait: vi.fn(), continue: vi.fn(), close: vi.fn() },
  })
  controls.push(control)
  const owner = await control.prepare(process.cwd(), 'fixture-project', 'fixture-owner')
  const request = (path: string, body?: unknown, token = owner.env.AIO_BOT_CAPABILITY) =>
    fetch(owner.env.AIO_BOT_API_URL + path, {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    })
  return { control, owner, request, start, listModels }
}

describe('automatic Bot dispatch', () => {
  it('exposes scoped, lazy catalog discovery and starts a validated batch directly', async () => {
    const { request, start, listModels } = await fixture()
    expect((await request('/v1/agents', undefined, 'bogus-token')).status).toBe(401)
    expect(await (await request('/v1/agents')).json()).toEqual({ agents })
    expect(listModels).not.toHaveBeenCalled()
    expect(await (await request('/v1/agents/codex/models?cwd=outside')).json()).toEqual({
      models: [{ id: 'analysis', label: 'Analysis' }],
    })
    expect(listModels).toHaveBeenCalledExactlyOnceWith('codex', process.cwd(), 'fixture-project')

    const reply = await request('/v1/task-plans', { tasks: [
      { task: 'analyze', agent: 'codex', model: 'analysis', prompt: 'Analyze first' },
      { task: 'check', agent: 'pi', prompt: 'Run an independent check' },
    ] })
    expect(reply.status).toBe(202)
    expect(await reply.json()).toMatchObject({ status: 'started', tasks: [
      { task: 'analyze', agent: 'codex', model: 'analysis' },
      { task: 'check', agent: 'pi', model: 'magpie/reliable' },
    ] })
    expect(start).toHaveBeenCalledTimes(2)
    expect(await (await request('/v1/terminals', { agent: 'pi' })).json()).toMatchObject({
      error: expect.stringContaining('headless only'),
    })
  })

  it('validates the whole batch before starting any row and shares validation with task-start', async () => {
    const { request, start } = await fixture()
    const valid = { task: 'valid', agent: 'pi', prompt: 'check' }
    for (const invalid of [
      { task: 'invalid', agent: 'claude', prompt: 'disabled Agent' },
      { task: 'invalid', agent: 'codex', model: 'missing-model', prompt: 'invalid model' },
      valid,
    ]) {
      expect((await request('/v1/task-plans', { tasks: [valid, invalid] })).status).toBe(400)
    }
    expect((await request('/v1/tasks', { ...valid, model: 'missing-model' })).status).toBe(400)
    expect(start).not.toHaveBeenCalled()
    const responses = await Promise.all([request('/v1/tasks', valid), request('/v1/tasks', valid)])
    expect(responses.map(({ status }) => status).sort()).toEqual([202, 409])
    expect(start).toHaveBeenCalledOnce()
  })

  it('retains started rows when the owning Bot closes between admissions', async () => {
    const { control, owner, request, start } = await fixture()
    const run = start.getMockImplementation()!
    start.mockImplementationOnce(async (...args) => {
      const started = await run(...args)
      await control.close(owner.id)
      return started
    })
    const result = await request('/v1/task-plans', { tasks: [
      { task: 'first', agent: 'pi', prompt: 'first' },
      { task: 'second', agent: 'pi', prompt: 'second' },
    ] })
    expect(await result.json()).toMatchObject({
      status: 'failed', tasks: [{ task: 'first' }], error: 'Bot session closed during dispatch',
    })
    expect(start).toHaveBeenCalledOnce()
  })
})
