import { afterEach, describe, expect, it, vi } from 'vitest'
import { BotControlService } from '../../research/tauri-spike/bots/bot-control'
import { dispatchFeatures } from '../../research/tauri-spike/bots/named-bot-tasks'
import { CODING_CLI_IDS, codingCliAdapter, nativeDispatchGuide } from '../../research/tauri-spike/cli-plugins/adapters'
import type { NamedBotTaskSummary, StartNamedBotTaskInput } from '../../research/tauri-spike/bots/named-bot-tasks'
import type { BotDispatchAgent } from '../../src/types/api'

const controls: BotControlService[] = []
it.each(CODING_CLI_IDS)('uses the %s plugin for guidance and read-only query labels', (id) => {
  const { native } = codingCliAdapter(id)
  expect(nativeDispatchGuide).toContain(native.guide)
  expect(native.guide).toContain(`/${id}`)
  for (const query of native.queries) {
    const labels = dispatchFeatures(`/${id} ${query}`)
    expect(labels.length).toBeGreaterThan(0)
    expect(labels).toEqual(native.describe(query))
  }
  expect(native.queries).not.toContain('compact')
})
it('shows only parsed Claude flags, keeping free text and schema fields private', () => {
  expect(dispatchFeatures('/claude --effort high /goal verify')).toEqual(['Thinking · high', 'Goal'])
  expect(dispatchFeatures('/claude --effort high explain --agent Explore')).toEqual(['Thinking · high'])
  expect(dispatchFeatures('/claude --json-schema {"description":"use --agent demo"} -- check')).toEqual(['JSON Schema'])
  expect(dispatchFeatures('/claude --unknown /goal invalid')).toEqual([])
})
afterEach(async () => { await Promise.all(controls.splice(0).map((control) => control.stop())) })

const agents: BotDispatchAgent[] = [
  { id: 'omp', label: 'OMP', ready: true, defaultModel: 'magpie/reliable' },
  { id: 'claude', label: 'Claude Code', ready: false, reason: 'Plugin is disabled' },
  { id: 'codex', label: 'Codex', ready: true },
  { id: 'grok-build', label: 'Grok Build', ready: true, defaultModel: 'grok-4.7' },
  { id: 'pi', label: 'PI', ready: true, defaultModel: 'magpie/reliable' },
]

async function fixture(catalogAgents = agents) {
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
    catalog: { listAgents: async () => catalogAgents, listModels },
    namedTasks: { start, list: async (id) => stored.get(id) ?? [], get: vi.fn(), wait: vi.fn(), continue: vi.fn(), close: vi.fn() },
  })
  controls.push(control)
  const summarize = vi.fn()
  const owner = await control.prepare(process.cwd(), 'fixture-project', 'fixture-owner', undefined, summarize)
  const request = (path: string, body?: unknown, token = owner.env.AIO_BOT_CAPABILITY) =>
    fetch(owner.env.AIO_BOT_API_URL + path, {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    })
  return { control, owner, request, start, listModels, summarize, stored }
}

