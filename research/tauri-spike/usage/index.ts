import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { measurementFile } from './capture'
import { withDatabase } from './database'
import { reconcile } from './dedup'
import { scopedUsage, type UsageScope } from './scoped-usage'

export { recordUsage } from './capture'

import type { UsageApp, UsageQuery, UsageRequest, UsageResult, UsageSummary } from '../../../src/types/usage'
import { pricing } from './pricing'
import { beginPages, isDefaultUsageView, publishUsageSnapshot, readPage, snapshotPageSize } from './snapshot'
import { locations, sync } from './sync'

function empty(): UsageSummary {
  return { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, cacheHitRate: 0, costUsd: null, estimatedRequests: 0, unpricedRequests: 0 }
}
function add(summary: UsageSummary, row: UsageRequest) {
  summary.requests++
  summary.inputTokens += row.inputTokens
  summary.outputTokens += row.outputTokens
  summary.cacheReadTokens += row.cacheReadTokens
  summary.cacheWriteTokens += row.cacheWriteTokens
  summary.totalTokens += row.totalTokens
  summary.cacheHitRate = summary.cacheReadTokens / (summary.totalTokens - summary.outputTokens || 1)
  if (row.costUsd === null) summary.unpricedRequests++
  else summary.costUsd = (summary.costUsd ?? 0) + row.costUsd
  if (row.costSource === 'estimated') summary.estimatedRequests++
}
const hour = 3600000
const windows = { '24h': 24, '7d': 168, '30d': 720, all: Infinity }
function positive(n: number | undefined, fallback: number) {
  return n && n > 0 && Number.isSafeInteger(n) ? n : fallback
}

type Price = Awaited<ReturnType<typeof pricing>>

function priced(row: UsageRequest, price: Price): UsageRequest {
  if (!row.costIsPartial) return price(row)
  const estimate = price({ ...row, costUsd: null, costSource: 'unknown', costIsPartial: false })
  return estimate.costUsd === null ? row : estimate
}

function matchedCost(raw: UsageRequest, matched: unknown, price: Price): UsageRequest {
  const row = priced(raw, price)
  if (!matched || row.costSource === 'original') return row
  const other = priced(JSON.parse(String(matched)), price)
  if (other.costUsd === null || (row.costUsd !== null && (other.costSource !== 'original' || other.costIsPartial))) return row
  return { ...row, costUsd: other.costUsd, costSource: other.costSource, ...(other.costIsPartial && { costIsPartial: true }) }
}

// Only resolve files already indexed under the configured session roots.
function indexedSessions(db: DatabaseSync, scope: UsageScope, roots: Map<string, UsageApp>): UsageScope {
  const lookup = db.prepare('SELECT metadata FROM cursors WHERE path=?')
  return scope.map(entry => {
    if (entry.agent !== 'omp' || !isAbsolute(entry.session)) return entry
    const path = resolve(entry.session)
    const root = roots.get(dirname(dirname(path)))
    if (root !== 'omp' && root !== 'pi') return entry
    const cursor = lookup.get(path)
    if (!cursor) return entry
    const { complete, context } = JSON.parse(String(cursor.metadata))
    const id = context.session
    if (!complete || context.app !== 'omp' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)
      || !basename(path).endsWith('_' + id + '.jsonl')) return entry
    const verified = entry.cwd && isAbsolute(entry.cwd) && context.sessionCwd && isAbsolute(context.sessionCwd)
      && relative(entry.cwd, context.sessionCwd) === ''
    return { ...entry, session: id, path, excluded: entry.excluded || !verified }
  })
}

const timeline = `SELECT r.data,matched.data AS matched,coalesce(matched.path,r.path) AS nativePath FROM winners w INDEXED BY timeline
 CROSS JOIN requests r ON r.rowid=w.seq
 LEFT JOIN hidden h ON h.gateway=w.seq
 LEFT JOIN requests matched ON matched.rowid=h.seq
 WHERE w.ts BETWEEN ? AND ? AND NOT EXISTS(SELECT 1 FROM hidden WHERE seq=w.seq)
 AND NOT(w.app='grok-build' AND w.source='session' AND w.ts>?)
 ORDER BY w.ts DESC,w.id`

