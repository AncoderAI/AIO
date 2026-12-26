import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createBotClient } from '../../research/tauri-spike/bot-cli'
import { BotControlService, type BotTerminalCreate } from '../../research/tauri-spike/bot-control'
import type { ContinueNamedBotTaskOptions, StartNamedBotTaskInput } from '../../research/tauri-spike/named-bot-tasks'

const active: BotControlService[] = []
afterEach(async () => { await Promise.all(active.splice(0).map((service) => service.stop())) })

function fixture() {
  const service = new BotControlService({ create: vi.fn(), submit: vi.fn(), kill: vi.fn() })
  active.push(service)
  return service
}

async function request(env: Record<string, string>, path: string, init: RequestInit = {}) {
  return fetch(env.AIO_BOT_API_URL + path, {
    ...init,
    headers: { authorization: `Bearer ${env.AIO_BOT_CAPABILITY}`, 'content-type': 'application/json', ...init.headers },
  })
}

describe('BotControlService', () => {
  it('isolates Project Bot queries from ordinary and input-only tokens and revokes pending reads', async () => {
    let finish!: (value: string) => void
    const readProject = vi.fn(() => new Promise<string>((resolve) => { finish = resolve }))
    const service = new BotControlService(undefined, { directory: '', createWorkspace: vi.fn(), readProject })
    active.push(service)
    const project = await service.prepare('/owner', 'owner', undefined, undefined, undefined, { projectBot: true })
    const ordinary = await service.prepare('/owner', 'owner')
    const inbox = await service.prepare('/owner', 'owner', undefined, undefined, undefined, { inputsOnly: true })
    for (const token of [ordinary, inbox]) expect((await request(token.env, '/v1/project-status')).status).toBe(403)
    expect((await request(project.env, '/v1/tasks')).status).toBe(403)
    expect((await request(project.env, '/v1/project-status?projectId=other')).status).toBe(400)
    expect(readProject).not.toHaveBeenCalled()
    const pending = request(project.env, '/v1/project-status')
    await vi.waitFor(() => expect(readProject).toHaveBeenCalledOnce())
    await service.close(project.id)
    finish('private')
    expect((await pending).status).toBe(401)
    expect(readProject).toHaveBeenCalledWith({ projectId: 'owner', cwd: '/owner' }, 'project-status', expect.anything())
    await expect(service.prepare('/owner', 'owner', undefined, undefined, undefined, { inputsOnly: true, projectBot: true }))
      .rejects.toThrow(/scope/i)
  })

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

    const piTask = { task: 'inspect', agent: 'pi', prompt: 'Inspect the workspace', model: 'magpie/pi-route' }
    expect((await request(nextTurn.env, '/v1/tasks', {
      method: 'POST', body: JSON.stringify(piTask),
    })).status).toBe(202)
    expect(start).toHaveBeenLastCalledWith('conversation-1', 'D:\\workspace', 'project', expect.objectContaining(piTask))
  })

  it.each(['omp', 'claude', 'codex', 'grok-build', 'pi'])('rejects terminal delegation for %s', async (agent) => {
    const service = fixture()
    const bot = await service.prepare('D:\\workspace')
    const result = await request(bot.env, '/v1/terminals', {
      method: 'POST', body: JSON.stringify({ agent, fallbackTask: 'failed-task' }),
    })
    expect(result.status).toBe(400)
    expect(await result.json()).toEqual({ error: 'Bot delegation is headless only. Use task-start or task-continue' })
  })

  it('keeps headless queue workers running after 49 hours until explicitly stopped', async () => {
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
      await vi.waitFor(() => expect(signals).toHaveLength(2))
      await vi.advanceTimersByTimeAsync(49 * 60 * 60_000)
      expect(signals.every(signal => !signal.aborted)).toBe(true)
      expect(await (await request(bot.env, path)).json()).toMatchObject({ status: 'running', counts: { developing: 2 } })
    } finally {
      vi.useRealTimers()
      await service.stop()
      await rm(directory, { recursive: true, force: true })
    }
    expect(signals.every(signal => signal.aborted)).toBe(true)
  })

  it('keeps the headless workspace across review and returns a compact settled summary', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-control-queue-'))
    const create = vi.fn()
    const createWorkspace = vi.fn(async () => ({ cwd: 'D:\\worktree', projectId: 'worktree-project' }))
    const runOmp = vi.fn(async () => 'AIO status: completed\nChecks passed')
    const runCodex = vi.fn(async () => 'AIO status: approved\nReview passed')
    const service = new BotControlService({ create, submit: vi.fn(), kill: vi.fn() }, { directory, createWorkspace, runOmp, runCodex })
    try {
      const bot = await service.prepare('D:\\workspace', 'project')
      const other = await service.prepare('D:\\other', 'other-project')
      const path = '/v1/queues/test-batch'
      const manifest = { method: 'POST', body: JSON.stringify({ tasks: [{ id: 'test-task', prompt: 'Add coverage' }] }) }
      expect((await request(bot.env, path, manifest)).status).toBe(200)
      expect((await request(bot.env, path, manifest)).status).toBe(409)
      expect((await request(other.env, path)).status).toBe(404)
      const summary = await (await request(bot.env, path + '?waitUntil=terminal')).json()
      expect(summary).toMatchObject({ status: 'completed', total: 1, counts: { completed: 1 } })
      expect(summary).not.toHaveProperty('tasks')
      expect(runOmp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cwd: 'D:\\worktree' }))
      expect(runCodex).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        cwd: 'D:\\worktree', model: 'gpt-6.3-astra', prompt: expect.stringContaining('Review the existing task changes'),
      }))
      expect(createWorkspace).toHaveBeenCalledOnce()
      expect(create).not.toHaveBeenCalled()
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

  it('records a missing headless queue runner as failed without starting a terminal', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-control-no-headless-'))
    const create = vi.fn()
    const service = new BotControlService({ create, submit: vi.fn(), kill: vi.fn() }, {
      directory, createWorkspace: async () => ({ cwd: 'D:\\worktree', projectId: 'worktree-project' }),
    })
    try {
      const bot = await service.prepare('D:\\workspace', 'project')
      const path = '/v1/queues/claude-native'
      expect((await request(bot.env, path, {
        method: 'POST', body: JSON.stringify({ tasks: [{ id: 'inspect', agent: 'claude', workflow: 'single', prompt: 'Inspect PTC' }] }),
      })).status).toBe(200)
      const task = await (await request(bot.env, path + '?waitUntil=terminal&taskId=inspect')).json()
      expect(task).toMatchObject({ status: 'failed', summary: expect.stringContaining('Headless queue runner is unavailable for claude') })
      expect(create).not.toHaveBeenCalled()
    } finally {
      await service.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('starts lazily once when concurrent Bot sessions are prepared', async () => {
    const service = fixture()
    const [first, second] = await Promise.all([
      service.prepare('D:\\one'),
      service.prepare('D:\\two'),
    ])

    expect(first.env.AIO_BOT_API_URL).toBe(second.env.AIO_BOT_API_URL)
    expect(first.env.AIO_BOT_CAPABILITY).not.toBe(second.env.AIO_BOT_CAPABILITY)
    expect((await request(first.env, '/v1/events')).status).toBe(200)
    expect((await request(second.env, '/v1/events')).status).toBe(200)
  })

  it('rejects an unauthenticated request to list named tasks', async () => {
    const service = fixture()
    const bot = await service.prepare('D:\\workspace')
    expect((await fetch(bot.env.AIO_BOT_API_URL + '/v1/tasks')).status).toBe(401)
  })

  it('wakes an outstanding event wait when the control service closes', async () => {
    const service = fixture()
    await service.start()
    const bot = await service.prepare('D:\\workspace')
    const waiting = request(bot.env, '/v1/events?waitMs=25000')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const startedAt = Date.now()
    await service.stop()
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect((await waiting).status).toBe(200)
  })

  it('wakes an unbounded event reader when its Bot scope closes', async () => {
    const service = fixture()
    const bot = await service.prepare('D:\\workspace')
    const waiting = createBotClient(bot.env).events('next')
    const outcome = expect(waiting).rejects.toThrow('Bot session closed')
    await new Promise((resolve) => setTimeout(resolve, 10))
    await service.close(bot.id)
    await outcome
  })

  it('releases an unbounded event reader when its client disconnects', async () => {
    const service = fixture()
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
    const service = fixture()
    const bot = await service.prepare('D:\\workspace')
    expect((await request(bot.env, '/v1/events?wait=poll')).status).toBe(400)
    expect((await request(bot.env, '/v1/events')).status).toBe(200)
  })

  it('preserves the active reader when another event request competes with it', async () => {
    const service = fixture()
    const bot = await service.prepare('D:\\workspace')
    const waiting = request(bot.env, '/v1/events?waitMs=25000')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const competing = await request(bot.env, '/v1/events?waitMs=25000')
    expect(competing.status).toBe(409)
    expect(await competing.json()).toEqual({ error: 'Another Bot event reader is already active' })

    await service.close(bot.id)
    const closed = await waiting
    expect(closed.status).toBe(401)
    expect(await closed.json()).toEqual({ error: 'Bot session closed' })
  })

  it('releases the active event reader when its client disconnects', async () => {
    const service = fixture()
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

})