describe('automatic Bot dispatch', () => {
  it('defaults new Codex tasks and their summaries without querying the model catalog', async () => {
    const { request, listModels, summarize } = await fixture()
    const response = await request('/v1/tasks', { task: 'review', agent: 'codex', prompt: 'Review changes' })
    expect(response.status).toBe(202)
    const assignment = { task: 'review', agent: 'codex', model: 'gpt-6.3-astra' }
    expect(await response.json()).toMatchObject(assignment)
    expect(summarize).toHaveBeenCalledWith(expect.objectContaining({ assignments: [expect.objectContaining(assignment)] }))
    expect(listModels).not.toHaveBeenCalled()
  })

  it('exposes scoped, lazy catalog discovery and starts a validated batch directly', async () => {
    const { request, start, listModels, summarize } = await fixture()
    expect((await request('/v1/agents', undefined, 'bogus-token')).status).toBe(401)
    expect(await (await request('/v1/agents')).json()).toEqual({ agents })
    expect(listModels).not.toHaveBeenCalled()
    expect(await (await request('/v1/agents/codex/models?cwd=outside')).json()).toEqual({
      models: [{ id: 'analysis', label: 'Analysis' }],
    })
    expect(listModels).toHaveBeenCalledExactlyOnceWith('codex', process.cwd(), 'fixture-project')

    const reply = await request('/v1/task-plans', { tasks: [
      { task: 'analyze', agent: 'codex', model: 'analysis', prompt: 'Analyze first', reason: 'Review the design first' },
      { task: 'check', agent: 'pi', prompt: 'Run an independent check' },
    ] })
    expect(reply.status).toBe(202)
    expect(await reply.json()).toMatchObject({ status: 'started', tasks: [
      { task: 'analyze', agent: 'codex', model: 'analysis' },
      { task: 'check', agent: 'pi', model: 'magpie/reliable' },
    ] })
    expect(start).toHaveBeenCalledTimes(2)
    expect(summarize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      assignments: [
        expect.objectContaining({ task: 'analyze', agent: 'codex', model: 'analysis', reason: 'Review the design first' }),
        expect.objectContaining({ task: 'check', agent: 'pi', model: 'magpie/reliable' }),
      ],
    }))
    expect(summarize.mock.invocationCallOrder[0]).toBeGreaterThan(start.mock.invocationCallOrder[1])
    expect(await (await request('/v1/terminals', { agent: 'pi' })).json()).toMatchObject({
      error: expect.stringContaining('headless only'),
    })
  })

  it('reports requested features once after admission without sharing prompts', async () => {
    const { request, summarize } = await fixture()
    const reply = await request('/v1/task-plans', { tasks: [
      { task: 'build', agent: 'omp', prompt: '/loop 3 5m private work' },
      { task: 'check', agent: 'pi', prompt: '/goal 8 private acceptance criteria' },
    ] })
    expect(reply.status).toBe(202)
    expect(summarize).toHaveBeenCalledTimes(1)
    const summary = summarize.mock.calls[0][0]
    expect(summary.assignments.map((row: { features: string[] }) => row.features)).toEqual([['Loop ×3 · 300s'], ['Goal ≤8']])
    expect(JSON.stringify(summary)).not.toContain('private')
  })

  it('shows an assignment change using the saved Agent and model of the previous task', async () => {
    const { request, start, summarize, stored } = await fixture()
    const first = await request('/v1/tasks', { task: 'check', agent: 'pi', prompt: 'original' })
    expect(first.status).toBe(202)
    const replacement = { task: 'check-retry', agent: 'codex', model: 'analysis', prompt: 'follow up', replaces: 'check', reason: 'Use a different model for review' }
    expect((await request('/v1/task-plans', { tasks: [replacement] })).status).toBe(409)
    expect(summarize).toHaveBeenCalledOnce()
    const original = stored.get('fixture-owner')?.[0]
    if (!original) throw new Error('The original task was not persisted')
    original.status = 'failed'
    expect((await request('/v1/task-plans', { tasks: [replacement] })).status).toBe(202)
    expect(start).toHaveBeenCalledTimes(2)
    expect(summarize).toHaveBeenLastCalledWith(expect.objectContaining({
      assignments: [{ task: 'check-retry', agent: 'codex', model: 'analysis', reason: replacement.reason,
        previous: { task: 'check', agent: 'pi', model: 'magpie/reliable' } }],
    }))
  })

  it.each([
    ['The Grok Build worker is unavailable.', 'Agent grok-build is unavailable: The Grok Build worker is unavailable.'],
    [undefined, 'Agent grok-build is unavailable'],
  ])('rejects task-start with the available Grok readiness detail (%s)', async (reason, error) => {
    const { request, start } = await fixture([{ id: 'grok-build', label: 'Grok Build', ready: false, reason }])
    const response = await request('/v1/tasks', { task: 'check', agent: 'grok-build', prompt: 'inspect' })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error })
    expect(start).not.toHaveBeenCalled()
  })

  it('validates the whole batch before starting any row and shares validation with task-start', async () => {
    const { request, start, summarize } = await fixture()
    const valid = { task: 'valid', agent: 'pi', prompt: 'check' }
    for (const invalid of [
      { task: 'invalid', agent: 'claude', prompt: 'disabled Agent' },
      { task: 'invalid', agent: 'codex', model: 'missing-model', prompt: 'invalid model' },
      valid,
    ]) {
      const response = await request('/v1/task-plans', { tasks: [valid, invalid] })
      expect(response.status).toBe(400)
      if (invalid.agent === 'claude') {
        expect(await response.json()).toMatchObject({ error: 'Agent claude is unavailable: Plugin is disabled' })
      }
    }
    expect((await request('/v1/tasks', { ...valid, model: 'missing-model' })).status).toBe(400)
    expect(start).not.toHaveBeenCalled()
    expect(summarize).not.toHaveBeenCalled()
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
