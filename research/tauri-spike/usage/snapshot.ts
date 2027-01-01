import { randomUUID } from 'node:crypto'
import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { UsageQuery, UsageRequest, UsageResult } from '../../../src/types/usage'

export const snapshotPageSize = 25

export function isDefaultUsageView(q: UsageQuery) {
  return (q.range ?? '24h') === '24h' && (q.page ?? 1) === 1 && !q.app && !q.provider && !q.model
}

function viewKey(q: UsageQuery) {
  return JSON.stringify([q.range ?? '24h', q.app, q.provider, q.model])
}

// Keep the default dashboard and at most one other view. WAL readers can still
// page the previous, fully priced result while the next one is being built.
export function beginPages(db: DatabaseSync, q: UsageQuery, synced: boolean) {
  const slot = Number(!isDefaultUsageView({ ...q, page: 1 }))
  db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS dashboard_pages(slot INTEGER, page INTEGER, data TEXT NOT NULL,
      PRIMARY KEY(slot,page)) WITHOUT ROWID`)
  if (synced) db.exec('DELETE FROM dashboard_pages')
  else db.prepare('DELETE FROM dashboard_pages WHERE slot=?').run(slot)
  const insert = db.prepare('INSERT INTO dashboard_pages VALUES(?,?,?)')
  let page = 0
  const rows: UsageRequest[] = []
  function flush() {
    if (rows.length) insert.run(slot, ++page, JSON.stringify(rows))
    rows.length = 0
  }
  return {
    append(row: UsageRequest) {
      rows.push(row)
      if (rows.length === snapshotPageSize) flush()
    },
    finish(result: UsageResult) {
      flush()
      const { requests, ...summary } = result
      insert.run(slot, 0, JSON.stringify({ key: viewKey(q), summary }))
      db.exec('COMMIT')
    },
  }
}

export function readPage(profile: string, q: UsageQuery): UsageResult | undefined {
  let page = q.page ?? 1
  if (!q.snapshot || q.pageSize !== snapshotPageSize || !Number.isSafeInteger(page) || page < 1) return
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(join(profile, 'usage', 'usage-v1.sqlite3'), { readOnly: true })
    db.exec('BEGIN')
    const slot = Number(!isDefaultUsageView({ ...q, page: 1 }))
    const lookup = db.prepare('SELECT data FROM dashboard_pages WHERE slot=? AND page=?')
    const header = lookup.get(slot, 0)
    if (!header) return
    const { key, summary } = JSON.parse(String(header.data))
    if (key !== viewKey(q) || (!q.followLatest && summary.snapshot !== q.snapshot)) return
    const total = summary.overview.requests
    if (q.followLatest) page = Math.min(page, Math.max(1, Math.ceil(total / snapshotPageSize)))
    const data = lookup.get(slot, page)
    const items = data ? JSON.parse(String(data.data)) : []
    if (items.length !== Math.max(0, Math.min(snapshotPageSize, total - (page - 1) * snapshotPageSize))) return
    return { ...summary, requests: { page, items, total, pageSize: snapshotPageSize } }
  } catch {
    // Older profiles and incomplete caches fall back to the checked query.
    return
  } finally {
    db?.close()
  }
}

function snapshotFile(profile: string) {
  return join(profile, 'usage', 'snapshot-v1.json')
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function timestamp(value: unknown): value is number {
  return finite(value) && Number.isSafeInteger(value) && value > 0
}

function tokens(value: Record<string, unknown>) {
  return [value.inputTokens, value.outputTokens, value.cacheReadTokens, value.cacheWriteTokens, value.totalTokens].every(finite)
    && (value.costUsd === null || finite(value.costUsd))
}

function summary(value: unknown): value is Record<string, unknown> {
  return record(value) && tokens(value)
    && [value.requests, value.cacheHitRate, value.estimatedRequests, value.unpricedRequests].every(finite)
}

function strings(value: unknown) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isSnapshot(value: unknown): value is UsageResult {
  if (!record(value)) return false
  const { asOf, intervalMs, skippedFiles, overview, options, trend, providers, models, requests } = value
  return timestamp(asOf) && intervalMs === 3_600_000 && finite(skippedFiles) && summary(overview)
    && record(options) && [options.apps, options.providers, options.models].every(strings)
    && Array.isArray(trend) && trend.every((item) => summary(item) && timestamp(item.timestamp))
    && Array.isArray(providers) && providers.every((item) => summary(item) && typeof item.provider === 'string')
    && Array.isArray(models) && models.every((item) => summary(item) && typeof item.model === 'string')
    && record(requests) && requests.page === 1 && requests.pageSize === snapshotPageSize
    && finite(requests.total) && requests.total === overview.requests
    && Array.isArray(requests.items) && requests.items.length === Math.min(requests.total, snapshotPageSize)
    && requests.items.every((item) => record(item) && tokens(item) && timestamp(item.timestamp)
      && [item.id, item.app, item.provider, item.model, item.source, item.costSource].every((field) => typeof field === 'string'))
}

export async function readUsageSnapshot(profile: string, env?: NodeJS.ProcessEnv, home?: string, clock?: () => number): Promise<UsageResult | null> {
  try {
    const data: unknown = JSON.parse(await readFile(snapshotFile(profile), 'utf8'))
    if (isSnapshot(data)) return data
  } catch {
    // A missing, unreadable or partially corrupted cache can fall back to SQLite.
  }
  const { queryCleanUsage } = await import('./index')
  return queryCleanUsage(profile, env, home, clock)
}

export async function publishUsageSnapshot(profile: string, result: UsageResult) {
  const file = snapshotFile(profile)
  const temporary = `${file}.${randomUUID()}.tmp`
  const requests = { ...result.requests, pageSize: snapshotPageSize, items: result.requests.items.slice(0, snapshotPageSize) }
  try {
    await writeFile(temporary, JSON.stringify({ ...result, requests }), { flag: 'wx', mode: 0o600 })
    await rename(temporary, file)
  } catch {
    // A snapshot is optional. Keep the prior file and return the refreshed result.
    await unlink(temporary).catch(() => {})
  }
}
