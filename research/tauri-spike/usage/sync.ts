import { createReadStream, type Stats } from 'node:fs'
import { opendir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type { UsageApp, UsageRequest } from '../../../src/types/usage'
import { type Context, grokTurn, parseLine } from './parse'
import { parseMeasurement } from './capture'

export function locations(env: NodeJS.ProcessEnv = process.env, home = homedir()) {
  const codex = env.CODEX_HOME?.trim() || join(home, '.codex')
  const claude = env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude')
  const profile = (env.OMP_PROFILE || env.PI_PROFILE)?.trim()
  const root = resolve(home, env.PI_CONFIG_DIR?.trim() || '.omp')
  const custom = env.PI_CODING_AGENT_DIR?.trim()
  const omp = env.OMP_AGENT_DIR?.trim() || (profile && profile !== 'default' ? join(root, 'profiles', profile, 'agent') : custom || join(root, 'agent'))
  const pi = custom || join(home, '.pi', 'agent')
  const shared = env.PI_CODING_AGENT_SESSION_DIR?.trim()
  const grok = env.GROK_HOME?.trim() || join(home, '.grok')
  const roots = new Map<string, UsageApp>([
    [resolve(grok, 'sessions'), 'grok-build'],
    [resolve(grok, 'archived_sessions'), 'grok-build'],
    [resolve(codex, 'sessions'), 'codex'],
    [resolve(codex, 'archived_sessions'), 'codex'],
    [resolve(claude, 'projects'), 'claude'],
    [resolve(env.OMP_SESSION_DIR?.trim() || shared || join(omp, 'sessions')), 'omp'],
    // In a shared store the OMP title record switches the parser to OMP.
    [resolve(shared || join(pi, 'sessions')), 'pi'],
  ])
  return { roots, omp, pi }
}

import type { DatabaseSync } from 'node:sqlite'
import { transaction } from './database'
interface Cursor {
  ino: number
  size: number
  mtime: number
  offset: number
  context: Context
  ordinal: number
  complete: boolean
  headerChecked?: boolean
  codex?: boolean
  seed?: Pick<Context, 'cumulative' | 'generation'>
  preview?: Context
}

export async function sync(db: DatabaseSync, roots: Map<string, UsageApp>, measurements: string, recentAt?: number) {
  db.exec('CREATE TEMP TABLE seen(path TEXT PRIMARY KEY) WITHOUT ROWID')
  const mark = db.prepare('INSERT OR IGNORE INTO seen VALUES(?)')
  const lookup = db.prepare('SELECT metadata FROM cursors WHERE path=?')
  const save = db.prepare('INSERT INTO cursors VALUES(?,?) ON CONFLICT(path) DO UPDATE SET metadata=excluded.metadata')
  const insert = db.prepare('INSERT INTO requests(path,ordinal,data,id,tokens,priced,ts,source,app,rid,fingerprint) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
  const erase = db.prepare('DELETE FROM requests WHERE rowid IN (SELECT rowid FROM requests WHERE path=? AND ordinal>=? LIMIT 256)')
  const forget = db.prepare('DELETE FROM cursors WHERE path=?')
  db.exec('CREATE TEMP TABLE changed(session TEXT PRIMARY KEY, earliest INTEGER) WITHOUT ROWID')
  const changed = db.prepare(`INSERT INTO changed VALUES(?,?)
    ON CONFLICT(session) DO UPDATE SET earliest=min(earliest,excluded.earliest)`)
  const parentChanged = db.prepare('SELECT 1 FROM changed WHERE session=? AND earliest<=?')
  const snapshot = db.prepare('SELECT 1 FROM requests WHERE id=? AND ts<=? LIMIT 1')
  function replay(parent: string, key: string, time: number) {
    return !!snapshot.get(`codex:${parent}:${key}`, time)
  }
  let skippedFiles = 0

  async function clear(path: string) {
    const saved = lookup.get(path)
    if (saved) {
      const old: Cursor = JSON.parse(String(saved.metadata))
      if (old.codex) changed.run(old.context.session, Number.MIN_SAFE_INTEGER)
    }
    forget.run(path)
    while (erase.run(path, 0).changes) await setImmediate()
  }

  // Defer large backfills intact. A byte tail without its parser context
  // would corrupt cumulative counters and fork attribution.
  let previewBudget = 2 * 1024 * 1024
  const discoveryDeadline = performance.now() + 300
  async function read(path: string, app: UsageApp, capture = false, rebuild?: { seed?: Cursor['seed'] }, info?: Stats) {
    const { ino, size, mtimeMs: mtime } = info ?? await stat(path)
    mark.run(path)
    const saved = lookup.get(path)
    const codex = app === 'codex' && !capture
    const cached: Cursor | undefined = saved && JSON.parse(String(saved.metadata))
    // Older OMP cursors did not retain the session header's workspace.
    const missingHeader = cached?.context.app === 'omp' && !cached.headerChecked && !capture
    const old = rebuild || missingHeader || (codex && !cached?.codex) ? undefined : cached
    if (old?.complete && old.ino === ino && old.size === size && old.mtime === mtime) return
    const resume = old && old.ino === ino && (size > old.size || (!old.complete && size === old.size && mtime === old.mtime))
    if (recentAt !== undefined && !rebuild) {
      const bytes = size - (resume ? old.offset : 0)
      if (bytes > previewBudget) return
      previewBudget -= bytes
    }
    if (!resume) await clear(path)
    const cursor: Cursor = resume
      ? { ...old, size, mtime, complete: false, preview: undefined }
      : {
          ino,
          size,
          mtime,
          offset: 0,
          ordinal: 0,
          complete: false,
          headerChecked: app === 'omp' || app === 'pi' || undefined,
          codex: codex || undefined,
          seed: rebuild?.seed,
          context: { app, session: app === 'grok-build' ? basename(dirname(path)) : basename(path, '.jsonl'), ...rebuild?.seed },
        }
    const batch: UsageRequest[] = []
    // Appends after the fork cannot affect the child's replay prefix.
    let earliest = resume && !old.preview ? Number.MAX_SAFE_INTEGER : Number.MIN_SAFE_INTEGER
    let checkpoint = cursor.offset
    let first = true
    function commit(tail?: UsageRequest) {
      transaction(db, () => {
        // The saved ordinal excludes any preview of an unterminated line.
        if (first && resume) erase.run(path, cursor.ordinal)
        first = false
        function write(row: UsageRequest, ordinal: number) {
          if (codex) earliest = Math.min(earliest, row.timestamp)
          const fp = JSON.stringify([row.app, row.model, row.inputTokens, row.outputTokens, row.cacheReadTokens, row.cacheWriteTokens])
          insert.run(path, ordinal, JSON.stringify(row), row.id, row.totalTokens, Number(row.costUsd !== null), row.timestamp, row.source, row.app, row.requestId ?? null, fp)
        }
        for (const row of batch) write(row, cursor.ordinal++)
        if (tail) write(tail, cursor.ordinal)
        save.run(path, JSON.stringify(cursor))
      })
      batch.length = 0
      checkpoint = cursor.offset
    }

    const parts: Buffer[] = []
    let bytes = 0
    const limit = (app === 'grok-build' ? 8 : 4) * 1024 * 1024
    if (size > cursor.offset) {
      const stream = createReadStream(path, { start: cursor.offset, end: size - 1, highWaterMark: 64 * 1024 })
      for await (const chunk of stream) {
        const buffer: Buffer = chunk
        let start = 0
        while (start < buffer.length) {
          const end = buffer.indexOf(10, start)
          const part = buffer.subarray(start, end < 0 ? buffer.length : end)
          bytes += part.length
          if (bytes <= limit) parts.push(part)
          if (end < 0) break
          if (bytes <= limit) {
            const line = parts.length === 1 ? part.toString() : Buffer.concat(parts).toString()
            if (app === 'grok-build') {
              const turn = grokTurn(line, cursor.context.session, cursor.offset)
              if (batch.length + turn.length > 256) {
                commit()
                await setImmediate()
              }
              for (const row of turn) batch.push(row)
            } else {
              const row = capture ? parseMeasurement(line) : parseLine(line, cursor.context, replay)
              if (row) batch.push(row)
            }
          }
          cursor.offset += bytes + 1
          bytes = 0
          parts.length = 0
          start = end + 1
          if (batch.length >= 256 || cursor.offset - checkpoint >= 1024 * 1024) {
            commit()
            await setImmediate()
          }
        }
      }
    }
    if (cursor.offset + bytes !== size) throw new Error('Usage log changed during read')
    const preview = { ...cursor.context }
    const tail = bytes && bytes <= limit && !capture && app !== 'grok-build' ? parseLine(Buffer.concat(parts).toString(), preview, replay) : undefined
    if (codex && bytes) cursor.preview = preview
    cursor.complete = true
    commit(tail)
    if (codex) changed.run(preview.session, earliest)
  }

  function failed(error: unknown) {
    const code = (error as NodeJS.ErrnoException).code
    if (code?.startsWith('ERR_SQLITE')) throw error
    if (code !== 'ENOENT') skippedFiles++
  }

  async function visit(path: string, app: UsageApp, depth = Infinity) {
    try {
      const files: string[] = []
      const newest: { path: string; info: Stats }[] = []
      async function batch() {
        // Overlap filesystem metadata reads, keeping parser and SQLite writes serial.
        const stats = await Promise.allSettled(files.map(file => stat(file)))
        for (const [i, info] of stats.entries()) {
          if (info.status === 'rejected') failed(info.reason)
          else if (recentAt !== undefined) newest.push({ path: files[i], info: info.value })
          else await read(files[i], app, false, undefined, info.value).catch(failed)
        }
        if (newest.length) newest.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs).splice(6)
        files.length = 0
      }
      for await (const entry of await opendir(path)) {
        if (recentAt !== undefined && performance.now() >= discoveryDeadline) break
        const file = join(path, entry.name)
        if (entry.isDirectory()) {
          if (!depth) continue
          if (recentAt !== undefined) files.push(file)
          else {
            if (files.length) await batch()
            await visit(file, app)
          }
        } else if (entry.isFile() && (app === 'grok-build' ? entry.name === 'updates.jsonl' : entry.name.endsWith('.jsonl'))) {
          files.push(file)
        }
        if (files.length === 32) await batch()
      }
      if (files.length) await batch()
      for (const item of newest) {
        if (item.info.isDirectory()) await visit(item.path, app, depth - 1)
        else await read(item.path, app, false, undefined, item.info).catch(failed)
      }
    } catch (error) {
      failed(error)
    }
  }
  if (recentAt === undefined) {
    for (const [path, app] of roots) await visit(path, app)
    await read(measurements, 'codex', true).catch(failed)
  } else {
    // Resume the active logs before walking historical directories. Never prune
    // unseen cursors during this pass. Also probe new sessions in recent folders.
    await read(measurements, 'codex', true).catch(failed)
    const active = db.prepare(`SELECT r.path FROM winners w INDEXED BY timeline
      CROSS JOIN requests r ON r.rowid=w.seq ORDER BY w.ts DESC,w.id LIMIT 64`).all()
    for (const path of new Set(active.map(row => String(row.path)))) {
      if (path === measurements) continue
      for (const [root, app] of roots) {
        if (path.startsWith(root + sep)) {
          await read(path, app).catch(failed)
          break
        }
      }
    }
    const date = new Date(recentAt)
    const day = [String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')]
    for (const [root, app] of roots) {
      if (basename(root) === 'archived_sessions') continue
      if (app === 'codex') await visit(join(root, ...day), app, 0)
      await visit(root, app, app === 'codex' ? 0 : 1)
    }
  }
  if (recentAt === undefined) {
    db.exec('CREATE TEMP TABLE obsolete AS SELECT path FROM cursors EXCEPT SELECT path FROM seen')
    for (const row of db.prepare('SELECT path FROM obsolete').iterate()) await clear(String(row.path))
  }
  // Directory order is arbitrary across active and archived logs. Sort compact
  // cursor metadata on disk, keeping only the preceding page in memory.
  if (db.prepare('SELECT 1 FROM changed LIMIT 1').get()) {
    db.exec(`CREATE TEMP TABLE pages AS
      SELECT path, json_extract(metadata,'$.context.session') AS session, json_extract(metadata,'$.context.parent') AS parent,
        coalesce(json_extract(metadata,'$.preview.started'),json_extract(metadata,'$.context.started')) AS started
      FROM cursors WHERE json_extract(metadata,'$.codex')=1;
      CREATE TEMP TABLE affected AS SELECT session FROM changed UNION
      SELECT session FROM pages
      WHERE parent IN (SELECT session FROM changed)`)
    let previous: Context | undefined
    for (const page of db.prepare('SELECT path FROM pages WHERE session IN (SELECT session FROM affected) ORDER BY session,started,path').iterate()) {
      const path = String(page.path)
      let cursor: Cursor = JSON.parse(String(lookup.get(path)?.metadata))
      const context = cursor.preview ?? cursor.context
      const seed = previous?.session === context.session && previous.cumulative
        ? { cumulative: previous.cumulative, generation: previous.generation }
        : undefined
      if (JSON.stringify(seed) !== JSON.stringify(cursor.seed) || (context.parent && parentChanged.get(context.parent, context.started ?? 0))) {
        await read(path, 'codex', false, { seed })
        cursor = JSON.parse(String(lookup.get(path)?.metadata))
      }
      previous = cursor.preview ?? cursor.context
    }
    db.exec('DROP TABLE pages; DROP TABLE affected')
  }
  db.exec('DROP TABLE changed; DROP TABLE seen')
  return skippedFiles
}
