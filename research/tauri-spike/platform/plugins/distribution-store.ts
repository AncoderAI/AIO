import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual as same } from 'node:util'
import type {
  Ctx, Decision, DistributionError, DistributionStore, Epochs, Intent, Op, Plan,
  PolicyRevocation, Proof, Receipt, Result, Snapshot, Stamp,
} from '../../contracts/plugins/distribution'
import { type PackageTicket, parsePackage } from '../../contracts/plugins/packages'
import { packageDigest } from './packages'
import { resolvePackages } from './resolve'

const encode = JSON.stringify
const hash = (data: unknown) => createHash('sha256').update(encode(data)).digest('hex')
const origin = '0'.repeat(64)
const group = (p: Proof) => encode([p.domain, p.sourceId, p.publisher])
const name = (p: Proof) => `${p.publisher}/${p.id}`
const binding = (p: Proof) => ({ digest: p.sha256, manifest: p.manifest })

class Failure extends Error {
  constructor(readonly code: DistributionError) {
    super(code)
  }
}

function check(value: unknown, code: DistributionError = 'denied'): asserts value {
  if (!value) throw new Failure(code)
}

// The caller supplies only C-verified candidates for one project. Resolve each graph
// independently, retaining pins by consumer identity even across consumer upgrades.
export function resolveDistribution(
  proofs: Proof[], previous: Snapshot, select: Record<string, string> = {},
): Snapshot['locks'] {
  const groups = new Map<string, Proof[]>()
  const nodes = new Map<string, Proof>()
  for (const p of proofs) {
    check(p.publisher !== 'aio' && p.sourceId !== 'aio')
    check(p.compatibility.compatible && p.target.os === 'any' && p.target.arch === 'any' &&
      p.target.abi === 'none', 'incompatible')
    const manifest = parsePackage(encode(p.manifest))
    check(manifest.publisher === p.publisher && manifest.id === p.id && manifest.version === p.version &&
      p.originalRef && manifest.contributions.every(c => c.kind !== 'query' && !c.permissions.length), 'integrity')
    const key = group(p)
    const members = groups.get(key) ?? []
    check(!members.some(m => name(m) === name(p)), 'conflict')
    members.push(p)
    groups.set(key, members)
    for (const part of manifest.contributions) {
      const id = `${name(p)}#${part.id}`
      check(!nodes.has(id), 'conflict')
      nodes.set(id, p)
    }
  }
  const choices = new Map<string, Record<string, string>>()
  for (const [edge, provider] of Object.entries(select)) {
    const a = nodes.get(edge.split(':')[0])
    const b = nodes.get(provider)
    check(a && b && group(a) === group(b))
    const entries = choices.get(group(a)) ?? Object.create(null)
    entries[edge] = provider
    choices.set(group(a), entries)
  }
  const locks: Snapshot['locks'] = []
  for (const [key, members] of groups) {
    const retained = members.filter(p => previous.proofs.some(old => group(old) === key && name(old) === name(p)))
    const pins = previous.locks.filter(lock => {
      check(lock.consumerProof && lock.providerProof && group(lock.consumerProof) === group(lock.providerProof) &&
        lock.digest === lock.providerProof.sha256 && lock.consumer.startsWith(`${name(lock.consumerProof)}#`) &&
        lock.provider.startsWith(`${name(lock.providerProof)}#`) &&
        previous.proofs.some(p => same(p, lock.consumerProof)) &&
        previous.proofs.some(p => same(p, lock.providerProof)), 'integrity')
      return group(lock.consumerProof) === key
    })
    try {
      const resolved = resolvePackages(members.map(binding), { packages: retained.map(binding), locks: pins }, choices.get(key))
      for (const lock of resolved.locks) {
        locks.push({ ...lock, consumerProof: nodes.get(lock.consumer)!, providerProof: nodes.get(lock.provider)! })
      }
    } catch {
      throw new Failure('conflict')
    }
  }
  return locks
}

