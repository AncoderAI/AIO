import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createUsageQuery, recordUsage } from '../../research/tauri-spike/usage'
import { readUsageSnapshot } from '../../research/tauri-spike/usage/snapshot'
import * as usageSync from '../../research/tauri-spike/usage/sync'
import { createUsageWorker } from '../../research/tauri-spike/usage/usage-worker-client'

const now = Date.parse('2026-12-23T12:30:00Z')
let home: string
let profile: string
let snapshot: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aio-usage-snapshot-'))
  profile = join(home, 'profile')
  snapshot = join(profile, 'usage', 'snapshot-v1.json')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(home, { recursive: true, force: true, maxRetries: 5 })
})

const query = () => createUsageQuery({}, home, () => now, profile)
const read = () => readUsageSnapshot(profile, {}, home, () => now)
const measurement = (id: string) => recordUsage(profile, {
  id, timestamp: now, app: 'claude', provider: 'proxy', model: 'fixture', source: 'gateway',
  inputTokens: 42, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0,
})

it('publishes only the default first 25 items and preserves the previous result on refresh failure', async () => {
  const usage = query()
  for (let i = 0; i < 27; i++) await measurement(String(i))
  const fresh = await usage({ refresh: true })
  expect(fresh.requests.items).toHaveLength(27)
  const saved = await read()
  expect(saved).toEqual({
    ...fresh,
    asOf: now,
    requests: { ...fresh.requests, pageSize: 25, items: fresh.requests.items.slice(0, 25) },
  })
  const bytes = await readFile(snapshot, 'utf8')
  await usage({ refresh: true, range: '7d', provider: 'proxy', page: 2 })
  expect(await readFile(snapshot, 'utf8')).toBe(bytes)
  vi.spyOn(usageSync, 'sync').mockRejectedValueOnce(new Error('refresh failed'))
  await measurement('new')
  await expect(usage({ refresh: true, pageSize: 25 })).rejects.toThrow('refresh failed')
  expect(await read()).toEqual(saved)
  expect(await readFile(snapshot, 'utf8')).toBe(bytes)
  expect((await usage({ refresh: true, pageSize: 25 })).overview.requests).toBe(28)
  expect((await read())?.overview.requests).toBe(28)
})

it('reads missing or damaged snapshots from a clean database and keeps deduplication and costs consistent', async () => {
  expect(await read()).toBeNull()
  const dir = join(home, '.claude', 'projects')
  await mkdir(dir, { recursive: true })
  const log = join(dir, 'session.jsonl')
  await writeFile(log, `${JSON.stringify({
    type: 'assistant', timestamp: now, costUSD: 0.02,
    message: { id: 'exact', model: 'fixture', usage: { input_tokens: 42, output_tokens: 2 } },
  })}\n`)
  await measurement('exact')
  const expected = await query()({ pageSize: 25 })
  expect(expected.overview.requests).toBe(1)
  expect(expected.requests.items[0].source).toBe('gateway')
  await appendFile(log, '\n')
  for (const corrupt of [undefined, '{', '{"asOf":1,"requests":{"items":[]}}']) {
    if (corrupt !== undefined) await writeFile(snapshot, corrupt)
    expect(await read()).toEqual({ ...expected, asOf: now })
  }
  const db = new DatabaseSync(join(profile, 'usage', 'usage-v1.sqlite3'))
  try {
    db.exec('INSERT INTO dirty VALUES(1)')
    expect(await read()).toBeNull()
    db.exec("DELETE FROM dirty; UPDATE cursors SET metadata=json_set(metadata,'$.complete',json('false'))")
    expect(await read()).toBeNull()
  } finally {
    db.close()
  }
})

it('shares an in-flight default refresh and sends distinct and later queries separately', async () => {
  const entry = join(home, 'worker.cjs')
  await writeFile(entry, `
    let count = 0
    process.on('message', ({ id, query }) => {
      const requests = ++count
      setTimeout(() => process.send({ id, result: { overview: { requests }, query } }), 25)
    })
  `)
  const worker = createUsageWorker(entry)
  try {
    const [first, duplicate, filtered, paged] = await Promise.all([
      worker.query({ refresh: true, pageSize: 25 }),
      worker.query({ refresh: true, range: '24h', page: 1, pageSize: 25 }),
      worker.query({ refresh: true, pageSize: 25, provider: 'proxy' }),
      worker.query({ refresh: true, pageSize: 25, page: 2 }),
    ])
    expect([first, duplicate, filtered, paged].map((x) => x.overview.requests)).toEqual([1, 1, 2, 3])
    expect((await worker.query({ refresh: true, pageSize: 25 })).overview.requests).toBe(4)
  } finally {
    worker.close()
  }
})

