import { expect, it, vi } from 'vitest'
import { runBotCli } from '../../research/tauri-spike/bot-cli'
import { BotControlService } from '../../research/tauri-spike/bot-control'
import { HeadlessService } from '../../research/tauri-spike/headless-service'
import type { CodingSession } from '../../src/types/coding'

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
