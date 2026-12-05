import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { createBotClient, runBotCli } from '../../research/tauri-spike/bot-cli'
import { BotControlService, type BotTerminalCreate } from '../../research/tauri-spike/bot-control'
import type { ContinueNamedBotTaskOptions, StartNamedBotTaskInput } from '../../research/tauri-spike/named-bot-tasks'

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
  it('scopes named child tasks to the stable Bot conversation and blocks worker tokens', async () => {
    const taskSummary = {
      task: 'settings-fix', agent: 'codex' as const, cwd: 'D:\\workspace', status: 'idle' as const,
      generation: 1, createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T00:01:00.000Z',
    }
    const list = vi.fn(async (_ownerId: string) => [taskSummary])
    const get = vi.fn(async (_ownerId: string, _task: string) => taskSummary)
    const start = vi.fn(async (_ownerId: string, _cwd: string, _projectId: string | undefined, _input: StartNamedBotTaskInput) => taskSummary)
    const continueTask = vi.fn(async (_ownerId: string, _task: string, _prompt: string, _options: ContinueNamedBotTaskOptions) => taskSummary)
    const create = vi.fn(async (_options: BotTerminalCreate) => ({ terminalId: 'child-worker', shell: 'Codex' }))
    const service = new BotControlService({ create, submit: vi.fn(), kill: vi.fn(async () => true) }, {
      directory: '', createWorkspace: vi.fn(), namedTasks: { list, get, wait: get, start, continue: continueTask, close: vi.fn() },
    })
    active.push(service)

    const first = await service.prepare('D:\\workspace', 'project', 'conversation-1')
    expect(first.env.AIO_BOT_CONVERSATION_ID).toBe('conversation-1')
    expect((await request(first.env, '/v1/tasks', {
      method: 'POST', body: JSON.stringify({ task: 'settings-fix', agent: 'codex', prompt: 'Fix settings', model: 'gpt-test' }),
    })).status).toBe(202)
    expect(start).toHaveBeenCalledWith('conversation-1', 'D:\\workspace', 'project', expect.objectContaining({
      task: 'settings-fix', agent: 'codex', prompt: 'Fix settings', model: 'gpt-test', environment: {},
      trustedEnvironment: expect.objectContaining({ AIO_BOT_PARENT_TASK: 'settings-fix' }),
      onSettled: expect.any(Function),
    }))

    const delegatedInput = start.mock.calls[0]![3]
    const delegatedEnvironment = delegatedInput.trustedEnvironment!
    await service.close(first.id)
    expect((await request(delegatedEnvironment, '/v1/terminals')).status).toBe(403)
    expect((await request(delegatedEnvironment, '/v1/queues/nested')).status).toBe(403)
    expect((await request(delegatedEnvironment, '/v1/events')).status).toBe(403)
    expect((await request(delegatedEnvironment, '/v1/tasks')).status).toBe(200)
    const delegatedOwner = (list.mock.calls as unknown as [string][]).at(-1)![0]
    expect(delegatedOwner).not.toBe('conversation-1')
    expect((await request(delegatedEnvironment, '/v1/tasks', {
      method: 'POST', body: JSON.stringify({ task: 'nested-grok', agent: 'grok-build', prompt: 'Inspect nested task' }),
    })).status).toBe(202)
    expect(start).toHaveBeenLastCalledWith(delegatedOwner, 'D:\\workspace', 'project', expect.objectContaining({
      task: 'nested-grok', agent: 'grok-build', prompt: 'Inspect nested task',
    }))
    const nestedInput = start.mock.calls[1]![3]
    expect((await request(nestedInput.trustedEnvironment!, '/v1/tasks')).status).toBe(200)
    const nestedOwner = list.mock.calls.at(-1)![0]
    expect(nestedOwner).not.toBe(delegatedOwner)
    await delegatedInput.onSettled!()
    expect((await request(delegatedEnvironment, '/v1/tasks')).status).toBe(401)
    expect((await request(nestedInput.trustedEnvironment!, '/v1/tasks')).status).toBe(200)
    await nestedInput.onSettled!()
    expect((await request(nestedInput.trustedEnvironment!, '/v1/tasks')).status).toBe(401)

    const nextTurn = await service.prepare('D:\\workspace', 'project', 'conversation-1')
    expect((await request(nextTurn.env, '/v1/tasks/settings-fix/input', {
      method: 'POST', body: JSON.stringify({ prompt: 'Add regression coverage' }),
    })).status).toBe(202)
    expect(continueTask).toHaveBeenCalledWith('conversation-1', 'settings-fix', 'Add regression coverage', expect.objectContaining({
      environment: {}, trustedEnvironment: expect.objectContaining({ AIO_BOT_PARENT_TASK: 'settings-fix' }),
      onSettled: expect.any(Function),
    }))
    expect(continueTask.mock.calls[0]![3].trustedEnvironment?.AIO_BOT_CONVERSATION_ID)
      .toBe(delegatedEnvironment.AIO_BOT_CONVERSATION_ID)
    expect(await (await request(nextTurn.env, '/v1/tasks')).json()).toEqual({ tasks: [taskSummary] })
    expect(list).toHaveBeenCalledWith('conversation-1')
    expect(await (await request(nextTurn.env, '/v1/tasks/settings-fix')).json()).toEqual(taskSummary)
    expect(get).toHaveBeenCalledWith('conversation-1', 'settings-fix')

    await request(nextTurn.env, '/v1/terminals', { method: 'POST', body: JSON.stringify({ agent: 'codex' }) })
    const workerEnvironment = create.mock.calls[0]![0].environment!
    expect((await request(workerEnvironment, '/v1/tasks')).status).toBe(403)
  })

  it('lets an orchestration script run Grok Build directly and receives a scoped SDK result', async () => {
    const create = vi.fn()
    const submit = vi.fn()
    const kill = vi.fn()
    const runGrok = vi.fn(async () => 'Grok task completed')
    const service = new BotControlService({ create, submit, kill }, { directory: '', createWorkspace: vi.fn(), runGrok })
    active.push(service)
    const bot = await service.prepare('D:\\workspace', 'project')
    const { terminalId } = await (await request(bot.env, '/v1/terminals', {
      method: 'POST', body: JSON.stringify({ agent: 'grok-build', model: 'grok-4.7' }),
    })).json()
    expect((await request(bot.env, '/v1/terminals/' + terminalId + '/input', {
      method: 'POST', body: JSON.stringify({ data: 'Do one task' }),
    })).status).toBe(200)
    await vi.waitFor(async () => {
      const { events } = await (await request(bot.env, '/v1/events')).json()
      expect(events).toContainEqual(expect.objectContaining({
        type: 'agent_event', terminalId, event: { status: 'completed', summary: 'Grok task completed' },
      }))
    })
    expect(runGrok).toHaveBeenCalledWith(expect.objectContaining({ cwd: 'D:\\workspace', projectId: 'project', model: 'grok-4.7' }))
    expect(create).not.toHaveBeenCalled()
    expect(submit).not.toHaveBeenCalled()
  })

  it('keeps queued and directly launched workers running after 49 hours until explicitly stopped', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-long-running-'))
    const signals: AbortSignal[] = []
    const service = new BotControlService({ create: vi.fn(), submit: vi.fn(), kill: vi.fn(async () => true) }, {
      directory,
      createWorkspace: async () => ({ cwd: 'D:\\worktree', projectId: 'worktree-project' }),
      runGrok: async ({ signal }) => {
        signals.push(signal)
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        return ''
      },
    })
    try {
      const bot = await service.prepare('D:\\workspace', 'project')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const path = '/v1/queues/long-running'
      const tasks = [
        { id: 'single', agent: 'grok-build', workflow: 'single', prompt: 'Inspect' },
        { id: 'reviewed', agent: 'grok-build', workflow: 'review', prompt: 'Develop' },
      ]
      expect((await request(bot.env, path, { method: 'POST', body: JSON.stringify({ tasks }) })).status).toBe(200)
      const { terminalId } = await (await request(bot.env, '/v1/terminals', {
        method: 'POST', body: JSON.stringify({ agent: 'grok-build' }),
      })).json()
      expect((await request(bot.env, '/v1/terminals/' + terminalId + '/input', {
        method: 'POST', body: JSON.stringify({ data: 'Run directly' }),
      })).status).toBe(200)
      await vi.waitFor(() => expect(signals).toHaveLength(3))
      await vi.advanceTimersByTimeAsync(49 * 60 * 60_000)
      expect(signals.every(signal => !signal.aborted)).toBe(true)
      expect(await (await request(bot.env, path)).json()).toMatchObject({ status: 'running', counts: { developing: 2 } })
      expect((await (await request(bot.env, '/v1/terminals')).json()).terminals).toContain(terminalId)
    } finally {
      vi.useRealTimers()
      await service.stop()
      await rm(directory, { recursive: true, force: true })
    }
    expect(signals.every(signal => signal.aborted)).toBe(true)
  })

  it('routes queue reports once, keeps the workspace across review, and returns a compact settled summary', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-control-queue-'))
    let terminalSequence = 0
    const create = vi.fn(async (_options: BotTerminalCreate) => ({ terminalId: 'queue-' + ++terminalSequence, shell: 'test' }))
    const submit = vi.fn(async (_id: string, _prompt: string) => undefined)
    const kill = vi.fn(async (_id: string) => true)
    const createWorkspace = vi.fn(async () => ({ cwd: 'D:\\worktree', projectId: 'worktree-project' }))
    const service = new BotControlService({ create, submit, kill }, { directory, createWorkspace })
    try {
      const bot = await service.prepare('D:\\workspace', 'project')
      const other = await service.prepare('D:\\other', 'other-project')
      const path = '/v1/queues/test-batch'
      const manifest = { method: 'POST', body: JSON.stringify({ tasks: [{ id: 'test-task', prompt: 'Add coverage' }] }) }
      expect((await request(bot.env, path, manifest)).status).toBe(200)
      expect((await request(bot.env, path, manifest)).status).toBe(409)
      expect((await request(other.env, path)).status).toBe(404)
      await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
      const omp = create.mock.calls[0]![0].environment!
      expect((await request(omp, path)).status).toBe(403)
      const report = (env: Record<string, string>, status: string) => request(env, '/v1/events', {
        method: 'POST', body: JSON.stringify({ status, summary: 'Checks passed' }),
      })
      expect(await (await report(omp, 'approved')).json()).toEqual({ accepted: false })
      await service.close(bot.id)
      const observer = await service.prepare('D:\\workspace', 'project')
      const waiting = request(observer.env, path + '?waitUntil=terminal')
      expect(await (await report(omp, 'completed')).json()).toEqual({ accepted: true })
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2))
      expect(submit).toHaveBeenCalledTimes(1)
      expect(kill).toHaveBeenCalledWith('queue-1')
      expect(create.mock.calls.map(([options]) => [options.agent, options.cwd])).toEqual([
        ['omp', 'D:\\worktree'], ['codex', 'D:\\worktree'],
      ])
      expect(create.mock.calls[1]![0].initialPrompt).toContain('Review the existing task changes')
      expect(createWorkspace).toHaveBeenCalledTimes(1)
      const codex = create.mock.calls[1]![0].environment!
      expect(await (await report(codex, 'approved')).json()).toEqual({ accepted: true })
      const summary = await (await waiting).json()
      expect(summary).toMatchObject({ status: 'completed', total: 1, counts: { completed: 1 } })
      expect(summary).not.toHaveProperty('tasks')
      expect(await (await request(observer.env, '/v1/events')).json()).toEqual({ events: [] })
      expect(await (await request(observer.env, path + '?taskId=test-task')).json()).toMatchObject({
        status: 'completed', workspace: { projectId: 'worktree-project' },
      })
    } finally {
      await service.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  const headlessOptions = { 'claude': 'runClaude', 'grok-build': 'runGrok', 'omp': 'runOmp', 'codex': 'runCodex' } as const
  const headlessOutcomes = (['claude', 'grok-build', 'omp', 'codex'] as const).flatMap(agent =>
    (['result', 'blocked', 'empty', 'error'] as const).map(outcome => [agent, outcome] as const))
  it.each(headlessOutcomes)('settles %s without an explicit report (%s)', async (agent, outcome) => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-control-claude-headless-'))
    const create = vi.fn()
    let workerSignal: AbortSignal | undefined
    const service = new BotControlService({ create, submit: vi.fn(), kill: vi.fn() }, {
      directory,
      createWorkspace: async () => ({ cwd: 'D:\\worktree', projectId: 'worktree-project' }),
      [headlessOptions[agent]]: async ({ prompt, signal }: { prompt: string; signal: AbortSignal }) => {
        expect(prompt).toContain('Inspect PTC')
        workerSignal = signal
        if (outcome === 'error') throw new Error({
          omp: 'SQLiteError: unable to open database file D:/private/agent.db (SQLITE_CANTOPEN)',
          codex: 'Codex app-server exited (1): failed to open state DB at D:/private/state_5.sqlite',
          claude: 'Provider disconnected',
          'grok-build': 'Provider disconnected',
        }[agent])
        if (outcome === 'empty') return 'AIO status: completed'
        if (outcome === 'blocked') return 'AIO status: failed\r\nRequired input is unavailable.'
        return 'AIO status: completed\nPTC inspected'
      },
    })
    try {
      const bot = await service.prepare('D:\\workspace', 'project')
      const path = '/v1/queues/claude-headless'
      expect((await request(bot.env, path, {
        method: 'POST',
        body: JSON.stringify({ tasks: [{ id: 'inspect', agent, workflow: 'single', prompt: 'Inspect PTC' }] }),
      })).status).toBe(200)
      await vi.waitFor(async () => {
        const task = await (await request(bot.env, path + '?taskId=inspect')).json()
        const summary = {
          result: 'PTC inspected',
          blocked: 'Required input is unavailable.',
          empty: expect.stringContaining('without a valid task outcome'),
          error: expect.stringContaining(agent === 'omp' ? 'local agent database (SQLITE_CANTOPEN)'
            : agent === 'codex' ? 'local state database (SQLite)' : 'headless execution failed'),
        }[outcome]
        expect(task).toMatchObject({
          status: outcome === 'result' ? 'completed' : 'failed',
          summary,
        })
        expect(task.summary).not.toContain('D:/private/')
      })
      expect(workerSignal?.aborted).toBe(false)
      expect(create).not.toHaveBeenCalled()
    } finally {
      await service.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('records a Claude review outcome from the native response without running a report command', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-control-claude-review-'))
    const runClaude = vi.fn()
      .mockResolvedValueOnce('AIO status: completed\nImplemented and verified.')
      .mockResolvedValueOnce('AIO status: approved\nReview passed.')
    const service = new BotControlService({ create: vi.fn(), submit: vi.fn(), kill: vi.fn() }, {
      directory,
      createWorkspace: async () => ({ cwd: 'D:\\worktree', projectId: 'worktree-project' }),
      runClaude,
    })
    try {
      const bot = await service.prepare('D:\\workspace', 'project')
      const path = '/v1/queues/claude-review'
      const start = await request(bot.env, path, {
        method: 'POST',
        body: JSON.stringify({ tasks: [{ id: 'inspect', agent: 'claude', reviewer: 'claude', prompt: 'Inspect PTC' }] }),
      })
      expect(start.status).toBe(200)
      await vi.waitFor(async () => {
        expect(await (await request(bot.env, path + '?taskId=inspect')).json()).toMatchObject({
          status: 'completed', summary: 'Review passed.',
        })
      })
      expect(runClaude).toHaveBeenCalledTimes(2)
      expect(runClaude.mock.calls[1]?.[0].prompt).toContain('approved, changes_requested, or failed')
    } finally {
      await service.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('preserves multiline stdin reports from both OMP and Codex queue workers', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-control-terminal-report-'))
    const create = vi.fn(async ({ agent }: BotTerminalCreate) => ({ terminalId: agent, shell: agent }))
    const service = new BotControlService({ create, submit: vi.fn(), kill: vi.fn(async () => true) }, {
      directory,
      createWorkspace: async () => ({ cwd: 'D:\\worktree', projectId: 'worktree-project' }),
    })
    try {
      const bot = await service.prepare('D:\\workspace', 'project')
      const path = '/v1/queues/terminal-reports'
      const tasks = ['omp', 'codex'].map(agent => ({ id: agent, agent, workflow: 'single', prompt: 'Inspect PTC' }))
      expect((await request(bot.env, path, { method: 'POST', body: JSON.stringify({ tasks }) })).status).toBe(200)
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2))
      const summary = "引号 'quoted'\n字面量 `$()` 和 Windows 路径 D:\\worktree"
      for (const [{ agent, environment }] of create.mock.calls) {
        if (!environment) throw new Error('No report credential for ' + agent)
        expect(await runBotCli(['report', 'completed', '--stdin', '--json'], environment, Readable.from([summary])))
          .toBe('{"accepted":true}')
        expect(await (await request(bot.env, path + '?taskId=' + agent)).json())
          .toMatchObject({ status: 'completed', summary })
      }
    } finally {
      await service.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('starts a Claude queue worker with its first task in the native launch when no headless runner is provided', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-control-claude-'))
    const create = vi.fn(async (_options: BotTerminalCreate) => ({ terminalId: 'claude-worker', shell: 'Claude Code' }))
    const submit = vi.fn()
    const service = new BotControlService(
      { create, submit, kill: vi.fn(async () => true) },
      { directory, createWorkspace: vi.fn(async () => ({ cwd: 'D:\\worktree', projectId: 'worktree-project' })) },
    )
    try {
      const bot = await service.prepare('D:\\workspace', 'project')
      await request(bot.env, '/v1/queues/claude-native', {
        method: 'POST',
        body: JSON.stringify({ tasks: [{ id: 'inspect', agent: 'claude', workflow: 'single', prompt: 'Inspect PTC' }] }),
      })
      await vi.waitFor(() => expect(create).toHaveBeenCalledOnce())
      const options = create.mock.calls[0]![0]
      expect(options).toMatchObject({ agent: 'claude', cwd: 'D:\\worktree' })
      expect(options.initialPrompt).toContain('Inspect PTC')
      expect(submit).not.toHaveBeenCalled()

      await request(options.environment!, '/v1/events', {
        method: 'POST', body: JSON.stringify({ status: 'completed', summary: 'PTC inspected' }),
      })
      await vi.waitFor(async () => {
        expect(await (await request(bot.env, '/v1/queues/claude-native')).json()).toMatchObject({ status: 'completed' })
      })
    } finally {
      await service.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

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

    const claude = await request(bot.env, '/v1/terminals', { method: 'POST', body: JSON.stringify({ agent: 'claude', initialPrompt: 'inspect the project' }) })
    expect(claude.status).toBe(201)
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ agent: 'claude', initialPrompt: 'inspect the project' }))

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

  it('retains a worker exit that arrives before terminal creation resolves', async () => {
    let resolveCreate!: (receipt: { terminalId: string; shell: string }) => void
    const create = vi.fn((_options: BotTerminalCreate) => new Promise<{ terminalId: string; shell: string }>((resolve) => { resolveCreate = resolve }))
    const service = new BotControlService({ create, submit: vi.fn(), kill: vi.fn() })
    active.push(service)
    const bot = await service.prepare('D:\\workspace')
    const creating = request(bot.env, '/v1/terminals', {
      method: 'POST', body: JSON.stringify({ agent: 'claude' }),
    })
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce())
    service.onTerminalExit({ terminalId: 'fast-exit', exitCode: 1 })
    resolveCreate({ terminalId: 'fast-exit', shell: 'Claude Code' })
    expect((await creating).status).toBe(201)

    expect(await (await request(bot.env, '/v1/events')).json()).toEqual({ events: [
      expect.objectContaining({ type: 'terminal_created', terminalId: 'fast-exit' }),
      expect.objectContaining({ type: 'terminal_exit', terminalId: 'fast-exit', exitCode: 1 }),
    ] })
    expect(await (await request(bot.env, '/v1/terminals')).json()).toEqual({ terminals: [] })
  })

  it('scopes a worker token while creation is pending and attaches its early report', async () => {
    let resolveCreate!: (receipt: { terminalId: string; shell: string }) => void
    const create = vi.fn((_options: BotTerminalCreate) => new Promise<{ terminalId: string; shell: string }>((resolve) => { resolveCreate = resolve }))
    const service = new BotControlService({ create, submit: vi.fn(), kill: vi.fn() })
    active.push(service)
    const bot = await service.prepare('D:\\workspace')
    const creating = request(bot.env, '/v1/terminals', {
      method: 'POST', body: JSON.stringify({ agent: 'claude', initialPrompt: 'Report immediately' }),
    })
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce())
    const workerEnvironment = create.mock.calls[0]![0].environment!
    expect((await request(workerEnvironment, '/v1/terminals')).status).toBe(403)
    const reporting = request(workerEnvironment, '/v1/events', {
      method: 'POST', body: JSON.stringify({ status: 'completed', summary: 'Immediate result' }),
    })

    resolveCreate({ terminalId: 'fast-worker', shell: 'Claude Code' })
    expect((await creating).status).toBe(201)
    expect((await reporting).status).toBe(202)
    const { events } = await (await request(bot.env, '/v1/events')).json()
    expect(events).toContainEqual(expect.objectContaining({ type: 'terminal_created', terminalId: 'fast-worker' }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'agent_event', terminalId: 'fast-worker' }))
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

  it('waits for the next event without a polling timeout', async () => {
    const { service, create } = fixture()
    const bot = await service.prepare('D:\\workspace')
    await request(bot.env, '/v1/terminals', { method: 'POST', body: JSON.stringify({ agent: 'codex' }) })
    await request(bot.env, '/v1/events')

    const client = createBotClient(bot.env)
    const waiting = client.events('next')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const workerEnvironment = create.mock.calls[0]![0].environment!
    await request(workerEnvironment, '/v1/events', {
      method: 'POST', body: JSON.stringify({ status: 'completed', summary: 'Checks passed' }),
    })
    expect(await waiting).toEqual([
      expect.objectContaining({ type: 'agent_event', terminalId: 'worker-1' }),
    ])
  })

  it('wakes an unbounded event reader when its Bot scope closes', async () => {
    const { service } = fixture()
    const bot = await service.prepare('D:\\workspace')
    const waiting = createBotClient(bot.env).events('next')
    await new Promise((resolve) => setTimeout(resolve, 10))
    await service.close(bot.id)
    await expect(waiting).resolves.toEqual([])
  })

  it('releases an unbounded event reader when its client disconnects', async () => {
    const { service } = fixture()
    const bot = await service.prepare('D:\\workspace')
    const controller = new AbortController()
    const waiting = request(bot.env, '/v1/events?wait=next', { signal: controller.signal })
    controller.abort()
    await expect(waiting).rejects.toThrow()
    await vi.waitFor(async () => {
      expect((await request(bot.env, '/v1/events')).status).toBe(200)
    })
  })

  it('rejects an invalid wait mode without retaining the event reader', async () => {
    const { service } = fixture()
    const bot = await service.prepare('D:\\workspace')
    expect((await request(bot.env, '/v1/events?wait=poll')).status).toBe(400)
    expect((await request(bot.env, '/v1/events')).status).toBe(200)
  })

  it('preserves events for the active reader when another event request competes with it', async () => {
    const { service, create } = fixture()
    const bot = await service.prepare('D:\\workspace')
    await request(bot.env, '/v1/terminals', { method: 'POST', body: JSON.stringify({ agent: 'codex' }) })
    await request(bot.env, '/v1/events')

    const waiting = request(bot.env, '/v1/events?waitMs=25000')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const competing = await request(bot.env, '/v1/events?waitMs=25000')
    expect(competing.status).toBe(409)
    expect(await competing.json()).toEqual({ error: 'Another Bot event reader is already active' })

    const workerEnvironment = create.mock.calls[0]![0].environment!
    await request(workerEnvironment, '/v1/events', {
      method: 'POST', body: JSON.stringify({ status: 'completed', summary: 'Checks passed' }),
    })
    expect(await (await waiting).json()).toEqual({ events: [
      expect.objectContaining({ type: 'agent_event', terminalId: 'worker-1' }),
    ] })
    expect(await (await request(bot.env, '/v1/events')).json()).toEqual({ events: [] })
  })

  it('releases the active event reader when its client disconnects', async () => {
    const { service } = fixture()
    const bot = await service.prepare('D:\\workspace')
    const controller = new AbortController()
    const waiting = request(bot.env, '/v1/events?waitMs=25000', { signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 10))
    controller.abort()
    await expect(waiting).rejects.toThrow()

    await vi.waitFor(async () => {
      expect((await request(bot.env, '/v1/events')).status).toBe(200)
    })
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
