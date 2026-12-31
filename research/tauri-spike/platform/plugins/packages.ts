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

export function openPackages(db: DatabaseSync, trusted: ReadonlySet<string>) {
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
    if (empty()) db.exec(schema)
  })

  function compatible() {
    try {
      const rows = db.prepare('SELECT format, min_writer, committed FROM catalog').all()
      return rows.length === 1 && rows[0].format === 1 && rows[0].min_writer === 1 && rows[0].committed === 1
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
    return { digest, manifest: parsePackage(json) }
  }

  function project(id: string): ProjectPackages {
    validKey(id)
    const packages = db.prepare(`
      SELECT digest, json FROM bindings JOIN artifacts USING(digest) WHERE project=?
    `).all(id).map(row => {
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

  function change(id: string, delta: PackageChange, commit: boolean) {
    guard()
    const before = project(id)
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

  return {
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
}
