import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  type PackageChange, type PackageTicket, type ProjectPackages, parsePackage,
} from '../../contracts/plugins/packages'
import { packageId, resolvePackages } from './resolve'

export function packageDigest(json: string) {
  if (typeof json !== 'string' || json.length > 262144 || Buffer.from(json).toString() !== json) throw Error('Invalid JSON input')
  return createHash('sha256').update(json, 'utf8').digest('hex')
}

// A dedicated host-owned database. No package paths, migrations or external cleanup jobs.
const schema = `
  CREATE TABLE catalog(format INTEGER, min_writer INTEGER, committed INTEGER);
  INSERT INTO catalog VALUES(1, 1, 1);
  CREATE TABLE artifacts(
    digest TEXT PRIMARY KEY, identity TEXT UNIQUE NOT NULL,
    generation TEXT NOT NULL, json TEXT
  );
  CREATE TABLE bindings(
    project TEXT NOT NULL, digest TEXT NOT NULL REFERENCES artifacts(digest),
    PRIMARY KEY(project, digest)
  );
  CREATE INDEX bound_digest ON bindings(digest);
  CREATE TABLE resolutions(project TEXT PRIMARY KEY, locks TEXT NOT NULL);
  CREATE TABLE holds(
    digest TEXT NOT NULL REFERENCES artifacts(digest), owner TEXT NOT NULL,
    PRIMARY KEY(digest, owner)
  );
`

function validKey(key: string) {
  if (typeof key !== 'string' || !key.trim() || key.includes('\0') || Buffer.from(key).toString() !== key) throw Error('Invalid key')
}

export interface StaticCommit {
  expectedEpoch: number
  opId: string
  requestHash: string
  check(): void
}

export interface StaticReceipt {
  epoch: number
  bound: string[]
  removed: string[]
  retained: string[]
}

const staticSchema = `
  UPDATE catalog SET format=2, min_writer=2;
  CREATE TABLE static_epochs(project TEXT PRIMARY KEY, epoch INTEGER NOT NULL, snapshot TEXT NOT NULL);
  CREATE TABLE static_ops(project TEXT NOT NULL, opId TEXT NOT NULL, requestHash TEXT NOT NULL,
    result TEXT NOT NULL, epoch INTEGER NOT NULL, PRIMARY KEY(project,opId));
  CREATE TABLE static_policy(version INTEGER PRIMARY KEY, digest TEXT NOT NULL);
  CREATE TABLE static_isolation(project TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(project,digest));
`

export function openPackages(db: DatabaseSync, trusted: ReadonlySet<string>) {
  return createCatalog(db, trusted).legacy
}

export function openStaticPackages(db: DatabaseSync, trusted: ReadonlySet<string>, validate: (json: string) => void) {
  return createCatalog(db, trusted, validate).dynamic
}

