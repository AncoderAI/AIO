import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { BotTaskQueue, type BotQueueDispatch } from '../../research/tauri-spike/bots/bot-task-queue'

const directories: string[] = []

async function harness() {
  const directory = await mkdtemp(join(tmpdir(), 'aio-bot-task-queue-'))
  directories.push(directory)
  const file = join(directory, 'state.json')
  const launched: BotQueueDispatch[] = []
  const dispatch = async (request: BotQueueDispatch) => { launched.push(request) }
  return { file, launched, dispatch }
}

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

it('admits ten Grok developers and reviewers by default and refills both phases', async () => {
  vi.stubEnv('AIO_GROK_BUILD_CONCURRENCY', undefined)
  const { file, launched, dispatch } = await harness()
  const tasks = Array.from({ length: 11 }, (_, i) => ({
    id: String(i), prompt: 'fixture', agent: 'grok-build', reviewer: 'grok-build',
  }))
  const queue = await BotTaskQueue.create(file, { tasks }, dispatch)
  await queue.start()
  expect(launched).toHaveLength(10)
  expect(queue.summary().counts).toMatchObject({ developing: 10, development_pending: 1 })
  await Promise.all(launched.slice().map(task => queue.report(task.id, task.attemptId, 'completed')))
  expect(queue.summary().counts).toMatchObject({ reviewing: 10, developing: 1 })
  const last = launched.find(task => task.phase === 'development' && task.id === '10')!
  await queue.report(last.id, last.attemptId, 'completed')
  expect(queue.summary().counts).toMatchObject({ reviewing: 10, review_pending: 1 })
  const first = launched.find(task => task.phase === 'review')!
  await queue.report(first.id, first.attemptId, 'failed')
  expect(queue.summary().counts).toMatchObject({ reviewing: 10, failed: 1 })
})

it('reserves extra default queue capacity for Grok while preserving the ordinary pool', async () => {
  vi.stubEnv('AIO_GROK_BUILD_CONCURRENCY', '12')
  const { file, launched, dispatch } = await harness()
  const tasks = Array.from({ length: 15 }, (_, i) => ({
    id: String(i), prompt: 'fixture', agent: i < 3 ? 'omp' : 'grok-build', workflow: 'single',
  }))
  await BotTaskQueue.create(file, { tasks }, dispatch)
  const restored = await BotTaskQueue.load(file, dispatch)
  await restored.start()
  expect(launched.filter(task => task.agent === 'omp')).toHaveLength(2)
  expect(launched.filter(task => task.agent === 'grok-build')).toHaveLength(10)
})

it('keeps four independent analysis results available after a wait expires and one worker exits', async () => {
  const { file, launched, dispatch } = await harness()
  const agents = ['claude', 'omp', 'codex', 'grok-build'] as const
  const tasks = agents.map(agent => ({ id: agent, agent, workflow: 'single', prompt: 'Inspect PTC' }))
  const queue = await BotTaskQueue.create(file, { tasks, ompConcurrency: agents.length }, dispatch)
  await queue.start()
  expect((await queue.wait(1)).counts.developing).toBe(4)
  for (const task of launched.slice(1)) await queue.report(task.id, task.attemptId, 'completed', task.agent + ' findings')
  const waiter = queue.wait(25_000)
  await queue.exit(launched[0].id, launched[0].attemptId, 1)
  expect((await waiter).counts).toMatchObject({ failed: 1, completed: 3 })
  const restored = await BotTaskQueue.load(file, dispatch)
  expect(restored.summary().tasks[0].summary).toContain('exited with code 1')
  expect(restored.summary().tasks.slice(1).map(task => task.summary)).toEqual(['omp findings', 'codex findings', 'grok-build findings'])
  expect(launched).toHaveLength(4)
})

it('persists 1000 tasks, bounds both worker pools and resumes safe pending work', async () => {
  const { file, launched, dispatch } = await harness()
  const tasks = Array.from({ length: 1000 }, (_, index) => ({ id: String(index), prompt: `Implement task ${index}` }))
  const queue = await BotTaskQueue.create(file, { tasks, ompConcurrency: 2, codexConcurrency: 1 }, dispatch)
  await queue.start()
  expect(queue.summary().counts).toMatchObject({ developing: 2, development_pending: 998 })
  expect(launched.map(({ id }) => id)).toEqual(['0', '1'])

  await Promise.all(launched.map(({ id, attemptId }) => queue.report(id, attemptId, 'completed')))
  expect(queue.summary().counts).toMatchObject({ developing: 2, reviewing: 1, review_pending: 1 })

  const reopened = await BotTaskQueue.load(file, dispatch)
  expect(reopened.summary()).toMatchObject({ status: 'blocked', counts: { blocked: 3, review_pending: 1 } })
  await reopened.resume()
  expect(reopened.summary()).toMatchObject({ status: 'running', counts: { blocked: 3, developing: 2, reviewing: 1 } })
})

