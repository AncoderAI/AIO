import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type Ctx, type Intent, negotiate, type Plan, type Proof, type Result, type Stamp,
} from '../../../research/tauri-spike/contracts/plugins/distribution'
import {
  type DistributionHost, migrateDistributionCatalog, migrateStaticCatalog, openDistributionStore, resolveDistribution,
} from '../../../research/tauri-spike/platform/plugins/distribution-store'
import { openStaticPackages, packageDigest } from '../../../research/tauri-spike/platform/plugins/packages'

const vectors = JSON.parse(readFileSync(new URL('./vectors/v1.json', import.meta.url), 'utf8'))
const release = JSON.parse(vectors.release.raw)
const now = vectors.initial.lastSync
const expiresAt = now + 60000
const proof: Proof = {
  domain: 'lab', sourceId: release.sourceId, publisher: release.publisher, id: release.id,
  target: release.target, sha256: release.sha256, version: release.version, keyId: release.keyId,
  releaseDigest: packageDigest(vectors.release.raw), sequence: 1, policyDigest: 'a'.repeat(64),
  originalRef: 'protected', manifest: JSON.parse(vectors.manifest), compatibility: ok(negotiate(release, vectors.host)),
}
const empty = { epoch: 0, proofs: [], locks: [] }
const connections: DatabaseSync[] = []
const files: string[] = []
afterEach(() => {
  for (const db of connections.splice(0)) db.close()
  for (const path of files.splice(0)) rmSync(path, { force: true })
})

function ok<T>(result: Result<T>) {
  if (!result.ok) throw Error(result.code)
  return result.value
}

function fixture(path = ':memory:') {
  const db = new DatabaseSync(path)
  connections.push(db)
  let head: ReturnType<DistributionHost['checkpoint']> = { sealed: { seq: 0, digest: '0'.repeat(64) } }
  let fenced = false
  const host: DistributionHost = {
    domain: 'lab', now: () => now, assertCurrent() {}, assertIsolation() {},
    authorize() { if (fenced) throw Error('fenced') },
    grant: () => ({ sourceId: 'lab', publisher: 'acme', stamp }),
    fence() { fenced = true },
    isolated() { fenced = false },
    verify() {}, verifyPlan() {},
    checkpoint: () => head,
    prepare(sealed, pending) {
      expect(sealed).toEqual(head.sealed)
      head = JSON.parse(JSON.stringify({ sealed, pending }))
    },
    finish(sealed) {
      head = { sealed }
    },
  }
  const ctx: Ctx = {
    principal: { identityDomain: 'company', subjectId: 'alice', session: 'secret', window: 'main',
      strength: 'mfa', expiresAt, authEpoch: 1 },
    projectInstance: 'p1', root: 'C:/private', action: 'apply', grantId: 'sensitive', requestId: 'request', deadline: expiresAt,
  }
  const stamp: Stamp = { domain: 'lab', rootRevision: 1, sequence: 1, policyDigest: proof.policyDigest,
    denyGeneration: 0, authEpoch: 1, epoch: 0, expiresAt }
  const intent: Intent = { v: 1, identityDomain: 'company', projectInstance: 'p1', subjectId: 'alice',
    binding: 'reader', action: 'apply', opId: 'op1', requestKey: 'key', parameterDigest: 'f'.repeat(64),
    target: release.target, expectedEpoch: 0, sourceId: 'lab', publisher: 'acme' }
  const open = () => openDistributionStore(db, host)
  const count = () => db.prepare('SELECT count(*) n FROM distribution_security_audit').get()?.n
  function plan(proofs = [proof], removed: string[] = []): Plan {
    return { epoch: stamp.epoch, proofs, locks: resolveDistribution(proofs, empty),
      planId: 'plan', stamp: { ...stamp }, digest: 'planDigest', expiresAt,
      diff: { bound: proofs.map(p => p.sha256), removed, retained: [] } }
  }
  const confirm = (nonce = 'once') => ({ principal: ctx.principal, projectInstance: ctx.projectInstance,
    root: ctx.root, action: intent.action, planDigest: 'planDigest', nonce, expiresAt })
  async function apply(proofs = [proof], removed: string[] = []) {
    const store = open()
    const op = ok(await store.beginIntent(ctx, intent))
    return ok(await store.commit(ctx, op, plan(proofs, removed), stamp, confirm(intent.opId)))
  }
  return { db, host, open, stamp, ctx, intent, plan, confirm, count, apply }
}