const schema = `
  CREATE TABLE catalog(format INTEGER, min_writer INTEGER, committed INTEGER, domain TEXT);
  CREATE TABLE distribution_ops(
    v INTEGER, source TEXT, identityDomain TEXT, project TEXT, subject TEXT, binding TEXT,
    action TEXT, requestKey TEXT, opId TEXT, intent TEXT NOT NULL, state TEXT NOT NULL,
    receipt TEXT, PRIMARY KEY(project,opId),
    UNIQUE(v,source,identityDomain,project,subject,binding,action,requestKey));
  CREATE TABLE distribution_markers(project TEXT, opId TEXT, nonce TEXT UNIQUE,
    epoch INTEGER, snapshot TEXT, digest TEXT, PRIMARY KEY(project,opId));
  CREATE TABLE distribution_uncertain(project TEXT, opId TEXT, PRIMARY KEY(project,opId));
  CREATE TABLE distribution_projects(project TEXT PRIMARY KEY, epoch INTEGER, data TEXT, digest TEXT);
  CREATE TABLE distribution_artifacts(identity TEXT PRIMARY KEY, digest TEXT UNIQUE, generation TEXT, proof TEXT);
  CREATE TABLE distribution_refs(project TEXT, digest TEXT, PRIMARY KEY(project,digest));
  CREATE TABLE distribution_holds(digest TEXT, kind TEXT CHECK(kind IN ('hold','lease','recovery')),
    owner TEXT, PRIMARY KEY(digest,kind,owner));
  CREATE TABLE distribution_rules(id TEXT PRIMARY KEY, sequence INTEGER, rule TEXT);
  CREATE TABLE distribution_security_audit(auditId TEXT PRIMARY KEY, domain TEXT, eventSeq INTEGER,
    previousDigest TEXT, eventDigest TEXT, payload TEXT, UNIQUE(domain,eventSeq));
  CREATE TRIGGER immutable_update BEFORE UPDATE ON distribution_security_audit
    BEGIN SELECT RAISE(ABORT,'append only'); END;
  CREATE TRIGGER immutable_delete BEFORE DELETE ON distribution_security_audit
    BEGIN SELECT RAISE(ABORT,'append only'); END;
  CREATE TRIGGER immutable_insert BEFORE INSERT ON distribution_security_audit
    WHEN EXISTS(SELECT 1 FROM distribution_security_audit WHERE auditId=NEW.auditId OR
      (domain=NEW.domain AND eventSeq=NEW.eventSeq))
    BEGIN SELECT RAISE(ABORT,'append only'); END;
`

type Point = { seq: number; digest: string }
type Pending = { next: Point; operation?: { project: string; opId: string } }
type Project = Snapshot & { isolated: Record<string, 'isolated' | 'pending_reapproval'> }
type Event = {
  action: string; ctx?: Ctx; stamp?: Stamp; intent?: Intent; opId?: string
  proofs?: Proof[]; before?: number; after?: number; decision?: Decision; epochs?: Epochs
}

// One independent database per management domain. These synchronous callbacks run
// under the protected service lease. prepare/finish compare-and-swap the checkpoint.
export interface DistributionHost {
  domain: string
  now(): number
  authorize(ctx: Ctx, intent?: Intent): void
  assertCurrent(ctx: Ctx, stamp: Stamp): void
  assertIsolation(decision: Decision, stamp: Stamp): void
  // Protected deny survives an audit failure and process restart. authorize must
  // respect this barrier until the corresponding isolation has been sealed.
  fence(decision: Decision, stamp: Stamp): void
  isolated(decision: Decision, stamp: Stamp): void
  verify(ctx: Ctx, proof: Proof, stamp: Stamp): void
  verifyPlan(ctx: Ctx, intent: Intent, plan: Plan): void
  checkpoint(): { sealed: Point; pending?: Pending }
  prepare(sealed: Point, pending: Pending): void
  finish(point: Point): void
  fault?(point: 'migration' | 'beforeCommit' | 'afterCommit'): void
}

function matches(p: Proof, rule: PolicyRevocation) {
  return Object.entries(rule.scope).every(([k, v]) => p[k as keyof Proof] === v)
}

function blocked(proj: Project, rules: PolicyRevocation[]) {
  const denied = new Set(proj.proofs.filter(p => rules.some(r => matches(p, r))).map(p => p.sha256))
  let count: number
  do {
    count = denied.size
    for (const lock of proj.locks) {
      if (!lock.optional && denied.has(lock.digest)) denied.add(lock.consumerProof.sha256)
    }
  } while (count !== denied.size)
  return denied
}

