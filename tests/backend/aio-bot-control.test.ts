import { afterEach, describe, expect, it, vi } from 'vitest'

import { BotControlService, type BotTerminalCreate } from '../../research/tauri-spike/bot-control'

const active: BotControlService[] = []
afterEach(async () => { await Promise.all(active.splice(0).map((service) => service.stop())) })

function fixture() {
  const create = vi.fn(async (_options: BotTerminalCreate) => ({ terminalId: 'worker-1', shell: 'Codex' }))
  const submit = vi.fn(async () => undefined)
  const kill = vi.fn(async () => true)
  const service = new BotControlService({ create, submit, kill })
  active.push(service)
  return { service, create, submit, kill }
}

async function request(env: Record<string, string>, path: string, init: RequestInit = {}) {
  return fetch(env.AIO_BOT_API_URL + path, {
    ...init,
    headers: { authorization: `Bearer ${env.AIO_BOT_CAPABILITY}`, 'content-type': 'application/json', ...init.headers },
  })
}

describe('BotControlService', () => {
  it('starts lazily once when concurrent Bot sessions are prepared', async () => {
    const { service } = fixture()
    const [first, second] = await Promise.all([
      service.prepare('D:\\one'),
      service.prepare('D:\\two'),
    ])

    expect(first.env.AIO_BOT_API_URL).toBe(second.env.AIO_BOT_API_URL)
    expect(first.env.AIO_BOT_CAPABILITY).not.toBe(second.env.AIO_BOT_CAPABILITY)
    expect((await request(first.env, '/v1/terminals')).status).toBe(200)
    expect((await request(second.env, '/v1/terminals')).status).toBe(200)
  })

  it('scopes worker terminal lifecycle commands to the Bot token', async () => {
    const { service, create, submit, kill } = fixture()
    await service.start()
    const bot = await service.prepare('D:\\workspace', 'project-1')
    service.attach(bot.id, 'bot-1')

    const created = await request(bot.env, '/v1/terminals', { method: 'POST', body: JSON.stringify({ agent: 'codex', model: 'gpt-5.6-mini', initialPrompt: 'Fix tests.\nReport evidence.' }) })
    expect(created.status).toBe(201)
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ agent: 'codex', cwd: 'D:\\workspace', projectId: 'project-1', fresh: true, model: 'gpt-5.6-mini', initialPrompt: 'Fix tests.\nReport evidence.' }))

    const unsupported = await request(bot.env, '/v1/terminals', { method: 'POST', body: JSON.stringify({ agent: 'claude', initialPrompt: 'must be rejected' }) })
    expect(unsupported.status).toBe(400)
    expect(create).toHaveBeenCalledTimes(1)

    const sent = await request(bot.env, '/v1/terminals/worker-1/input', { method: 'POST', body: JSON.stringify({ data: 'repair tests' }) })
    expect(sent.status).toBe(200)
    expect(submit).toHaveBeenCalledWith('worker-1', 'repair tests')

    const closed = await request(bot.env, '/v1/terminals/worker-1', { method: 'DELETE' })
    expect(closed.status).toBe(200)
    expect(kill).toHaveBeenCalledWith('worker-1')
  })

  it('rejects unauthenticated access and terminals owned by another Bot', async () => {
    const { service } = fixture()
    await service.start()
    const first = await service.prepare('D:\\one')
    const second = await service.prepare('D:\\two')
    service.attach(first.id, 'bot-1')
    service.attach(second.id, 'bot-2')
    await request(first.env, '/v1/terminals', { method: 'POST', body: JSON.stringify({ agent: 'claude' }) })

    expect((await fetch(first.env.AIO_BOT_API_URL + '/v1/terminals')).status).toBe(401)
    expect((await request(second.env, '/v1/terminals/worker-1', { method: 'DELETE' })).status).toBe(404)
  })

  it('queues scoped hook and terminal-exit events for the Bot', async () => {
    const { service, create } = fixture()
    await service.start()
    const bot = await service.prepare('D:\\workspace')
    service.attach(bot.id, 'bot-1')
    await request(bot.env, '/v1/terminals', { method: 'POST', body: JSON.stringify({ agent: 'omp' }) })

    const workerEnvironment = create.mock.calls[0]![0].environment!
    const hook = await request(workerEnvironment, '/v1/events', { method: 'POST', body: JSON.stringify({ type: 'task_complete', summary: 'all tests passed' }) })
    expect(hook.status).toBe(202)
    service.onTerminalExit({ terminalId: 'worker-1', exitCode: 0 })

    const events = await request(bot.env, '/v1/events')
    expect(await events.json()).toEqual({ events: [
      expect.objectContaining({ type: 'terminal_created', terminalId: 'worker-1' }),
      expect.objectContaining({ type: 'agent_event', terminalId: 'worker-1' }),
      expect.objectContaining({ type: 'terminal_exit', terminalId: 'worker-1', exitCode: 0 }),
    ] })
    expect((await request(workerEnvironment, '/v1/terminals')).status).toBe(401)
  })

  it('revokes credentials and closes owned workers when the Bot exits', async () => {
    const { service, create, kill } = fixture()
    await service.start()
    const bot = await service.prepare('D:\\workspace')
    service.attach(bot.id, 'bot-1')
    await request(bot.env, '/v1/terminals', { method: 'POST', body: JSON.stringify({ agent: 'claude' }) })
    const workerEnvironment = create.mock.calls[0]![0].environment!

    service.onTerminalExit({ terminalId: 'bot-1', exitCode: 0 })
    await vi.waitFor(() => expect(kill).toHaveBeenCalledWith('worker-1'))
    expect((await request(bot.env, '/v1/terminals')).status).toBe(401)
    expect((await request(workerEnvironment, '/v1/events', { method: 'POST', body: '{}' })).status).toBe(401)
  })

  it('wakes an outstanding event wait when the control service closes', async () => {
    const { service } = fixture()
    await service.start()
    const bot = await service.prepare('D:\\workspace')
    const waiting = request(bot.env, '/v1/events?waitMs=25000')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const startedAt = Date.now()
    await service.stop()
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect((await waiting).status).toBe(200)
  })

  it('closes a headless Bot scope and all worker terminals without a controller terminal', async () => {
    const { service, kill } = fixture()
    const bot = await service.prepare('D:\\workspace')
    await request(bot.env, '/v1/terminals', { method: 'POST', body: JSON.stringify({ agent: 'codex' }) })

    await service.close(bot.id)

    expect(kill).toHaveBeenCalledWith('worker-1')
    expect((await request(bot.env, '/v1/terminals')).status).toBe(401)
  })
})
