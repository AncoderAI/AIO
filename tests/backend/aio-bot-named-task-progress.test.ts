import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  NamedBotTaskService, type NamedBotTaskResult, type NamedBotTaskRun, type NamedBotTaskRunner,
} from '../../research/tauri-spike/bots/named-bot-tasks'

const directories: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

async function start(agent: NamedBotTaskRun['agent'] = 'grok-build') {
  const cwd = await mkdtemp(join(tmpdir(), 'aio-progress-'))
  directories.push(cwd)
  const path = join(cwd, 'tasks.json')
  const started = deferred<NamedBotTaskRun>()
  const result = deferred<NamedBotTaskResult>()
  const run: NamedBotTaskRunner = turn => {
    if (agent !== 'omp') turn.onProgress('connecting')
    started.resolve(turn)
    return result.promise
  }
  const tasks = new NamedBotTaskService(path, { omp: run, claude: run, codex: run, pi: run, 'grok-build': run })
  await tasks.start('owner', cwd, 'project', { task: 'work', agent, prompt: 'inspect', environment: {} })
  return { tasks, path, turn: await started.promise, finish: () => result.resolve({ resume: 'native', text: 'done' }) }
}

it('bounds live UTF-8 snapshots and excludes them from checkpoints and settled results', async () => {
  const { tasks, path, turn, finish } = await start()
  turn.onDelta('界'.repeat(30_000))
  turn.onDelta('tail')
  turn.onActivity({ type: 'upsert', activity: { kind: 'tool', id: 'a', name: 'Read', status: 'running' } })
  turn.onResume('native')
  const current = await tasks.get('owner', 'work')
  expect(current?.progress?.text).toBe('界'.repeat(Math.floor((65536 - 4) / 3)) + 'tail')
  expect(current?.progress?.activity).toBe('Read (running)')
  expect(current?.lastResult).toBeUndefined()
  for (const snapshot of [
    (await tasks.list('owner'))[0], (await tasks.projectTasks(async () => true))[0],
    (await tasks.listResults('owner', true))[0], await tasks.wait('owner', 'work', 1, 1),
  ]) expect(snapshot?.progress).toEqual(current?.progress)
  expect(await readFile(path, 'utf8')).not.toContain('tail')
  finish()
  await tasks.waitForProject('project')
  turn.onDelta('late')
  expect(await tasks.get('owner', 'work')).toMatchObject({ status: 'idle', lastResult: 'done' })
  expect(await tasks.get('owner', 'work')).not.toHaveProperty('progress')
  expect((await tasks.listResults('owner', true))[0]).not.toHaveProperty('progress')
})

it('clears the watchdog and live snapshot when stopped before the runner returns', async () => {
  vi.useFakeTimers()
  const { tasks, turn, finish } = await start()
  turn.onDelta('partial')
  const stopping = tasks.stop('owner', 'work', 1, 100)
  await vi.advanceTimersByTimeAsync(100)
  expect(turn.signal.aborted).toBe(true)
  expect(await stopping).not.toHaveProperty('progress')
  expect(vi.getTimerCount()).toBe(0)
  finish()
  await tasks.waitForProject('project')
  expect(await tasks.get('owner', 'work')).toMatchObject({ status: 'failed' })
})

it('fails a silent streaming runner even if it ignores abort', async () => {
  vi.useFakeTimers()
  const { tasks, turn } = await start()
  await vi.advanceTimersByTimeAsync(600_000)
  await tasks.waitForProject('project')
  expect(turn.signal.aborted).toBe(true)
  const failed = await tasks.get('owner', 'work')
  expect(failed).toMatchObject({ status: 'failed', error: expect.stringContaining('Grok Build produced no progress for 10 minutes') })
  expect(failed).not.toHaveProperty('progress')
  expect((await tasks.listResults('owner'))[0]?.status).toBe('failed')
})