it('replays pending reads once on disconnect, but never retries an application error or close', async () => {
  const entry = join(home, 'disconnect.cjs')
  const log = join(home, 'calls')
  await writeFile(entry, `
    const fs = require('node:fs')
    const log = ${JSON.stringify(log)}
    process.on('message', ({ id, query, scope }) => {
      fs.appendFileSync(log, 'x')
      if (fs.statSync(log).size === 1 || query.page === 3) return process.disconnect()
      if (query.page === 4) return
      process.send(query.page === 2 ? { id, error: 'bad query' } : { id, result: { query, scope } })
    })
  `)
  const worker = createUsageWorker(entry)
  try {
    const scope = [{ task: 't', session: 's', agent: 'pi', generation: 1 }]
    await expect(worker.query({ page: 1 }, scope)).resolves.toEqual({ query: { page: 1 }, scope })
    await expect(worker.query({ page: 2 })).rejects.toThrow('bad query')
    await expect(worker.query({ page: 3 })).rejects.toThrow(/Usage worker/)
    expect(await readFile(log, 'utf8')).toBe('xxxxx')
    const pending = worker.query({ page: 4 })
    worker.close()
    await expect(pending).rejects.toThrow('Workbench closed')
  } finally {
    worker.close()
  }
})

it('pages a fixed 296-page view both ways during refresh and after idle restart without scanning', async () => {
  const dir = join(home, '.claude', 'projects')
  await mkdir(dir, { recursive: true })
  const log = join(dir, 'session.jsonl')
  const line = (i: number) => JSON.stringify({
    type: 'assistant', timestamp: now - 7400 + i,
    message: { id: String(i), model: 'demo', usage: { input_tokens: 1 } },
  }) + '\n'
  await writeFile(log, Array.from({ length: 7400 }, (_, i) => line(i)).join(''))
  const usage = query()
  const first = await usage({ refresh: true, pageSize: 25 })
  const page = (page: number) => ({ page, pageSize: 25, snapshot: first.snapshot })
  const original = usageSync.sync
  const scan = vi.spyOn(usageSync, 'sync')
  const second = await query()(page(2))
  expect(scan.mock.calls.length).toBe(0)
  expect(second.requests.items[0].timestamp).toBe(now - 26)
  expect(second.overview).toEqual(first.overview)
  expect((await usage(page(296))).requests.items.at(-1)?.timestamp).toBe(now - 7400)
  await appendFile(log, line(7400))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  scan.mockImplementationOnce(async (...args) => {
    await gate
    return original(...args)
  })
  const refresh = usage({ refresh: true, pageSize: 25 })
  try {
    expect(await usage(page(1))).toEqual(first)
  } finally {
    release()
  }
  const fresh = await refresh
  expect(fresh.overview.requests).toBe(7401)
  const previous = await query()({ ...page(1), followLatest: true })
  expect(previous).toEqual(fresh)
  expect(scan.mock.calls.length).toBe(1)
  await expect(usage(page(2))).rejects.toThrow(/Restart/)
})

it('previews new and appended sessions with matched gateway cost before importing history', async () => {
  const dir = join(home, '.claude', 'projects', 'project')
  await mkdir(dir, { recursive: true })
  const log = join(dir, 'session.jsonl')
  const line = (id: string, timestamp: number) => JSON.stringify({
    type: 'assistant', timestamp, costUSD: 0.25,
    message: { id, model: 'fixture', usage: { input_tokens: 42, output_tokens: 2 } },
  }) + '\n'
  await writeFile(log, line('first', now - 3000))
  const usage = query()
  await usage({ refresh: true, pageSize: 25 })
  await appendFile(log, line('second', now - 2000))
  await writeFile(join(dir, 'new.jsonl'), line('new', now - 1000))
  await measurement('new')
  await writeFile(join(dir, 'backfill.jsonl'), ' '.repeat(3 * 1024 * 1024) + '\n' + line('history', now - 4000))
  const preview = vi.fn()
  const result = await usage({ refresh: true, pageSize: 25 }, undefined, preview)
  expect(preview).toHaveBeenCalledOnce()
  expect(preview.mock.calls[0][0]).toEqual(result.requests.items.slice(0, 3))
  expect(result.requests.items[0]).toMatchObject({ source: 'gateway', costUsd: 0.25, timestamp: now })
  expect(result.overview).toMatchObject({ requests: 4, totalTokens: 176, costUsd: 1 })
  expect(await read()).toEqual(result)
  const filtered = await usage({ provider: 'proxy', pageSize: 25 })
  expect(await usage({ page: 1, pageSize: 25, provider: 'proxy', snapshot: filtered.snapshot })).toEqual(filtered)
  await expect(usage({ page: 1, pageSize: 25, model: 'unrelated', snapshot: filtered.snapshot })).rejects.toThrow(/Restart/)
})