async function aggregate(db: DatabaseSync, price: Price, skippedFiles: number, q: UsageQuery, now: number, scope?: UsageScope, pages?: ReturnType<typeof beginPages>): Promise<UsageResult> {
  const project = scope && scopedUsage(scope, empty, add)
  const range = q.range ?? '24h'
  const start = range === 'all' ? Number.MIN_SAFE_INTEGER : now - windows[range] * hour
  const intervalMs = range === '24h' || range === '7d' ? hour : 24 * hour
  const page = positive(q.page, 1),
    pageSize = Math.min(200, positive(q.pageSize, 50))
  const offset = (page - 1) * pageSize
  const version = createHash('sha256').update(JSON.stringify([range, project ? pageSize : null, q.app, q.provider, q.model]))
  const items: UsageRequest[] = []
  const overview = empty()
  // Only the response itself scales with distinct dimensions. Spill intermediate groups to disk.
  db.exec(`CREATE TEMP TABLE groups(kind TEXT,k TEXT,n INTEGER,i INTEGER,o INTEGER,r INTEGER,w INTEGER,c REAL,e INTEGER,u INTEGER,PRIMARY KEY(kind,k)) WITHOUT ROWID;
 CREATE INDEX ranked ON groups(kind,(i+o+r+w) DESC,k);`)
  const merge = db.prepare(`INSERT INTO groups VALUES(?,?,?,?,?,?,?,?,?,?)
 ON CONFLICT(kind,k) DO UPDATE SET n=n+excluded.n,i=i+excluded.i,o=o+excluded.o,r=r+excluded.r,w=w+excluded.w,c=c+excluded.c,e=e+excluded.e,u=u+excluded.u`)
  const pending = new Map<string, { kind: string; key: string; s: UsageSummary }>()
  function group(kind: string, key: string, row?: UsageRequest) {
    const id = kind + key
    let entry = pending.get(id)
    if (!entry) {
      entry = { kind, key, s: empty() }
      pending.set(id, entry)
    }
    if (row) add(entry.s, row)
  }
  function flush() {
    for (const { kind, key, s } of pending.values())
      merge.run(kind, key, s.requests, s.inputTokens, s.outputTokens, s.cacheReadTokens, s.cacheWriteTokens, s.costUsd ?? 0, s.estimatedRequests, s.unpricedRequests)
    pending.clear()
  }
  const scan = db.prepare(timeline)
  let n = 0
  for (const item of scan.iterate(start, now, now - 60_000)) {
    if (++n % 512 === 0) {
      flush()
      await setImmediate()
    }
    const raw: UsageRequest = JSON.parse(String(item.data))
    const owner = project?.owner(raw, item.matched, item.nativePath)
    if (project && !owner) continue
    group('a', raw.app)
    group('p', raw.provider)
    group('m', raw.model)
    if ((q.app && q.app !== raw.app) || (q.provider && q.provider !== raw.provider) || (q.model && q.model !== raw.model)) continue
    const row = matchedCost(raw, item.matched, price)
    pages?.append(row)
    version.update(JSON.stringify([owner?.task, row]))
    if (owner) project?.include(owner, row)
    if (overview.requests >= offset && items.length < pageSize) items.push(row)
    add(overview, row)
    group('p', row.provider, row)
    group('m', row.model, row)
    group('t', String(Math.floor(row.timestamp / intervalMs) * intervalMs).padStart(16, '0'), row)
  }
  flush()
  const snapshot = version.digest('hex')
  if (q.snapshot !== undefined && q.snapshot !== snapshot && (project || !q.followLatest)) throw new Error('Usage changed. Restart at page 1.')
  const result: UsageResult = {
    snapshot,
    asOf: now,
    overview,
    intervalMs,
    skippedFiles: project ? 0 : skippedFiles,
    ...(project && { project: project.summary() }),
    options: { apps: [], providers: [], models: [] },
    trend: [],
    providers: [],
    models: [],
    requests: { items, page, pageSize, total: overview.requests },
  }
  for (const g of db.prepare('SELECT kind,k FROM groups ORDER BY kind,k').iterate()) {
    if (++n % 512 === 0) await setImmediate()
    if (g.kind === 'a') result.options.apps.push(g.k as UsageApp)
    if (g.kind === 'p') result.options.providers.push(String(g.k))
    if (g.kind === 'm') result.options.models.push(String(g.k))
  }
  for (const kind of ['t', 'p', 'm']) {
    const order = kind === 't' ? 'k' : '(i+o+r+w) DESC,k'
    for (const g of db.prepare(`SELECT * FROM groups WHERE kind=? AND n>0 ORDER BY ${order}`).iterate(kind)) {
      if (++n % 512 === 0) await setImmediate()
      const inputTokens = Number(g.i),
        outputTokens = Number(g.o),
        cacheReadTokens = Number(g.r),
        cacheWriteTokens = Number(g.w)
      const input = inputTokens + cacheReadTokens + cacheWriteTokens
      const summary = {
        requests: Number(g.n),
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        totalTokens: input + outputTokens,
        cacheHitRate: cacheReadTokens / (input || 1),
        costUsd: g.u === g.n ? null : Number(g.c),
        estimatedRequests: Number(g.e),
        unpricedRequests: Number(g.u),
      }
      if (kind === 't') result.trend.push({ timestamp: Number(g.k), ...summary })
      if (kind === 'p') result.providers.push({ provider: String(g.k), ...summary })
      if (kind === 'm') result.models.push({ model: String(g.k), ...summary })
    }
  }
  return result
}