export function openDistributionStore(db: DatabaseSync, host: DistributionHost) {
  const { domain } = host
  const live = new Set<string>()
  const sql = (query: string) => db.prepare(query)
  const empty = () => !sql("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get()
  function guard() {
    const rows = sql('SELECT * FROM catalog').all()
    check(rows.length === 1 && rows[0].format === 3 && rows[0].min_writer === 3 &&
      rows[0].committed === 1 && rows[0].domain === domain, 'read_only')
  }
  function rollback() {
    if (db.isTransaction) db.exec('ROLLBACK')
  }
  if (empty()) {
    db.exec('BEGIN IMMEDIATE')
    try {
      if (empty()) {
        const initial = host.checkpoint()
        check(!initial.pending && same(initial.sealed, { seq: 0, digest: origin }), 'read_only')
        db.exec(schema)
        sql('INSERT INTO catalog VALUES(3,3,0,?)').run(domain)
        host.fault?.('migration')
        db.exec('UPDATE catalog SET committed=1')
      }
      db.exec('COMMIT')
    } catch (error) {
      rollback()
      throw error
    }
  }
  guard()

  function project(id: string): Project {
    const row = sql('SELECT * FROM distribution_projects WHERE project=?').get(id)
    if (!row) return { epoch: 0, proofs: [], locks: [], isolated: {} }
    const data: Project = JSON.parse(String(row.data))
    check(row.digest === hash(data) && row.epoch === data.epoch, 'integrity')
    return data
  }

  function save(id: string, data: Project) {
    check(Number.isSafeInteger(data.epoch), 'stale')
    sql('INSERT OR REPLACE INTO distribution_projects VALUES(?,?,?,?)').run(id, data.epoch, encode(data), hash(data))
    sql('DELETE FROM distribution_refs WHERE project=?').run(id)
    for (const proof of data.proofs) sql('INSERT INTO distribution_refs VALUES(?,?)').run(id, proof.sha256)
  }

  function recover(): Point {
    let point = { seq: 0, digest: origin }
    for (const row of sql('SELECT * FROM distribution_security_audit ORDER BY eventSeq').iterate()) {
      check(row.domain === domain && row.eventSeq === point.seq + 1 && row.previousDigest === point.digest &&
        row.eventDigest === hash([domain, row.auditId, row.eventSeq, point.digest, row.payload]), 'integrity')
      point = { seq: point.seq + 1, digest: String(row.eventDigest) }
    }
    const { sealed, pending } = host.checkpoint()
    if (pending && same(pending.next, point)) host.finish(point)
    else {
      check(same(point, sealed), 'read_only')
      if (pending) {
        // A protected prepare with the old intact tail proves SQLite rolled back.
        const op = pending.operation
        if (op) {
          check(!sql('SELECT 1 FROM distribution_markers WHERE project=? AND opId=?').get(op.project, op.opId), 'integrity')
          sql("UPDATE distribution_ops SET state='aborted' WHERE project=? AND opId=? AND state='pending' AND receipt IS NULL")
            .run(op.project, op.opId)
        }
        host.finish(point)
      }
    }
    return point
  }

  function audit(event: Event, auditId: string, point: Point, result: string) {
    const { ctx, stamp, intent, decision } = event
    const payload = encode({
      requestId: ctx?.requestId, opId: intent?.opId ?? event.opId, action: event.action, mutation: intent?.action,
      subject: ctx && hash([ctx.principal.identityDomain, ctx.principal.subjectId]),
      project: ctx && hash(ctx.projectInstance), source: intent?.sourceId, publisher: intent?.publisher,
      artifacts: event.proofs?.map(({ sourceId, publisher, keyId, version, sha256, releaseDigest }) =>
        ({ sourceId, publisher, keyId, version, sha256, releaseDigest })),
      sequence: stamp?.sequence, policyDigest: stamp?.policyDigest, denyGeneration: stamp?.denyGeneration,
      rules: decision?.rules.map(r => [r.ruleId, r.reasonCode]), before: event.before, after: event.after,
      affected: Object.entries(event.epochs ?? {}).map(([id, epoch]) => [hash(id), epoch - 1, epoch]),
      time: host.now(), result, repairOwner: ctx && intent?.action === 'repair' ? hash(ctx.principal.subjectId) : undefined,
    })
    const seq = point.seq + 1
    const digest = hash([domain, auditId, seq, point.digest, payload])
    check(sql('INSERT INTO distribution_security_audit VALUES(?,?,?,?,?,?)')
      .run(auditId, domain, seq, point.digest, digest, payload).changes === 1, 'unavailable')
    return { seq, digest }
  }

  function validate(event: Event) {
    const { ctx, stamp, decision } = event
    if (stamp) check(stamp.domain === domain)
    if (ctx) {
      check(ctx.deadline > host.now(), 'timeout')
      check(ctx.principal.expiresAt > host.now())
      host.authorize(ctx, event.intent)
      if (stamp) {
        check(stamp.authEpoch === ctx.principal.authEpoch && stamp.expiresAt > host.now(), 'stale')
        host.assertCurrent(ctx, stamp)
      }
    } else if (decision && stamp) host.assertIsolation(decision, stamp)
  }

  function run<T>(event: Event, work: (id: string) => T): Result<T> {
    let prepared = false
    let started = false
    const requestId = event.ctx?.requestId ?? event.action
    try {
      if (event.decision && event.stamp) {
        check(event.stamp.domain === domain)
        host.assertIsolation(event.decision, event.stamp)
        host.fence(event.decision, event.stamp)
      }
      db.exec('BEGIN IMMEDIATE')
      started = true
      guard()
      const point = recover()
      validate(event)
      const id = randomUUID()
      const value = work(id)
      const next = audit(event, id, point, 'ok')
      validate(event)
      const operation = event.action === 'commit' && event.intent && event.after !== undefined
        ? { project: event.intent.projectInstance, opId: event.intent.opId } : undefined
      prepared = true
      host.prepare(point, { next, operation })
      if (operation) host.fault?.('beforeCommit')
      db.exec('COMMIT')
      if (operation) host.fault?.('afterCommit')
      host.finish(next)
      validate(event)
      if (event.decision && event.stamp) host.isolated(event.decision, event.stamp)
      return { ok: true, value }
    } catch (error) {
      if (started) rollback()
      let code: DistributionError = error instanceof Failure ? error.code :
        (error as { errcode?: number })?.errcode === 5 ? 'busy' : 'unavailable'
      if (!prepared && started && code !== 'read_only') {
        try {
          db.exec('BEGIN IMMEDIATE')
          guard()
          const point = recover()
          const next = audit(event, randomUUID(), point, code)
          host.prepare(point, { next })
          db.exec('COMMIT')
          host.finish(next)
        } catch {
          rollback()
          code = 'unavailable'
        }
      }
      return { ok: false, code, requestId }
    }
  }

  function rules() {
    return sql('SELECT rule FROM distribution_rules').all().map(row => JSON.parse(String(row.rule)) as PolicyRevocation)
      .filter(r => !r.liftApproval && r.effectiveAt <= host.now())
  }

  function lookup(ctx: Ctx, opId: string, event: Event): Op {
    const row = sql('SELECT * FROM distribution_ops WHERE project=? AND opId=? AND identityDomain=? AND subject=?')
      .get(ctx.projectInstance, opId, ctx.principal.identityDomain, ctx.principal.subjectId)
    check(row)
    const intent: Intent = JSON.parse(String(row.intent))
    check(intent.opId === opId && intent.projectInstance === ctx.projectInstance &&
      intent.identityDomain === ctx.principal.identityDomain && intent.subjectId === ctx.principal.subjectId)
    host.authorize(ctx, intent)
    event.intent = intent
    const marker = sql('SELECT * FROM distribution_markers WHERE project=? AND opId=?').get(ctx.projectInstance, opId)
    const current = project(ctx.projectInstance)
    event.before = current.epoch
    if (marker && row.receipt && row.state === 'committed' && sql('SELECT json_valid(?) valid').get(row.receipt)?.valid) {
      const receipt: Receipt = JSON.parse(String(row.receipt))
      if (receipt?.opId === opId && receipt.epoch === marker.epoch && current.epoch >= receipt.epoch &&
        (current.epoch > receipt.epoch || marker.snapshot === hash(current)) &&
        marker.digest === hash([intent, receipt, marker.snapshot]) &&
        sql('SELECT 1 FROM distribution_security_audit WHERE auditId=?').get(receipt.auditId)) {
        return { intent, state: 'committed', receipt }
      }
    }
    if (!marker && !row.receipt && (row.state === 'aborted' || row.state === 'pending')) {
      if (row.state === 'aborted' || (ctx.action !== 'reconcile' && live.has(encode([ctx.projectInstance, opId])))) {
        return { intent, state: row.state }
      }
    }
    sql('INSERT OR IGNORE INTO distribution_uncertain VALUES(?,?)').run(ctx.projectInstance, opId)
    sql("UPDATE distribution_ops SET state='unknown' WHERE project=? AND opId=? AND state='pending'")
      .run(ctx.projectInstance, opId)
    return { intent, state: 'unknown' }
  }

  function available(i: Intent) {
    check(!sql('SELECT 1 FROM distribution_uncertain WHERE project=?').get(i.projectInstance), 'busy')
    check(!sql(`SELECT 1 FROM distribution_ops o LEFT JOIN distribution_markers m USING(project,opId)
      WHERE o.project=? AND (o.state='unknown' OR (o.state='pending' AND o.opId<>? AND o.binding=?)
      OR (o.state='committed' AND (m.digest IS NULL OR o.receipt IS NULL))
      OR (o.state<>'committed' AND m.digest IS NOT NULL))`).get(i.projectInstance, i.opId, i.binding), 'busy')
  }

  function install(proof: Proof) {
    const { publisher, id, version, target: { os, arch, abi }, sha256 } = proof
    const key = encode([publisher, id, version, os, arch, abi])
    const row = sql('SELECT * FROM distribution_artifacts WHERE identity=?').get(key)
    check(!row || row.digest === sha256, 'integrity')
    sql(`INSERT INTO distribution_artifacts VALUES(?,?,?,?)
      ON CONFLICT(identity) DO UPDATE SET generation=excluded.generation,proof=excluded.proof`)
      .run(key, sha256, randomUUID(), encode(proof))
  }

  const store: DistributionStore = {
    async snapshot(ctx, stamp) {
      const event: Event = { ctx, stamp, action: 'snapshot' }
      return run(event, () => {
        const old = project(ctx.projectInstance)
        event.before = old.epoch
        check(old.epoch === stamp.epoch, 'stale')
        const denied = blocked(old, rules())
        const proofs = old.proofs.filter(p => !old.isolated[p.sha256] && !denied.has(p.sha256))
        event.proofs = proofs
        for (const p of proofs) host.verify(ctx, p, stamp)
        const locks = old.locks.filter(l => proofs.some(p => p.sha256 === l.consumerProof.sha256) &&
          proofs.some(p => p.sha256 === l.digest))
        const active = { epoch: old.epoch, proofs, locks }
        check(same(resolveDistribution(proofs, active), locks), 'integrity')
        return active
      })
    },

    async beginIntent(ctx, intent) {
      const event: Event = { ctx, action: 'begin', opId: intent.opId }
      let created = false
      const result = run(event, () => {
        const i = intent
        check(i.v === 1 && i.identityDomain === ctx.principal.identityDomain && i.subjectId === ctx.principal.subjectId &&
          i.projectInstance === ctx.projectInstance && i.action === ctx.action && i.publisher !== 'aio' && i.sourceId !== 'aio')
        event.intent = i
        host.authorize(ctx, i)
        const keys = [i.v, i.sourceId, i.identityDomain, i.projectInstance, i.subjectId, i.binding, i.action, i.requestKey]
        const hit = sql(`SELECT opId FROM distribution_ops WHERE
          (v,source,identityDomain,project,subject,binding,action,requestKey)=(?,?,?,?,?,?,?,?)`).get(...keys)
        const collision = sql('SELECT opId FROM distribution_ops WHERE project=? AND opId=?').get(i.projectInstance, i.opId)
        if (collision || hit) {
          const prior = lookup(ctx, String((collision ?? hit)?.opId), event)
          check(same(prior.intent, { ...i, opId: prior.intent.opId }), 'conflict')
          return prior
        }
        available(i)
        event.before = project(i.projectInstance).epoch
        check(i.expectedEpoch === event.before, 'stale')
        sql("INSERT INTO distribution_ops VALUES(?,?,?,?,?,?,?,?,?,?,'pending',NULL)").run(...keys, i.opId, encode(i))
        created = true
        return { intent: i, state: 'pending' as const }
      })
      if (result.ok && created) live.add(encode([intent.projectInstance, intent.opId]))
      return result
    },

    async status(ctx, opId) {
      const event: Event = { ctx, action: ctx.action, opId }
      return run(event, () => {
        check(ctx.action === 'status' || ctx.action === 'reconcile')
        return lookup(ctx, opId, event)
      })
    },

    async commit(ctx, op, plan, stamp, confirmation) {
      const event: Event = { ctx, stamp, action: 'commit', opId: op.intent.opId }
      const result = run(event, auditId => {
        const prior = lookup(ctx, op.intent.opId, event)
        const i = prior.intent
        check(same(i, op.intent) && i.action === ctx.action)
        if (prior.state === 'committed') return prior.receipt
        check(prior.state === 'pending' && op.state === 'pending', 'busy')
        available(i)
        const id = ctx.projectInstance
        const old = project(id)
        check(old.epoch === i.expectedEpoch && plan.epoch === old.epoch && stamp.epoch === old.epoch &&
          same(stamp, plan.stamp) && plan.expiresAt > host.now() && confirmation.expiresAt > host.now(), 'stale')
        check(same(confirmation.principal, ctx.principal) && confirmation.projectInstance === id &&
          confirmation.root === ctx.root && confirmation.action === i.action && confirmation.planDigest === plan.digest &&
          confirmation.nonce && !sql('SELECT 1 FROM distribution_markers WHERE nonce=?').get(confirmation.nonce))
        host.verifyPlan(ctx, i, plan)
        const { proofs, locks, diff } = plan
        event.proofs = proofs
        const before = old.proofs.map(p => p.sha256)
        const after = proofs.map(p => p.sha256)
        const bound = after.filter(d => !before.includes(d) || old.isolated[d])
        const removed = before.filter(d => !after.includes(d))
        const retained = after.filter(d => !bound.includes(d))
        for (const [k, list] of Object.entries({ bound, removed, retained })) {
          check(same([...diff[k as keyof typeof diff]].sort(), list.sort()), 'conflict')
        }
        const owned = (p: Proof) => p.domain === domain && p.publisher === i.publisher && p.sourceId === i.sourceId
        for (const p of old.proofs) if (removed.includes(p.sha256)) check(owned(p))
        if (i.action === 'repair') check(!bound.length && removed.length)
        const denied = rules()
        for (const p of proofs) {
          check(p.domain === domain && !denied.some(rule => matches(p, rule)))
          if (bound.includes(p.sha256)) check(owned(p) && same(p.target, i.target) && old.isolated[p.sha256] !== 'isolated')
          else check(old.proofs.some(q => q.sha256 === p.sha256 && group(q) === group(p)))
          host.verify(ctx, p, stamp)
        }
        // E authenticates the explicit selections in the confirmed plan.
        const select = Object.fromEntries(locks.map(l => [`${l.consumer}:${l.name}`, l.provider]))
        check(same(resolveDistribution(proofs, old, select), locks), 'conflict')
        if (i.action === 'repair') check(locks.every(l => old.locks.some(pin => same(l, pin))))
        for (const p of proofs) if (bound.includes(p.sha256)) install(p)
        const epoch = old.epoch + 1
        const data = { proofs, locks, epoch, isolated: {} }
        save(id, data)
        const receipt = { ...diff, epoch, opId: i.opId, auditId }
        const snapshot = hash(data)
        sql('INSERT INTO distribution_markers VALUES(?,?,?,?,?,?)')
          .run(id, i.opId, confirmation.nonce, epoch, snapshot, hash([i, receipt, snapshot]))
        check(sql("UPDATE distribution_ops SET state='committed',receipt=? WHERE project=? AND opId=? AND state='pending'")
          .run(encode(receipt), id, i.opId).changes === 1, 'conflict')
        event.after = epoch
        return receipt
      })
      live.delete(encode([ctx.projectInstance, op.intent.opId]))
      return result
    },

    async isolate(requested, decision, stamp) {
      if (requested !== domain) return { ok: false, requestId: 'isolate', code: 'denied' }
      const event: Event = { action: 'isolate', decision, stamp }
      return run(event, () => {
        check(decision.state !== 'unknown')
        for (const rule of decision.rules) {
          const row = sql('SELECT * FROM distribution_rules WHERE id=?').get(rule.ruleId)
          if (row) {
            const prior: PolicyRevocation = JSON.parse(String(row.rule))
            check(Number(row.sequence) <= stamp.sequence && (same(prior, rule) ||
              (rule.liftApproval && stamp.sequence > Number(row.sequence) && same(rule.scope, prior.scope) &&
                rule.reasonCode === prior.reasonCode)), 'stale')
          } else check(!rule.liftApproval)
          sql('INSERT OR REPLACE INTO distribution_rules VALUES(?,?,?)').run(rule.ruleId, stamp.sequence, encode(rule))
        }
        const active = rules()
        check(decision.state !== 'deny' || active.length)
        const epochs: Epochs = Object.create(null)
        event.epochs = epochs
        for (const row of sql('SELECT project FROM distribution_projects ORDER BY project').all()) {
          const id = String(row.project)
          const old = project(id)
          const denied = blocked(old, active)
          const next: Project['isolated'] = {}
          for (const p of old.proofs) {
            if (denied.has(p.sha256)) next[p.sha256] = 'isolated'
            else if (old.isolated[p.sha256]) next[p.sha256] = 'pending_reapproval'
          }
          if (same(next, old.isolated)) continue
          old.isolated = next
          epochs[id] = ++old.epoch
          save(id, old)
        }
        return epochs
      })
    },
  }

  return {
    ...store,
    collect(ticket: PackageTicket) {
      return run({ action: 'collect' }, () => sql(`UPDATE distribution_artifacts SET proof=NULL
        WHERE digest=? AND generation=? AND proof IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM distribution_refs WHERE digest=?)
        AND NOT EXISTS(SELECT 1 FROM distribution_holds WHERE digest=?)`)
        .run(ticket.digest, ticket.generation, ticket.digest, ticket.digest).changes === 1)
    },
  }
}

// Explicit upgrade of the separate G1 file. No distribution row is imported.
// An already open v2 writer continues to compare against v2 and fails closed.
export function migrateStaticCatalog(db: DatabaseSync, approved: ReadonlySet<string>, interrupt?: () => void) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const rows = db.prepare('SELECT * FROM catalog').all()
    check(rows.length === 1 && rows[0].committed === 1 && rows[0].format === rows[0].min_writer, 'read_only')
    if (rows[0].format === 2) {
      db.exec(`UPDATE catalog SET committed=0;
        CREATE TABLE static_origin(digest TEXT PRIMARY KEY, source TEXT);
        UPDATE catalog SET format=3,min_writer=3;`)
      for (const row of db.prepare('SELECT digest,identity,json FROM artifacts').all()) {
        const digest = String(row.digest)
        let verified = false
        try {
          if (approved.has(digest) && typeof row.json === 'string' && packageDigest(row.json) === digest) {
            const p = parsePackage(row.json)
            verified = p.publisher === 'aio' && row.identity === `aio/${p.id}@${p.version}`
          }
        } catch {
          // Preserve corrupt or unproven rows for administrator review.
        }
        db.prepare('INSERT INTO static_origin VALUES(?,?)').run(digest, verified ? 'aio' : null)
        if (!verified) db.prepare(`INSERT OR IGNORE INTO static_isolation
          SELECT project,digest FROM bindings WHERE digest=?`).run(digest)
      }
      interrupt?.()
      db.exec('UPDATE catalog SET committed=1')
    } else check(rows[0].format === 3 && db.prepare("SELECT 1 FROM sqlite_schema WHERE name='static_origin'").get(), 'read_only')
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