it('accepts and persists a 10000-task backlog without admitting it before resume', async () => {
  const { file, launched, dispatch } = await harness()
  const tasks = Array.from({ length: 10_000 }, (_, index) => ({ id: String(index), prompt: `Backlog task ${index}` }))
  const queue = await BotTaskQueue.create(file, { tasks }, dispatch)
  expect(queue.summary()).toMatchObject({ status: 'blocked', counts: { development_pending: 10_000 } })
  expect(launched).toHaveLength(0)
  const restored = await BotTaskQueue.load(file, dispatch)
  expect(restored.summary()).toMatchObject({ status: 'blocked', counts: { development_pending: 10_000 } })
})

it('keeps one workspace across review and revision and ignores stale or invalid reports', async () => {
  const { file, launched, dispatch } = await harness()
  const queue = await BotTaskQueue.create(file, { tasks: [{ id: 'one', prompt: 'Implement task' }], maxRevisions: 1 }, dispatch)
  await queue.start()
  const developer = launched[0]
  const workspace = { cwd: 'fixture', projectId: 'project-one' }
  await developer.saveWorkspace(workspace)
  expect(await queue.report(developer.id, developer.attemptId, 'approved')).toBe(false)
  expect(await queue.report(developer.id, developer.attemptId, 'completed')).toBe(true)
  const firstReviewer = launched[1]
  expect(firstReviewer).toMatchObject({ agent: 'codex', workspace })
  expect(await queue.exit(developer.id, developer.attemptId)).toBe(false)
  expect(await queue.report(firstReviewer.id, firstReviewer.attemptId, 'changes_requested', 'Add handling')).toBe(true)
  const repair = launched[2]
  expect(repair).toMatchObject({ agent: 'omp', workspace, revision: 1, feedback: 'Add handling' })
  await queue.report(repair.id, repair.attemptId, 'completed')
  const reviewer = launched[3]
  const waiter = queue.wait(25_000)
  await queue.report(reviewer.id, reviewer.attemptId, 'approved', 'Verified')
  expect(await waiter).toMatchObject({ status: 'completed', tasks: [{ id: 'one', revision: 1, workspace }] })
})

it('drains 1000 simulated development and review tasks into one final result', async () => {
  const { file } = await harness()
  const tasks = Array.from({ length: 1000 }, (_, index) => ({ id: String(index), prompt: 'Implement task ' + index }))
  const calls = { omp: 0, codex: 0, claude: 0, 'grok-build': 0 }
  const queue = await BotTaskQueue.create(file, { tasks, ompConcurrency: 8, codexConcurrency: 4 }, async (attempt) => {
    calls[attempt.agent] += 1
    const status = attempt.agent === 'omp' ? 'completed' : 'approved'
    if (!await queue.report(attempt.id, attempt.attemptId, status)) throw new Error('Report was not accepted')
  })
  await queue.start()
  const result = await queue.wait(25_000)
  if (result.status === 'running') await queue.pause()
  expect(result).toMatchObject({ status: 'completed', counts: { completed: 1000 } })
  expect(calls).toEqual({ omp: 1000, codex: 1000, claude: 0, 'grok-build': 0 })
}, 30_000)

it('rejects malformed manifests and fails closed on invalid persisted attempts and limits', async () => {
  const { file, launched, dispatch } = await harness()
  await expect(BotTaskQueue.create(file, { tasks: [{ id: 'one', prompt: 'invalid\0prompt' }] }, dispatch)).rejects.toThrow('Invalid or duplicate queue task')
  const tasks = [{ id: 'one', prompt: 'First task' }, { id: 'two', prompt: 'Second task' }]
  const queue = await BotTaskQueue.create(file, { tasks }, dispatch)
  await queue.start()
  const state = JSON.parse(await readFile(file, 'utf8'))
  await writeFile(file, JSON.stringify({ ...state, ompConcurrency: 1000 }))
  await expect(BotTaskQueue.load(file, dispatch)).rejects.toThrow('Invalid queue limit')
  state.tasks[1].attemptId = state.tasks[0].attemptId
  await writeFile(file, JSON.stringify(state))
  await expect(BotTaskQueue.load(file, dispatch)).rejects.toThrow('Invalid or duplicate Bot queue attempt')
  expect(launched).toHaveLength(2)
})

it('waits for the terminal queue event without periodic wakeups', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aio-queue-event-'))
  directories.push(directory)
  const file = join(directory, 'queue.json')
  let launch!: BotQueueDispatch
  const queue = await BotTaskQueue.create(file, {
    tasks: [{ id: 'one', agent: 'omp', workflow: 'single', prompt: 'finish once' }],
  }, async (task) => { launch = task })
  await queue.start()
  await vi.waitFor(() => expect(launch).toBeDefined())
  let settled = false
  const waiting = queue.waitForTerminal().finally(() => { settled = true })
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(settled).toBe(false)
  await queue.report(launch.id, launch.attemptId, 'completed')
  await expect(waiting).resolves.toMatchObject({ status: 'completed' })
})

