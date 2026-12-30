import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BotRecoveryResult } from '../../src/types/api'
import { checkLimits, checkParents, dependencies, dependencySnapshot } from '../../research/tauri-spike/project-bot/admission'
import { checkProjectDependencies } from '../../research/tauri-spike/project-bot/context'
import { assertTakeoverGeneration, ProjectBotControl } from '../../research/tauri-spike/project-bot/control'
import { writeProjectState } from '../../research/tauri-spike/project-bot/lifecycle'
import { instructions, metadataPath } from '../../research/tauri-spike/project-bot/tools'

let cwd: string
const signal = new AbortController().signal
const receipt = (status: BotRecoveryResult['status'], generation = 1): BotRecoveryResult => ({
  id: 'build-' + generation, task: 'build', agent: 'codex', source: 'agent', status, generation,
  updatedAt: new Date().toISOString(), canContinue: false,
})
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'aio-admission-'))
  const root = 'research/tauri-spike/project-bot/skills/project-limits/'
  vi.stubGlobal('AIO_PROJECT_TOOLS', {
    limits: await readFile(root + 'SKILL.md', 'utf8'),
    limitsScript: await readFile(root + 'scripts/limits.mjs', 'utf8'),
  })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(cwd, { recursive: true, force: true })
})

it('serializes contenders, counts uncertain restart receipts and releases confirmed slots', async () => {
  expect(instructions('limits')).toContain('limits.json')
  const scope = { cwd, projectId: 'p', ownerId: 'coordinator' }
  const path = join(cwd, 'control.json')
  const control = new ProjectBotControl(path)
  await writeProjectState(metadataPath(cwd, 'p', 'limits'), { ...scope, maxConcurrent: 1, budget: null })
  const rows: BotRecoveryResult[] = []
  const start = () => control.run(scope, async () => {
    await checkLimits(cwd, 'p', cwd, rows, 1, signal)
    rows.push(receipt('running'))
  })
  const results = await Promise.allSettled([start(), start()])
  expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected'])
  expect(rows).toHaveLength(1)
  const restart = new ProjectBotControl(path)
  rows[0] = { ...receipt('interrupted'), unconfirmed: true }
  await expect(restart.run(scope, () => checkLimits(cwd, 'p', cwd, rows, 1, signal))).rejects.toThrow('concurrency_full')
  rows[0] = receipt('completed')
  await expect(restart.run(scope, () => checkLimits(cwd, 'p', cwd, rows, 1, signal))).resolves.toMatchObject({ maxConcurrent: 1 })
  await expect(checkLimits(cwd, 'p', cwd, rows, 2, signal)).rejects.toThrow('request_exceeds_limit')
  await expect(checkLimits(cwd, 'p', cwd, rows, 1, signal, false)).rejects.toThrow('unsupported')
})

it('blocks unknown upper bounds, exhausted budgets and missing scripts without leaking policy', async () => {
  for (const budget of [0, 100]) {
    await writeProjectState(metadataPath(cwd, 'p', 'limits'), { cwd, projectId: 'p', maxConcurrent: null, budget })
    await expect(checkLimits(cwd, 'p', cwd, [], 1, signal)).rejects.toThrow('unsupported')
    await expect(checkLimits(cwd, 'other', cwd, [], 1, signal)).resolves.toEqual({ maxConcurrent: null, budget: null })
  }
  vi.stubGlobal('AIO_PROJECT_TOOLS', {})
  await expect(checkLimits(cwd, 'p', cwd, [], 1, signal)).rejects.toThrow('Missing bundled')
})

it('persists known receipt edges and rejects a stale generation without rewriting the graph', async () => {
  const rows = [{ ...receipt('completed'), accepted: true as const }]
  const plan = { dispatchId: 'dispatch-one', tasks: ['test', 'lint'], refs: [{ id: 'build-1', generation: 1 }] }
  const snapshot = await dependencies(cwd, 'p', cwd, rows, undefined, async () => {}, plan)
  expect(snapshot.filter(node => node.dependsOn.includes('build')).map(node => node.task)).toEqual(plan.tasks)
  expect(await dependencies(cwd, 'p', cwd, rows)).toEqual(await dependencies(cwd, 'other', cwd, rows))
  const started = { ...receipt('running'), id: 'test-1', task: 'test', dispatchId: plan.dispatchId }
  const retry = [...rows, started, receipt('failed', 2)]
  await expect(dependencies(cwd, 'p', cwd, retry, undefined, async () => {}, plan)).rejects.toThrow('latest')
  const refreshed = await dependencies(cwd, 'p', cwd, retry)
  expect(refreshed.some(node => node.task === 'lint')).toBe(false)
  expect(() => checkParents(refreshed, ['test'])).toThrow('acceptance')
})

