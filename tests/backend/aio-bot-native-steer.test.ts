import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createBotClient } from '../../research/tauri-spike/bots/bot-cli'
import { BotControlService } from '../../research/tauri-spike/bots/bot-control'
import { HeadlessService } from '../../research/tauri-spike/headless/headless-service'
import type { NamedBotTaskSummary } from '../../research/tauri-spike/bots/named-bot-tasks'
import type { CodingSession } from '../../src/types/coding'

const cwd = process.cwd()
const coding: CodingSession = { id: 'coding', cwd, provider: 'claude', status: 'running', revision: 1, messages: [] }
const running = {
  task: 'child', agent: 'pi', cwd, status: 'running', generation: 1,
  createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:00Z',
} satisfies NamedBotTaskSummary

function request(env: Record<string, string>, path: string, body?: unknown) {
  return fetch(env.AIO_BOT_API_URL + path, {
    headers: { authorization: `Bearer ${env.AIO_BOT_CAPABILITY}` },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  })
}

it.each(['claude', 'omp'] as const)('wakes only the current %s Bot wait on accepted native steer, without enqueuing text', async (pluginId) => {
  const signals: AbortSignal[] = []
  const control = new BotControlService(undefined, {
    directory: '', createWorkspace: vi.fn(),
    namedTasks: {
      list: vi.fn(), start: vi.fn(), continue: vi.fn(), close: vi.fn(), get: async () => running,
      wait: async (_owner, _name, _generation, _duration, signal) => new Promise<never>((_, reject) => {
        signals.push(signal!)
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
      }),
    },
  })
  const steer = vi.fn(async () => true)
  const offerBotInput = vi.fn((id: string, input: string, text: string) => control.offerInput(id, input, text))
  const notifyBotSteered = vi.fn((id: string, input?: string, text?: string) => control.notifySteered(id, input, text))
  const projectBot = pluginId === 'omp'
  let env!: Record<string, string>
  const headless = new HeadlessService({
    authorize: async (_, dir) => dir, requireReady: async () => pluginId, publish: vi.fn(),
    startCoding: async () => coding, cancelCoding: vi.fn(), steerCoding: steer,
    startOmp: async () => ({
      runtime: { runtimeId: 'omp', harness: 'omp', cwd, isStreaming: true }, done: new Promise<never>(() => {}),
    }),
    cancelOmp: vi.fn(), steerOmp: steer,
    prepareBot: async (dir, project, owner, handled, summary, withYieldedCapacity) => {
      const bot = await control.prepare(dir, project, owner, handled, summary, { projectBot, withYieldedCapacity })
      env = bot.env
      return { id: bot.id, environment: env, systemPrompt: '' }
    },
    offerBotInput, notifyBotSteered, closeBot: (id) => control.close(id),
  })
  try {
    const job = await headless.start({ cwd, projectId: 'project', pluginId, role: 'bot', prompt: 'start' })
    const other = await control.prepare(cwd, 'project', job.botConversationId, vi.fn(), undefined, { projectBot })
    const wait = (scope: Record<string, string>) => projectBot
      ? request(scope, '/v1/project-tasks/child?generation=1&waitMs=0').then((response) => response.json())
      : createBotClient(scope).waitTask('child', 0)
    const first = wait(env)
    await vi.waitFor(() => expect(signals).toHaveLength(1))
    const sibling = wait(other.env)
    await vi.waitFor(() => expect(signals).toHaveLength(2))
    steer.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('provider failed'))
    expect(await headless.steer(job.id, 'declined')).toBe(false)
    await expect(headless.steer(job.id, 'failed')).rejects.toThrow('provider failed')
    expect(notifyBotSteered).not.toHaveBeenCalled()
    expect(signals[0].aborted).toBe(false)
    expect(await headless.steer(job.id, 'already delivered')).toBe(true)
    expect(notifyBotSteered).toHaveBeenCalledExactlyOnceWith(env.AIO_BOT_SESSION_ID)
    expect(steer).toHaveBeenCalledTimes(3)
    expect(offerBotInput).not.toHaveBeenCalled()
    expect(signals[0].aborted).toBe(true)
    expect(signals[1].aborted).toBe(false)
    expect(await first).toEqual({ ...running, inputPending: true, nativeSteered: true })
    expect(await (await request(env, '/v1/inputs')).json()).toEqual({ inputs: [] })
    expect(headless.get(job.id).handledInputIds ?? []).toEqual([])

    expect(await headless.steer(job.id, 'first', [], 'one')).toBe(true)
    expect(await headless.steer(job.id, 'second', [], 'two')).toBe(true)
    expect(await (await request(env, '/v1/inputs')).json()).toEqual({ inputs: [
      { id: 'one', preview: 'first', nativeSteered: true },
      { id: 'two', preview: 'second', nativeSteered: true },
    ] })
    expect((await request(other.env, '/v1/inputs/handled', { id: 'one' })).status).toBe(404)
    await request(env, '/v1/inputs/handled', { id: 'one' })
    await request(env, '/v1/inputs/next-turn', { id: 'two' })
    expect((await request(env, '/v1/inputs/handled', { id: 'two' })).status).toBe(409)
    expect(headless.get(job.id)).toMatchObject({ handledInputIds: ['one'], deferredInputIds: ['two'] })
    expect(await (await request(env, '/v1/inputs')).json()).toEqual({ inputs: [] })
    expect(await headless.steer(job.id, 'between waits')).toBe(true)
    const later = wait(env)
    await vi.waitFor(() => expect(signals).toHaveLength(3))
    expect(signals[2].aborted).toBe(false)
    expect(headless.offerBotInput(job.id, 'new', 'inbox only')).toBe(true)
    expect(await later).toEqual({ ...running, inputPending: true })
    expect(signals[1].aborted).toBe(false)
    control.offerInput(other.id, 'other', 'sibling input')
    expect(await sibling).toEqual({ ...running, inputPending: true })
  } finally { await control.stop() }
})