it('bounds a terminal queue event wait without changing queue state', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aio-queue-event-timeout-'))
  directories.push(directory)
  const queue = await BotTaskQueue.create(join(directory, 'queue.json'), {
    tasks: [{ id: 'one', agent: 'omp', workflow: 'single', prompt: 'keep running' }],
  }, async () => undefined)
  await queue.start()
  await expect(queue.waitForTerminal(1)).resolves.toMatchObject({ status: 'running' })
})

it('releases a terminal queue event wait when its client disconnects', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aio-queue-event-abort-'))
  directories.push(directory)
  const queue = await BotTaskQueue.create(join(directory, 'queue.json'), {
    tasks: [{ id: 'one', agent: 'omp', workflow: 'single', prompt: 'keep running' }],
  }, async () => undefined)
  await queue.start()
  const controller = new AbortController()
  const waiting = queue.waitForTerminal(undefined, controller.signal)
  controller.abort()
  await expect(waiting).resolves.toMatchObject({ status: 'running' })
})

it('dispatches all four agents, uses role-specific reports, and supports a workflow without review', async () => {
  const { file, launched, dispatch } = await harness()
  const queue = await BotTaskQueue.create(file, {
    tasks: [
      { id: 'claude', prompt: 'Develop', agent: 'claude', reviewer: 'grok-build' },
      { id: 'grok', prompt: 'Inspect', agent: 'grok-build', workflow: 'single' },
      { id: 'codex', prompt: 'Build', agent: 'codex', reviewer: 'omp' },
    ],
    ompConcurrency: 1,
    codexConcurrency: 1,
  }, dispatch)
  await queue.start()
  const developer = launched[0]
  expect(developer).toMatchObject({ agent: 'claude', phase: 'development' })
  await queue.report(developer.id, developer.attemptId, 'completed')
  const single = launched.find(({ id }) => id === 'grok')!
  const review = launched.find(({ phase }) => phase === 'review')!
  expect(single).toMatchObject({ agent: 'grok-build', phase: 'development' })
  expect(review).toMatchObject({ agent: 'grok-build', phase: 'review' })
  expect(review.prompt).toContain('Report approved')
  await queue.report(single.id, single.attemptId, 'completed')
  expect(queue.summary().counts).toMatchObject({ completed: 1, reviewing: 1, developing: 1 })
  const codex = launched.find(({ id }) => id === 'codex')!
  expect(codex).toMatchObject({ agent: 'codex', phase: 'development' })
  await queue.report(codex.id, codex.attemptId, 'completed')
  await queue.report(review.id, review.attemptId, 'approved')
  const omp = launched.find(({ id, phase }) => id === 'codex' && phase === 'review')!
  expect(omp).toMatchObject({ agent: 'omp', phase: 'review' })
  await queue.report(omp.id, omp.attemptId, 'approved')
  expect(queue.summary()).toMatchObject({ status: 'completed', counts: { completed: 3 } })
})

it('loads a legacy snapshot with OMP development and Codex review defaults', async () => {
  const { file, launched, dispatch } = await harness()
  await writeFile(file, JSON.stringify({
    version: 1, paused: true, ompConcurrency: 1, codexConcurrency: 1, maxRevisions: 2,
    tasks: [{ id: 'old', prompt: 'Implement existing task', status: 'review_pending', revision: 0 }],
  }))
  const queue = await BotTaskQueue.load(file, dispatch)
  await queue.resume()
  expect(launched[0]).toMatchObject({ agent: 'codex', phase: 'review' })
  expect(queue.summary().tasks[0]).toMatchObject({ agent: 'omp', reviewer: 'codex', workflow: 'review' })
})

it('holds pending work without interrupting an active worker', async () => {
  const { file, launched, dispatch } = await harness()
  const queue = await BotTaskQueue.create(file, {
    tasks: [{ id: 'one', prompt: 'One' }, { id: 'two', prompt: 'Two' }], ompConcurrency: 1,
  }, dispatch)
  await queue.start()
  const worker = launched[0]
  await queue.hold()
  expect(queue.summary().status).toBe('running')
  expect(worker.isActive()).toBe(true)
  await queue.report(worker.id, worker.attemptId, 'completed')
  expect(queue.summary()).toMatchObject({ status: 'blocked', counts: { development_pending: 1, review_pending: 1 } })
  expect(launched).toHaveLength(1)
  await queue.resume()
  expect(queue.summary()).toMatchObject({ status: 'running', counts: { developing: 1, reviewing: 1 } })
  await queue.pause()
  expect(launched.slice(1).every((request) => !request.isActive())).toBe(true)
})
