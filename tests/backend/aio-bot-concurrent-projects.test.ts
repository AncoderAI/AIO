import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

import { BotControlService } from '../../research/tauri-spike/bot-control'
import { HeadlessService } from '../../research/tauri-spike/headless-service'
import {
  NamedBotTaskService,
  type NamedBotTaskAgent,
  type NamedBotTaskRun,
  type NamedBotTaskRunner,
  type NamedBotWorkspaceResolver,
} from '../../research/tauri-spike/named-bot-tasks'
import type { CodingSession } from '../../src/types/coding'

const AGENTS = ['omp', 'claude', 'codex'] as const
type Agent = typeof AGENTS[number]
type WorkSpec = { key: string; secret: string; agent: Agent }

const controls: BotControlService[] = []
const taskServices: NamedBotTaskService[] = []
const directories: string[] = []

afterEach(async () => {
  await Promise.all(controls.splice(0).map((control) => control.stop()))
  await Promise.all(taskServices.splice(0).map((tasks) => tasks.close()))
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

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

async function waitTask(environment: Record<string, string>, task: string, generation: number) {
  for (let attempt = 0; attempt < 4_000; attempt += 1) {
    const response = await request(environment, `/v1/tasks/${task}`)
    const value = await response.json()
    if (response.ok && value.generation === generation && value.status !== 'running') return value
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw new Error(`Timed out waiting for ${task} generation ${generation}`)
}

it('isolates concurrent projects, Bots, and agent sessions across restart, failure, and slow completion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aio-bot-concurrent-projects-'))
  directories.push(root)
  const projects = await Promise.all([0, 1, 2].map(async (index) => {
    const cwd = join(root, `project-${index}`)
    await mkdir(cwd)
    return { id: `project-${index}`, cwd }
  }))
  const statePath = join(root, 'named-tasks.json')
  const specs = new Map<string, WorkSpec>()
  const nativeByKey = new Map<string, string>()
  const nativeState = new Map<string, { key: string; secret: string; turn: number }>()
  const started = new Map<number, Set<string>>()
  const gates = new Map<string, ReturnType<typeof deferred>>()
  const failKey = 'project-1|claude|codex'
  const slowKey = 'project-2|codex|omp'

  for (const project of projects) for (const main of AGENTS) for (const agent of AGENTS) {
    const key = `${project.id}|${main}|${agent}`
    specs.set(key, { key, secret: randomUUID(), agent })
  }

  const gate = (generation: number, key: string) => {
    const id = `${generation}\0${key}`
    let value = gates.get(id)
    if (!value) { value = deferred(); gates.set(id, value) }
    return value
  }
  const runner: NamedBotTaskRunner = async (turn: NamedBotTaskRun) => {
    const spec = JSON.parse(turn.prompt) as WorkSpec
    const resume = turn.resume ?? `${turn.agent}-native-${randomUUID()}`
    turn.onResume(resume)
    const current = nativeState.get(resume)
    if (current) {
      if (current.key !== spec.key || current.secret !== spec.secret) throw new Error('Concurrent task crossed a native session boundary')
      current.turn += 1
    } else {
      if (nativeByKey.has(spec.key)) throw new Error('A resumed task attempted to create a second native session')
      nativeByKey.set(spec.key, resume)
      nativeState.set(resume, { key: spec.key, secret: spec.secret, turn: 1 })
    }
    const generation = nativeState.get(resume)!.turn
    const round = started.get(generation) ?? new Set<string>()
    round.add(spec.key)
    started.set(generation, round)
    await gate(generation, spec.key).promise
    if (generation === 3 && spec.key === failKey) throw new Error('Injected provider failure')
    return { resume, text: `Completed ${spec.key} generation ${generation}` }
  }
  const runners: Record<NamedBotTaskAgent, NamedBotTaskRunner> = {
    omp: runner, claude: runner, codex: runner, 'grok-build': runner,
  }
  const workspaceResolver: NamedBotWorkspaceResolver = async (cwd, projectId) => ({
    version: 1, kind: 'directory', realPath: cwd,
    device: `device-${projectId}`, inode: `inode-${projectId}`, birthtimeMs: 1,
  })
  const conversationIndex = new Map<string, string>()
  const environments = new Map<string, Record<string, string>>()
  const records = projects.flatMap((project) => AGENTS.map((provider) => ({
    project, provider, label: `${project.id}|${provider}`, resume: undefined as string | undefined,
    conversationId: undefined as string | undefined, headless: undefined as HeadlessService | undefined,
  })))

  const makeControl = (tasks: NamedBotTaskService) => {
    taskServices.push(tasks)
    const botControl = new BotControlService({
      create: vi.fn(), submit: vi.fn(), kill: vi.fn(async () => true),
    }, { directory: '', createWorkspace: vi.fn(), namedTasks: tasks })
    controls.push(botControl)
    return botControl
  }

  const makeHeadless = (botControl: BotControlService, record: typeof records[number]) => {
    let service!: HeadlessService
    const execute = async (prompt: string, environment: Record<string, string>) => {
      environments.set(record.label, environment)
      const marker = '\n\nUser task:\n'
      const taskSpecs = JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length)) as WorkSpec[]
      const generation = (nativeState.get(nativeByKey.get(taskSpecs[0]!.key) ?? '')?.turn ?? 0) + 1
      await Promise.all(taskSpecs.map(async (spec) => {
        const taskName = `same-${spec.agent}`
        const response = await request(environment, generation === 1 ? '/v1/tasks' : `/v1/tasks/${taskName}/input`, {
          method: 'POST', body: JSON.stringify(generation === 1
            ? { task: taskName, agent: spec.agent, prompt: JSON.stringify(spec) }
            : { prompt: JSON.stringify(spec) }),
        })
        if (response.status !== 202) throw new Error(`Dispatch failed with ${response.status}`)
      }))
      const results = await Promise.all(taskSpecs.map((spec) => waitTask(environment, `same-${spec.agent}`, generation)))
      const failed = results.find(({ status }) => status === 'failed')
      if (failed) throw new Error(failed.error)
      return `${record.label} generation ${generation} completed`
    }
    service = new HeadlessService({
      authorize: async (projectId, cwd) => {
        if (projectId !== record.project.id || cwd !== record.project.cwd) throw new Error('Wrong project authorization')
        return cwd
      },
      requireReady: async () => process.execPath,
      prepareBot: async (cwd, projectId, conversationId) => {
        const prepared = await botControl.prepare(cwd, projectId, conversationId)
        return { id: prepared.id, environment: prepared.env, systemPrompt: 'Concurrent fixture Bot' }
      },
      closeBot: (id) => botControl.close(id),
      resolveBotConversation: async (provider, resume) => conversationIndex.get(`${provider}\0${record.project.id}\0${resume}`),
      bindBotConversation: async (provider, resume, projectId, _cwd, conversationId) => {
        conversationIndex.set(`${provider}\0${projectId}\0${resume}`, conversationId)
      },
      startCoding: async (provider, cwd, prompt, _images, _model, resume, onAdmitted, environment) => {
        if (provider !== 'claude' && provider !== 'codex') throw new Error(`Unexpected provider ${provider}`)
        const id = resume ?? `${record.label}-main-native`
        const running: CodingSession = {
          id, provider, cwd, status: 'running', revision: 1, role: 'bot', messages: [{ role: 'user', text: prompt }],
        }
        onAdmitted(running)
        const safeEnvironment = Object.fromEntries(Object.entries(environment ?? {}).filter((entry): entry is [string, string] =>
          typeof entry[1] === 'string'))
        void execute(prompt, safeEnvironment).then((text) => service.onCodingSession({
          ...running, status: 'idle', revision: 2, messages: [...running.messages, { role: 'assistant', text }],
        }), (error) => service.onCodingSession({ ...running, status: 'failed', revision: 2, error: String(error) }))
        return running
      },
      cancelCoding: () => false,
      startOmp: async (cwd, prompt, _images, _model, resume, environment, onReady) => {
        const sessionFile = resume ?? join(record.project.cwd, `${record.label.replace('|', '-')}-main.jsonl`)
        const runtime = { runtimeId: randomUUID(), harness: 'omp' as const, cwd, sessionFile, isStreaming: true }
        onReady?.(runtime)
        const safeEnvironment = Object.fromEntries(Object.entries(environment ?? {}).filter((entry): entry is [string, string] =>
          typeof entry[1] === 'string'))
        const done = execute(prompt, safeEnvironment).then((text) => ({
          outcome: { kind: 'success' as const, runtime: { ...runtime, isStreaming: false }, subagentTraces: [] }, text,
        }))
        return { runtime, done }
      },
      cancelOmp: async () => false,
      publish: () => undefined,
    })
    return service
  }

  const makeTasks = () => new NamedBotTaskService(statePath, runners, workspaceResolver)
  const firstTasks = makeTasks()
  const firstControl = makeControl(firstTasks)
  for (const record of records) record.headless = makeHeadless(firstControl, record)

  const startRound = async (order: typeof records) => Promise.all(order.map(async (record) => {
    const taskSpecs = AGENTS.map((agent) => specs.get(`${record.project.id}|${record.provider}|${agent}`)!)
    const job = await record.headless!.start({
      pluginId: record.provider, projectId: record.project.id, cwd: record.project.cwd, role: 'bot',
      prompt: JSON.stringify(taskSpecs), ...(record.resume ? { resume: record.resume } : {}),
    })
    record.resume = job.resume
    record.conversationId ??= job.botConversationId
    return { record, job }
  }))
  const waitJobs = async (jobs: Awaited<ReturnType<typeof startRound>>, expected: 'completed' | 'failed' = 'completed') => {
    await Promise.all(jobs.map(({ record, job }) => vi.waitFor(() =>
      expect(record.headless!.get(job.id).status).toBe(expected), { timeout: 20_000 })))
    for (const { record, job } of jobs) {
      const final = record.headless!.get(job.id)
      record.resume = final.resume
      expect(final.botConversationId).toBe(record.conversationId)
    }
  }

  const firstJobs = await startRound(records)
  await vi.waitFor(() => expect(started.get(1)?.size).toBe(27))
  expect(firstJobs.every(({ record, job }) => record.headless!.get(job.id).status === 'running')).toBe(true)
  expect(new Set([...specs.values()].map(({ secret }) => secret))).toHaveProperty('size', 27)
  expect(new Set(nativeByKey.values())).toHaveProperty('size', 27)
  for (const record of records) {
    const visible = await (await request(environments.get(record.label)!, '/v1/tasks')).json()
    expect(visible.tasks).toHaveLength(3)
    expect(visible.tasks.every((task: { cwd: string }) => task.cwd === record.project.cwd)).toBe(true)
  }

  const projectZeroKeys = [...specs.keys()].filter((key) => key.startsWith('project-0|'))
  for (const key of projectZeroKeys.reverse()) gate(1, key).resolve()
  await firstTasks.waitForProject('project-0')
  await waitJobs(firstJobs.filter(({ record }) => record.project.id === 'project-0'))
  expect(firstJobs.filter(({ record }) => record.project.id !== 'project-0')
    .every(({ record, job }) => record.headless!.get(job.id).status === 'running')).toBe(true)
  for (const key of [...specs.keys()].filter((candidate: string) => !candidate.startsWith('project-0|')).reverse()) gate(1, key).resolve()
  await waitJobs(firstJobs.filter(({ record }) => record.project.id !== 'project-0'))

  const shuffled = [...records].reverse()
  const secondJobs = await startRound(shuffled)
  await vi.waitFor(() => expect(started.get(2)?.size).toBe(27))
  const secondCompletionOrder = [...specs.keys()].sort((left, right) => {
    const agentOrder = right.split('|')[2]!.localeCompare(left.split('|')[2]!)
    return agentOrder || left.localeCompare(right)
  })
  for (const key of secondCompletionOrder) gate(2, key).resolve()
  await waitJobs(secondJobs)
  expect(nativeState.size).toBe(27)
  expect([...nativeState.values()].every(({ turn }) => turn === 2)).toBe(true)

  await firstControl.stop()
  controls.splice(controls.indexOf(firstControl), 1)
  const restartedTasks = makeTasks()
  const restartedControl = makeControl(restartedTasks)
  for (const record of records) record.headless = makeHeadless(restartedControl, record)

  const thirdJobs = await startRound([records[4]!, records[8]!, ...records.filter((_, index) => index !== 4 && index !== 8)])
  await vi.waitFor(() => expect(started.get(3)?.size).toBe(27))
  for (const key of specs.keys()) if (key !== slowKey) gate(3, key).resolve()
  await waitJobs(thirdJobs.filter(({ record }) => record.project.id === 'project-0'))
  expect(thirdJobs.filter(({ record }) => record.project.id === 'project-2')
    .some(({ record, job }) => record.headless!.get(job.id).status === 'running')).toBe(true)
  gate(3, slowKey).resolve()
  await Promise.all(thirdJobs.map(async ({ record, job }) => {
    const expected = record.label === 'project-1|claude' ? 'failed' : 'completed'
    await vi.waitFor(() => expect(record.headless!.get(job.id).status).toBe(expected), { timeout: 20_000 })
  }))
  const failedRecord = records.find(({ label }) => label === 'project-1|claude')!
  const failedObserver = await restartedControl.prepare(
    failedRecord.project.cwd, failedRecord.project.id, failedRecord.conversationId,
  )
  expect(await (await request(failedObserver.env, '/v1/tasks/same-codex')).json()).toMatchObject({
    status: 'failed', generation: 3, error: 'Injected provider failure',
  })
  const slowRecord = records.find(({ label }) => label === 'project-2|codex')!
  const slowObserver = await restartedControl.prepare(
    slowRecord.project.cwd, slowRecord.project.id, slowRecord.conversationId,
  )
  expect(await (await request(slowObserver.env, '/v1/tasks/same-omp')).json()).toMatchObject({
    status: 'idle', generation: 3, lastResult: `Completed ${slowKey} generation 3`,
  })
  expect(nativeState.size).toBe(27)

  const healthy = records[0]!
  const direct = await restartedControl.prepare(healthy.project.cwd, healthy.project.id, healthy.conversationId)
  const concurrentPrompt = JSON.stringify(specs.get(`${healthy.project.id}|${healthy.provider}|omp`))
  const [left, right] = await Promise.all([
    request(direct.env, '/v1/tasks/same-omp/input', { method: 'POST', body: JSON.stringify({ prompt: concurrentPrompt }) }),
    request(direct.env, '/v1/tasks/same-omp/input', { method: 'POST', body: JSON.stringify({ prompt: concurrentPrompt }) }),
  ])
  expect([left.status, right.status].sort((a, b) => a - b)).toEqual([202, 409])
  gate(4, `${healthy.project.id}|${healthy.provider}|omp`).resolve()
  expect(await waitTask(direct.env, 'same-omp', 4)).toMatchObject({ status: 'idle', generation: 4 })
}, 90_000)
