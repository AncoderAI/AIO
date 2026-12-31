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
