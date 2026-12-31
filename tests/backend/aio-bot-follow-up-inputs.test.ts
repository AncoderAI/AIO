import { expect, it, vi } from 'vitest'
import { createBotClient, runBotCli } from '../../research/tauri-spike/bots/bot-cli'
import { BotControlService } from '../../research/tauri-spike/bots/bot-control'
import { HeadlessService } from '../../research/tauri-spike/headless/headless-service'
import type { NamedBotTaskSummary } from '../../research/tauri-spike/bots/named-bot-tasks'
import type { CodingSession } from '../../src/types/coding'

it.each([0, 60_000])('returns from a named task wait with deadline %i when the Bot receives a follow-up', async (deadline) => {
  const task = { task: 'child', agent: 'pi', cwd: process.cwd(), status: 'running', generation: 1,
    createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:00Z' } satisfies NamedBotTaskSummary
  let current: NamedBotTaskSummary = task
  let finish!: (result: NamedBotTaskSummary) => void
  let waitingSignal: AbortSignal | undefined
  const wait = vi.fn(async (_owner: string, _task: string, _generation: number, _duration: number, signal?: AbortSignal): Promise<NamedBotTaskSummary> =>
    new Promise((resolve, reject) => {
      finish = resolve
      waitingSignal = signal
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))
  const control = new BotControlService(undefined, {
    directory: '', createWorkspace: vi.fn(),
    namedTasks: { get: async () => current, wait, list: vi.fn(), start: vi.fn(), continue: vi.fn(), close: vi.fn() },
  })
  try {
    const { id, env } = await control.prepare(process.cwd(), undefined, 'bot-wait', vi.fn())
    const result = runBotCli(['task-wait', 'child', '--timeout-ms', String(deadline), '--json'], env)
    await vi.waitFor(() => expect(wait).toHaveBeenCalledWith('bot-wait', 'child', 1, deadline, expect.any(AbortSignal)))
    expect(control.offerInput(id, 'progress', 'What is the progress?')).toBe(true)
    const receipt = JSON.parse(await result)
    expect(receipt).toMatchObject({ status: 'running', inputPending: true })
    expect(receipt).not.toHaveProperty('timedOut')
    expect(JSON.parse(await runBotCli(['input-list', '--json'], env))).toEqual({
      inputs: [{ id: 'progress', text: 'What is the progress?' }],
    })
    expect(JSON.parse(await runBotCli(['task-wait', 'child', '--json'], env))).toMatchObject({
      status: 'running', inputPending: true,
    })
    expect(wait).toHaveBeenCalledOnce()
    const client = createBotClient(env)
    expect(await client.events('next')).toEqual([{ type: 'input_pending' }])
    await client.inputHandled('progress')
    const resumedWait = client.waitTask('child', deadline)
    const outcome = resumedWait.then((reply) => ({ reply }), (error: unknown) => ({ error: String(error) }))
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(2))
    if (deadline === 0) {
      current = { ...task, status: 'idle', lastResult: 'Complete' }
      finish(current)
      expect(control.offerInput(id, 'second', 'Check the result')).toBe(true)
      expect(await resumedWait).toMatchObject({ status: 'idle', lastResult: 'Complete', inputPending: true })
    } else {
      await control.close(id)
      expect(await outcome).toMatchObject({ error: expect.stringContaining('Bot session closed') })
      expect(waitingSignal?.aborted).toBe(true)
    }
  } finally { await control.stop() }
})

it('rejects an input checkpoint when the Bot closes during the snapshot', async () => {
  let release!: (result: NamedBotTaskSummary | undefined) => void
  const snapshot = new Promise<NamedBotTaskSummary | undefined>((resolve) => { release = resolve })
  const get = vi.fn(async () => snapshot)
  const wait = vi.fn()
  const control = new BotControlService(undefined, {
    directory: '', createWorkspace: vi.fn(),
    namedTasks: { get, wait, list: vi.fn(), start: vi.fn(), continue: vi.fn(), close: vi.fn() },
  })
  try {
    const { id, env } = await control.prepare(process.cwd(), undefined, 'snapshot-close', vi.fn())
    expect(control.offerInput(id, 'progress', 'Status?')).toBe(true)
    const response = fetch(`${env.AIO_BOT_API_URL}/v1/tasks/child?generation=1&waitMs=0`, {
      headers: { authorization: `Bearer ${env.AIO_BOT_CAPABILITY}` },
    })
    await vi.waitFor(() => expect(get).toHaveBeenCalledWith('snapshot-close', 'child'))
    expect(wait).not.toHaveBeenCalled()
    await control.close(id)
    release(undefined)
    expect((await response).status).toBe(401)
  } finally {
    release(undefined)
    await control.stop()
  }
})

it('limits an ordinary follow-up token to reading and deciding inputs', async () => {
  const control = new BotControlService(undefined, { directory: '', createWorkspace: vi.fn() })
  try {
    const { id, env } = await control.prepare(process.cwd(), 'project', 'conversation-owner', vi.fn(), undefined, { inputsOnly: true })
    expect(env.AIO_BOT_CONVERSATION_ID).toBeUndefined()
    expect(control.offerInput(id, 'input-a', 'A requirement')).toBe(true)
    expect(JSON.parse(await runBotCli(['input-list', '--json'], env))).toEqual({
      inputs: [{ id: 'input-a', text: 'A requirement' }],
    })
    await runBotCli(['input-next-turn', 'input-a', '--json'], env)
    await expect(runBotCli(['agent-list', '--json'], env)).rejects.toThrow(/only manage follow-up inputs/)
    await expect(runBotCli(['task-list', '--json'], env)).rejects.toThrow(/only manage follow-up inputs/)
    await expect(runBotCli(['events', '--json'], env)).rejects.toThrow(/only manage follow-up inputs/)
  } finally { await control.stop() }
})

it('lets only the running Bot decide which submitted inputs it has handled', async () => {
  const control = new BotControlService({ create: vi.fn(), submit: vi.fn(), kill: vi.fn() })
  let botEnv: Record<string, string> = {}
  const cwd = process.cwd()
  const coding: CodingSession = { id: 'coding-run', cwd, provider: 'claude', status: 'running', revision: 1, messages: [] }
  const headless = new HeadlessService({
    authorize: async (_project, dir) => dir,
    requireReady: async () => 'claude',
    startCoding: async () => coding,
    cancelCoding: vi.fn(),
    startOmp: vi.fn(),
    cancelOmp: vi.fn(),
    prepareBot: async (dir, projectId, ownerId, onHandled) => {
      const bot = await control.prepare(dir, projectId, ownerId, onHandled)
      botEnv = bot.env
      return { id: bot.id, environment: bot.env, systemPrompt: '' }
    },
    offerBotInput: (id, input, text) => control.offerInput(id, input, text),
    closeBot: (id) => control.close(id),
    publish: vi.fn(),
  })
  try {
    const job = await headless.start({ cwd, projectId: 'project', pluginId: 'claude', role: 'bot', prompt: 'first request' })
    const other = await control.prepare(cwd, undefined, 'second-bot', vi.fn())
    expect(headless.offerBotInput(job.id, 'input-a', 'Include an extra requirement')).toBe(true)
    expect(headless.offerBotInput(job.id, 'input-b', 'An independent task')).toBe(true)
    expect(JSON.parse(await runBotCli(['input-list', '--json'], botEnv))).toEqual({
      inputs: [
        { id: 'input-a', text: 'Include an extra requirement' },
        { id: 'input-b', text: 'An independent task' },
      ],
    })
    expect(JSON.parse(await runBotCli(['input-list', '--json'], other.env))).toEqual({ inputs: [] })
    await expect(runBotCli(['input-handled', 'input-a', '--json'], other.env)).rejects.toThrow(/not offered/)
    await runBotCli(['input-next-turn', 'input-b', '--json'], botEnv)
    await runBotCli(['input-handled', 'input-a', '--json'], botEnv)
    await runBotCli(['input-handled', 'input-a', '--json'], botEnv)
    expect(headless.get(job.id).handledInputIds).toEqual(['input-a'])
    await expect(runBotCli(['input-handled', 'input-b', '--json'], botEnv)).rejects.toThrow(/already has a decision/)
    expect(JSON.parse(await runBotCli(['input-list', '--json'], botEnv))).toEqual({ inputs: [] })
    headless.onCodingSession({ ...coding, status: 'idle', revision: 2 })
    expect(headless.get(job.id)).toMatchObject({ status: 'idle', handledInputIds: ['input-a'] })
    expect(headless.offerBotInput(job.id, 'input-c', 'After this turn')).toBe(false)
  } finally { await control.stop() }
})