export async function queryCleanUsage(profile: string, env = process.env, home = homedir(), clock = Date.now): Promise<UsageResult | null> {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(join(profile, 'usage', 'usage-v1.sqlite3'), { readOnly: true })
    // Pin the cleanliness checks and aggregation to the same WAL snapshot.
    db.exec('PRAGMA temp_store=FILE; PRAGMA mmap_size=33554432; BEGIN')
    const version = db.prepare('PRAGMA user_version').get()?.user_version
    if ((version !== 3 && version !== 4)
      || db.prepare('SELECT 1 FROM dirty LIMIT 1').get()
      || !db.prepare('SELECT 1 FROM cursors LIMIT 1').get()
      || db.prepare("SELECT 1 FROM cursors WHERE json_extract(metadata,'$.complete') IS NOT 1 LIMIT 1").get()) return null
    const asOf = clock()
    return await aggregate(db, await pricing(locations(env, home)), 0, { pageSize: snapshotPageSize }, asOf)
  } catch {
    return null
  } finally {
    db?.close()
  }
}

export function createUsageQuery(env = process.env, home = homedir(), clock = Date.now, profile = join(home, '.aio')) {
  const paths = locations(env, home)
  let ready = false
  let skipped = 0
  let queue = Promise.resolve()
  let price: Price
  return (q: UsageQuery = {}, scope?: UsageScope, recent?: (items: UsageRequest[]) => void): Promise<UsageResult> => {
    if (!scope && !q.refresh && q.snapshot) {
      const cached = readPage(profile, q)
      if (cached) return Promise.resolve(cached)
    }
    const task = queue.then(() =>
      withDatabase(profile, async (db, temporary) => {
        const syncing = !ready || temporary || q.refresh || !db.prepare('SELECT 1 FROM cursors LIMIT 1').get()
        if (syncing) {
          ready = false
          price = await pricing(paths)
          if (recent && !scope && q.refresh && isDefaultUsageView(q)) {
            const now = clock()
            await sync(db, paths.roots, measurementFile(profile), now)
            await reconcile(db)
            const rows = db.prepare(timeline + ' LIMIT ?').all(now - 24 * hour, now, now - 60_000, snapshotPageSize)
            if (rows.length) recent(rows.map(item => matchedCost(JSON.parse(String(item.data)), item.matched, price)))
          }
          skipped = await sync(db, paths.roots, measurementFile(profile))
          await reconcile(db)
          ready = !temporary
        }
        const sessions = scope && indexedSessions(db, scope, paths.roots)
        const pages = !scope && !temporary && q.pageSize === snapshotPageSize ? beginPages(db, q, syncing) : undefined
        if (syncing && !pages) db.exec('DROP TABLE IF EXISTS dashboard_pages')
        const result = await aggregate(db, price, skipped, q, clock(), sessions, pages)
        pages?.finish(result)
        if (!scope && q.refresh && isDefaultUsageView(q) && result.requests.pageSize >= snapshotPageSize && !skipped) {
          await publishUsageSnapshot(profile, result)
        }
        return result
      }),
    )
    queue = task.then(
      () => {},
      () => {
        ready = false
      },
    )
    return task
  }
}

// workbench-service <appDataPath> <resourceRoot> [mode]
const profile = process.argv[2] && isAbsolute(process.argv[2]) && process.argv[3] && isAbsolute(process.argv[3]) ? process.argv[2] : undefined
export const queryUsage = createUsageQuery(process.env, homedir(), Date.now, profile)
