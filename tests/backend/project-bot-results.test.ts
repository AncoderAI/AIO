import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ProjectActivity } from '../../research/tauri-spike/projects/project-activity'
import { overviewPage, projectIdForTaskOwner, ProjectResults } from '../../research/tauri-spike/project-bot/results'
import type { BotRecoveryResult, HeadlessJob } from '../../src/types/api'

const cwd = resolve('repo')
const allow = async () => true
const empty = { listResults: async () => [] }
const bot: HeadlessJob = {
  id: 'one', projectId: 'p', cwd, role: 'bot', pluginId: 'codex', status: 'failed',
  text: 'failed check', error: 'mismatch', resume: 'private-token', completedAt: 1000,
}
const agent: BotRecoveryResult = {
  source: 'agent', id: 'two', task: 'inspect', agent: 'pi', generation: 1,
  status: 'completed', canContinue: true, updatedAt: new Date(500).toISOString(),
}
const named = { listResults: async () => [agent] }

it('routes worktree updates to the coordinator and refreshes predecessor actions on replacement', async () => {
  const projects = [{ id: 'p', primaryFolder: cwd, harness: 'omp' }, { id: 'q', primaryFolder: cwd, harness: 'omp' }]
  const journal = new ProjectActivity(100)
  const service = new ProjectResults(journal, vi.fn())
  const rows: BotRecoveryResult[] = [{ ...agent, status: 'running', canContinue: false }]
  let ownerId = ''
  const history = { listResults: async (owner: string) => {
    ownerId = owner
    return rows
  } }
  journal.record('p', 'session', 'initial', 'running')
  const before = await service.read('p', cwd, 0, history, allow)
  const coordinator = projectIdForTaskOwner(ownerId, projects)
  expect(coordinator).toBe('p')
  expect(projectIdForTaskOwner(ownerId, projects.slice(1))).toBeUndefined()
  const failed = { ...agent, status: 'failed' as const, error: 'failed check' }
  rows[0] = failed
  const change = { ...failed, ownerId, projectId: 'worktree' }
  service.taskChanged(change, coordinator)
  const delta = await service.read('p', cwd, before.cursor, history, allow)
  expect(delta).toMatchObject({ reset: false, rows: [failed] })
  expect(journal.changes('worktree').changes).toEqual([])
  service.taskChanged({ ...change, closed: true }, coordinator)
  const closed = journal.changes('p', delta.cursor)
  expect(closed.changes).toHaveLength(1)
  service.taskChanged(change, coordinator)
  const reopened = journal.changes('p', closed.cursor)
  expect(reopened.changes).toHaveLength(1)
  const next = { ...agent, id: 'three', task: 'retry', replaces: failed.task }
  rows.push(next)
  service.taskChanged({ ...next, ownerId, projectId: 'worktree' }, coordinator)
  const replaced = await service.read('p', cwd, reopened.cursor, history, allow)
  expect(replaced.rows).toEqual([{ ...failed, canContinue: false }, next])
  expect((await service.read('p', cwd, 0, history, allow)).rows).toEqual(replaced.rows)
  expect((await service.read('p', cwd, replaced.cursor, history, allow)).rows).toEqual([])
  expect(failed.canContinue).toBe(true)
})

it('fails explicitly without the bundled overview Skill', () => {
  expect(() => overviewPage([], 0, 10)).toThrow('Skill is unavailable')
})

