import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

import { AdaptiveCapacityController, type CapacityLease } from '../../research/tauri-spike/platform/adaptive-capacity'
import { BotControlService } from '../../research/tauri-spike/bots/bot-control'
import { NamedBotTaskService, type NamedBotTaskRunner } from '../../research/tauri-spike/bots/named-bot-tasks'

const directories: string[] = []
const controls: BotControlService[] = []
const namedServices: NamedBotTaskService[] = []

afterEach(async () => {
  await Promise.all(controls.splice(0).map((control) => control.stop()))
  await Promise.all(namedServices.splice(0).map((service) => service.close()))
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

function capacity(limit = 1) {
  let active = 0
  let peak = 0
  const waiting: Array<{
    signal?: AbortSignal
    resolve(lease: CapacityLease): void
  }> = []
  const drain = () => {
    while (active < limit && waiting.length) {
      const next = waiting.shift()!
      if (next.signal?.aborted) continue
      active += 1
      peak = Math.max(peak, active)
      let released = false
      const lease: CapacityLease = {
        requestId: String(Math.random()),
        release: () => {
          if (released) return
          released = true
          active -= 1
          drain()
        },
        runYielded: async (operation) => operation(),
      }
      next.resolve(lease)
    }
  }
  return {
    acquire: vi.fn((request: { signal?: AbortSignal }) => new Promise<CapacityLease>((resolve, reject) => {
      if (request.signal?.aborted) return reject(request.signal.reason)
      waiting.push({ signal: request.signal, resolve })
      drain()
    })),
    peak: () => peak,
    pending: () => waiting.length,
  }
}

async function botRequest(environment: Record<string, string>, path: string, init: RequestInit = {}) {
  return fetch(environment.AIO_BOT_API_URL + path, {
    ...init,
    headers: { authorization: `Bearer ${environment.AIO_BOT_CAPABILITY}`, 'content-type': 'application/json' },
  })
}

it('PB18 yields only for review/run and restores the single parent slot after both reviewers', async () => {
  const pool = new AdaptiveCapacityController({ getConfiguredLimit: () => 1, getAutomatic: () => false })
  const parent = await pool.acquire({ projectId: 'p' })
  let yields = 0
  let active = 0
  let peak = 0
  const finished: number[] = []
  const control = new BotControlService(undefined, {
    directory: '', createWorkspace: vi.fn(),
    projectTool: async (_, data, signal) => {
      if (data.action !== 'run') return {}
      return Promise.all([1, 2].map(async id => {
        const lease = await pool.acquire({ projectId: 'p', signal })
        try {
          peak = Math.max(peak, ++active)
          await Promise.resolve()
          finished.push(id)
          return id
        } finally {
          active--
          lease.release()
        }
      }))
    },
  })
  controls.push(control)
  try {
    const bot = await control.prepare('D:\\workspace', 'p', 'owner', undefined, undefined, {
      projectBot: true,
      withYieldedCapacity: (operation, signal) => {
        yields++
        return parent.runYielded(operation, signal)
      },
    })
    const call = (action: string) => botRequest(bot.env, '/v1/project-tool', {
      method: 'POST', body: JSON.stringify({ tool: 'review', action }), signal: AbortSignal.timeout(3000),
    })
    expect((await call('help')).status).toBe(200)
    expect(yields).toBe(0)
    expect((await call('run')).status).toBe(200)
    expect(finished).toEqual([1, 2])
    expect(peak).toBe(1)
    expect(yields).toBe(1)
    expect(pool.stats()).toMatchObject({ activeCount: 1, pendingCount: 0 })
  } finally {
    parent.release()
    pool.close()
  }
  expect(pool.stats()).toMatchObject({ activeCount: 0, pendingCount: 0 })
})

it('queues named Bot tasks at the shared capacity boundary and releases each lease after settlement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aio-named-capacity-'))
  directories.push(directory)
  const gate = capacity()
  const completions: Array<() => void> = []
  const runner: NamedBotTaskRunner = async (turn) => {
    await new Promise<void>((resolve) => completions.push(resolve))
    const resume = `${turn.agent}-${turn.prompt}`
    turn.onResume(resume)
    return { text: 'done', resume }
  }
  const service = new NamedBotTaskService(join(directory, 'tasks.json'), {
    omp: runner, claude: runner, codex: runner, pi: runner, 'grok-build': runner,
  }, undefined, {}, gate)
  namedServices.push(service)

  await Promise.all([
    service.start('owner', directory, 'project', { task: 'one', agent: 'omp', prompt: 'one', environment: {} }),
    service.start('owner', directory, 'project', { task: 'two', agent: 'codex', prompt: 'two', environment: {} }),
  ])
  await vi.waitFor(() => expect(completions).toHaveLength(1))
  expect(gate.pending()).toBe(1)
  completions.shift()!()
  await vi.waitFor(() => expect(completions).toHaveLength(1))
  completions.shift()!()
  await vi.waitFor(async () => expect((await service.list('owner')).every(({ status }) => status === 'idle')).toBe(true))
  expect(gate.peak()).toBe(1)
})