it('preserves manual edges when a rejected plan is retried without its automatic parents', async () => {
  const rows = [{ ...receipt('completed'), accepted: true as const }]
  const authorize = async () => {}
  const plan = { dispatchId: 'retry-one', tasks: ['test'], refs: [{ id: 'build-1', generation: 1 }] }
  const manual = await dependencies(cwd, 'p', cwd, rows, { action: 'set', task: 'test', parents: [] }, authorize)
  await dependencies(cwd, 'p', cwd, rows, undefined, authorize, plan)
  expect(await dependencies(cwd, 'p', cwd, rows)).toEqual(manual)
  const run = { ...receipt('running'), id: 'test-1', task: 'test', dispatchId: 'different' }
  const read = async (dispatchId: string) => (await dependencies(cwd, 'p', cwd, [...rows, { ...run, dispatchId }]))
    .find(node => node.task === 'test')?.dependsOn
  expect(await read(run.dispatchId)).toEqual([])
  await dependencies(cwd, 'p', cwd, rows, undefined, authorize, { ...plan, refs: undefined })
  expect(await read(plan.dispatchId)).toEqual([])
})

it('rejects automatic edges above the graph limit before writing', async () => {
  const path = metadataPath(cwd, 'p', 'dependencies')
  const edges = Array.from({ length: 511 }, (_, i) => ({ task: 't' + i, parents: [] }))
  await writeProjectState(path, { cwd, edges })
  const before = await readFile(path, 'utf8')
  const rows = [{ ...receipt('completed'), accepted: true as const }]
  const plan = { dispatchId: 'limit-one', tasks: ['test'], refs: [{ id: 'build-1', generation: 1 }] }
  await expect(dependencies(cwd, 'p', cwd, rows, undefined, async () => {}, plan)).rejects.toThrow('too large')
  await expect(dependencies(cwd, 'p', cwd, rows, undefined, async () => {}, {
    ...plan, refs: undefined,
  })).rejects.toThrow('too large')
  expect(await readFile(path, 'utf8')).toBe(before)
})

it('rejects cycles and unauthorized writes before persistence, then resumes only after latest acceptance', async () => {
  const set = (task: string, parents: string[], rows: BotRecoveryResult[] = []) =>
    dependencies(cwd, 'p', cwd, rows, { action: 'set', task, parents }, async () => {})
  const graph = await set('test', ['build'])
  await expect(set('build', ['test'])).rejects.toThrow('cycle')
  await expect(dependencies(cwd, 'p', cwd, [], { action: 'set', task: 'test', parents: [] },
    async () => { throw new Error('revoked') })).rejects.toThrow('revoked')
  expect(await dependencies(cwd, 'p', cwd, [])).toEqual(graph)
  expect(await dependencies(cwd, 'other', cwd, [])).toEqual([])
  const failed = [receipt('failed')]
  await expect(set('build', [], failed)).rejects.toThrow('unstarted')
  expect(() => checkParents(graph, ['test'])).toThrow('acceptance')
  const retry = receipt('completed', 2)
  for (const rows of [failed, [...failed, retry]]) {
    const snapshot = await dependencies(cwd, 'p', cwd, rows)
    expect(() => checkParents(snapshot, ['test'])).toThrow('acceptance')
  }
  const accepted = await dependencies(cwd, 'p', cwd, [...failed, { ...retry, accepted: true }])
  expect(() => checkParents(accepted, ['test'])).not.toThrow()
})

it.each([
  ['running', 'running'], ['failed', 'failed'], ['interrupted', 'failed'],
  ['idle', 'accepted'], ['completed', 'accepted'],
] as const)('checks the latest %s receipt before admitting a dependent task', async (status, expected) => {
  const old = { ...receipt('completed'), accepted: true as const }
  const current = { ...receipt(status, 7), accepted: true as const }
  const rows = [current, old]
  expect(dependencySnapshot([], rows)).toMatchObject([{ task: 'build', status: expected }])
  const check = () => checkProjectDependencies([{ id: current.id, generation: 7 }], async () => rows)
  if (expected === 'accepted') await expect(check()).resolves.toBeUndefined()
  else await expect(check()).rejects.toThrow('latest successful')
  await expect(checkProjectDependencies([{ id: old.id, generation: 1 }], async () => rows)).rejects.toThrow('latest')
})

it('requires confirmation and separate acceptance even when a turn is idle', async () => {
  const idle = receipt('idle', 3)
  const ref = [{ id: idle.id, generation: 3 }]
  const uncertain = { ...idle, accepted: true as const, unconfirmed: true as const }
  expect(dependencySnapshot([], [idle])[0].status).toBe('review')
  expect(dependencySnapshot([], [uncertain])[0].status).toBe('failed')
  for (const row of [idle, uncertain, { ...idle, accepted: true as const, approvalId: 'pending' }]) {
    await expect(checkProjectDependencies(ref, async () => [row])).rejects.toThrow('latest successful')
  }
})

it('checks takeover against the owner and raw generation even for an unconfirmed task', async () => {
  const scope = { cwd, projectId: 'p', ownerId: 'project:p' }
  const get = vi.fn(async (owner: string, task: string) =>
    task === 'build' ? { generation: owner === scope.ownerId ? 8 : 2, unconfirmed: true } : undefined)
  const check = (generation: string | number, ownerId = scope.ownerId) =>
    assertTakeoverGeneration({ namedTasks: { get } }, { ...scope, ownerId },
      { action: 'takeover', kind: 'task', task: 'build', generation, reason: 'inspect' }, signal)
  await expect(check(8)).resolves.toBeUndefined()
  await expect(check('8')).rejects.toThrow('stale')
  await expect(check(2)).rejects.toThrow('stale')
  await expect(check(8, 'project:q')).rejects.toThrow('stale')
  await expect(check(2, 'project:q')).resolves.toBeUndefined()
})