it('accepts only current confirmed receipts, reports the delta and restores it in the same scope', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aio-accept-'))
  try {
    const path = join(root, 'state.json')
    const service = new ProjectResults(new ProjectActivity(100), vi.fn())
    await service.restore(path)
    service.bind('p', cwd, 'Review', { ...bot, status: 'running' }, 'Keep context')
    service.linkSession('p', bot.id, 'coding:review')
    const input = { id: 'job:one', generation: 1 }
    await expect(service.accept('p', cwd, input, empty, allow)).rejects.toThrow('confirmed')
    service.changed({ ...bot, status: 'idle', error: undefined })
    const before = await service.read('p', cwd, 0, empty, allow)
    await expect(service.accept('q', cwd, input, empty, allow)).rejects.toThrow('confirmed')
    await expect(service.accept('p', cwd, input, empty, async () => false)).rejects.toThrow('confirmed')
    await expect(service.accept('p', cwd, { ...input, generation: 2 }, empty, allow)).rejects.toThrow('confirmed')
    await service.accept('p', cwd, input, empty, allow)
    expect((await service.read('p', cwd, before.cursor, empty, allow)).rows).toMatchObject([
      { ...input, accepted: true, sessionId: 'coding:review', decisionReason: 'Keep context' },
    ])
    const restored = new ProjectResults(new ProjectActivity(), vi.fn())
    await restored.restore(path)
    expect((await restored.read('p', cwd, 0, empty, allow)).rows[0].accepted).toBe(true)
    const next = { ...agent, generation: 2, id: 'new', updatedAt: new Date(2000).toISOString() }
    const pending = { listResults: async () => [{ ...next, unconfirmed: true as const }, agent] }
    for (const { id, generation } of [agent, next]) {
      await expect(restored.accept('p', cwd, { id, generation }, pending, allow)).rejects.toThrow('confirmed')
    }
    const history = { listResults: async () => [agent, next] }
    await expect(restored.accept('p', cwd, { id: agent.id, generation: 1 }, history, allow)).rejects.toThrow('confirmed')
    await restored.accept('p', cwd, { id: next.id, generation: 2 }, history, allow)
    expect((await restored.read('q', cwd, 0, history, allow)).rows.some(row => row.accepted)).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('delivers a late failure once even after its terminal job event was consumed', async () => {
  const journal = new ProjectActivity(100)
  const service = new ProjectResults(journal, vi.fn())
  journal.record('p', 'bot', bot.id, bot.status)
  const before = await service.read('p', cwd, 0, named, allow)
  expect(before.rows).toEqual([agent])
  service.bind('p', cwd, 'check', bot)
  const delta = await service.read('p', cwd, before.cursor, named, allow)
  expect(delta.rows).toMatchObject([{ id: 'job:one', status: 'failed' }])
  service.bind('p', cwd, 'check', bot)
  service.changed(bot)
  expect(await service.read('p', cwd, delta.cursor, named, allow)).toMatchObject({ rows: [], cursor: delta.cursor })
  for (let i = 0; i < 257; i++) journal.record('p', 'session', String(i), 'running')
  expect(await service.read('p', cwd, delta.cursor, named, allow)).toMatchObject({
    reset: true, rows: [{ status: 'failed' }, agent],
  })
})

it('does not let a pending grant check remove a new binding in another project', async () => {
  const service = new ProjectResults(new ProjectActivity(), vi.fn())
  service.bind('p', cwd, 'first', bot)
  let release!: (value: boolean) => void
  const pending = new Promise<boolean>(resolveCheck => { release = resolveCheck })
  const first = service.read('p', cwd, 0, empty, () => pending)
  service.bind('q', cwd, 'second', { ...bot, projectId: 'q', id: 'second' })
  const read = () => service.read('q', cwd, 0, empty, allow)
  expect((await read()).activeIds).toEqual(['job:second'])
  release(true)
  expect((await first).activeIds).toEqual(['job:one'])
  expect((await read()).activeIds).toEqual(['job:second'])
})

it('restores only scoped terminal receipts and rechecks the original worktree grant', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aio-results-'))
  try {
    const path = join(root, 'state.json')
    const journal = new ProjectActivity(100)
    const service = new ProjectResults(journal, vi.fn())
    await service.restore(path)
    const child = { ...bot, projectId: 'tree', ownerProjectId: 'p', cwd: root }
    service.bind('p', cwd, 'check', { ...child, status: 'running' })
    const before = await service.read('p', cwd, 0, named, allow)
    expect(before.rows[0].status).toBe('running')
    journal.record('p', 'bot', child.id, child.status)
    service.changed(child)
    service.changed(child)
    expect((await service.read('p', cwd, before.cursor, named, allow)).rows).toMatchObject([{ status: 'failed' }])
    service.bind('p', cwd, 'pending', { ...bot, id: 'pending', status: 'running' })
    await service.flush()
    expect(await readFile(path, 'utf8')).not.toMatch(/private-token|pending/)
    const reopened = new ProjectResults(new ProjectActivity(2000), vi.fn())
    await reopened.restore(path)
    const owns = vi.fn(async () => true)
    expect(await reopened.read('p', cwd, before.cursor, named, owns)).toMatchObject({
      reset: true, rows: [{ source: 'bot', status: 'failed', error: 'mismatch' }, agent],
    })
    expect(owns).toHaveBeenCalledWith(root, 'tree')
    expect((await reopened.read('p', root, 0, empty, allow)).rows).toEqual([])
    expect((await reopened.read('q', cwd, 0, empty, allow)).rows).toEqual([])
    expect((await reopened.read('p', cwd, 0, empty, async () => false)).rows).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('bounds terminal history independently of active jobs', async () => {
  const service = new ProjectResults(new ProjectActivity(), vi.fn())
  service.bind('p', cwd, 'active', { ...bot, status: 'running' })
  for (let i = 0; i < 257; i++) service.bind('p', cwd, 'check', { ...bot, id: String(i) })
  const { activeIds } = await service.read('p', cwd, 0, empty, allow)
  expect(activeIds).toHaveLength(257)
  expect(activeIds).not.toContain('job:0')
  expect(activeIds).toContain('job:256')
  expect(activeIds).toContain('job:one')
})

it('reports unreadable history without overwriting it or returning a success-only snapshot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aio-results-'))
  try {
    const path = join(root, 'state.json')
    await writeFile(path, '{"version":1,"receipts":[{}]}')
    const report = vi.fn()
    const service = new ProjectResults(new ProjectActivity(), vi.fn(), report)
    await service.restore(path)
    expect(report).toHaveBeenCalledOnce()
    service.bind('p', cwd, 'check', bot)
    await service.flush()
    await expect(service.read('p', cwd, 0, named, allow)).rejects.toThrow('could not be restored')
    expect(await readFile(path, 'utf8')).toBe('{"version":1,"receipts":[{}]}')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.each([
  ['running', 'running'], ['cancelled', 'interrupted'], ['idle', 'idle'],
  ['completed', 'completed'], ['failed', 'failed'],
] as const)('preserves Bot turn semantics for %s without inventing another generation', async (status, expected) => {
  const service = new ProjectResults(new ProjectActivity(100), vi.fn())
  service.bind('p', cwd, 'review', { ...bot, status })
  const { rows } = await service.read('p', cwd, 0, empty, allow)
  expect(rows).toMatchObject([{ source: 'bot', generation: 1, status: expected, canContinue: status !== 'running' }])
})
