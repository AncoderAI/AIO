import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { BotControlService } from '../../research/tauri-spike/bots/bot-control'
import { type NamedBotTaskRun, NamedBotTaskService } from '../../research/tauri-spike/bots/named-bot-tasks'
import { freshRoot, RootAdmission } from '../../research/tauri-spike/headless/root-admission'
import { RootBudget } from '../../research/tauri-spike/headless/root-budget'

async function fixture(mode: 'strict' | 'observe', steps = 2) {
  const cwd = await mkdtemp(join(tmpdir(), 'named-budget-'))
  const file = join(cwd, 'tasks.json')
  const db = new DatabaseSync(':memory:')
  const admission = new RootAdmission(db)
  const budget = new RootBudget(db)
  const budgetRoot = freshRoot('host')
  budget.open(budgetRoot, { mode, steps, durationMs: 60_000, tokens: 10000 })
  const runner = vi.fn(async (_turn: NamedBotTaskRun) => ({ text: 'done', resume: 'point' }))
  const restoreEnvironment = vi.fn(() => ({ environment: {}, release() {} }))
  const create = () => new NamedBotTaskService(file, {
    omp: runner, claude: runner, codex: runner, pi: runner, 'grok-build': runner,
  }, async () => ({ version: 1, kind: 'directory', realPath: cwd, device: '1', inode: '2', birthtimeMs: 1 }),
  { admission, budget, restoreEnvironment })
  const namedTasks = create()
  const control = new BotControlService(undefined, { directory: cwd, createWorkspace: vi.fn(), namedTasks })
  onTestFinished(async () => {
    await control.stop()
    await namedTasks.close()
    db.close()
    await rm(cwd, { recursive: true, force: true })
  })
  const input = { task: 'review', agent: 'codex' as const, prompt: 'check', environment: {} }
  return { admission, budget, budgetRoot, runner, cwd, namedTasks, input, control, file, create, restoreEnvironment }
}

async function post(env: Record<string, string>, data: unknown, path = '/v1/tasks') {
  const response = await fetch(env.AIO_BOT_API_URL + path, {
    method: 'POST', headers: { Authorization: 'Bearer ' + env.AIO_BOT_CAPABILITY },
    body: JSON.stringify(data),
  })
  expect(response.status).toBe(202)
  expect(await response.json()).not.toHaveProperty('budgetRoot')
}

it('uses only the prepared root and rejects opaque CLI dispatch under strict policy', async () => {
  const { control, budgetRoot, namedTasks, runner, cwd, input } = await fixture('strict')
  const { env } = await control.prepare(cwd, 'p', 'owner', undefined, undefined, { budgetRoot })
  await post(env, { ...input, budgetRoot: freshRoot('fake') })
  expect(await namedTasks.wait('owner', input.task, 1, 5000)).toMatchObject({ error: 'Uncontrolled request' })
  expect(runner).not.toHaveBeenCalled()
})

it('charges each frozen host round once without fabricating token counts', async () => {
  const { budget, budgetRoot, namedTasks, runner, cwd, input } = await fixture('observe')
  const claim = vi.spyOn(budget, 'claim')
  await namedTasks.start('owner', cwd, 'p', { ...input, budgetRoot, prompt: '/loop 3 check' })
  expect(await namedTasks.wait('owner', input.task, 1, 5000)).toMatchObject({ error: 'Root steps exhausted' })
  expect(runner).toHaveBeenCalledTimes(2)
  for (const [index, [turn]] of runner.mock.calls.entries()) {
    expect(Object.isFrozen(turn)).toBe(true)
    expect(Object.isFrozen(turn.environment)).toBe(true)
    const [root, request] = claim.mock.calls[index]!
    expect(root).toEqual(budgetRoot)
    expect(request).toMatchObject({ controlled: false, input: null, output: null })
    expect(JSON.parse(request.payload)).toEqual(JSON.parse(JSON.stringify({ ...turn, signal: undefined })))
  }
})

