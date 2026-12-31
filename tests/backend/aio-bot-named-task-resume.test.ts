import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BotControlService } from '../../research/tauri-spike/bots/bot-control'
import { HeadlessService } from '../../research/tauri-spike/headless/headless-service'
import type { CodingSession } from '../../src/types/coding'
import {
  NamedBotTaskService,
  type NamedBotTaskAgent,
  type NamedBotTaskRun,
  type NamedBotTaskRunner,
  type NamedBotWorkspaceResolver,
} from '../../research/tauri-spike/bots/named-bot-tasks'

const controls: BotControlService[] = []
const taskServices: NamedBotTaskService[] = []
const directories: string[] = []

afterEach(async () => {
  await Promise.all(controls.splice(0).map((control) => control.stop()))
  await Promise.all(taskServices.splice(0).map((tasks) => tasks.close()))
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

function namedTasks(statePath: string, runners: Record<NamedBotTaskAgent, NamedBotTaskRunner>, resolver?: NamedBotWorkspaceResolver): NamedBotTaskService {
  const service = new NamedBotTaskService(statePath, runners, resolver)
  taskServices.push(service)
  return service
}

function control(tasks: NamedBotTaskService): BotControlService {
  const service = new BotControlService({
    create: vi.fn(), submit: vi.fn(), kill: vi.fn(async () => true),
  }, {
    directory: '', createWorkspace: vi.fn(), namedTasks: tasks,
  })
  controls.push(service)
  return service
}

async function request(environment: Record<string, string>, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(environment.AIO_BOT_API_URL + path, {
    ...init,
    headers: {
      authorization: `Bearer ${environment.AIO_BOT_CAPABILITY}`,
      'content-type': 'application/json',
      ...init.headers,
    },
  })
}

interface NativeMemory { secret: string; turn: number }

interface MatrixSpec {
  secret: string
  path: NamedBotTaskAgent[]
  children: { task: string; agent: NamedBotTaskAgent; spec: MatrixSpec }[]
}

interface MatrixNativeMemory extends NativeMemory {
  agent: NamedBotTaskAgent
  path: NamedBotTaskAgent[]
}

const MATRIX_AGENTS = ['omp', 'claude', 'codex'] as const

function taskRunners(memory: Map<string, NativeMemory>): Record<NamedBotTaskAgent, NamedBotTaskRunner> {
  const run = async (turn: NamedBotTaskRun) => {
    const resume = turn.resume ?? `${turn.agent}-native-${randomUUID()}`
    turn.onResume(resume)
    if (!turn.resume) {
      const secret = turn.prompt.match(/secret ([0-9a-f-]+)/)?.[1]
      if (!secret) throw new Error('Fixture did not receive a secret')
      memory.set(resume, { secret, turn: 1 })
      return { resume, text: 'Remembered privately' }
    }
    const state = memory.get(resume)
    if (!state) throw new Error(`Native ${turn.agent} session is unavailable`)
    state.turn += 1
    return { resume, text: `Recalled ${state.secret} on turn ${state.turn}` }
  }
  return { omp: run, claude: run, codex: run, pi: run, 'grok-build': run }
}

async function waitForHttpTask(environment: Record<string, string>, taskName: string, generation: number) {
  const response = await request(environment, `/v1/tasks/${taskName}?generation=${generation}&waitMs=10000`)
  const task = await response.json()
  if (!response.ok || task.generation !== generation || task.status === 'running') {
    throw new Error(`Expected ${taskName} generation ${generation} to settle: ${response.status} ${JSON.stringify(task)}`)
  }
  return task
}

function matrixSpec(path: NamedBotTaskAgent[], depth: number): MatrixSpec {
  return {
    secret: randomUUID(), path,
    children: depth >= 3 ? [] : MATRIX_AGENTS.map((agent) => ({
      task: `layer-${depth + 1}-${agent}`,
      agent,
      spec: matrixSpec([...path, agent], depth + 1),
    })),
  }
}

function matrixRunners(memory: Map<string, MatrixNativeMemory>, scopedCalls: string[]): Record<NamedBotTaskAgent, NamedBotTaskRunner> {
  const run = async (turn: NamedBotTaskRun) => {
    const spec = JSON.parse(turn.prompt) as MatrixSpec
    const resume = turn.resume ?? `${turn.agent}-matrix-${randomUUID()}`
    turn.onResume(resume)
    const existing = memory.get(resume)
    if (existing) {
      if (existing.secret !== spec.secret || existing.agent !== turn.agent
        || existing.path.join('/') !== spec.path.join('/')) throw new Error('Matrix task resumed the wrong native conversation')
      existing.turn += 1
    } else {
      memory.set(resume, { secret: spec.secret, turn: 1, agent: turn.agent, path: spec.path })
    }
    const generation = memory.get(resume)!.turn
    for (const child of spec.children) {
      const path = generation === 1 ? '/v1/tasks' : `/v1/tasks/${child.task}/input`
      scopedCalls.push(`${turn.agent}>${child.agent}:${generation}`)
      const response = await request(turn.environment, path, {
        method: 'POST',
        body: JSON.stringify(generation === 1
          ? { task: child.task, agent: child.agent, prompt: JSON.stringify(child.spec) }
          : { prompt: JSON.stringify(child.spec) }),
      })
      if (response.status !== 202) throw new Error(`Nested HTTP dispatch failed: ${response.status} ${await response.text()}`)
      const settled = await waitForHttpTask(turn.environment, child.task, generation)
      if (settled.status !== 'idle') throw new Error(`Nested task ${child.task} ended in ${settled.status}`)
    }
    return { resume, text: `Verified private state at turn ${generation}` }
  }
  return { omp: run, claude: run, codex: run, pi: run, 'grok-build': run }
}

describe('named Bot task continuation', () => {
  it('waits on a named task generation without polling and supports a bounded wait', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-named-wait-'))
    directories.push(directory)
    let finish!: (value: { resume: string; text: string }) => void
    const result = new Promise<{ resume: string; text: string }>((resolve) => { finish = resolve })
    const run: NamedBotTaskRunner = async (turn) => {
      turn.onResume('native-wait-session')
      return result
    }
    const tasks = namedTasks(join(directory, 'tasks.json'), { omp: run, claude: run, codex: run, pi: run, 'grok-build': run })
    const admitted = await tasks.start('owner', directory, 'project', {
      task: 'event-wait', agent: 'claude', prompt: 'work', environment: {},
    })

    await expect(tasks.wait('owner', 'event-wait', admitted.generation, 5)).resolves.toMatchObject({ status: 'running' })
    const waiting = tasks.wait('owner', 'event-wait', admitted.generation, 0)
    finish({ resume: 'native-wait-session', text: 'complete' })
    await expect(waiting).resolves.toMatchObject({ status: 'idle', lastResult: 'complete' })
  })

  it('routes three real Headless Bot providers through every three-agent nested path across restart and compaction', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-nested-matrix-'))
    directories.push(directory)
    const statePath = join(directory, 'matrix-tasks.json')
    const nativeMemory = new Map<string, MatrixNativeMemory>()
    const scopedCalls: string[] = []
    const agents = MATRIX_AGENTS
    const workspaceResolver: NamedBotWorkspaceResolver = async (cwd) => ({
      version: 1, kind: 'directory', realPath: cwd, device: 'matrix-device', inode: 'matrix-inode', birthtimeMs: 1,
    })
    const roots = new Map<typeof agents[number], MatrixSpec[]>()
    for (const mainAgent of agents) roots.set(mainAgent, agents.map((agent) => matrixSpec([mainAgent, agent], 1)))
    const conversationIndex = new Map<string, string>()
    const mainResumes = new Map<typeof agents[number], string>()
    const mainConversations = new Map<typeof agents[number], string>()
    const mainTurns = new Map<typeof agents[number], number>()
    const providerRoutes: typeof agents[number][] = []
    const retiredBotEnvironments: Record<string, string>[] = []

    const makeHeadless = (botControl: BotControlService) => {
      let headless!: HeadlessService
      const executeMainTurn = async (
        provider: typeof agents[number], prompt: string, environment: Record<string, string>,
      ): Promise<string> => {
        providerRoutes.push(provider)
        retiredBotEnvironments.push(environment)
        const marker = '\n\nUser task:\n'
        const task = JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length)) as { roots: MatrixSpec[] }
        const generation = (mainTurns.get(provider) ?? 0) + 1
        mainTurns.set(provider, generation)
        const taskNames = generation === 1
          ? task.roots.map((spec) => `root-${spec.path.at(-1)}`)
          : (await (await request(environment, '/v1/tasks')).json()).tasks.map(({ task }: { task: string }) => task)
        for (const taskName of taskNames) {
          const agent = taskName.slice('root-'.length) as typeof agents[number]
          const spec = task.roots.find((candidate) => candidate.path.at(-1) === agent)!
          const response = await request(environment, generation === 1 ? '/v1/tasks' : `/v1/tasks/${taskName}/input`, {
            method: 'POST',
            body: JSON.stringify(generation === 1
              ? { task: taskName, agent, prompt: JSON.stringify(spec) }
              : { prompt: JSON.stringify(spec) }),
          })
          if (response.status !== 202) throw new Error(`Main Bot dispatch failed: ${response.status} ${await response.text()}`)
          const settled = await waitForHttpTask(environment, taskName, generation)
          if (settled.status !== 'idle') throw new Error(`Main Bot child ${taskName} ended in ${settled.status}`)
        }
        return `Main ${provider} turn ${generation} completed`
      }
      headless = new HeadlessService({
        authorize: async (_projectId, path) => path,
        requireReady: async () => process.execPath,
        prepareBot: async (cwd, projectId, conversationId) => {
          const prepared = await botControl.prepare(cwd, projectId, conversationId)
          return { id: prepared.id, environment: prepared.env, systemPrompt: 'Fixture Bot system prompt' }
        },
        closeBot: (id) => botControl.close(id),
        resolveBotConversation: async (provider, resume) => conversationIndex.get(`${provider}\0${resume}`),
        bindBotConversation: async (provider, resume, _projectId, _cwd, conversationId) => {
          conversationIndex.set(`${provider}\0${resume}`, conversationId)
        },
        startCoding: async (provider, cwd, prompt, _images, _model, resume, onAdmitted, environment) => {
          if (provider !== 'claude' && provider !== 'codex') throw new Error(`Unexpected main coding provider: ${provider}`)
          const id = resume ?? `main-${provider}-native`
          const running: CodingSession = {
            id, provider, cwd, status: 'running', revision: 1, role: 'bot', messages: [{ role: 'user', text: prompt }],
          }
          onAdmitted(running)
          const safeEnvironment = Object.fromEntries(Object.entries(environment ?? {}).filter((entry): entry is [string, string] =>
            typeof entry[1] === 'string'))
          void executeMainTurn(provider, prompt, safeEnvironment).then((text) => {
            headless.onCodingSession({
              ...running, status: 'idle', revision: 2,
              messages: [...running.messages, { role: 'assistant', text }],
            })
          }, (error) => {
            headless.onCodingSession({ ...running, status: 'failed', revision: 2, error: String(error) })
          })
          return running
        },
        cancelCoding: () => false,
        startOmp: async (cwd, prompt, _images, _model, resume, environment, onReady) => {
          const sessionFile = resume ?? join(directory, 'main-omp-native.jsonl')
          const runtime = { runtimeId: randomUUID(), harness: 'omp' as const, cwd, sessionFile, isStreaming: true }
          onReady?.(runtime)
          const safeEnvironment = Object.fromEntries(Object.entries(environment ?? {}).filter((entry): entry is [string, string] =>
            typeof entry[1] === 'string'))
          const done = executeMainTurn('omp', prompt, safeEnvironment).then((text) => ({
            outcome: { kind: 'success' as const, runtime: { ...runtime, isStreaming: false }, subagentTraces: [] }, text,
          }))
          return { runtime, done }
        },
        cancelOmp: async () => false,
        publish: () => undefined,
      })
      return headless
    }

    const runHeadlessTurn = async (headless: HeadlessService, provider: typeof agents[number]) => {
      const started = await headless.start({
        pluginId: provider, projectId: `project-${provider}`, cwd: directory, role: 'bot',
        prompt: JSON.stringify({ roots: roots.get(provider) }),
        ...(mainResumes.get(provider) ? { resume: mainResumes.get(provider) } : {}),
      })
      await vi.waitFor(() => expect(headless.get(started.id)).toMatchObject({ status: 'idle' }), { timeout: 20_000 })
      const completed = headless.get(started.id)
      mainResumes.set(provider, completed.resume!)
      const previousConversation = mainConversations.get(provider)
      if (previousConversation) expect(completed.botConversationId).toBe(previousConversation)
      else mainConversations.set(provider, completed.botConversationId!)
      const environment = retiredBotEnvironments.at(-1)!
      await vi.waitFor(async () => expect((await request(environment, '/v1/tasks')).status).toBe(401))
    }

    const firstTasks = namedTasks(statePath, matrixRunners(nativeMemory, scopedCalls), workspaceResolver)
    const firstControl = control(firstTasks)
    const firstHeadless = makeHeadless(firstControl)
    for (const mainAgent of agents) await runHeadlessTurn(firstHeadless, mainAgent)
    for (const mainAgent of ['codex', 'omp', 'claude'] as const) await runHeadlessTurn(firstHeadless, mainAgent)
    for (const mainAgent of agents) await firstTasks.waitForProject(`project-${mainAgent}`)

    const stateAfterTwoTurns = await readFile(statePath, 'utf8')
    for (const group of roots.values()) for (const spec of group) {
      const stack = [spec]
      while (stack.length) {
        const current = stack.pop()!
        expect(stateAfterTwoTurns).not.toContain(current.secret)
        stack.push(...current.children.map(({ spec: child }) => child))
      }
    }
    await firstControl.stop()
    controls.splice(controls.indexOf(firstControl), 1)

    const restartedTasks = namedTasks(statePath, matrixRunners(nativeMemory, scopedCalls), workspaceResolver)
    const restartedControl = control(restartedTasks)
    const restartedHeadless = makeHeadless(restartedControl)
    for (const mainAgent of ['claude', 'omp', 'codex'] as const) await runHeadlessTurn(restartedHeadless, mainAgent)
    for (const mainAgent of agents) await restartedTasks.waitForProject(`project-${mainAgent}`)

    expect(providerRoutes).toEqual(['omp', 'claude', 'codex', 'codex', 'omp', 'claude', 'claude', 'omp', 'codex'])
    expect(mainTurns).toEqual(new Map([['omp', 3], ['claude', 3], ['codex', 3]]))
    expect(nativeMemory).toHaveProperty('size', 117)
    expect([...nativeMemory.values()].every(({ turn }) => turn === 3)).toBe(true)
    expect([...nativeMemory.values()].some(({ path }) => path.join('>') === 'omp>claude>omp')).toBe(true)
    expect(scopedCalls).toHaveLength(324)
    for (const parent of agents) for (const child of agents) {
      expect(scopedCalls.some((call) => call.startsWith(`${parent}>${child}:`))).toBe(true)
    }
    const persisted = JSON.parse(await readFile(statePath, 'utf8'))
    expect(persisted.tasks).toHaveLength(117)
    expect(persisted.tasks.every((task: { status: string; generation: number }) =>
      task.status === 'idle' && task.generation === 3)).toBe(true)
  }, 60_000)

  it('resumes all four agents after the Bot control session and AIO service are recreated', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-named-resume-'))
    directories.push(directory)
    const statePath = join(directory, 'named-tasks.json')
    const nativeMemory = new Map<string, NativeMemory>()
    const conversationId = 'conversation-stable'
    const agents = ['omp', 'claude', 'codex', 'grok-build'] as const
    const secrets = new Map(agents.map((agent) => [agent, randomUUID()]))

    const firstControl = control(namedTasks(statePath, taskRunners(nativeMemory)))
    const firstBot = await firstControl.prepare(directory, 'project-one', conversationId)
    for (const agent of agents) {
      const secret = secrets.get(agent)!
      const response = await request(firstBot.env, '/v1/tasks', {
        method: 'POST',
        body: JSON.stringify({ task: `${agent}-task`, agent, prompt: `Remember secret ${secret}` }),
      })
      const result = await response.json()
      expect({ agent, status: response.status, result }).toMatchObject({ agent, status: 202 })
      expect(result).toMatchObject({ task: `${agent}-task`, agent, status: 'running', generation: 1 })
      expect(JSON.stringify(result)).not.toContain(secret)
      await vi.waitFor(async () => {
        const task = await (await request(firstBot.env, `/v1/tasks/${agent}-task`)).json()
        expect(task).toMatchObject({
          status: 'idle', lastResult: 'Remembered privately',
        })
      })
    }

    const persistedFirstTurns = await readFile(statePath, 'utf8')
    for (const secret of secrets.values()) expect(persistedFirstTurns).not.toContain(secret)

    const secondRound = ['codex', 'omp', 'grok-build', 'claude'] as const
    for (const agent of secondRound) {
      expect((await request(firstBot.env, `/v1/tasks/${agent}-task/input`, {
        method: 'POST', body: JSON.stringify({ prompt: `Second interleaved turn for ${agent}` }),
      })).status).toBe(202)
      await vi.waitFor(async () => {
        const task = await (await request(firstBot.env, `/v1/tasks/${agent}-task`)).json()
        expect(task).toMatchObject({
          status: 'idle', generation: 2, lastResult: `Recalled ${secrets.get(agent)} on turn 2`,
        })
      })
    }

    await firstControl.stop()
    controls.splice(controls.indexOf(firstControl), 1)

    const restartedControl = control(namedTasks(statePath, taskRunners(nativeMemory)))
    const resumedBot = await restartedControl.prepare(directory, 'project-one', conversationId)
    const listed = await (await request(resumedBot.env, '/v1/tasks')).json()
    expect(listed.tasks).toHaveLength(4)

    const thirdRound = ['claude', 'grok-build', 'omp', 'codex'] as const
    for (const agent of thirdRound) {
      const response = await request(resumedBot.env, `/v1/tasks/${agent}-task/input`, {
        method: 'POST', body: JSON.stringify({ prompt: 'Recall the private secret' }),
      })
      expect(response.status).toBe(202)
      expect(await response.json()).toMatchObject({ task: `${agent}-task`, agent, status: 'running', generation: 3 })
      await vi.waitFor(async () => {
        const task = await (await request(resumedBot.env, `/v1/tasks/${agent}-task`)).json()
        expect(task).toMatchObject({
          status: 'idle', generation: 3, lastResult: `Recalled ${secrets.get(agent)} on turn 3`,
        })
      })
    }
    expect([...nativeMemory.values()].map(({ turn }) => turn)).toEqual([3, 3, 3, 3])

    const otherBot = await restartedControl.prepare(directory, 'project-one', 'another-conversation')
    expect(await (await request(otherBot.env, '/v1/tasks')).json()).toEqual({ tasks: [] })
    const crossConversation = await request(otherBot.env, '/v1/tasks/omp-task/input', {
      method: 'POST', body: JSON.stringify({ prompt: 'Recall the private secret' }),
    })
    expect(crossConversation.ok).toBe(false)
    expect(await crossConversation.json()).toMatchObject({ error: 'Named Bot task was not found' })
  })

  it('isolates four same-provider sessions and never recreates an expired or replaced native conversation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-native-isolation-'))
    directories.push(directory)
    const statePath = join(directory, 'named-tasks.json')
    const nativeMemory = new Map<string, { label: string; secret: string; turn: number }>()
    const nativeByLabel = new Map<string, string>()
    let createCount = 0
    const run: NamedBotTaskRunner = async (turn) => {
      const input = JSON.parse(turn.prompt) as { label: string; secret: string; replace?: boolean; probe?: string }
      if (!turn.resume) {
        const nativeId = `codex-native-${++createCount}-${randomUUID()}`
        turn.onResume(nativeId)
        nativeMemory.set(nativeId, { label: input.label, secret: input.secret, turn: 1 })
        nativeByLabel.set(input.label, nativeId)
        return { resume: nativeId, text: input.probe ? 'Fresh session has no prior memory' : 'Remembered privately' }
      }
      const state = nativeMemory.get(turn.resume)
      if (!state) throw new Error('Native session expired')
      if (state.label !== input.label || state.secret !== input.secret) throw new Error('Native session crossed task boundaries')
      state.turn += 1
      if (input.replace) return { resume: `replacement-${randomUUID()}`, text: 'Provider replaced the native session' }
      return { resume: turn.resume, text: `Verified ${input.label} turn ${state.turn}` }
    }
    const runners = { omp: run, claude: run, codex: run, pi: run, 'grok-build': run }
    const records = [
      { owner: 'main-a', task: 'shared', label: 'a-shared', secret: randomUUID() },
      { owner: 'main-b', task: 'shared', label: 'b-shared', secret: randomUUID() },
      { owner: 'main-c', task: 'alpha', label: 'c-alpha', secret: randomUUID() },
      { owner: 'main-c', task: 'beta', label: 'c-beta', secret: randomUUID() },
    ]
    const environments = new Map<string, Record<string, string>>()

    const firstTasks = namedTasks(statePath, runners)
    const firstControl = control(firstTasks)
    for (const owner of ['main-a', 'main-b', 'main-c']) {
      environments.set(owner, (await firstControl.prepare(directory, 'same-project', owner)).env)
    }
    for (const record of records) {
      const response = await request(environments.get(record.owner)!, '/v1/tasks', {
        method: 'POST', body: JSON.stringify({
          task: record.task, agent: 'codex', prompt: JSON.stringify({ label: record.label, secret: record.secret }),
        }),
      })
      expect(response.status).toBe(202)
      expect(await waitForHttpTask(environments.get(record.owner)!, record.task, 1)).toMatchObject({ status: 'idle' })
    }
    expect(createCount).toBe(4)
    expect(new Set(nativeByLabel.values())).toHaveProperty('size', 4)

    for (const record of [records[3], records[0], records[2], records[1]]) {
      expect((await request(environments.get(record.owner)!, `/v1/tasks/${record.task}/input`, {
        method: 'POST', body: JSON.stringify({ prompt: JSON.stringify({ label: record.label, secret: record.secret }) }),
      })).status).toBe(202)
      expect(await waitForHttpTask(environments.get(record.owner)!, record.task, 2)).toMatchObject({
        status: 'idle', lastResult: `Verified ${record.label} turn 2`,
      })
    }
    await firstTasks.waitForProject('same-project')
    await firstControl.stop()
    controls.splice(controls.indexOf(firstControl), 1)

    const restartedTasks = namedTasks(statePath, runners)
    const restartedControl = control(restartedTasks)
    environments.clear()
    for (const owner of ['main-a', 'main-b', 'main-c']) {
      environments.set(owner, (await restartedControl.prepare(directory, 'same-project', owner)).env)
    }
    for (const record of [records[1], records[2], records[0], records[3]]) {
      expect((await request(environments.get(record.owner)!, `/v1/tasks/${record.task}/input`, {
        method: 'POST', body: JSON.stringify({ prompt: JSON.stringify({ label: record.label, secret: record.secret }) }),
      })).status).toBe(202)
      expect(await waitForHttpTask(environments.get(record.owner)!, record.task, 3)).toMatchObject({
        status: 'idle', lastResult: `Verified ${record.label} turn 3`,
      })
    }
    expect(createCount).toBe(4)
    expect([...nativeMemory.values()].map(({ turn }) => turn)).toEqual([3, 3, 3, 3])

    const expired = records[0]
    nativeMemory.delete(nativeByLabel.get(expired.label)!)
    expect((await request(environments.get(expired.owner)!, `/v1/tasks/${expired.task}/input`, {
      method: 'POST', body: JSON.stringify({ prompt: JSON.stringify({ label: expired.label, secret: expired.secret }) }),
    })).status).toBe(202)
    expect(await waitForHttpTask(environments.get(expired.owner)!, expired.task, 4)).toMatchObject({
      status: 'failed', error: 'Native session expired',
    })
    expect(createCount).toBe(4)

    const replaced = records[2]
    expect((await request(environments.get(replaced.owner)!, `/v1/tasks/${replaced.task}/input`, {
      method: 'POST', body: JSON.stringify({
        prompt: JSON.stringify({ label: replaced.label, secret: replaced.secret, replace: true }),
      }),
    })).status).toBe(202)
    expect(await waitForHttpTask(environments.get(replaced.owner)!, replaced.task, 4)).toMatchObject({
      status: 'failed', error: 'The Agent returned a different continuation point for this named Bot task',
    })
    expect(createCount).toBe(4)

    const freshSecret = randomUUID()
    const fresh = await request(environments.get('main-a')!, '/v1/tasks', {
      method: 'POST', body: JSON.stringify({
        task: 'fresh', agent: 'codex',
        prompt: JSON.stringify({ label: 'fresh', secret: freshSecret, probe: expired.secret }),
      }),
    })
    expect(fresh.status).toBe(202)
    const freshTask = await waitForHttpTask(environments.get('main-a')!, 'fresh', 1)
    expect(freshTask).toMatchObject({ status: 'idle', lastResult: 'Fresh session has no prior memory' })
    expect(JSON.stringify(freshTask)).not.toContain(expired.secret)
    expect(createCount).toBe(5)
  })

  it('deduplicates continuation receipts across a restart and rejects stale generations', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-replay-'))
    directories.push(directory)
    const statePath = join(directory, 'tasks.json')
    const run = vi.fn(async (turn: NamedBotTaskRun) => ({ resume: 'session', text: turn.prompt }))
    const runners = { omp: run, claude: run, codex: run, pi: run, 'grok-build': run }
    const tasks = namedTasks(statePath, runners)
    const first = control(tasks)
    const bot = await first.prepare(directory, 'project', 'owner')
    const post = (env: Record<string, string>, requestId: string, prompt = 'check') =>
      request(env, '/v1/tasks/demo/input', { method: 'POST', body: JSON.stringify({ prompt, requestId }) })
    await tasks.start('owner', directory, 'project', { task: 'demo', agent: 'codex', prompt: 'init', environment: {} })
    await tasks.wait('owner', 'demo', 1, 2000)
    expect((await post(bot.env, 'bad id')).status).toBe(400)
    expect((await post(bot.env, 'turn-2')).status).toBe(202)
    await tasks.wait('owner', 'demo', 2, 2000)
    await first.stop()
    const restored = namedTasks(statePath, runners)
    const { env } = await control(restored).prepare(directory, 'project', 'owner')
    expect(await (await post(env, 'turn-2')).json()).toMatchObject({
      generation: 2, status: 'idle', lastResult: 'check', replayed: true,
    })
    expect((await post(env, 'turn-2', 'check ')).status).toBe(409)
    expect((await post(env, 'turn-3')).status).toBe(202)
    await restored.wait('owner', 'demo', 3, 2000)
    expect((await post(env, 'turn-2')).status).toBe(409)
    expect(run).toHaveBeenCalledTimes(3)
    await restored.start('other', directory, 'project', { task: 'demo', agent: 'codex', prompt: 'init', environment: {} })
    await restored.wait('other', 'demo', 1, 2000)
    expect(await restored.continue('other', 'demo', 'different', { requestId: 'turn-2' })).toMatchObject({ generation: 2 })
  })

  it('rejects concurrent turns and keeps a continuation point after a provider failure', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-named-conflict-'))
    directories.push(directory)
    const statePath = join(directory, 'named-tasks.json')
    let release: (() => void) | undefined
    const entered = new Promise<void>((resolve) => { release = resolve })
    let continueTurn = false
    const run: NamedBotTaskRunner = async (turn) => {
      const resume = turn.resume ?? 'native-resume'
      turn.onResume(resume)
      if (!turn.resume) return { resume, text: 'ready' }
      if (turn.prompt === 'fail') throw new Error('Provider resume failed')
      if (turn.prompt === 'replace-resume') return { resume: 'different-resume', text: 'wrong session' }
      continueTurn = true
      await entered
      return { resume, text: 'continued' }
    }
    const tasks = namedTasks(statePath, { omp: run, claude: run, codex: run, pi: run, 'grok-build': run })
    await tasks.start('owner', directory, 'project', {
      task: 'shared', agent: 'codex', prompt: 'first', environment: {},
    })
    await vi.waitFor(async () => expect(await tasks.get('owner', 'shared')).toMatchObject({ status: 'idle' }))

    await tasks.continue('owner', 'shared', 'wait', { requestId: 'wait-id' })
    const releaseDuplicate = vi.fn()
    await expect(tasks.continue('owner', 'shared', 'wait', { requestId: 'wait-id', onSettled: releaseDuplicate }))
      .resolves.toMatchObject({ generation: 2, status: 'running', replayed: true })
    expect(releaseDuplicate).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(continueTurn).toBe(true))
    await expect(tasks.continue('owner', 'shared', 'overlap', {})).rejects.toThrow('already running')
    release?.()
    await vi.waitFor(async () => expect(await tasks.get('owner', 'shared')).toMatchObject({
      status: 'idle', lastResult: 'continued',
    }))

    await tasks.continue('owner', 'shared', 'fail', {})
    await vi.waitFor(async () => expect(await tasks.get('owner', 'shared')).toMatchObject({
      status: 'failed', error: 'Provider resume failed',
    }))
    await tasks.continue('owner', 'shared', 'retry', {})
    await vi.waitFor(async () => expect(await tasks.get('owner', 'shared')).toMatchObject({
      status: 'idle', lastResult: 'continued',
    }))
    await tasks.continue('owner', 'shared', 'replace-resume', {})
    await vi.waitFor(async () => expect(await tasks.get('owner', 'shared')).toMatchObject({
      status: 'failed', error: 'The Agent returned a different continuation point for this named Bot task',
    }))
  })

  it('keeps an interrupted dispatch visible and unconfirmed across restart without resending it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-dispatch-restart-'))
    directories.push(directory)
    const statePath = join(directory, 'state.json')
    const { dev, ino, birthtimeMs } = await lstat(directory, { bigint: true })
    const identity = {
      version: 1 as const, kind: 'directory' as const, realPath: directory,
      device: String(dev), inode: String(ino), birthtimeMs: Number(birthtimeMs),
    }
    const resolveWorkspace: NamedBotWorkspaceResolver = async () => identity
    const firstRun = vi.fn(async (turn: NamedBotTaskRun) => {
      if (turn.prompt === 'initial') {
        turn.onResume('native-previous')
        return { resume: 'native-previous', text: 'ready' }
      }
      turn.onResume('native-dispatch-crash')
      return new Promise<{ resume: string; text: string }>((_resolve, reject) => {
        turn.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })
    const first = namedTasks(statePath, {
      omp: firstRun, claude: firstRun, codex: firstRun, pi: firstRun, 'grok-build': firstRun,
    }, resolveWorkspace)
    const catalog = {
      listAgents: async () => [{ id: 'codex' as const, label: 'Codex', ready: true, defaultModel: 'gpt-project' }],
      listModels: async () => [{ id: 'gpt-project', label: 'Project fixture' }],
    }
    const firstControl = new BotControlService(undefined, {
      directory: '', createWorkspace: vi.fn(), namedTasks: first, catalog,
    })
    controls.push(firstControl)
    const firstBot = await firstControl.prepare(directory, 'project', 'owner')
    expect((await request(firstBot.env, '/v1/tasks', {
      method: 'POST', body: JSON.stringify({ task: 'previous', agent: 'codex', prompt: 'initial' }),
    })).status).toBe(202)
    await first.wait('owner', 'previous', 1, 5000)
    const planBody = {
      requestId: 'dispatch-restart',
      tasks: [{ task: 'recovering', agent: 'codex', prompt: 'work', replaces: 'previous' }],
    }
    const started = await request(firstBot.env, '/v1/task-plans', {
      method: 'POST', body: JSON.stringify(planBody),
    })
    expect(started.status).toBe(202)
    expect(await started.json()).toMatchObject({
      id: 'dispatch-restart', status: 'started',
      tasks: [{ task: 'recovering', status: 'running', dispatchId: 'dispatch-restart', replaces: 'previous' }],
    })
    await vi.waitFor(async () => {
      expect(await readFile(statePath, 'utf8')).toContain('"resume": "native-dispatch-crash"')
    })
    const snapshot = await readFile(statePath, 'utf8')
    await firstControl.stop()
    controls.splice(controls.indexOf(firstControl), 1)
    await first.close()
    await writeFile(statePath, snapshot)

    const secondRun = vi.fn(async (turn: NamedBotTaskRun) => ({ resume: turn.resume ?? 'native', text: 'resent' }))
    const reconcile = vi.fn(async () => ({}))
    const restored = new NamedBotTaskService(statePath, {
      omp: secondRun, claude: secondRun, codex: secondRun, pi: secondRun, 'grok-build': secondRun,
    }, resolveWorkspace, { reconcile })
    taskServices.push(restored)
    const prior = await restored.findDispatch('owner', 'dispatch-restart')
    expect(prior?.hash).toMatch(/^[a-f0-9]{64}$/)
    expect(prior?.tasks).toMatchObject([{
      task: 'recovering', status: 'failed', generation: 1, dispatchId: 'dispatch-restart',
      replaces: 'previous', unconfirmed: true, error: 'AIO stopped while this task was running',
    }])
    expect(await restored.list('owner')).toEqual(expect.arrayContaining([expect.objectContaining({
      task: 'recovering', status: 'failed', unconfirmed: true, dispatchId: 'dispatch-restart',
    })]))
    expect(await restored.listResults('owner')).toEqual(expect.arrayContaining([expect.objectContaining({
      task: 'recovering', generation: 1, unconfirmed: true,
      dispatchId: 'dispatch-restart', replaces: 'previous',
    })]))

    const restartedControl = new BotControlService(undefined, {
      directory: '', createWorkspace: vi.fn(), namedTasks: restored, catalog,
    })
    controls.push(restartedControl)
    const restoredBot = await restartedControl.prepare(directory, 'project', 'owner')
    const replay = await request(restoredBot.env, '/v1/task-plans', {
      method: 'POST', body: JSON.stringify(planBody),
    })
    expect(replay.status).toBe(202)
    expect(await replay.json()).toMatchObject({
      id: 'dispatch-restart', status: 'started', replayed: true,
      tasks: [{
        task: 'recovering', status: 'failed', dispatchId: 'dispatch-restart', replaces: 'previous', unconfirmed: true,
      }],
    })
    expect(secondRun).not.toHaveBeenCalled()
    await restored.recoverInterrupted()
    expect(reconcile).toHaveBeenCalledOnce()
    expect(secondRun).not.toHaveBeenCalled()
    expect(await restored.get('owner', 'recovering')).toMatchObject({
      status: 'failed', unconfirmed: true, dispatchId: 'dispatch-restart', replaces: 'previous',
    })
  })

  it('does not reserve a continuation ID when its admission cannot be saved', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-receipt-'))
    directories.push(directory)
    const statePath = join(directory, 'state.json')
    const run = vi.fn(async () => ({ resume: 'native', text: 'done' }))
    const tasks = namedTasks(statePath, { omp: run, claude: run, codex: run, pi: run, 'grok-build': run })
    await tasks.start('owner', directory, 'project', { task: 'demo', agent: 'codex', prompt: 'first', environment: {} })
    await tasks.waitForProject('project')
    const persist = vi.spyOn(tasks as unknown as { persist(): Promise<void> }, 'persist')
    persist.mockRejectedValueOnce(new Error('disk full'))
    const retry = () => tasks.continue('owner', 'demo', 'check', { requestId: 'retry' })
    await expect(retry()).rejects.toThrow('disk full')
    expect(run).toHaveBeenCalledTimes(1)
    await expect(retry()).resolves.toMatchObject({ generation: 2, status: 'running' })
    await tasks.waitForProject('project')
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('rolls back failed admission and retries persistence after a temporary write failure', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-named-write-'))
    directories.push(directory)
    const blockedDirectory = join(directory, 'blocked')
    await writeFile(blockedDirectory, 'temporary obstruction')
    const run = vi.fn(async (turn: NamedBotTaskRun) => ({ resume: turn.resume ?? 'native', text: 'done' }))
    const tasks = namedTasks(join(blockedDirectory, 'state.json'), {
      omp: run, claude: run, codex: run, pi: run, 'grok-build': run,
    })
    const rejectedSettled = vi.fn()

    await expect(tasks.start('owner', directory, 'project', {
      task: 'retryable', agent: 'codex', prompt: 'first', environment: {}, onSettled: rejectedSettled,
    })).rejects.toThrow()
    expect(rejectedSettled).toHaveBeenCalledOnce()
    expect(await tasks.list('owner')).toEqual([])
    expect(run).not.toHaveBeenCalled()

    await unlink(blockedDirectory)
    const completedSettled = vi.fn()
    expect(await tasks.start('owner', directory, 'project', {
      task: 'retryable', agent: 'codex', prompt: 'second',
      environment: { AIO_BOT_API_URL: 'http://sensitive', AIO_BOT_CAPABILITY: 'secret', ALLOWED_SETTING: 'yes' },
      trustedEnvironment: { AIO_BOT_API_URL: 'http://scoped', AIO_BOT_CAPABILITY: 'scoped-token' },
      onSettled: completedSettled,
    })).toMatchObject({ status: 'running', generation: 1 })
    await vi.waitFor(async () => expect(await tasks.get('owner', 'retryable')).toMatchObject({ status: 'idle' }))
    await tasks.waitForProject('project')
    expect(JSON.parse(await readFile(join(blockedDirectory, 'state.json'), 'utf8'))).toMatchObject({
      tasks: [{ task: 'retryable', status: 'idle' }],
    })
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ environment: {
      ALLOWED_SETTING: 'yes', AIO_BOT_API_URL: 'http://scoped', AIO_BOT_CAPABILITY: 'scoped-token',
    } }))
    expect(completedSettled).toHaveBeenCalledOnce()
  })

  it('keeps an admitted name reserved through shutdown and never reports an aborted turn as successful', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-named-admission-close-'))
    directories.push(directory)
    const statePath = join(directory, 'state.json')
    let releasePersist!: () => void
    const persistGate = new Promise<void>((resolve) => { releasePersist = resolve })
    const run: NamedBotTaskRunner = (turn) => new Promise((_resolve, reject) => {
      turn.signal.addEventListener('abort', () => reject(new Error('Shutdown before native checkpoint')), { once: true })
    })
    const tasks = namedTasks(statePath, { omp: run, claude: run, codex: run, pi: run, 'grok-build': run })
    const internals = tasks as unknown as { persist(): Promise<void> }
    const originalPersist = internals.persist.bind(tasks)
    let firstPersist = true
    internals.persist = async () => {
      if (firstPersist) {
        firstPersist = false
        await persistGate
      }
      await originalPersist()
    }

    const admitted = tasks.start('owner', directory, 'project', {
      task: 'reserved', agent: 'claude', prompt: 'wait', environment: {},
    })
    await vi.waitFor(async () => expect(await tasks.list('owner')).toMatchObject([{ task: 'reserved', status: 'running' }]))
    await expect(tasks.start('owner', directory, 'project', {
      task: 'reserved', agent: 'omp', prompt: 'duplicate', environment: {},
    })).rejects.toThrow('already exists')

    const closing = tasks.close()
    releasePersist()
    await expect(admitted).resolves.toMatchObject({ task: 'reserved', status: 'running' })
    await closing
    expect(await tasks.get('owner', 'reserved')).toMatchObject({
      status: 'failed', error: 'Shutdown before native checkpoint',
    })
    expect(await tasks.get('owner', 'reserved')).not.toHaveProperty('lastResult')
    await expect(tasks.continue('owner', 'reserved', 'retry')).rejects.toThrow('no saved continuation point')

    const persisted = JSON.parse(await readFile(statePath, 'utf8'))
    expect(persisted.tasks).toHaveLength(1)
    expect(persisted.tasks[0]).toMatchObject({ task: 'reserved', status: 'failed', generation: 1 })
    expect(persisted.tasks[0]).not.toHaveProperty('resume')
  })

  it('fails a parent and its same-named descendants when AIO closes mid-chain, then resumes each checkpoint', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-nested-close-'))
    directories.push(directory)
    const statePath = join(directory, 'state.json')
    let deepestStarted = false
    let allowCompletion = false
    const nestedRun: NamedBotTaskRunner = async (turn) => {
      const spec = JSON.parse(turn.prompt) as { depth: number }
      const resume = turn.resume ?? `native-depth-${spec.depth}`
      turn.onResume(resume)
      if (spec.depth === 2) {
        deepestStarted = true
        if (allowCompletion) return { resume, text: 'depth 2 resumed' }
        await new Promise<void>((_resolve, reject) => {
          turn.signal.addEventListener('abort', () => reject(new Error('Deepest task aborted')), { once: true })
        })
      } else {
        const response = await request(turn.environment, turn.resume ? '/v1/tasks/nested/input' : '/v1/tasks', {
          method: 'POST',
          body: JSON.stringify(turn.resume
            ? { prompt: JSON.stringify({ depth: spec.depth + 1 }) }
            : { task: 'nested', agent: spec.depth === 0 ? 'omp' : 'codex', prompt: JSON.stringify({ depth: spec.depth + 1 }) }),
        })
        if (response.status !== 202) throw new Error(`Nested admission failed with ${response.status}`)
        const child = await waitForHttpTask(turn.environment, 'nested', turn.resume ? 2 : 1)
        if (child.status !== 'idle') throw new Error(`Nested child failed: ${child.error}`)
      }
      return { resume, text: `depth ${spec.depth} completed` }
    }
    const firstTasks = namedTasks(statePath, {
      omp: nestedRun, claude: nestedRun, codex: nestedRun, pi: nestedRun, 'grok-build': nestedRun,
    })
    const firstControl = control(firstTasks)
    const bot = await firstControl.prepare(directory, 'project', 'nested-shutdown-owner')
    expect((await request(bot.env, '/v1/tasks', {
      method: 'POST',
      body: JSON.stringify({ task: 'root', agent: 'claude', prompt: JSON.stringify({ depth: 0 }) }),
    })).status).toBe(202)
    await vi.waitFor(() => expect(deepestStarted).toBe(true))

    await firstControl.stop()
    controls.splice(controls.indexOf(firstControl), 1)
    const interrupted = JSON.parse(await readFile(statePath, 'utf8'))
    expect(interrupted.tasks).toHaveLength(3)
    expect(interrupted.tasks.every((task: { status: string; lastResult?: string }) =>
      task.status === 'failed' && task.lastResult === undefined)).toBe(true)

    allowCompletion = true
    const restartedTasks = namedTasks(statePath, {
      omp: nestedRun, claude: nestedRun, codex: nestedRun, pi: nestedRun, 'grok-build': nestedRun,
    })
    const restartedControl = control(restartedTasks)
    const resumedBot = await restartedControl.prepare(directory, 'project', 'nested-shutdown-owner')
    const duplicate = await request(resumedBot.env, '/v1/tasks', {
      method: 'POST',
      body: JSON.stringify({ task: 'root', agent: 'claude', prompt: JSON.stringify({ depth: 0 }) }),
    })
    expect(duplicate.ok).toBe(false)
    expect(await duplicate.json()).toMatchObject({ error: 'A named Bot task with this name already exists' })
    expect((await request(resumedBot.env, '/v1/tasks/root/input', {
      method: 'POST', body: JSON.stringify({ prompt: JSON.stringify({ depth: 0 }) }),
    })).status).toBe(202)
    expect(await waitForHttpTask(resumedBot.env, 'root', 2)).toMatchObject({ status: 'idle', generation: 2 })
    await restartedTasks.waitForProject('project')
    const resumed = JSON.parse(await readFile(statePath, 'utf8'))
    expect(resumed.tasks).toHaveLength(3)
    expect(resumed.tasks.every((task: { status: string; generation: number }) =>
      task.status === 'idle' && task.generation === 2)).toBe(true)
  })

  it('excludes disputed usage even when the second owner only saved a checkpoint', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'aio-usage-claims-'))
    directories.push(cwd)
    const file = join(cwd, 'tasks.json')
    const run: NamedBotTaskRunner = async ({ onResume, prompt }) => {
      onResume('shared')
      if (prompt === 'fail') throw new Error('failed after checkpoint')
      return { resume: 'shared', text: 'done' }
    }
    const runners = { omp: run, claude: run, codex: run, pi: run, 'grok-build': run }
    const service = namedTasks(file, runners)
    const start = async (project: string, agent: 'codex' | 'pi', prompt: string) => {
      await service.start('project:' + project, cwd, project, { task: agent, agent, prompt, environment: {} })
      await service.waitForProject(project)
    }
    await start('alpha', 'codex', 'first')
    expect(await service.usageSessions('project:alpha')).toHaveLength(1)
    await start('beta', 'codex', 'fail')
    await start('alpha', 'pi', 'independent')
    const check = async (tasks: NamedBotTaskService) => {
      expect(await tasks.usageSessions('project:alpha')).toEqual([
        { task: 'pi', agent: 'pi', session: 'shared', generation: 1 },
      ])
      expect(await tasks.usageSessions('project:beta')).toEqual([])
    }
    await check(service)
    await service.close()
    await check(namedTasks(file, runners))
  })

  it('includes redacted OMP claims in usage revalidation even when session paths differ', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'aio-usage-omp-'))
    directories.push(cwd)
    const file = join(cwd, 'tasks.json')
    const id = randomUUID()
    const session = join(cwd, 'local_' + id + '.jsonl')
    const alias = join(cwd, 'copy_' + id + '.jsonl')
    const run: NamedBotTaskRunner = async ({ prompt, onResume }) => {
      onResume(prompt === 'private-copy' ? alias : session)
      if (prompt === 'private-copy') throw new Error('failed after checkpoint')
      return { resume: session, text: 'done' }
    }
    const runners = { omp: run, claude: run, codex: run, pi: run, 'grok-build': run }
    const service = namedTasks(file, runners)
    const start = async (project: string, task: string) => {
      await service.start('project:' + project, cwd, project, { task, agent: 'omp', prompt: task, environment: {} })
      await service.waitForProject(project)
    }
    await start('alpha', 'local')
    const local = { task: 'local', agent: 'omp', session, generation: 1, cwd }
    expect(await service.usageSessions('project:alpha')).toEqual([local])
    expect(await service.usageSessions('project:beta')).toEqual([])
    await start('beta', 'private-copy')
    const claim = { task: '', generation: 0, agent: 'omp', session: alias, cwd, foreign: true }
    expect(await service.usageSessions('project:alpha')).toEqual(expect.arrayContaining([local, claim]))
    await start('beta', 'private-same')
    const check = async (tasks: NamedBotTaskService) => {
      const scope = await tasks.usageSessions('project:alpha')
      expect(scope).toHaveLength(3)
      expect(scope).toEqual(expect.arrayContaining([local, claim, { ...claim, session }]))
    }
    await check(service)
    await service.close()
    await check(namedTasks(file, runners))
  })

  it('aborts active work and persists its terminal state before close resolves', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-named-close-'))
    directories.push(directory)
    const statePath = join(directory, 'state.json')
    const run: NamedBotTaskRunner = (turn) => new Promise((_resolve, reject) => {
      turn.onResume('native-close')
      turn.signal.addEventListener('abort', () => reject(new Error('Turn aborted during shutdown')), { once: true })
    })
    const tasks = new NamedBotTaskService(statePath, { omp: run, claude: run, codex: run, pi: run, 'grok-build': run })
    expect(await tasks.start('owner', directory, 'project', {
      task: 'closing', agent: 'omp', prompt: 'wait', environment: {},
    })).toMatchObject({ status: 'running' })

    await tasks.close()

    const restored = new NamedBotTaskService(statePath, taskRunners(new Map()))
    expect(await restored.get('owner', 'closing')).toMatchObject({
      status: 'failed', error: 'Turn aborted during shutdown',
    })
  })
})