it('uses yielded capacity for Bot task waits to avoid a parent-child deadlock', async () => {
  let yieldedCalls = 0
  const yielded = async <T>(operation: () => Promise<T>): Promise<T> => {
    yieldedCalls += 1
    return operation()
  }
  const summary = {
    task: 'child', agent: 'codex' as const, cwd: 'D:\\workspace', projectId: 'project', status: 'idle' as const,
    generation: 1, createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T00:00:01.000Z',
  }
  const namedTasks = {
    list: vi.fn(async () => [summary]), get: vi.fn(async () => summary), wait: vi.fn(async () => summary),
    start: vi.fn(), continue: vi.fn(), close: vi.fn(),
  }
  const control = new BotControlService(undefined, { directory: '', createWorkspace: vi.fn(), namedTasks })
  controls.push(control)
  const bot = await control.prepare('D:\\workspace', 'project', 'owner', undefined, undefined, { withYieldedCapacity: yielded })
  const response = await botRequest(bot.env, '/v1/tasks/child?generation=1&waitMs=10000')
  expect(response.status).toBe(200)
  expect(yieldedCalls).toBe(1)
  expect(namedTasks.wait).toHaveBeenCalledOnce()
})

it('binds a named worker lease to its delegated child-task waits', async () => {
  const summary = {
    task: 'parent', agent: 'codex' as const, cwd: 'D:\\workspace', projectId: 'project', status: 'idle' as const,
    generation: 1, createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T00:00:01.000Z',
  }
  let startInput: import('../../research/tauri-spike/bots/named-bot-tasks').StartNamedBotTaskInput | undefined
  const namedTasks = {
    list: vi.fn(async () => [summary]), get: vi.fn(async () => summary), wait: vi.fn(async () => summary),
    start: vi.fn(async (_owner: string, _cwd: string, _project: string | undefined, input: import('../../research/tauri-spike/bots/named-bot-tasks').StartNamedBotTaskInput) => {
      startInput = input
      return summary
    }),
    continue: vi.fn(), close: vi.fn(),
  }
  const control = new BotControlService(undefined, { directory: '', createWorkspace: vi.fn(), namedTasks })
  controls.push(control)
  const bot = await control.prepare('D:\\workspace', 'project', 'owner')
  expect((await botRequest(bot.env, '/v1/tasks', {
    method: 'POST', body: JSON.stringify({ task: 'parent', agent: 'codex', prompt: 'delegate' }),
  })).status).toBe(202)
  expect(startInput).toBeDefined()
  let yielded = 0
  startInput!.onCapacityLease!({
    requestId: 'named-parent',
    release: () => undefined,
    runYielded: async (operation) => { yielded += 1; return operation() },
  })
  const delegated = startInput!.trustedEnvironment!
  expect((await botRequest(delegated, '/v1/tasks/parent?generation=1&waitMs=10000')).status).toBe(200)
  expect(yielded).toBe(1)
})

it('queues legacy batch workers before workspace creation and drains them through shared capacity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aio-legacy-capacity-'))
  directories.push(directory)
  const gate = capacity()
  const completions: Array<() => void> = []
  let running = 0
  let peak = 0
  const control = new BotControlService(undefined, {
    directory,
    acquireCapacity: gate.acquire,
    createWorkspace: vi.fn(async () => ({ cwd: 'D:\\worktree', projectId: 'worktree-project' })),
    runOmp: async () => {
      running += 1
      peak = Math.max(peak, running)
      await new Promise<void>((resolve) => completions.push(resolve))
      running -= 1
      return 'AIO status: completed\ndone'
    },
  })
  controls.push(control)
  const bot = await control.prepare('D:\\workspace', 'project')
  const response = await botRequest(bot.env, '/v1/queues/capacity', {
    method: 'POST',
    body: JSON.stringify({
      ompConcurrency: 2,
      tasks: [
        { id: 'one', workflow: 'single', prompt: 'one' },
        { id: 'two', workflow: 'single', prompt: 'two' },
      ],
    }),
  })
  expect(response.status).toBe(200)
  await vi.waitFor(() => expect(completions).toHaveLength(1))
  expect(gate.pending()).toBe(1)
  completions.shift()!()
  await vi.waitFor(() => expect(completions).toHaveLength(1))
  completions.shift()!()
  await vi.waitFor(async () => expect(await (await botRequest(bot.env, '/v1/queues/capacity')).json()).toMatchObject({ status: 'completed' }))
  expect(peak).toBe(1)
})