function createCatalog(db: DatabaseSync, trusted: ReadonlySet<string>, validate?: (json: string) => void) {
  // Pin the writer version at open. An explicit G1 migration fences older handles.
  const migrated = validate && db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='static_origin'").get()
  const format = validate ? (migrated ? 3 : 2) : 1
  function transaction<T>(write: boolean, fn: () => T): T {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  const empty = () => !db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()
  if (empty()) transaction(true, () => {
    if (empty()) db.exec(schema + (validate ? staticSchema : ''))
  })

  function compatible() {
    try {
      const rows = db.prepare('SELECT format, min_writer, committed FROM catalog').all()
      return rows.length === 1 && rows[0].format === format && rows[0].min_writer === format && rows[0].committed === 1
    } catch {
      return false
    }
  }

  function guard() {
    if (!compatible()) throw Error('Package catalog is read-only')
  }

  function write<T>(fn: () => T) {
    guard()
    return transaction(true, () => {
      guard()
      return fn()
    })
  }

  function inspect(json: string) {
    const digest = packageDigest(json)
    if (!trusted.has(digest)) throw Error('Untrusted resource')
    validate?.(json)
    return { digest, manifest: parsePackage(json) }
  }

  function project(id: string, omit?: ReadonlySet<string>): ProjectPackages {
    validKey(id)
    const excluded = omit?.size ? ' AND digest NOT IN (SELECT value FROM json_each(?))' : ''
    const packages = db.prepare(`
      SELECT digest, json FROM bindings JOIN artifacts USING(digest) WHERE project=?
    ` + excluded).all(id, ...(excluded ? [JSON.stringify([...omit!])] : [])).map(row => {
      if (typeof row.json !== 'string') throw Error('Missing artifact')
      const binding = inspect(row.json)
      if (binding.digest !== row.digest) throw Error('Corrupt artifact')
      return binding
    })
    packages.sort((a, b) => packageId(a).localeCompare(packageId(b), 'en'))
    const row = db.prepare('SELECT locks FROM resolutions WHERE project=?').get(id)
    if (packages.length && !row) throw Error('Missing locks')
    return { packages, locks: row ? JSON.parse(String(row.locks)) : [] }
  }

  function held(digest: string) {
    return db.prepare('SELECT 1 FROM holds WHERE digest=?').get(digest)
  }

  function stage(json: string, seen: Map<string, string>) {
    const binding = inspect(json)
    const { digest, manifest } = binding
    // All v1 resources have the same universal OS, architecture and ABI.
    const identity = packageId(binding) + '@' + manifest.version
    const existing = db.prepare('SELECT digest FROM artifacts WHERE identity=?').get(identity)
    if ((existing && existing.digest !== digest) || (seen.has(identity) && seen.get(identity) !== digest)) {
      throw Error('Conflicting digest for ' + identity)
    }
    seen.set(identity, digest)
    return { binding, identity, json }
  }

  function save(item: ReturnType<typeof stage>, reinstall: boolean): PackageTicket {
    const { binding: { digest }, identity, json } = item
    const existing = db.prepare('SELECT generation FROM artifacts WHERE digest=? AND json IS NOT NULL').get(digest)
    if (existing && !reinstall) return { digest, generation: String(existing.generation) }
    if (held(digest)) throw Error('Artifact held')
    const generation = randomUUID()
    db.prepare(`
      INSERT INTO artifacts VALUES(?, ?, ?, ?)
      ON CONFLICT(digest) DO UPDATE SET generation=excluded.generation, json=excluded.json
    `).run(digest, identity, generation, json)
    return { digest, generation }
  }

  function change(id: string, delta: PackageChange, commit: boolean, checked?: ProjectPackages) {
    guard()
    const before = checked ?? project(id)
    const active = new Map(before.packages.map(item => [packageId(item), item]))
    for (const digest of delta.unbind ?? []) {
      const old = before.packages.find(item => item.digest === digest)
      if (!old || !active.delete(packageId(old))) throw Error('Not bound to project')
      if (held(digest)) throw Error('Artifact held')
    }
    const seen = new Map<string, string>()
    const additions = (delta.bind ?? []).map(json => stage(json, seen))
    for (const { binding } of additions) {
      const key = packageId(binding)
      const current = active.get(key)
      if (current && current.digest !== binding.digest) throw Error('Version conflict ' + key)
      active.set(key, binding)
    }
    const next = resolvePackages([...active.values()], before, delta.select)
    if (commit) {
      for (const item of additions) save(item, false)
      db.prepare('DELETE FROM bindings WHERE project=?').run(id)
      const insert = db.prepare('INSERT INTO bindings VALUES(?, ?)')
      for (const item of next.packages) insert.run(id, item.digest)
      db.prepare('INSERT OR REPLACE INTO resolutions VALUES(?, ?)').run(id, JSON.stringify(next.locks))
    }
    return next
  }

  function current({ digest, generation }: PackageTicket) {
    return db.prepare('SELECT 1 FROM artifacts WHERE digest=? AND generation=? AND json IS NOT NULL').get(digest, generation)
  }

  const legacy = {
    get readOnly() { return !compatible() },
    installed: () => db.prepare('SELECT digest, generation FROM artifacts WHERE json IS NOT NULL ORDER BY digest')
      .all().map(row => ({ digest: String(row.digest), generation: String(row.generation) })),
    project: (id: string) => transaction(false, () => project(id)),
    preview: (id: string, delta: PackageChange) => transaction(false, () => change(id, delta, false)),
    apply: (id: string, delta: PackageChange) => write(() => change(id, delta, true)),
    install: (json: string) => write(() => save(stage(json, new Map()), true)),
    hold: (ticket: PackageTicket, owner: string) => write(() => {
      validKey(owner)
      if (!current(ticket)) throw Error('Stale ticket')
      db.prepare('INSERT OR IGNORE INTO holds VALUES(?, ?)').run(ticket.digest, owner)
    }),
    release: (ticket: PackageTicket, owner: string) => write(() => {
      validKey(owner)
      if (current(ticket)) db.prepare('DELETE FROM holds WHERE digest=? AND owner=?').run(ticket.digest, owner)
    }),
    collect: (ticket: PackageTicket) => write(() => {
      if (!current(ticket) || held(ticket.digest)) return false
      if (db.prepare('SELECT 1 FROM bindings WHERE digest=?').get(ticket.digest)) return false
      // Retain identity and digest to reject same-version replacement even after removal.
      db.prepare('UPDATE artifacts SET json=NULL WHERE digest=?').run(ticket.digest)
      return true
    }),
  }

  function metadata(id: string) {
    validKey(id)
    const rows = db.prepare(`SELECT b.digest,a.identity,a.generation FROM bindings b
      LEFT JOIN artifacts a ON a.digest=b.digest WHERE b.project=? ORDER BY b.digest`).all(id)
    const locks = db.prepare('SELECT locks FROM resolutions WHERE project=?').get(id)?.locks
    const snapshot = createHash('sha256').update(JSON.stringify([rows, locks])).digest('hex')
    return { rows, locks, snapshot }
  }

  function state(id: string) {
    guard()
    const meta = metadata(id)
    const row = db.prepare('SELECT epoch,snapshot FROM static_epochs WHERE project=?').get(id)
    if (row ? row.snapshot !== meta.snapshot || !Number.isSafeInteger(row.epoch) || Number(row.epoch) < 1 :
      meta.rows.length || meta.locks !== undefined) throw Error('Corrupt snapshot')
    const isolated = db.prepare('SELECT digest FROM static_isolation WHERE project=? ORDER BY digest').all(id)
      .map(item => String(item.digest))
    return { ...meta, epoch: Number(row?.epoch ?? 0), isolated }
  }

  function repairKeys(meta: ReturnType<typeof state>) {
    if (!meta.isolated.length) return []
    const affected = new Set(meta.isolated)
    const locks: ProjectPackages['locks'] = JSON.parse(String(meta.locks))
    const consumers = new Map(meta.rows.map(row => [String(row.identity).split('@')[0], String(row.digest)]))
    let count: number
    do {
      count = affected.size
      for (const lock of locks) {
        const digest = consumers.get(lock.consumer.split('#')[0])
        if (!digest) throw Error('Corrupt locks')
        if (!lock.optional && affected.has(lock.digest)) affected.add(digest)
      }
    } while (count !== affected.size)
    return [...affected].sort()
  }

  function checkedProject(id: string, meta: ReturnType<typeof state>, removed: readonly string[] = []) {
    const omit = new Set(removed)
    if (meta.isolated.some(digest => !omit.has(digest))) throw Error('Isolated snapshot')
    const keys = new Map(meta.rows.map(row => [String(row.digest), String(row.identity)]))
    if (omit.size) {
      const affected = repairKeys(meta)
      if (omit.size !== affected.length || affected.some(key => !omit.has(key))) throw Error('Repair required')
    }
    for (const digest of omit) {
      if (!keys.delete(digest)) throw Error('Not bound to project')
      if (held(digest)) throw Error('Artifact held')
    }
    // A repair never parses an excluded manifest. The persisted snapshot seals the old
    // binding identities and locks, including dependencies of the excluded consumers.
    const before = project(id, omit)
    const ids = new Set(before.packages.map(packageId))
    if (keys.size !== before.packages.length || ids.size !== keys.size ||
      before.packages.some(item => keys.get(item.digest) !== packageId(item) + '@' + item.manifest.version)) {
      throw Error('Corrupt bindings')
    }
    if (omit.size) before.locks = before.locks.filter(lock => ids.has(lock.consumer.split('#')[0]) &&
      !(lock.optional && omit.has(lock.digest)))
    const resolved = resolvePackages(before.packages, before)
    if (JSON.stringify(resolved.locks) !== JSON.stringify(before.locks)) throw Error('Corrupt locks')
    return before
  }

  function prepare(id: string, delta: PackageChange, commit: boolean) {
    const meta = state(id)
    const repair = meta.isolated.length > 0
    if (repair && (delta.bind || delta.select || !delta.unbind?.length)) throw Error('Repair required')
    const before = checkedProject(id, meta, repair ? delta.unbind : [])
    const next = change(id, repair ? {} : delta, commit, before)
    const previous = meta.rows.map(row => String(row.digest))
    const after = next.packages.map(item => item.digest)
    const diff = {
      bound: after.filter(digest => !previous.includes(digest)),
      removed: previous.filter(digest => !after.includes(digest)),
      retained: after.filter(digest => previous.includes(digest)),
    }
    if (!diff.bound.length && !diff.removed.length && JSON.stringify(next.locks) === (meta.locks ?? '[]')) throw Error('No change')
    return { epoch: meta.epoch, snapshot: meta.snapshot, repair, diff, next }
  }

  function receipt(id: string, opId: string, hash?: string): StaticReceipt | undefined {
    guard()
    const row = db.prepare('SELECT requestHash,result,epoch FROM static_ops WHERE project=? AND opId=?').get(id, opId)
    if (!row) return
    if (hash !== undefined && row.requestHash !== hash) throw Error('conflict')
    const result = JSON.parse(String(row.result))
    if (result.epoch !== row.epoch || !Number.isSafeInteger(result.epoch) ||
      !['bound', 'removed', 'retained'].every(key => Array.isArray(result[key]) &&
        result[key].every((item: unknown) => typeof item === 'string' && /^[a-f0-9]{64}$/.test(item)))) throw Error('Corrupt receipt')
    return { epoch: result.epoch, bound: result.bound, removed: result.removed, retained: result.retained }
  }

  const dynamic = {
    write, receipt,
    repairKeys: (id: string) => transaction(false, () => repairKeys(state(id))),
    project: (id: string) => transaction(false, () => {
      const meta = state(id)
      return { epoch: meta.epoch, snapshot: meta.snapshot, rows: meta.rows, ...checkedProject(id, meta) }
    }),
    preview: (id: string, delta: PackageChange) => transaction(false, () => prepare(id, delta, false)),
    apply: (id: string, op: StaticCommit, plan: () => {
      delta: PackageChange
      compare(result: ReturnType<typeof prepare>): void
    }) => write(() => {
      op.check()
      const prior = receipt(id, op.opId, op.requestHash)
      if (prior) return { result: prior, committed: false }
      const { delta, compare } = plan()
      if (state(id).epoch !== op.expectedEpoch) throw Error('conflict')
      const preview = prepare(id, delta, false)
      if (preview.epoch !== op.expectedEpoch || !Number.isSafeInteger(preview.epoch + 1)) throw Error('conflict')
      compare(preview)
      op.check()
      const { diff } = prepare(id, delta, true)
      const epoch = preview.epoch + 1
      const result = { epoch, ...diff }
      db.prepare('DELETE FROM static_isolation WHERE project=?').run(id)
      db.prepare('INSERT OR REPLACE INTO static_epochs VALUES(?,?,?)').run(id, epoch, metadata(id).snapshot)
      db.prepare('INSERT INTO static_ops VALUES(?,?,?,?,?)').run(id, op.opId, op.requestHash, JSON.stringify(result), epoch)
      op.check()
      return { result, committed: true }
    }),
    collectUnused: () => write(() => {
      const rows = db.prepare(`SELECT digest,generation FROM artifacts a WHERE json IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM bindings b WHERE b.digest=a.digest)
        AND NOT EXISTS(SELECT 1 FROM holds h WHERE h.digest=a.digest)`).all()
      for (const row of rows) {
        const ticket = { digest: String(row.digest), generation: String(row.generation) }
        if (current(ticket)) db.prepare('UPDATE artifacts SET json=NULL WHERE digest=? AND generation=?').run(ticket.digest, ticket.generation)
      }
    }),
    hold: legacy.hold,
    release(ticket: PackageTicket, owner: string) {
      legacy.release(ticket, owner)
      legacy.collect(ticket)
    },
  }
  return { legacy, dynamic }
}