it('shares the parent step limit with delegated tasks and uses fresh authorization for follow-ups', async () => {
  const { control, budgetRoot, namedTasks, runner, cwd, input } = await fixture('observe', 1)
  const { env } = await control.prepare(cwd, 'p', 'owner', undefined, undefined, { budgetRoot })
  runner.mockImplementationOnce(async ({ environment }) => {
    await post(environment, { ...input, task: 'child' })
    const child = await namedTasks.wait(environment.AIO_BOT_CONVERSATION_ID!, 'child', 1, 5000)
    return { text: child?.error ?? 'unexpected dispatch', resume: 'point' }
  })
  await post(env, input)
  expect(await namedTasks.wait('owner', input.task, 1, 5000)).toMatchObject({ lastResult: 'Root steps exhausted' })
  const next = await control.prepare(cwd, 'p', 'owner', undefined, undefined, { budgetRoot: freshRoot('missing') })
  await post(next.env, { prompt: 'again' }, '/v1/tasks/review/input')
  expect(await namedTasks.wait('owner', input.task, 2, 5000)).toMatchObject({ error: 'Missing root budget' })
  expect(runner).toHaveBeenCalledTimes(1)
})

it.each([true, false])('checks the persisted ancestor before restoring a capability (stopped=%s)', async (stopped) => {
  const { admission, budgetRoot, namedTasks, runner, cwd, input, file, create, restoreEnvironment } = await fixture('observe')
  await namedTasks.start('owner', cwd, 'p', { ...input, budgetRoot })
  await namedTasks.wait('owner', input.task, 1, 5000)
  await namedTasks.waitForProject('p')
  const state = JSON.parse(await readFile(file, 'utf8'))
  Object.assign(state.tasks[0], { generation: 2, status: 'running', phase: 'admitted', prompt: 'again', recoveryId: 'next-turn' })
  await writeFile(file, JSON.stringify(state))
  if (stopped) admission.stop(budgetRoot)
  const restarted = create()
  await restarted.recoverInterrupted()
  await restarted.waitForProject('p')
  await restarted.close()
  if (stopped) expect(restoreEnvironment).not.toHaveBeenCalled()
  else expect(restoreEnvironment).toHaveBeenCalledWith(expect.objectContaining({ budgetRoot }))
  expect(runner).toHaveBeenCalledTimes(stopped ? 1 : 2)
})

it('does not authorize a new turn with a saved ticket', async () => {
  const { budgetRoot, namedTasks, runner, cwd, input } = await fixture('observe')
  await namedTasks.start('owner', cwd, 'p', { ...input, budgetRoot })
  await namedTasks.waitForProject('p')
  await expect(namedTasks.continue('owner', input.task, 'again')).rejects.toThrow('Missing host budget root')
  expect(runner).toHaveBeenCalledTimes(1)
})

it('keeps unbudgeted sessions working and ignores environment identity', async () => {
  const { namedTasks, cwd, input, budgetRoot } = await fixture('strict')
  await namedTasks.start('owner', cwd, 'p', { ...input, environment: { AIO_BOT_ROOT: JSON.stringify(budgetRoot) } })
  expect(await namedTasks.wait('owner', input.task, 1, 5000)).toMatchObject({ status: 'idle' })
})

it('aborts a running descendant when the host stops the shared root', async () => {
  const { admission, budgetRoot, namedTasks, runner, cwd, input } = await fixture('observe')
  let notify!: () => void
  const started = new Promise<void>(resolve => { notify = resolve })
  runner.mockImplementationOnce(async ({ signal }) => {
    notify()
    await new Promise<void>(resolve => {
      signal.addEventListener('abort', () => resolve(), { once: true })
    })
    return { text: 'late', resume: 'ignored' }
  })
  await namedTasks.start('owner', cwd, 'p', { ...input, budgetRoot })
  await started
  admission.stop(budgetRoot)
  expect(runner.mock.calls[0][0].signal.aborted).toBe(true)
  await namedTasks.waitForProject('p')
  expect((await namedTasks.get('owner', input.task))?.status).toBe('failed')
})

it('expires an in-flight descendant at the original deadline even after it queued', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    const { budgetRoot, namedTasks, runner, cwd, input } = await fixture('observe')
    let notify!: () => void
    const started = new Promise<void>(resolve => { notify = resolve })
    runner.mockImplementationOnce(async ({ signal }) => {
      notify()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      return { text: 'late', resume: 'ignored' }
    })
    await vi.advanceTimersByTimeAsync(59000)
    await namedTasks.start('owner', cwd, 'p', { ...input, budgetRoot })
    await started
    await vi.advanceTimersByTimeAsync(999)
    expect(runner.mock.calls[0][0].signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(runner.mock.calls[0][0].signal.aborted).toBe(true)
    await namedTasks.waitForProject('p')
    expect((await namedTasks.get('owner', input.task))?.status).toBe('failed')
  } finally {
    vi.useRealTimers()
  }
})