it('keeps a successful steer receipt if notification fails and ignores late acceptance after completion', async () => {
  let accept!: (value: boolean) => void
  const notifyBotSteered = vi.fn(() => { throw new Error('notification failed') })
  const service = new HeadlessService({
    authorize: async (_, dir) => dir, requireReady: async () => 'claude', publish: vi.fn(),
    prepareBot: async () => ({ id: 'turn', environment: {}, systemPrompt: '' }),
    startCoding: async () => coding, cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(),
    steerCoding: vi.fn(() => new Promise<boolean>((resolve) => { accept = resolve })).mockResolvedValueOnce(true),
    notifyBotSteered,
  })
  const job = await service.start({ cwd, projectId: 'project', pluginId: 'claude', role: 'bot', prompt: 'start' })
  expect(await service.steer(job.id, 'first')).toBe(true)
  const pending = service.steer(job.id, 'second')
  service.onCodingSession({ ...coding, status: 'idle', revision: 2 })
  accept(true)
  expect(await pending).toBe(true)
  expect(notifyBotSteered).toHaveBeenCalledExactlyOnceWith('turn')
})

it('interrupts blocked queue and event readers without leaving a pending event or cancelling the task', async () => {
  const directory = await mkdtemp(join(cwd, '.steer-queue-'))
  let finish!: (result: string) => void
  const work = new Promise<string>((resolve) => { finish = resolve })
  const control = new BotControlService(undefined, {
    directory, createWorkspace: async () => ({ cwd, projectId: 'project' }), runClaude: async () => work,
  })
  let waits = 0
  try {
    const { id, env } = await control.prepare(cwd, 'project', 'owner', vi.fn(), undefined, {
      withYieldedCapacity: (task) => { waits++; return task() },
    })
    const path = '/v1/queues/inspect'
    expect((await request(env, path, { tasks: [{ id: 'one', agent: 'claude', workflow: 'single', prompt: 'work' }] })).status).toBe(200)
    const waitPath = `${path}?waitUntil=terminal`
    const queue = request(env, waitPath)
    const events = request(env, '/v1/events?wait=next')
    await vi.waitFor(async () => {
      expect(waits).toBe(1)
      expect((await request(env, '/v1/events')).status).toBe(409)
    })
    control.notifySteered(id)
    expect(await (await queue).json()).toMatchObject({ status: 'running', inputPending: true, nativeSteered: true })
    expect(await (await events).json()).toEqual({ events: [], inputPending: true, nativeSteered: true })
    expect(await (await request(env, '/v1/events')).json()).toEqual({ events: [] })
    const resumed = request(env, waitPath)
    await vi.waitFor(() => expect(waits).toBe(2))
    finish('AIO status: completed\nDone')
    const final = await (await resumed).json()
    expect(final).toMatchObject({ status: 'completed' })
    expect(final).not.toHaveProperty('inputPending')
    expect(final).not.toHaveProperty('nativeSteered')
  } finally {
    finish('AIO status: completed\nDone')
    await control.stop()
    await rm(directory, { recursive: true, force: true })
  }
})