it('refreshes the deadline on every event and leaves checkpoint-only OMP turns alone', async () => {
  vi.useFakeTimers()
  const streaming = await start()
  const omp = await start('omp')
  omp.turn.onResume('native')
  const { turn } = streaming
  for (const event of [
    () => turn.onProgress('waiting'), () => turn.onDelta('partial'),
    () => turn.onActivity({ type: 'command-output', id: 'a', delta: 'busy' }),
    () => turn.onResume('native'), () => turn.onResume('native'),
  ]) {
    await vi.advanceTimersByTimeAsync(540_000)
    event()
  }
  for (const task of [streaming, omp]) {
    expect(task.turn.signal.aborted).toBe(false)
    task.finish()
    await task.tasks.waitForProject('project')
    expect(await task.tasks.get('owner', 'work')).toMatchObject({ status: 'idle' })
  }
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps long tools alive past the quiet threshold, then restores the normal deadline', async () => {
  vi.useFakeTimers()
  const { tasks, turn } = await start()
  const activity = (status: 'running' | 'completed') => turn.onActivity({
    type: 'upsert', activity: { kind: 'tool', id: 'build', name: 'shell', status },
  })
  activity('running')
  await vi.advanceTimersByTimeAsync(11 * 60_000)
  expect(turn.signal.aborted).toBe(false)
  activity('completed')
  await vi.advanceTimersByTimeAsync(600_000)
  await tasks.waitForProject('project')
  expect(turn.signal.aborted).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['grok-build', 'codex', 'claude', 'pi', 'omp'] as const)('does not let replayed %s read events hold worktree settlement indefinitely', async (agent) => {
  vi.useFakeTimers()
  const { tasks, turn, finish } = await start(agent)
  turn.onProgress('connecting')
  expect(tasks.activeTaskName('project')).toBe('work')
  expect(tasks.activeTaskName('other')).toBeUndefined()
  let settled = false
  const settlement = tasks.waitForProject('project').then(() => { settled = true })
  const replay = () => {
    for (let i = 0; i < 6; i++) {
      turn.onActivity({ type: 'upsert', activity: { id: 'read-' + i, kind: 'tool', name: 'read', status: 'running' } })
    }
  }
  replay()
  await vi.advanceTimersByTimeAsync(110_000)
  turn.onProgress('reconnecting')
  turn.onProgress('waiting')
  replay()
  expect(settled).toBe(false)
  await vi.advanceTimersByTimeAsync(10_000)
  const stopped = turn.signal.aborted
  if (!stopped) finish()
  await settlement
  expect(stopped).toBe(true)
  expect(tasks.activeTaskName('project')).toBeUndefined()
  expect((await tasks.get('owner', 'work'))?.error).toContain('read')
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps a concurrent shell alive and resets the read deadline on real completion', async () => {
  vi.useFakeTimers()
  const { tasks, turn, finish } = await start()
  const activity = (id: string, name: string, status: 'running' | 'completed') =>
    turn.onActivity({ type: 'upsert', activity: { kind: 'tool', id, name, status } })
  activity('a', 'Read', 'running')
  activity('b', 'read_file', 'running')
  activity('c', 'shell', 'running')
  await vi.advanceTimersByTimeAsync(12 * 60_000)
  activity('c', 'shell', 'completed')
  await vi.advanceTimersByTimeAsync(110_000)
  activity('a', 'Read', 'completed')
  await vi.advanceTimersByTimeAsync(110_000)
  expect(turn.signal.aborted).toBe(false)
  activity('b', 'read_file', 'completed')
  finish()
  await tasks.waitForProject('project')
  expect(vi.getTimerCount()).toBe(0)
})

it('counts Codex command output but not a replayed command start', async () => {
  vi.useFakeTimers()
  const { tasks, turn, finish } = await start('codex')
  const begin = () => turn.onActivity({ type: 'upsert', activity: {
    id: 'cmd', kind: 'command', command: 'build', output: '', status: 'running',
  } })
  begin()
  await vi.advanceTimersByTimeAsync(29 * 60_000)
  turn.onActivity({ type: 'command-output', id: 'cmd', delta: 'building' })
  await vi.advanceTimersByTimeAsync(29 * 60_000)
  expect(turn.signal.aborted).toBe(false)
  begin()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(turn.signal.aborted).toBe(true)
  finish()
  await tasks.waitForProject('project')
})
