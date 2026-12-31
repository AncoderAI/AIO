import { describe, expect, it, vi } from 'vitest'
import type { UsageResult } from '../../src/types/usage'
import { projectUsageAdapter } from '../../research/tauri-spike/project-bot-adapter'
import type { ProjectUsage } from '../../research/tauri-spike/project-bot/contracts'
import type { UsageScope } from '../../research/tauri-spike/usage/scoped-usage'
import { projectUsage } from '../../research/tauri-spike/project-bot/usage'

const request = { tool: 'usage', action: 'query', task: 'build' }
const result: UsageResult = {
  options: { apps: [], providers: [], models: [] },
  overview: {
    requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    totalTokens: 0, cacheHitRate: 0, costUsd: null, estimatedRequests: 0, unpricedRequests: 0,
  },
  intervalMs: 1, trend: [], providers: [], models: [], skippedFiles: 0,
  requests: { page: 1, pageSize: 50, total: 0, items: [] },
}

function fixture() {
  const controller = new AbortController()
  const rows: UsageScope = [
    { task: 'build', agent: 'omp', session: 'one', cwd: '/tree', generation: 2 },
    { task: 'test', agent: 'codex', session: 'two', generation: 1 },
    { task: '', agent: 'omp', session: 'other', generation: 0, foreign: true },
  ]
  const sessions = vi.fn(async () => rows)
  const authorize = vi.fn(async () => {})
  const query = vi.fn(async () => result)
  const run = (data: Record<string, unknown> = request) =>
    projectUsageAdapter(data, 'guide', controller.signal, { sessions, authorize, query })
  return { run, rows, controller, sessions, authorize, query }
}

describe.each(['adapter', 'stand-in'])('project usage %s', mode => {
  it('passes the same normalized query and task without exposing host scope', async () => {
    const { run, query, rows } = fixture()
    const read = vi.fn<ProjectUsage>(async () => result)
    const value = mode === 'adapter' ? await run() : await projectUsage(request, 'guide', read)
    expect(value).toEqual(result)
    const normalized = { range: '24h', page: 1, pageSize: 50, refresh: true }
    if (mode === 'stand-in') expect(read).toHaveBeenCalledWith(normalized, 'build')
    else expect(query).toHaveBeenCalledWith(normalized, rows.map((row, i) => ({ ...row, excluded: i !== 0 })))
  })

  it.each([new Error('worker failed'), new DOMException('cancelled', 'AbortError')])('propagates %s', async error => {
    const { run, query, controller } = fixture()
    if (error.name === 'AbortError') controller.abort(error)
    else query.mockRejectedValueOnce(error)
    const pending = mode === 'adapter' ? run() : projectUsage(request, 'guide', async () => { throw error })
    await expect(pending).rejects.toBe(error)
  })
})

it('validates fields even for help and rejects invalid actions and pagination before reading sessions', async () => {
  const { run, sessions } = fixture()
  await expect(run({ tool: 'usage', action: 'help' })).resolves.toEqual({ instructions: 'guide' })
  for (const patch of [
    { projectId: 'other' }, { ownerId: 'other' }, { action: 'help', cwd: '/other' }, { action: 'write' },
    { page: 2 }, { pageSize: 201 }, { snapshot: 'bad' }, { task: ' ' }, { range: '1y' },
  ]) await expect(run({ ...request, ...patch })).rejects.toThrow(TypeError)
  expect(sessions).not.toHaveBeenCalled()
})

it('rejects a revoked grant after the worker returns', async () => {
  const { run, authorize, query } = fixture()
  query.mockImplementationOnce(async () => {
    authorize.mockRejectedValueOnce(new Error('revoked'))
    return result
  })
  await expect(run()).rejects.toThrow('revoked')
})

it('detects replacement even when the session source mutates the same row', async () => {
  const { run, rows, query } = fixture()
  query.mockImplementationOnce(async () => {
    rows[0].cwd = '/replacement'
    return result
  })
  await expect(run()).rejects.toThrow('Project usage scope changed')
})

it.each([1, 2])('honors cancellation during session read %i', async phase => {
  const { run, sessions, controller, rows, query } = fixture()
  sessions.mockImplementation(async () => {
    if (sessions.mock.calls.length === phase) controller.abort()
    return rows
  })
  await expect(run()).rejects.toMatchObject({ name: 'AbortError' })
  expect(query).toHaveBeenCalledTimes(phase - 1)
})