describe('distribution catalog', () => {
  it('rolls back interrupted G1 migration, fences old handles and keeps receipts private', async () => {
    const { db } = fixture()
    const open = () => openStaticPackages(db, new Set(), () => {})
    const old = open()
    db.exec(`INSERT INTO static_ops VALUES('p1','op1','h','{"epoch":1,"bound":[],"removed":[],"retained":[]}',1)`)
    expect(() => migrateStaticCatalog(db, new Set(), () => { throw Error('power') })).toThrow('power')
    expect(db.prepare('SELECT * FROM catalog').get()).toEqual({ format: 2, min_writer: 2, committed: 1 })
    expect(old.receipt('p1', 'op1')?.epoch).toBe(1)
    migrateStaticCatalog(db, new Set())
    migrateStaticCatalog(db, new Set())
    const changes = db.prepare('SELECT total_changes() n').get()
    expect(() => old.write(() => db.exec('DELETE FROM static_ops'))).toThrow('read-only')
    expect(db.prepare('SELECT total_changes() n').get()).toEqual(changes)
    expect(open().receipt('p1', 'op1')?.epoch).toBe(1)
    const f = fixture()
    expect(await f.open().status({ ...f.ctx, action: 'status' }, 'op1')).toMatchObject({ code: 'denied' })
    expect((await f.apply()).epoch).toBe(1)
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='distribution_ops'").get()).toBeUndefined()
  })

  it('recovers interrupted initialization and refuses an older catalog or protected tail', async () => {
    const f = fixture()
    f.host.fault = () => { throw Error('power') }
    expect(f.open).toThrow('power')
    expect(f.db.prepare('SELECT 1 FROM sqlite_schema').get()).toBeUndefined()
    delete f.host.fault
    const store = f.open()
    ok(await store.snapshot(f.ctx, f.stamp))
    for (const version of [4, 6]) {
      f.db.exec(`UPDATE catalog SET min_writer=${version}`)
      expect(await store.snapshot(f.ctx, f.stamp)).toMatchObject({ code: 'read_only' })
    }
    f.db.exec('UPDATE catalog SET min_writer=5')
    f.host.checkpoint = () => ({ sealed: { seq: 2, digest: 'bad' } })
    expect(await store.snapshot(f.ctx, f.stamp)).toMatchObject({ code: 'read_only' })
    expect(f.count()).toBe(1)
  })

  it.each([3, 4])('upgrades only a pristine v%i catalog atomically and fences incompatible writers', async version => {
    const f = fixture()
    const handle = f.open()
    const catalog = () => f.db.prepare('SELECT * FROM catalog').get()
    expect(catalog()).toEqual({ format: 5, min_writer: 5, committed: 1, domain: 'lab' })
    f.db.exec(`DROP TABLE distribution_history; UPDATE catalog SET format=${version},min_writer=${version}`)
    const changes = () => f.db.prepare('SELECT total_changes() n').get()
    const initial = changes()
    expect(f.open).toThrow('read_only')
    expect(await handle.snapshot(f.ctx, f.stamp)).toMatchObject({ code: 'read_only' })
    expect(changes()).toEqual(initial)
    const migrate = () => migrateDistributionCatalog(f.db, f.host)
    f.host.fault = () => { throw Error('power') }
    expect(migrate).toThrow('power')
    expect(catalog()).toMatchObject({ format: version, min_writer: version, committed: 1 })
    expect(f.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='distribution_history'").get()).toBeUndefined()
    delete f.host.fault
    f.db.exec('UPDATE catalog SET committed=0')
    expect(migrate).toThrow('read_only')
    f.db.exec('UPDATE catalog SET committed=1')
    migrate()
    const upgraded = changes()
    migrate()
    expect(changes()).toEqual(upgraded)
    expect(catalog()).toMatchObject({ format: 5, min_writer: 5, committed: 1 })
    await f.apply()
    f.db.exec(`UPDATE catalog SET format=${version},min_writer=${version}`)
    expect(migrate).toThrow('read_only')
    expect(f.open).toThrow('read_only')
    expect(f.count()).toBe(2)
  })

  it.each(['UPDATE catalog SET committed=0', 'CREATE TABLE distribution_history',
    'UPDATE catalog SET format=5', 'UPDATE catalog SET committed=1'])('rolls back v4 after %s', point => {
    const { db, open, host } = fixture()
    open()
    db.exec('DROP TABLE distribution_history; UPDATE catalog SET format=4,min_writer=4')
    const exec = db.exec.bind(db)
    const spy = vi.spyOn(db, 'exec').mockImplementation(sql => {
      exec(sql)
      if (sql.startsWith(point)) throw Error('power')
    })
    expect(() => migrateDistributionCatalog(db, host)).toThrow('power')
    spy.mockRestore()
    expect(db.isTransaction).toBe(false)
    expect(db.prepare('SELECT * FROM catalog').get()).toEqual({ format: 4, min_writer: 4, committed: 1, domain: 'lab' })
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='distribution_history'").get()).toBeUndefined()
    migrateDistributionCatalog(db, host)
    expect(open).not.toThrow()
  })

  it('fences the legacy v4 writer on fresh and upgraded catalogs', () => {
    const { db, open, host } = fixture()
    open()
    // Exercise the previous writer's catalog predicate before its first mutation.
    function writeV4() {
      const rows = db.prepare('SELECT * FROM catalog').all()
      if (rows.length !== 1 || rows[0].format !== 4 || rows[0].min_writer !== 4 ||
        rows[0].committed !== 1 || rows[0].domain !== host.domain ||
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='distribution_partitions'").get()) throw Error('read_only')
      db.exec("INSERT INTO distribution_projects VALUES('legacy',1)")
    }
    function fenced() {
      const before = db.prepare('SELECT total_changes() n').get()
      expect(writeV4).toThrow('read_only')
      expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
    }
    fenced()
    db.exec('UPDATE catalog SET format=4,min_writer=4')
    migrateDistributionCatalog(db, host)
    fenced()
  })

  it.each(['DROP TABLE distribution_history', 'DROP TABLE distribution_ops',
    'ALTER TABLE distribution_history ADD COLUMN extra TEXT', 'DROP TABLE distribution_partitions'])(
    'refuses incomplete v5 schema without repairs (%s)', damage => {
      const { db, open, host } = fixture()
      open()
      db.exec(damage)
      const before = db.prepare('SELECT total_changes() n').get()
      expect(open).toThrow('read_only')
      expect(() => migrateDistributionCatalog(db, host)).toThrow('read_only')
      expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
    })

  it.each(["INSERT INTO distribution_projects VALUES('p1',0)",
    "INSERT INTO distribution_history VALUES('p1','op1','[]')", 'DROP TABLE distribution_markers',
    'ALTER TABLE distribution_history ADD COLUMN extra TEXT', 'checkpoint', 'pending', 'legacy commit'])(
    'leaves v4 untouched pending reconciliation (%s)', async damage => {
      const f = fixture()
      const handle = f.open()
      const { db, host } = f
      const { sealed } = host.checkpoint()
      if (damage === 'checkpoint') host.checkpoint = () => ({ sealed: { ...sealed, seq: 1 } })
      else if (damage === 'pending') host.checkpoint = () => ({ sealed, pending: { next: sealed } })
      else if (damage === 'legacy commit') {
        await f.apply()
        db.exec('DROP TABLE distribution_history')
        host.checkpoint = () => ({ sealed })
      } else db.exec(damage)
      db.exec('UPDATE catalog SET format=4,min_writer=4')
      const before = db.prepare('SELECT total_changes() n').get()
      expect(f.open).toThrow('read_only')
      expect(() => migrateDistributionCatalog(db, host)).toThrow('read_only')
      expect(await handle.snapshot(f.ctx, f.stamp)).toMatchObject({ code: 'read_only' })
      expect(await handle.beginIntent(f.ctx, f.intent)).toMatchObject({ code: 'read_only' })
      if (damage === 'legacy commit') {
        expect(db.prepare('SELECT state FROM distribution_ops').get()?.state).toBe('committed')
      }
      expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
      expect(db.prepare('SELECT * FROM catalog').get()).toMatchObject({ format: 4, min_writer: 4, committed: 1 })
    })

  it('preserves trusted service codes after authorization only', async () => {
    const f = fixture()
    await f.apply()
    f.stamp.epoch = 1
    const read = () => f.open().snapshot(f.ctx, f.stamp)
    f.host.verify = () => { throw { code: 'integrity' } }
    expect(await read()).toMatchObject({ code: 'integrity' })
    f.host.assertCurrent = () => { throw Object.assign(Error('hidden'), { code: 'stale' }) }
    expect(await read()).toMatchObject({ code: 'stale' })
    f.host.authorize = () => { throw { code: 'integrity' } }
    expect(await read()).toMatchObject({ code: 'denied' })
  })

  it('reuses same parameters, conflicts on changes and conceals owner and receipt', async () => {
    const f = fixture()
    const s = f.open()
    const receipt = await f.apply()
    expect(ok(await s.beginIntent(f.ctx, { ...f.intent, opId: 'retry' })).receipt).toEqual(receipt)
    expect(await s.beginIntent(f.ctx, { ...f.intent, parameterDigest: 'b'.repeat(64) })).toMatchObject({ code: 'conflict' })
    const other = { ...f.ctx, principal: { ...f.ctx.principal, subjectId: 'bob' } }
    expect(await s.beginIntent(other, { ...f.intent, subjectId: 'bob' })).toMatchObject({ code: 'denied' })
    const query = { ...other, action: 'status' as const }
    expect(await s.status(query, 'op1')).toEqual(await s.status(query, 'missing'))
    expect(ok(await s.status({ ...f.ctx, action: 'status' }, 'op1')).receipt).toEqual(receipt)
    expect(f.count()).toBe(8)
    const audit = JSON.stringify(f.db.prepare('SELECT * FROM distribution_security_audit').all())
    expect(audit).not.toMatch(/alice|private|secret|sensitive|Example/)
    expect(() => f.db.exec('DELETE FROM distribution_security_audit')).toThrow('append only')
    expect(() => f.db.exec("UPDATE distribution_security_audit SET payload=''")).toThrow('append only')
  })

  for (const point of ['beforeCommit', 'afterCommit'] as const) {
    it.each(['beforePrepare', 'afterPrepare', 'beforeFinish', 'afterFinish'])(
      `survives a second outage at %s recovering ${point}`, async boundary => {
        const f = fixture()
        const store = f.open()
        const op = ok(await store.beginIntent(f.ctx, f.intent))
        f.host.fault = p => { if (p === point) throw Error('power') }
        expect(await store.commit(f.ctx, op, f.plan(), f.stamp, f.confirm())).toMatchObject({ code: 'unavailable' })
        const { prepare, finish } = f.host
        f.host.prepare = (sealed, pending) => {
          if (boundary === 'beforePrepare') throw Error('power')
          prepare(sealed, pending)
          if (boundary === 'afterPrepare') throw Error('power')
        }
        f.host.finish = sealed => {
          expect(f.db.isTransaction).toBe(false)
          if (boundary === 'beforeFinish') throw Error('power')
          finish(sealed)
          if (boundary === 'afterFinish') throw Error('power')
        }
        const reconcile = () => f.open().status({ ...f.ctx, action: 'reconcile' }, 'op1')
        expect(await reconcile()).toMatchObject({ code: 'unavailable' })
        Object.assign(f.host, { prepare, finish })
        const state = point === 'beforeCommit' ? 'aborted' : 'committed'
        expect(ok(await reconcile()).state).toBe(state)
        expect(f.host.checkpoint().pending).toBeUndefined()
        const events = f.db.prepare('SELECT payload FROM distribution_security_audit').all()
        expect(events.flatMap(row => JSON.parse(String(row.payload)).recovery ?? []))
          .toEqual([{ opId: 'op1', result: state, basis: point === 'beforeCommit' ? 'sealed_tail_no_marker' : 'prepared_tail' }])
      })

    it(`retains the ${point} recovery proof across an audit outage`, async () => {
      const f = fixture()
      const s = f.open()
      const op = ok(await s.beginIntent(f.ctx, f.intent))
      f.host.fault = p => { if (point === p) throw Error('power') }
      expect(await s.commit(f.ctx, op, f.plan(), f.stamp, f.confirm())).toMatchObject({ code: 'unavailable' })
      const ctx = { ...f.ctx, action: 'reconcile' as const }
      f.db.exec(`CREATE TRIGGER broken BEFORE INSERT ON distribution_security_audit
        BEGIN SELECT RAISE(ABORT,'offline'); END`)
      expect(await f.open().status(ctx, 'op1')).toMatchObject({ code: 'unavailable' })
      expect(f.host.checkpoint().pending?.operation?.opId).toBe('op1')
      f.db.exec('DROP TRIGGER broken')
      const state = point === 'beforeCommit' ? 'aborted' : 'committed'
      expect(ok(await f.open().status(ctx, 'op1')).state).toBe(state)
      expect(f.host.checkpoint().pending).toBeUndefined()
      expect(ok(await f.open().status(ctx, 'op1')).state).toBe(state)
    })

    it(`reconciles power loss at ${point} without replay`, async () => {
      const f = fixture()
      const s = f.open()
      const op = ok(await s.beginIntent(f.ctx, f.intent))
      f.host.fault = p => { if (point === p) throw Error('power') }
      expect(await s.commit(f.ctx, op, f.plan(), f.stamp, f.confirm())).toMatchObject({ code: 'unavailable' })
      const result = ok(await f.open().status({ ...f.ctx, action: 'reconcile' }, 'op1'))
      const expected = vectors.cases.find((v: { name: string }) =>
        v.name === (point === 'beforeCommit' ? 'power before commit' : 'power after commit')).expected
      expect(result.state).toBe(expected.state)
      expect(f.count()).toBe(expected.audits)
      const tail = f.db.prepare('SELECT payload FROM distribution_security_audit ORDER BY eventSeq DESC LIMIT 1').get()
      expect(JSON.parse(String(tail?.payload))).toMatchObject({
        action: 'reconcile', source: 'lab', publisher: 'acme', sequence: 1, denyGeneration: 0,
        policyDigest: proof.policyDigest, recovery: [{ opId: 'op1', result: expected.state,
          basis: point === 'beforeCommit' ? 'sealed_tail_no_marker' : 'prepared_tail' }],
      })
      expect(f.db.prepare('SELECT count(*) n FROM distribution_markers').get()?.n).toBe(expected.writes)
      expect(ok(await s.beginIntent(f.ctx, f.intent)).state).toBe(result.state)
    })
  }

  it.each(['UPDATE distribution_ops SET receipt=NULL', "UPDATE distribution_markers SET digest='invalid'",
    "UPDATE distribution_ops SET receipt=json_set(receipt,'$.bound',json('[]'))",
    "UPDATE distribution_markers SET snapshot='invalid'", "UPDATE distribution_ops SET receipt='broken'"])(
    'blocks replays with a different key when evidence conflicts (%s)', async corruption => {
    const f = fixture()
    await f.apply()
    f.db.exec(corruption)
    const s = f.open()
    expect(await s.beginIntent(f.ctx, { ...f.intent, binding: 'other', requestKey: 'new', opId: 'new', expectedEpoch: 1 }))
      .toMatchObject({ code: 'busy' })
    expect(f.db.prepare('SELECT state FROM distribution_ops').all()).toEqual([{ state: 'unknown' }])
    expect(f.db.prepare('SELECT opId FROM distribution_uncertain').all()).toEqual([{ opId: 'op1' }])
    expect(ok(await s.status({ ...f.ctx, action: 'reconcile' }, 'op1')).state).toBe('unknown')
  })

  it.each(['DELETE FROM distribution_ops', 'DELETE FROM distribution_ops; DELETE FROM distribution_markers',
    'DELETE FROM distribution_markers', 'DELETE FROM distribution_history',
    "UPDATE distribution_history SET proofs='[]'"])('seals a direct begin rejection in the original transaction (%s)', async damage => {
    const f = fixture()
    await f.apply()
    f.db.exec(damage)
    const store = f.open()
    const exec = vi.spyOn(f.db, 'exec')
    const result = await store.beginIntent(f.ctx, { ...f.intent, opId: 'new', binding: 'other',
      requestKey: 'other', expectedEpoch: 1 })
    expect(result).toMatchObject({ code: 'busy' })
    expect(exec.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['COMMIT']])
    exec.mockRestore()
    expect(f.db.prepare('SELECT * FROM distribution_uncertain').all()).toEqual([{ project: 'p1', opId: 'op1' }])
    expect(f.db.prepare("SELECT 1 FROM distribution_ops WHERE opId='new'").get()).toBeUndefined()
    const tail = f.db.prepare('SELECT payload,eventDigest FROM distribution_security_audit ORDER BY eventSeq DESC').get()!
    expect(JSON.parse(String(tail.payload))).toMatchObject({ action: 'begin', result: 'busy',
      recovery: [{ opId: 'op1', result: 'unknown' }] })
    expect(f.host.checkpoint().sealed.digest).toBe(tail.eventDigest)
  })

  it.each(["DELETE FROM distribution_partitions WHERE identityDomain='company'",
    "UPDATE distribution_partitions SET data='{}' WHERE identityDomain='company'"])(
    'detects partition damage after another partition advances the project epoch (%s)', async damage => {
      const f = fixture()
      await f.apply()
      f.ctx.principal.identityDomain = f.intent.identityDomain = 'other'
      f.stamp.epoch = f.intent.expectedEpoch = 1
      f.intent.opId = f.intent.requestKey = 'op2'
      await f.apply()
      f.db.exec(damage)
      expect(await f.open().beginIntent(f.ctx, { ...f.intent, opId: 'new', binding: 'other',
        requestKey: 'other', expectedEpoch: 2 })).toMatchObject({ code: 'busy' })
      expect(f.db.prepare('SELECT opId,state FROM distribution_ops ORDER BY opId').all()).toEqual([
        { opId: 'op1', state: 'unknown' }, { opId: 'op2', state: 'committed' },
      ])
    })

  it('rejects a self-consistent pre-isolation snapshot after another partition commits', async () => {
    const f = fixture()
    await f.apply()
    const old = f.db.prepare('SELECT data,digest FROM distribution_partitions').get()!
    const rule = { ruleId: 'stop', scope: { sha256: proof.sha256 }, effectiveAt: now, reasonCode: 'blocked' }
    f.stamp.epoch = 1
    ok(await f.open().isolate('lab', { state: 'deny', rules: [rule], nextBoundary: expiresAt }, f.stamp))
    f.ctx.principal.identityDomain = f.intent.identityDomain = 'other'
    f.stamp.epoch = f.intent.expectedEpoch = 2
    f.intent.opId = f.intent.requestKey = 'op2'
    await f.apply([])
    f.db.prepare("UPDATE distribution_partitions SET data=?,digest=? WHERE identityDomain='company'")
      .run(old.data, old.digest)
    expect(await f.open().beginIntent(f.ctx, { ...f.intent, opId: 'new', binding: 'other',
      requestKey: 'other', expectedEpoch: 3 })).toMatchObject({ code: 'busy' })
    expect(f.db.prepare('SELECT opId FROM distribution_uncertain').all()).toEqual([{ opId: 'op1' }])
  })

  it.each(["DROP TRIGGER immutable_update; UPDATE distribution_security_audit SET payload='broken' WHERE eventSeq=2",
    'DROP TRIGGER immutable_delete; DELETE FROM distribution_security_audit WHERE eventSeq=2'])(
    'quarantines a damaged audit without advancing its protected checkpoint (%s)', async damage => {
      const f = fixture()
      await f.apply()
      const head = f.host.checkpoint()
      f.db.exec(damage)
      const store = f.open()
      const exec = vi.spyOn(f.db, 'exec')
      expect(await store.beginIntent(f.ctx, { ...f.intent, opId: 'new', binding: 'other',
        requestKey: 'other', expectedEpoch: 1 })).toMatchObject({ code: 'busy' })
      expect(exec.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['COMMIT']])
      exec.mockRestore()
      expect(f.host.checkpoint()).toEqual(head)
      expect(f.db.prepare('SELECT state FROM distribution_ops').all()).toEqual([{ state: 'unknown' }])
      expect(f.db.prepare('SELECT opId FROM distribution_uncertain').all()).toEqual([{ opId: 'op1' }])
      const tail = f.db.prepare('SELECT payload FROM distribution_security_audit ORDER BY eventSeq DESC').get()!
      expect(JSON.parse(String(tail.payload))).toMatchObject({ result: 'busy',
        recovery: [{ opId: 'op1', result: 'unknown', basis: 'damaged_audit' }] })
    })

  it('rejects a rewritten receipt even with a matching recomputed marker', async () => {
    const f = fixture()
    const receipt = { ...await f.apply(), bound: [] }
    const marker = f.db.prepare('SELECT snapshot,nonce FROM distribution_markers').get()!
    const digest = createHash('sha256').update(JSON.stringify([f.intent, receipt, marker.snapshot, marker.nonce])).digest('hex')
    f.db.prepare('UPDATE distribution_ops SET receipt=?').run(JSON.stringify(receipt))
    f.db.prepare('UPDATE distribution_markers SET digest=?').run(digest)
    expect(await f.open().beginIntent(f.ctx, { ...f.intent, requestKey: 'new', binding: 'other',
      opId: 'new', expectedEpoch: 1 })).toMatchObject({ code: 'busy' })
    expect(f.db.prepare('SELECT state FROM distribution_ops').all()).toEqual([{ state: 'unknown' }])
  })

  it('cannot replay an abandoned intent after restart without commit evidence', async () => {
    const f = fixture()
    const op = ok(await f.open().beginIntent(f.ctx, f.intent))
    const restarted = f.open()
    expect(ok(await restarted.beginIntent(f.ctx, f.intent)).state).toBe('unknown')
    expect(await restarted.commit(f.ctx, op, f.plan(), f.stamp, f.confirm())).toMatchObject({ code: 'busy' })
    expect(f.db.prepare('SELECT 1 FROM distribution_markers').get()).toBeUndefined()
  })

  it('blocks a new binding first after restart until protected reconciliation is durable', async () => {
    const f = fixture()
    const s = f.open()
    ok(await s.beginIntent(f.ctx, f.intent))
    expect(ok(await s.beginIntent(f.ctx, f.intent)).state).toBe('pending')
    const next = { ...f.intent, requestKey: 'new', binding: 'different', opId: 'new' }
    const restarted = f.open()
    expect(await restarted.beginIntent(f.ctx, next)).toMatchObject({ code: 'busy' })
    expect(f.db.prepare('SELECT state FROM distribution_ops').get()?.state).toBe('unknown')
    expect(f.db.prepare('SELECT opId FROM distribution_uncertain').get()?.opId).toBe('op1')
    const reconcile = { ...f.ctx, action: 'reconcile' as const }
    expect(ok(await restarted.status(reconcile, 'op1')).state).toBe('unknown')
    expect(await restarted.beginIntent(f.ctx, next)).toMatchObject({ code: 'busy' })
    f.host.provesAbort = (_, i) => i.opId === 'op1'
    expect(ok(await restarted.status(reconcile, 'op1')).state).toBe('aborted')
    expect(f.db.prepare('SELECT 1 FROM distribution_uncertain').get()).toBeUndefined()
    expect(ok(await f.open().beginIntent(f.ctx, next)).state).toBe('pending')
  })

  it('keeps the protected deny in force after isolation audit failure and restart', async () => {
    const f = fixture()
    await f.apply()
    f.stamp.epoch = 1
    const decision = { state: 'deny' as const, nextBoundary: expiresAt,
      rules: [{ ruleId: 'stop', scope: { publisher: 'acme' }, effectiveAt: now, reasonCode: 'revoked' }] }
    f.db.exec(`CREATE TRIGGER broken BEFORE INSERT ON distribution_security_audit
      BEGIN SELECT RAISE(ABORT,'offline'); END`)
    expect(await f.open().isolate('lab', decision, f.stamp)).toMatchObject({ code: 'unavailable' })
    f.db.exec('DROP TRIGGER broken')
    const s = f.open()
    expect(await s.snapshot(f.ctx, f.stamp)).toMatchObject({ ok: false })
    expect(ok(await s.isolate('lab', decision, f.stamp))).toEqual({ p1: 2 })
    expect(ok(await s.snapshot(f.ctx, { ...f.stamp, epoch: 2 })).proofs).toEqual([])
  })

  it('rejects reads and rolls back writes when auditing fails', async () => {
    const f = fixture()
    const s = f.open()
    const op = ok(await s.beginIntent(f.ctx, f.intent))
    f.db.exec(`CREATE TRIGGER broken BEFORE INSERT ON distribution_security_audit
      BEGIN SELECT RAISE(ABORT,'offline'); END`)
    for (const result of [await s.snapshot(f.ctx, f.stamp), await s.beginIntent(f.ctx, f.intent),
      await s.status({ ...f.ctx, action: 'status' }, 'op1'), await s.commit(f.ctx, op, f.plan(), f.stamp, f.confirm())]) {
      expect(result).toMatchObject({ code: 'unavailable' })
    }
    expect(f.count()).toBe(1)
    expect(f.db.prepare('SELECT 1 FROM distribution_projects').get()).toBeUndefined()
    expect(f.db.prepare('SELECT state FROM distribution_ops').get()?.state).toBe('pending')
  })

  it('serializes two writers competing for the same epoch', async () => {
    const f = fixture()
    const s = f.open()
    const b = ok(await s.beginIntent(f.ctx, { ...f.intent, opId: 'b', binding: 'other', requestKey: 'b' }))
    const a = ok(await s.beginIntent(f.ctx, f.intent))
    ok(await s.commit(f.ctx, a, f.plan(), f.stamp, f.confirm()))
    expect(await s.commit(f.ctx, b, f.plan(), f.stamp, f.confirm('b'))).toMatchObject({ code: 'stale' })
    expect(f.db.prepare('SELECT count(*) n FROM distribution_markers').get()?.n).toBe(1)
  })

  it('rechecks generation, holds and all project references across reinstall', async () => {
    const path = join(tmpdir(), `distribution-${randomUUID()}.db`)
    files.push(path)
    const f = fixture(path)
    await f.apply()
    const ticket = () => ({ digest: proof.sha256,
      generation: String(f.db.prepare('SELECT generation FROM distribution_artifacts').get()?.generation) })
    const old = ticket()
    const s = f.open()
    expect(ok(await s.collect(old))).toBe(false)
    const advance = (epoch: number) => {
      f.stamp.epoch = f.intent.expectedEpoch = epoch
      f.intent.requestKey = f.intent.opId = `op${epoch + 1}`
    }
    advance(1)
    await f.apply([], [proof.sha256])
    f.db.prepare("INSERT INTO distribution_holds VALUES(?,'recovery','backup')").run(old.digest)
    expect(ok(await s.collect(old))).toBe(false)
    f.db.exec('DELETE FROM distribution_holds')
    advance(2)
    const other = new DatabaseSync(path)
    connections.push(other)
    const collector = openDistributionStore(other, f.host)
    let race: Result<boolean> | undefined
    f.host.fault = point => {
      if (point === 'beforeCommit') race = collector.collect(old)
    }
    await f.apply()
    delete f.host.fault
    expect(race).toMatchObject({ code: 'busy' })
    const fresh = ticket()
    expect(fresh).not.toEqual(old)
    advance(3)
    await f.apply([], [proof.sha256])
    expect(ok(collector.collect(old))).toBe(false)
    expect(ok(await s.collect(fresh))).toBe(true)
    expect(f.db.prepare('SELECT digest,proof FROM distribution_artifacts').get()).toEqual({ digest: old.digest, proof: null })
  })

  function graph() {
    const provider = structuredClone(proof)
    provider.id = provider.manifest.id = 'theme'
    provider.manifest.contributions[0].optional = []
    provider.manifest.contributions[0].provides = [{ name: 'theme', version: 1 }]
    provider.sha256 = packageDigest(JSON.stringify(provider.manifest))
    const required = structuredClone(proof)
    required.id = required.manifest.id = 'required'
    const part = required.manifest.contributions[0]
    part.requires = part.optional
    part.optional = []
    required.sha256 = packageDigest(JSON.stringify(required.manifest))
    return { required, provider }
  }

  it('reads only the granted partition and preserves foreign locks, references and isolation', async () => {
    const f = fixture()
    const { required, provider } = graph()
    await f.apply([required, provider])
    const other = structuredClone(proof)
    other.publisher = other.manifest.publisher = 'beta'
    other.sourceId = 'second'
    other.sha256 = packageDigest(JSON.stringify(other.manifest))
    const primary = { ...f.ctx }
    f.host.grant = ctx => ctx.grantId === 'second'
      ? { sourceId: 'second', publisher: 'beta', stamp: f.stamp }
      : { sourceId: 'lab', publisher: 'acme', stamp: f.stamp }
    f.ctx.grantId = 'second'
    Object.assign(f.intent, { opId: 'op2', requestKey: 'key2', sourceId: 'second', publisher: 'beta', expectedEpoch: 1 })
    f.stamp.epoch = 1
    await f.apply([other])
    const s = f.open()
    f.stamp.epoch = 2
    expect(ok(await s.snapshot(primary, f.stamp)).locks).toHaveLength(1)
    expect(await s.status({ ...f.ctx, action: 'status' }, 'op1')).toMatchObject({ code: 'denied' })
    expect(ok(await s.snapshot({ ...primary, principal: { ...primary.principal, identityDomain: 'other' } },
      f.stamp)).proofs).toEqual([])
    const rule = { ruleId: 'stop', scope: { sha256: provider.sha256 }, effectiveAt: now, reasonCode: 'blocked' }
    expect(ok(await s.isolate('lab', { state: 'deny', rules: [rule], nextBoundary: expiresAt }, f.stamp))).toEqual({ p1: 3 })
    f.stamp.epoch = 3
    expect(ok(await s.snapshot(f.ctx, f.stamp)).proofs).toEqual([other])
    Object.assign(f.intent, { opId: 'op3', requestKey: 'key3', expectedEpoch: 3 })
    await f.apply([], [other.sha256])
    f.stamp.epoch = 4
    expect(ok(await s.snapshot(primary, f.stamp)).proofs).toEqual([])
    expect(f.db.prepare('SELECT count(*) n FROM distribution_refs').get()?.n).toBe(2)
    f.db.exec("UPDATE distribution_partitions SET data='invalid' WHERE publisher='acme'")
    expect(ok(await s.snapshot(f.ctx, f.stamp))).toEqual({ ...empty, epoch: 4 })
  })

  it('never verifies or counts another publisher during a snapshot', async () => {
    const f = fixture()
    await f.apply()
    f.stamp.epoch = 1
    f.host.grant = () => ({ sourceId: 'lab', publisher: 'beta', stamp: f.stamp })
    f.host.verify = () => { throw Error('foreign proof') }
    expect(ok(await f.open().snapshot(f.ctx, f.stamp))).toEqual({ ...empty, epoch: 1 })
    const row = f.db.prepare('SELECT payload FROM distribution_security_audit ORDER BY eventSeq DESC LIMIT 1').get()
    expect(JSON.parse(String(row?.payload))).toMatchObject({ source: 'lab', publisher: 'beta', artifacts: [],
      sequence: 1, policyDigest: proof.policyDigest, denyGeneration: 0 })
    expect(await f.open().beginIntent(f.ctx, f.intent)).toMatchObject({ code: 'denied' })
  })

  it('unions independent upstream and local generations even when their rule IDs coincide', async () => {
    const f = fixture()
    await f.apply()
    const rule = { ruleId: 'stop', scope: { publisher: 'acme' }, effectiveAt: now, reasonCode: 'blocked' }
    const local = { ...rule, local: true }
    const isolate = (r: typeof rule & { local?: boolean; liftApproval?: string }) =>
      f.open().isolate('lab', { state: r.liftApproval ? 'allow' : 'deny', rules: [r], nextBoundary: expiresAt }, f.stamp)
    expect(ok(await isolate(rule))).toEqual({ p1: 2 })
    f.stamp.denyGeneration = 1
    expect(ok(await isolate(local))).toEqual({})
    f.stamp.sequence++
    expect(await isolate({ ...local, liftApproval: 'admin' })).toMatchObject({ code: 'stale' })
    f.stamp.denyGeneration++
    expect(ok(await isolate({ ...local, liftApproval: 'admin' }))).toEqual({})
    expect(ok(await isolate({ ...rule, liftApproval: 'policy' }))).toEqual({ p1: 3 })
    f.stamp.denyGeneration++
    expect(ok(await isolate(local))).toEqual({ p1: 4 })
    expect(f.db.prepare('SELECT origin,generation FROM distribution_rules ORDER BY origin').all())
      .toEqual([{ origin: 'local', generation: 3 }, { origin: 'upstream', generation: 2 }])
    f.stamp.denyGeneration--
    expect(await isolate(local)).toMatchObject({ code: 'stale' })
  })

  it('propagates isolation to required consumers across projects and degrades optional edges once', async () => {
    const f = fixture()
    const { required, provider } = graph()
    await f.apply([proof, required, provider])
    f.ctx.projectInstance = f.intent.projectInstance = 'p2'
    f.intent.opId = 'op2'
    await f.apply([proof, required, provider])
    const s = f.open()
    const rule = { ruleId: 'revoked', scope: { sha256: provider.sha256 }, effectiveAt: now, reasonCode: 'blocked' }
    const decision = { state: 'deny' as const, rules: [rule], nextBoundary: expiresAt }
    expect(ok(await s.isolate('lab', decision, f.stamp))).toEqual({ p1: 2, p2: 2 })
    expect(ok(await s.isolate('lab', decision, f.stamp))).toEqual({})
    f.stamp.epoch = 2
    expect(ok(await s.snapshot(f.ctx, f.stamp))).toEqual({ epoch: 2, proofs: [proof], locks: [] })
    f.stamp.sequence++
    expect(ok(await s.isolate('lab', { ...decision, state: 'allow', rules: [{ ...rule, liftApproval: 'approved' }] },
      f.stamp))).toEqual({ p1: 3, p2: 3 })
    f.stamp.epoch++
    expect(ok(await s.snapshot(f.ctx, f.stamp)).proofs).toEqual([proof])
  })

  it('rejects foreign selections and keeps stable pins across consumer upgrades', () => {
    const { provider, required } = graph()
    const select = vectors.cases.find((v: { name: string }) => v.name === 'cross domain select').input.select
    expect(() => resolveDistribution([proof, provider], empty, select)).toThrow('denied')
    for (const change of [{ domain: 'foreign' }, { sourceId: 'other' }]) {
      const foreign = { ...provider, ...change }
      expect(() => resolveDistribution([proof, foreign], empty,
        { 'acme/reader#panel:theme': 'acme/theme#panel' })).toThrow('denied')
      expect(resolveDistribution([proof, foreign], empty)).toEqual([])
      expect(() => resolveDistribution([required, foreign], empty)).toThrow('conflict')
    }
    const proofs = [required, provider]
    const previous = { epoch: 1, proofs, locks: resolveDistribution(proofs, empty) }
    const changed = proofs.map(p => ({ ...p, sha256: packageDigest(p.id) }))
    expect(() => resolveDistribution(changed, previous)).toThrow('conflict')
    expect(resolveDistribution(changed, previous, { 'acme/required#panel:theme': 'acme/theme#panel' })).toHaveLength(1)
  })
})

