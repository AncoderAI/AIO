import { ProjectBotControl } from '../../research/tauri-spike/project-bot/control'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createBotClient, runBotCli } from '../../research/tauri-spike/bots/bot-cli'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { projectBotConversationId } from '../../research/tauri-spike/contracts/bot-conversation'
import { BotControlService } from '../../research/tauri-spike/bots/bot-control'
import {
  NamedBotTaskService,
  type NamedBotTaskRun,
  type NamedBotTaskRunner,
  type NamedBotWorkspaceResolver,
} from '../../research/tauri-spike/bots/named-bot-tasks'

const controls: BotControlService[] = []
const taskServices: NamedBotTaskService[] = []
const roots: string[] = []

afterEach(async () => {
  await Promise.all(controls.splice(0).map((control) => control.stop()))
  await Promise.all(taskServices.splice(0).map((tasks) => tasks.close()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function request(environment: Record<string, string>, path: string, init: RequestInit = {}) {
  return fetch(environment.AIO_BOT_API_URL + path, {
    ...init,
    headers: {
      authorization: `Bearer ${environment.AIO_BOT_CAPABILITY}`,
      'content-type': 'application/json',
      ...init.headers,
    },
  })
}

async function fixture(withDependency = false, linked = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aio-project-agent-control-')))
  roots.push(root)
  const workspaces = await Promise.all(['alpha', 'beta'].map(async (projectId) => {
    const cwd = join(root, projectId)
    await mkdir(cwd)
    const { dev, ino, birthtimeMs } = await lstat(cwd, { bigint: true })
    return {
      projectId,
      cwd,
      identity: {
        version: 1 as const,
        kind: 'directory' as const,
        realPath: cwd,
        device: String(dev),
        inode: String(ino),
        birthtimeMs: Number(birthtimeMs),
      },
    }
  }))
  const identities = new Map(workspaces.map(({ projectId, cwd, identity }) => [`${projectId}\0${cwd}`, identity]))
  const resolveWorkspace: NamedBotWorkspaceResolver = async (cwd, projectId) => {
    const identity = identities.get(`${projectId}\0${cwd}`)
    if (!identity) throw new Error('Fixture rejected a workspace outside its project')
    return identity
  }
  const native = new Map<string, { projectId?: string; secret: string; turns: string[] }>()
  const runs: NamedBotTaskRun[] = []
  const nested: number[] = []
  let projectCapability = ''
  const runner: NamedBotTaskRunner = async (turn) => {
    runs.push(turn)
    if (linked) {
      const choice = { task: 'nested', agent: 'codex', prompt: 'nested' }
      for (const path of ['/v1/tasks', '/v1/task-plans', '/v1/tasks/nested/input']) {
        nested.push((await request(turn.environment, path, {
          method: 'POST', body: JSON.stringify(path.endsWith('plans') ? { tasks: [choice] } : choice),
        })).status)
      }
      await request(turn.environment, '/v1/agents/codex/models')
    }
    expect(turn.environment.AIO_BOT_CAPABILITY).toBeTruthy()
    expect(turn.environment.AIO_BOT_CAPABILITY).not.toBe(projectCapability)
    const deniedProjectRoute = await request(turn.environment, '/v1/project-agents')
    if (deniedProjectRoute.status !== 403) {
      throw new Error(`Delegated task reached a project route: ${deniedProjectRoute.status} ${await deniedProjectRoute.text()}`)
    }
    const resume = turn.resume ?? `codex-native-${randomUUID()}`
    if (!turn.resume) {
      const secret = turn.prompt.match(/secret ([\da-f-]+)/)?.[1]
      if (!secret) throw new Error('Fixture did not receive its private marker')
      native.set(resume, { projectId: turn.projectId, secret, turns: [turn.prompt] })
      turn.onResume(resume)
      return { resume, text: 'First turn completed' }
    }
    const session = native.get(resume)
    if (!session || session.projectId !== turn.projectId) throw new Error('Native session crossed a project boundary')
    session.turns.push(turn.prompt)
    return { resume, text: `Recalled ${session.secret}` }
  }
  const checkProjectModel = vi.fn(async (_agent: string, _model: string, _cwd: string, _projectId?: string) => {})
  const tasks = new NamedBotTaskService(join(root, 'named-tasks.json'), {
    omp: runner,
    claude: runner,
    codex: runner,
    pi: runner,
    'grok-build': runner,
  }, resolveWorkspace, { checkProjectModel })
  taskServices.push(tasks)
  const listModels = vi.fn(async (_agent: string, _cwd: string, _projectId?: string) => [
    { id: 'gpt-project', label: 'Project fixture' },
  ])
  const manageProjectBot = vi.fn(async () => ({ id: 'coding:frontend' }))
  const policy = { model: 'gpt-project', reasoningEffort: 'high' }
  const executorDefaults = vi.fn(async (_owner: string, _cwd: string, _agent: string, _model: string | undefined,
    _signal: AbortSignal, _target?: string) => ({ ...policy }))
  const control = new BotControlService(undefined, {
    projectRepository: linked ? async () => workspaces[1] : undefined,
    executorDefaults,
    projectTool: async ({ projectId }, data) => ({ projectId, tool: data.tool }),
    projectReceipts: withDependency ? async () => [{
      id: 'build-1', task: 'build', agent: 'codex', source: 'agent', status: 'completed', generation: 1,
      updatedAt: new Date().toISOString(), canContinue: false, accepted: true,
    }] : undefined,
      projectControl: new ProjectBotControl(join(root, 'pb-control.json')),
    manageProjectBot,
    directory: '',
    createWorkspace: vi.fn(),
    namedTasks: tasks,
    catalog: {
      listAgents: async () => [{ id: 'codex' as const, label: 'Codex', ready: true, defaultModel: 'gpt-project' }],
      listModels,
    },
  })
  controls.push(control)
  const alpha = await control.prepare(workspaces[0].cwd, 'alpha', projectBotConversationId('alpha'),
    undefined, undefined, { projectBot: true })
  projectCapability = alpha.env.AIO_BOT_CAPABILITY
  const beta = await control.prepare(workspaces[1].cwd, 'beta', projectBotConversationId('beta'),
    undefined, undefined, { projectBot: true })
  const ordinary = await control.prepare(workspaces[0].cwd, 'alpha', 'ordinary-alpha')
  return {
    alpha, beta, ordinary, listModels, native, runs, workspaces, manageProjectBot, tasks, control, nested,
    statePath: join(root, 'named-tasks.json'), root, policy, executorDefaults, checkProjectModel,
  }
}

describe('Project Bot Agent control', () => {
  it('PB10 fails before the native runner if the selected model disappears after admission', async () => {
    const { alpha, tasks, runs, checkProjectModel, workspaces } = await fixture()
    checkProjectModel.mockRejectedValueOnce(new Error('model_unavailable'))
    const response = await request(alpha.env, '/v1/project-task-plans', {
      method: 'POST', body: JSON.stringify({ tasks: [
        { task: 'delisted', agent: 'codex', model: 'gpt-project', prompt: 'secret ' + randomUUID() },
      ] }),
    })
    expect(response.status).toBe(202)
    await tasks.waitForProject('alpha')
    expect(runs).toHaveLength(0)
    expect(checkProjectModel).toHaveBeenCalledWith('codex', 'gpt-project', workspaces[0].cwd, 'alpha', 'high')
  })

  it('PB10 checks the owner preference against the linked catalog before starting', async () => {
    const { alpha, runs, executorDefaults, workspaces } = await fixture(false, true)
    executorDefaults.mockImplementation(async (owner, cwd, _agent, _model, _signal, target) => {
      if (owner === 'alpha' && cwd === workspaces[1].cwd && target === 'beta') throw new TypeError('model_unavailable')
      return { model: 'gpt-project', reasoningEffort: 'high' }
    })
    const response = await request(alpha.env, '/v1/project-task-plans', {
      method: 'POST', body: JSON.stringify({ repository: { version: 1 },
        tasks: [{ task: 'linked', agent: 'codex', prompt: 'secret ' + randomUUID() }] }),
    })
    expect(await response.text()).toContain('model_unavailable')
    expect(response.ok).toBe(false)
    expect(runs).toHaveLength(0)
  })

  it('PB08 recovers a completed single dispatch after a lost reply without a second start', async () => {
    const { ordinary, runs, tasks } = await fixture()
    const input = { task: 'inspect', agent: 'codex' as const, prompt: 'secret ' + randomUUID(), requestId: 'pb08-lost' }
    const first = await request(ordinary.env, '/v1/tasks', { method: 'POST', body: JSON.stringify(input) })
    expect(first.status).toBe(202)
    await tasks.waitForProject('alpha')
    const client = createBotClient(ordinary.env)
    await expect(client.startTask(input)).resolves.toMatchObject({
      task: 'inspect', generation: 1, status: 'idle', replayed: true,
    })
    await expect(client.startTask({ ...input, prompt: 'different' })).rejects.toThrow(/different task plan/i)
    expect(runs).toHaveLength(1)
  })

  it('PB15/21 binds delegated reads to the linked workspace and blocks uncounted writes across turns', async () => {
    const { alpha, tasks, runs, listModels, workspaces, nested, control } = await fixture(false, true)
    const repository = { version: 1 }
    const choice = { task: 'linked', agent: 'codex', model: 'gpt-project', prompt: 'secret ' + randomUUID() }
    const post = (path: string, data: unknown) => request(alpha.env, path, { method: 'POST', body: JSON.stringify(data) })
    expect((await post('/v1/project-task-plans', { repository, tasks: [choice] })).status).toBe(202)
    await tasks.waitForProject('beta')
    expect((await post('/v1/project-tasks/linked/input', { repository, prompt: 'remember' })).status).toBe(202)
    await tasks.waitForProject('beta')
    expect(nested).toEqual(Array(6).fill(403))
    expect(runs.map(run => run.projectId)).toEqual(['beta', 'beta'])
    expect(listModels.mock.calls).toEqual(Array(3).fill(['codex', workspaces[1].cwd, 'beta']))
    const restore = (ownerId: string) => control.restoreNamedTaskEnvironment({
      ownerId, task: 'linked', cwd: workspaces[1].cwd, projectId: 'beta',
    })
    const restored = restore('project:fixture')
    const ordinary = restore('ordinary')
    try {
      const input = { method: 'POST', body: JSON.stringify({ tasks: [] }) }
      expect((await request(restored.environment, '/v1/task-plans', input)).status).toBe(403)
      expect((await request(ordinary.environment, '/v1/task-plans', input)).status).toBe(400)
    } finally {
      restored.release()
      ordinary.release()
    }
  })

  it('PB23 executes an authorized coordinator plan once and rejects ordinary and cross-project authority', async () => {
    const { alpha, beta, ordinary, tasks, runs, native } = await fixture()
    const plan = { requestId: 'goal.pb23:' + 'a'.repeat(118), tasks: ['api', 'ui'].map(task => ({
      task, agent: 'codex', prompt: 'Check ' + task + ' secret ' + randomUUID(),
    })) }
    const dispatch = (env: Record<string, string>, body: unknown) => request(env, '/v1/project-task-plans', {
      method: 'POST', body: JSON.stringify(body),
    })
    expect((await dispatch(ordinary.env, plan)).status).toBe(403)
    expect((await dispatch(beta.env, { ...plan, projectId: 'alpha' })).ok).toBe(false)
    expect(runs).toHaveLength(0)
    const result = await dispatch(alpha.env, plan)
    expect(result.status).toBe(202)
    expect(await result.json()).toMatchObject({ status: 'started', tasks: [{ task: 'api' }, { task: 'ui' }] })
    await tasks.waitForProject('alpha')
    const replay = await runBotCli(['project-task-plan', '--stdin', '--request-id', plan.requestId, '--json'],
      alpha.env, Readable.from([JSON.stringify({ tasks: plan.tasks })]))
    expect(JSON.parse(replay)).toMatchObject({ id: plan.requestId, replayed: true })
    expect(runs).toHaveLength(2)
    expect(native.size).toBe(2)
    expect([...native.values()].every(session => session.projectId === 'alpha')).toBe(true)
  })

  it('routes project tools and executor preferences only through the authorized project capability', async () => {
    const { alpha, ordinary, tasks, runs } = await fixture()
    const help = (env: Record<string, string>) => runBotCli(['project-tool', '--stdin', '--json'], env,
      Readable.from([JSON.stringify({ tool: 'policy', action: 'help' })]))
    await expect(help(ordinary.env)).rejects.toThrow()
    expect(JSON.parse(await help(alpha.env))).toEqual({ projectId: 'alpha', tool: 'policy' })
    const plan = { tasks: [{ task: 'review', agent: 'codex', prompt: 'secret ' + randomUUID() }] }
    await runBotCli(['project-task-plan', '--stdin', '--json'], alpha.env, Readable.from([JSON.stringify(plan)]))
    await tasks.waitForProject('alpha')
    expect(runs[0]).toMatchObject({ codexReasoningEffort: 'high', model: 'gpt-project' })
    expect(runs[0].projectReceipt).toMatchObject({ task: 'review', generation: 1 })
  })

  it('binds Bot management to the coordinator and rejects overrides or unavailable choices before creation', async () => {
    const { alpha, ordinary, manageProjectBot, workspaces, runs } = await fixture()
    const create = { action: 'create', name: '前端', agent: 'codex', model: 'gpt-project', prompt: '核对登录与导出', reason: '需要长期跟进' }
    const manage = (data: unknown, env = alpha.env) => runBotCli(['project-bot-manage', '--stdin', '--json'],
      env, Readable.from([JSON.stringify(data)]))
    await expect(manage(create, ordinary.env)).rejects.toThrow()
    await expect(manage({ ...create, workspace: '../outside' })).rejects.toThrow()
    for (const override of [{ cwd: workspaces[1].cwd }, { agent: 'pi' }, { model: 'unavailable' }, { name: '' }]) {
      await expect(manage({ ...create, ...override })).rejects.toThrow()
    }
    await expect(manage({ action: 'stop', id: 'coding:frontend', reason: 'stale' })).rejects.toThrow()
    expect(manageProjectBot).not.toHaveBeenCalled()
    await expect(manage(create)).resolves.toContain('coding:frontend')
    expect(manageProjectBot).toHaveBeenCalledWith({
      cwd: workspaces[0].cwd, projectId: 'alpha', ownerId: expect.stringMatching(/^project:/),
    }, create, expect.any(AbortSignal))
    await expect(manage({ ...create, workspace: 'worktree' })).resolves.toContain('coding:frontend')
    expect(manageProjectBot).toHaveBeenLastCalledWith(expect.anything(),
      { ...create, workspace: 'worktree' }, expect.any(AbortSignal))
    expect(runs).toHaveLength(0)
  })

  it('accepts only explicit UUID selections on Bot creation and never retries a failed creation', async () => {
    const { alpha, manageProjectBot } = await fixture()
    const create = { action: 'create', name: 'review', agent: 'codex', model: 'gpt-project', prompt: 'check', reason: 'review' }
    const manage = (input: unknown) => runBotCli(['project-bot-manage', '--stdin', '--json'],
      alpha.env, Readable.from([JSON.stringify(input)]))
    const id = randomUUID()
    await expect(manage({ action: 'list', attachments: [] })).rejects.toThrow()
    for (const attachments of [null, id, [false], [''], ['/file'], [id, id]]) {
      const input = { ...create, attachments }
      await expect(manage(input)).rejects.toThrow(/attachments/)
      const response = await request(alpha.env, '/v1/project-bot-manage', { method: 'POST', body: JSON.stringify(input) })
      expect(response.status).toBe(400)
    }
    expect(manageProjectBot).not.toHaveBeenCalled()
    for (const attachments of [[id, randomUUID()], []]) {
      const input = { ...create, attachments, workspace: 'worktree' }
      await manage(input)
      expect(manageProjectBot).toHaveBeenLastCalledWith(expect.anything(), input, expect.any(AbortSignal))
    }
    manageProjectBot.mockRejectedValueOnce(new Error('unconfirmed'))
    await expect(manage({ ...create, attachments: [] })).rejects.toThrow()
    expect(manageProjectBot).toHaveBeenCalledTimes(3)
  })

  it('deduplicates concurrent and repeated project task plans and rejects request ID reuse', async () => {
    const { alpha, runs, tasks } = await fixture()
    const requestId = 'project-plan-pb04'
    const tasksInPlan = [
      { task: 'inspect', agent: 'codex', prompt: `secret ${randomUUID()}` },
      { task: 'verify', agent: 'codex', prompt: `secret ${randomUUID()}` },
    ]
    const send = (body: unknown) => request(alpha.env, '/v1/project-task-plans', {
      method: 'POST', body: JSON.stringify(body),
    })
    const [first, second] = await Promise.all([
      send({ tasks: tasksInPlan, requestId }),
      send({ tasks: tasksInPlan, requestId }),
    ])
    expect([first.status, second.status]).toEqual([202, 202])
    const bodies = await Promise.all([first.json(), second.json()]) as Record<string, unknown>[]
    for (const body of bodies) {
      expect(body).toMatchObject({
        id: requestId, status: 'started',
        tasks: [
          { task: 'inspect', dispatchId: requestId },
          { task: 'verify', dispatchId: requestId },
        ],
      })
    }
    expect(bodies.filter(({ replayed }) => replayed === true)).toHaveLength(1)
    await tasks.waitForProject('alpha')
    expect(runs).toHaveLength(2)

    const repeated = await send({ tasks: tasksInPlan, requestId })
    expect(repeated.status).toBe(202)
    expect(await repeated.json()).toMatchObject({
      id: requestId, status: 'started', replayed: true,
      tasks: [
        { task: 'inspect', dispatchId: requestId, status: 'idle' },
        { task: 'verify', dispatchId: requestId, status: 'idle' },
      ],
    })
    expect(runs).toHaveLength(2)

    const changed = await send({ tasks: [{ task: 'inspect', agent: 'codex', prompt: 'different work' }], requestId })
    expect(changed.status).toBe(409)
    expect(await changed.json()).toMatchObject({ error: expect.stringMatching(/request ID/i) })
    expect(runs).toHaveLength(2)
  })

  it('retries only unstarted rows after a partial project plan failure', async () => {
    const { alpha, runs, tasks, policy } = await fixture(true)
    const requestId = 'project-partial-pb04'
    const plan = { requestId, dependsOn: [{ id: 'build-1', generation: 1 }], tasks: [
      { task: 'inspect', agent: 'codex', prompt: `secret ${randomUUID()}` },
      { task: 'verify', agent: 'codex', prompt: `secret ${randomUUID()}` },
    ] }
    const start = tasks.start.bind(tasks)
    let attempts = 0
    const spy = vi.spyOn(tasks, 'start').mockImplementation(async (...args) => {
      attempts += 1
      if (attempts === 2) throw new Error('Persistence failed mid-plan')
      return start(...args)
    })
    const send = () => request(alpha.env, '/v1/project-task-plans', {
      method: 'POST', body: JSON.stringify(plan),
    })
    const failed = await send()
    expect(failed.status).toBe(202)
    expect(await failed.json()).toMatchObject({
      id: requestId, status: 'failed', tasks: [{ task: 'inspect', dispatchId: requestId }],
      error: 'Persistence failed mid-plan',
    })
    expect(await tasks.projectTasks(async () => true)).toHaveLength(1)
    const changed = await request(alpha.env, '/v1/project-task-plans', {
      method: 'POST', body: JSON.stringify({ requestId, tasks: plan.tasks }),
    })
    expect(changed.status).toBe(409)
    expect(spy).toHaveBeenCalledTimes(2)
    policy.model = 'changed-model'
    expect((await send()).status).toBe(409)
    policy.model = 'gpt-project'
    policy.reasoningEffort = 'low'
    expect((await send()).status).toBe(409)
    expect(spy).toHaveBeenCalledTimes(2)
    policy.reasoningEffort = 'high'
    const retried = await send()
    expect(retried.status).toBe(202)
    expect(await retried.json()).toMatchObject({
      id: requestId, status: 'started', replayed: true,
      tasks: [
        { task: 'inspect', dispatchId: requestId },
        { task: 'verify', dispatchId: requestId },
      ],
    })
    await tasks.waitForProject('alpha')
    expect(runs.map(({ prompt }) => prompt)).toEqual(plan.tasks.map(({ prompt }) => prompt))
    expect(spy).toHaveBeenCalledTimes(3)
  })

  it('does not start or record a project task plan when persistence fails', async () => {
    const { alpha, runs, tasks } = await fixture()
    const requestId = 'project-persist-pb04'
    const plan = { requestId, tasks: [{ task: 'inspect', agent: 'codex', prompt: `secret ${randomUUID()}` }] }
    const persist = vi.spyOn(tasks as unknown as { persist(): Promise<void> }, 'persist')
    persist.mockRejectedValueOnce(new Error('disk full'))
    const send = () => request(alpha.env, '/v1/project-task-plans', {
      method: 'POST', body: JSON.stringify(plan),
    })
    const failed = await send()
    expect(failed.status).toBe(202)
    expect(await failed.json()).toMatchObject({
      id: requestId, status: 'failed', tasks: [], error: 'disk full',
    })
    expect(runs).toHaveLength(0)
    expect(await tasks.projectTasks(async () => true)).toEqual([])
    const retried = await send()
    expect(retried.status).toBe(202)
    expect(await retried.json()).toMatchObject({
      id: requestId, status: 'started', tasks: [{ task: 'inspect', dispatchId: requestId }],
    })
    await tasks.waitForProject('alpha')
    expect(runs).toHaveLength(1)
  })

  it('manages only the current project task generation through the CLI without starting another turn', async () => {
    const { alpha, beta, ordinary, runs } = await fixture()
    const cli = (command: string, data: unknown, env = alpha.env) =>
      runBotCli([command, '--stdin', '--json'], env, Readable.from([JSON.stringify(data)]))
    const close = { action: 'close', task: 'audit', generation: 1, reason: '核对完毕' }
    await cli('project-task-plan', { tasks: [{
      task: 'audit', agent: 'codex', model: 'gpt-project', prompt: `Audit login and export secret ${randomUUID()}`,
    }] })
    await runBotCli(['project-task-wait', 'audit', '--json'], alpha.env)
    for (const other of [beta, ordinary]) await expect(cli('project-task-manage', close, other.env)).rejects.toThrow()
    for (const override of [{ generation: 2 }, { generation: '1' }, { ownerId: 'other' }, { position: 1 }]) {
      await expect(cli('project-task-manage', { ...close, ...override })).rejects.toThrow()
    }
    await cli('project-task-manage', { ...close, action: 'reorder', position: 1 })
    await cli('project-task-manage', close)
    await cli('project-task-manage', close)
    expect(JSON.parse(await runBotCli(['project-task-list', '--json'], alpha.env))).toMatchObject({
      tasks: [{ task: 'audit', closed: true, generation: 1, model: 'gpt-project' }],
    })
    await cli('project-task-manage', { ...close, action: 'restore' })
    expect(runs).toHaveLength(1)
  })

  it('starts a project-scoped task and continues its original native session', async () => {
    const { alpha, listModels, native, runs, workspaces } = await fixture()
    expect(await (await request(alpha.env, '/v1/project-agents')).json()).toEqual({
      agents: [{ id: 'codex', label: 'Codex', ready: true, defaultModel: 'gpt-project' }],
    })
    expect(await (await request(alpha.env, '/v1/project-agents/codex/models')).json()).toEqual({
      models: [{ id: 'gpt-project', label: 'Project fixture' }],
    })
    expect(listModels).toHaveBeenCalledExactlyOnceWith('codex', workspaces[0].cwd, 'alpha')

    const secret = randomUUID()
    const started = await request(alpha.env, '/v1/project-task-plans', {
      method: 'POST',
      body: JSON.stringify({ tasks: [{ task: 'inspect', agent: 'codex', prompt: `Remember secret ${secret}` }] }),
    })
    expect(started.status).toBe(202)
    expect(await started.json()).toMatchObject({
      status: 'started',
      tasks: [{ task: 'inspect', projectId: 'alpha', generation: 1, model: 'gpt-project' }],
    })
    const first = await request(alpha.env, '/v1/project-tasks/inspect?generation=1&waitMs=10000')
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({ task: 'inspect', status: 'idle', generation: 1, lastResult: 'First turn completed' })

    const continued = await request(alpha.env, '/v1/project-tasks/inspect/input', {
      method: 'POST',
      body: JSON.stringify({ prompt: 'Recall the private marker', requestId: 'pb02-follow-up' }),
    })
    expect(continued.status).toBe(202)
    expect(await continued.json()).toMatchObject({ task: 'inspect', generation: 2, projectId: 'alpha' })
    const second = await request(alpha.env, '/v1/project-tasks/inspect?generation=2&waitMs=10000')
    expect(second.status).toBe(200)
    expect(await second.json()).toMatchObject({ status: 'idle', generation: 2, lastResult: `Recalled ${secret}` })

    expect(runs).toHaveLength(2)
    expect(runs[0]).toMatchObject({ projectId: 'alpha', cwd: workspaces[0].cwd, resume: undefined })
    expect(runs[1]).toMatchObject({ projectId: 'alpha', resume: expect.stringMatching(/^codex-native-/) })
    expect(runs[1].resume).toBe(runs[0].resume ?? [...native.keys()][0])
    expect(native.get(runs[1].resume!)).toMatchObject({ projectId: 'alpha', secret, turns: [
      `Remember secret ${secret}`, 'Recall the private marker',
    ] })
  })

  it('keeps project routes separate from ordinary task routes and other projects', async () => {
    const { alpha, beta, ordinary, runs, workspaces } = await fixture()
    expect((await request(alpha.env, '/v1/tasks')).status).toBe(403)
    expect((await request(alpha.env, '/v1/queues/forged')).status).toBe(403)
    expect((await request(ordinary.env, '/v1/project-agents')).status).toBe(403)
    expect((await request(ordinary.env, '/v1/project-task-plans', {
      method: 'POST', body: JSON.stringify({ tasks: [] }),
    })).status).toBe(403)
    expect((await request(alpha.env, '/v1/project-agents/codex/models?cwd=forged')).status).toBe(400)
    expect((await request(alpha.env, '/v1/project-task-plans', {
      method: 'POST',
      body: JSON.stringify({ tasks: [{
        task: 'forged', agent: 'codex', prompt: 'Must not start',
        cwd: workspaces[1].cwd, projectId: 'beta', resume: 'foreign-native-session',
      }] }),
    })).status).toBe(400)
    expect(runs).toHaveLength(0)

    const started = await request(alpha.env, '/v1/project-task-plans', {
      method: 'POST',
      body: JSON.stringify({ tasks: [{ task: 'private', agent: 'codex', prompt: `Remember secret ${randomUUID()}` }] }),
    })
    expect(started.status).toBe(202)
    expect((await request(beta.env, '/v1/project-tasks/private')).status).toBe(404)
    expect(await (await request(beta.env, '/v1/project-tasks')).json()).toEqual({ tasks: [] })
    expect(await (await request(ordinary.env, '/v1/tasks')).json()).toEqual({ tasks: [] })
    await request(alpha.env, '/v1/project-tasks/private?generation=1&waitMs=10000')
    expect(runs).toHaveLength(1)
  })
})

it('PB16 keeps ordinary and project dispatch aligned through explicit, default, resume and replacement turns', async () => {
  const { ordinary, alpha, runs, tasks } = await fixture()
  for (const [env, prefix] of [[ordinary.env, ''], [alpha.env, 'project-']] as const) {
    const plan = (task: string, model?: string, replaces?: string) => runBotCli(
      [prefix + 'task-plan', '--stdin', '--json'], env,
      Readable.from([JSON.stringify({ tasks: [{ task, agent: 'codex', model, replaces, prompt: 'secret ' + randomUUID() }] })]))
    await plan('review')
    await tasks.waitForProject('alpha')
    await runBotCli([prefix + 'task-continue', 'review', 'continue', '--json'], env)
    await tasks.waitForProject('alpha')
    await plan('replace', 'gpt-project', 'review')
    await tasks.waitForProject('alpha')
    await expect(plan('unavailable', 'missing')).rejects.toThrow()
  }
  expect(runs).toHaveLength(6)
  const choices = runs.map(row => [row.agent, row.model, Boolean(row.resume)])
  expect(choices.slice(0, 3)).toEqual(choices.slice(3))
  expect(runs[1].resume).toBeTruthy()
  expect(runs[4].resume).toBeTruthy()
  expect(runs[1].resume).not.toEqual(runs[4].resume)
})
