import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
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

function failureCode(error: unknown): DistributionError {
  if (error instanceof Error && error.message === 'denied') return 'denied'
  if ((error as { errcode?: number })?.errcode === 5) return 'busy'
  const code = (error as { code?: unknown })?.code
  switch (code) {
    case 'invalid': case 'too_large': case 'denied': case 'integrity': case 'incompatible':
    case 'stale': case 'conflict': case 'busy': case 'read_only': case 'unavailable': case 'timeout':
      return code
    default: return 'unavailable'
  }
}

function authorized<T>(resolve: () => T): T {
  try { return resolve() } catch { throw new Failure('denied') }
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

const historyTable = `CREATE TABLE distribution_history(
          project TEXT, opId TEXT, proofs TEXT NOT NULL, PRIMARY KEY(project,opId))`
const schema = `
  CREATE TABLE catalog(format INTEGER, min_writer INTEGER, committed INTEGER, domain TEXT);
  ${historyTable};
  CREATE TABLE distribution_ops(
    v INTEGER, source TEXT, identityDomain TEXT, project TEXT, subject TEXT, binding TEXT,
    action TEXT, requestKey TEXT, publisher TEXT, opId TEXT, intent TEXT NOT NULL, state TEXT NOT NULL,
    receipt TEXT, PRIMARY KEY(project,opId),
    UNIQUE(v,source,identityDomain,project,subject,binding,action,requestKey));
  CREATE TABLE distribution_markers(project TEXT, opId TEXT, nonce TEXT UNIQUE,
    epoch INTEGER, snapshot TEXT, digest TEXT, PRIMARY KEY(project,opId));
  CREATE TABLE distribution_uncertain(project TEXT, opId TEXT, PRIMARY KEY(project,opId));
  CREATE TABLE distribution_projects(project TEXT PRIMARY KEY, epoch INTEGER);
  CREATE TABLE distribution_partitions(project TEXT, identityDomain TEXT, source TEXT, publisher TEXT,
    data TEXT, digest TEXT, PRIMARY KEY(project,identityDomain,source,publisher));
  CREATE TABLE distribution_grants(grantHash TEXT PRIMARY KEY, source TEXT, publisher TEXT);
  CREATE TABLE distribution_artifacts(identity TEXT PRIMARY KEY, digest TEXT UNIQUE, generation TEXT, proof TEXT);
  CREATE TABLE distribution_refs(project TEXT, identityDomain TEXT, source TEXT, publisher TEXT, digest TEXT, keyId TEXT,
    PRIMARY KEY(project,identityDomain,source,publisher,digest));
  CREATE TABLE distribution_holds(digest TEXT, kind TEXT CHECK(kind IN ('hold','lease','recovery')),
    owner TEXT, PRIMARY KEY(digest,kind,owner));
  CREATE TABLE distribution_rules(origin TEXT, id TEXT, generation INTEGER, rule TEXT, PRIMARY KEY(origin,id));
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

const definitions = schema.trim().split(/;\s*(?=CREATE )/).map(s => s.replace(/;$/, ''))
const tables = definitions.filter(s => s.startsWith('CREATE TABLE '))

function catalogVersion(db: DatabaseSync, domain: string, upgrade = false) {
  const objects = db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all()
  const actual = new Set(objects.map(object => String(object.sql)))
  check(actual.has(tables[0]), 'read_only')
  const rows = db.prepare('SELECT * FROM catalog').all()
  const row = rows[0]
  check(rows.length === 1 && row.domain === domain && row.committed === 1 &&
    row.format === row.min_writer, 'read_only')
  if (row.format === 5) {
    check(tables.every(table => actual.has(table)), 'read_only')
    return 5
  }
  check(upgrade && (row.format === 3 || row.format === 4), 'read_only')
  // Legacy writers created history lazily. No other schema deviation is trusted.
  const expected = definitions.filter(s => s !== historyTable || actual.has(s))
  check(objects.length === expected.length && expected.every(s => actual.has(s)), 'read_only')
  return row.format
}

type Point = { seq: number; digest: string }
type Operation = { project: string; opId: string }
type Fallback = { point: Point; outcomes: (Operation & { committed: boolean })[] }
type Pending = { next: Point; operation?: Operation; fallback?: Fallback }
type Project = Snapshot & { isolated: Record<string, 'isolated' | 'pending_reapproval'> }
type Scope = Pick<Intent, 'sourceId' | 'publisher'>
type Partition = [string, string, string, string]
type Recovery = { opId: string; result: string; basis: string }
// Internal attestation only. A copied or synthetic receipt cannot establish isolation.
const isolatedReceipts = new WeakMap<Receipt, Proof[]>()
const historicalReceipts = new WeakMap<Receipt, { intent: Intent; proofs: Proof[] }>()
export function historicalProof(ctx: Ctx, receipt: Receipt, digest: string) {
  const entry = historicalReceipts.get(receipt)
  if (!entry) return
  const { intent, proofs } = entry
  if (intent.projectInstance !== ctx.projectInstance || intent.opId !== receipt.opId ||
    intent.identityDomain !== ctx.principal.identityDomain || intent.subjectId !== ctx.principal.subjectId) return
  return proofs.find(p => p.sha256 === digest)
}
export function isolatedAtRead(receipt: Receipt, proof: Proof) {
  return isolatedReceipts.get(receipt)?.some(p => same(p, proof)) === true
}
type Event = {
  historyDigest?: string; partitions?: Record<string, string>
  fallback?: Fallback; markerDigest?: string; isolation?: string[]
  scope?: Scope; policy?: Pick<Stamp, 'sequence' | 'policyDigest' | 'denyGeneration'>; recovery?: Recovery[]; scan?: boolean
  action: string; ctx?: Ctx; stamp?: Stamp; intent?: Intent; opId?: string
  proofs?: Proof[]; before?: number; after?: number; decision?: Decision; epochs?: Epochs
}

// One independent database per management domain. These synchronous callbacks run
// under the protected service lease. prepare/finish compare-and-swap the checkpoint.
export interface DistributionHost {
  domain: string
  now(): number
  authorize(ctx: Ctx, intent?: Intent): void
  // Resolve live grant facts under the same lease, including for stamp-less reads.
  grant?(ctx: Ctx): Scope & { stamp: Stamp }
  provesAbort?(ctx: Ctx, intent: Intent): boolean
  assertCurrent(ctx: Ctx, stamp: Stamp): void
  assertIsolation(decision: Decision, stamp: Stamp): void
  // Protected deny survives an audit failure and process restart. authorize must
  // respect this barrier until the corresponding isolation has been sealed.
  fence(decision: Decision, stamp: Stamp): void
  isolated(decision: Decision, stamp: Stamp): void
  verify(ctx: Ctx, proof: Proof, stamp: Stamp): void
  verifyPlan(ctx: Ctx, intent: Intent, plan: Plan): void
  checkpoint(): { sealed: Point; pending?: Pending }
  // Atomic replacement under the lease, preserving fallback until SQLite commits.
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
    catalogVersion(db, domain)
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
        sql('INSERT INTO catalog VALUES(5,5,0,?)').run(domain)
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

  function epochOf(id: string) {
    return Number(sql('SELECT epoch FROM distribution_projects WHERE project=?').get(id)?.epoch ?? 0)
  }

  function partition(ctx: Ctx, scope: Scope): Partition {
    return [ctx.projectInstance, ctx.principal.identityDomain, scope.sourceId, scope.publisher]
  }

  const where = 'project=? AND identityDomain=? AND source=? AND publisher=?'
  // Rebuilt under BEGIN IMMEDIATE from the checkpoint-verified audit, including
  // isolation writes that advance several partitions at the same project epoch.
  const snapshots = new Map<string, string>()
  const commits = new Map<string, Map<string, string>>()
  function project(key: Partition): Project {
    const epoch = epochOf(key[0])
    const row = sql(`SELECT data,digest FROM distribution_partitions WHERE ${where}`).get(...key)
    check(row?.digest === snapshots.get(hash(key)), 'integrity')
    if (!row) return { epoch, proofs: [], locks: [], isolated: {} }
    const data: Project = JSON.parse(String(row.data))
    check(row.digest === hash([key, data]) && data.epoch <= epoch, 'integrity')
    const owned = (p: Proof) => p.domain === domain && p.sourceId === key[2] && p.publisher === key[3]
    check(data.proofs.every(owned) && data.locks.every(l => owned(l.consumerProof) && owned(l.providerProof)))
    return { ...data, epoch }
  }

  function save(key: Partition, data: Project, event: Event) {
    check(Number.isSafeInteger(data.epoch), 'stale')
    event.partitions ??= {}
    event.partitions[hash(key)] = hash([key, data])
    sql('INSERT OR REPLACE INTO distribution_projects VALUES(?,?)').run(key[0], data.epoch)
    sql('INSERT OR REPLACE INTO distribution_partitions VALUES(?,?,?,?,?,?)').run(...key, encode(data), hash([key, data]))
    sql(`DELETE FROM distribution_refs WHERE ${where}`).run(...key)
    for (const p of data.proofs) sql('INSERT INTO distribution_refs VALUES(?,?,?,?,?,?)').run(...key, p.sha256, p.keyId)
  }

  function recover(event: Event): Point {
    event.recovery = []
    snapshots.clear()
    commits.clear()
    let point = { seq: 0, digest: origin }
    for (const row of sql('SELECT * FROM distribution_security_audit ORDER BY eventSeq').iterate()) {
      check(row.domain === domain && row.eventSeq === point.seq + 1 && row.previousDigest === point.digest &&
        row.eventDigest === hash([domain, row.auditId, row.eventSeq, point.digest, row.payload]), 'integrity')
      point = { seq: point.seq + 1, digest: String(row.eventDigest) }
      const record = JSON.parse(String(row.payload))
      if (record.result !== 'ok') continue
      if (record.action === 'commit' && record.markerDigest) {
        const entries = commits.get(record.project) ?? new Map<string, string>()
        check(!entries.has(record.opId), 'integrity')
        entries.set(record.opId, String(row.auditId))
        commits.set(record.project, entries)
      }
      for (const [key, digest] of Object.entries<string>(record.partitions ?? {})) snapshots.set(key, digest)
    }
    const { sealed, pending } = host.checkpoint()
    event.fallback = undefined
    if (!pending) {
      check(same(point, sealed), 'read_only')
      return point
    }
    const committed = same(pending.next, point)
    if (!committed) check(same(point, pending.fallback?.point ?? sealed), 'read_only')
    const outcomes = committed ? [] : [...(pending.fallback?.outcomes ?? [])]
    if (pending.operation) outcomes.push({ ...pending.operation, committed })
    event.fallback = { point, outcomes }
    for (const op of outcomes) {
      if (op.committed) {
        const row = sql('SELECT * FROM distribution_ops WHERE project=? AND opId=?').get(op.project, op.opId)
        const marker = sql('SELECT * FROM distribution_markers WHERE project=? AND opId=?').get(op.project, op.opId)
        if (row?.state === 'committed' && evidence(row, marker)) {
          event.recovery.push({ opId: op.opId, result: 'committed', basis: 'prepared_tail' })
        } else {
          uncertain(op.project, op.opId, event, 'missing_terminal_proof')
        }
        continue
      }
      check(!sql('SELECT 1 FROM distribution_markers WHERE project=? AND opId=?').get(op.project, op.opId), 'integrity')
      check(sql("UPDATE distribution_ops SET state='aborted' WHERE project=? AND opId=? AND state='pending' AND receipt IS NULL")
        .run(op.project, op.opId).changes === 1, 'integrity')
      event.recovery.push({ opId: op.opId, result: 'aborted', basis: 'sealed_tail_no_marker' })
    }
    return point
  }

  function seal(event: Event, next: Point, operation?: Operation) {
    const { sealed } = host.checkpoint()
    const pending = { next, ...(operation && { operation }), ...(event.fallback && { fallback: event.fallback }) }
    host.prepare(sealed, pending)
    check(same(host.checkpoint().pending, pending), 'unavailable')
    if (operation) host.fault?.('beforeCommit')
    db.exec('COMMIT')
    if (operation) host.fault?.('afterCommit')
    const tail = sql('SELECT * FROM distribution_security_audit ORDER BY eventSeq DESC LIMIT 1').get()
    check(tail && tail.eventSeq === next.seq && tail.eventDigest === next.digest &&
      hash([domain, tail.auditId, tail.eventSeq, tail.previousDigest, tail.payload]) === next.digest, 'integrity')
    host.finish(next)
    const saved = host.checkpoint()
    check(!saved.pending && same(saved.sealed, next), 'unavailable')
  }

  function audit(event: Event, auditId: string, point: Point, result: string) {
    const { ctx, intent, decision } = event
    const stamp = event.stamp ?? event.policy
    const payload = encode({
      requestId: ctx?.requestId, opId: intent?.opId ?? event.opId, action: event.action, mutation: intent?.action,
      markerDigest: event.markerDigest, isolation: event.isolation,
      historyDigest: event.historyDigest, partitions: event.partitions,
      subject: ctx && hash([ctx.principal.identityDomain, ctx.principal.subjectId]),
      project: ctx && hash(ctx.projectInstance), source: intent?.sourceId ?? event.scope?.sourceId,
      publisher: intent?.publisher ?? event.scope?.publisher, recovery: event.recovery?.length ? event.recovery : undefined,
      artifacts: event.proofs?.map(({ sourceId, publisher, keyId, version, sha256, releaseDigest }) =>
        ({ sourceId, publisher, keyId, version, sha256, releaseDigest })),
      sequence: stamp?.sequence, policyDigest: stamp?.policyDigest, denyGeneration: stamp?.denyGeneration,
      rules: decision?.rules.map(r => [ruleOrigin(r), r.ruleId, r.reasonCode]), before: event.before, after: event.after,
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
      authorized(() => host.authorize(ctx, event.intent))
      if (host.grant) {
        const grant = authorized(() => host.grant!(ctx))
        check(grant && grant.sourceId && grant.publisher && grant.sourceId !== 'aio' && grant.publisher !== 'aio')
        check(grant.stamp.domain === domain && grant.stamp.authEpoch === ctx.principal.authEpoch)
        const scope = { sourceId: grant.sourceId, publisher: grant.publisher }
        check(!event.scope || same(event.scope, scope))
        event.scope = scope
        event.policy = grant.stamp
      } else {
        const row = sql('SELECT source,publisher FROM distribution_grants WHERE grantHash=?').get(grantKey(ctx))
        if (row) event.scope = { sourceId: String(row.source), publisher: String(row.publisher) }
      }
      if (event.intent) checkScope(event, event.intent)
      if (stamp) {
        check(stamp.authEpoch === ctx.principal.authEpoch && stamp.expiresAt > host.now(), 'stale')
        host.assertCurrent(ctx, stamp)
      }
    } else if (decision && stamp) host.assertIsolation(decision, stamp)
  }

  // A broken chain cannot authenticate any terminal proof. Record the rejection
  // locally beyond the protected head, leaving the domain fenced for recovery.
  function quarantine(event: Event) {
    const ctx = event.ctx
    if (!ctx || (event.action !== 'begin' && event.action !== 'commit')) return false
    const rows = sql(`SELECT opId FROM distribution_markers WHERE project=:project
      UNION SELECT opId FROM distribution_ops WHERE project=:project AND (state='committed' OR receipt IS NOT NULL)
      UNION SELECT opId FROM distribution_history WHERE project=:project`)
      .all({ ':project': ctx.projectInstance })
    if (!rows.length) return false
    validate(event)
    for (const row of rows) uncertain(ctx.projectInstance, String(row.opId), event, 'damaged_audit')
    const head = host.checkpoint()
    const protectedTail = head.pending?.next ?? head.sealed
    const tail = sql('SELECT eventSeq,eventDigest FROM distribution_security_audit ORDER BY eventSeq DESC LIMIT 1').get()
    const point = tail && Number(tail.eventSeq) > protectedTail.seq
      ? { seq: Number(tail.eventSeq), digest: String(tail.eventDigest) } : protectedTail
    audit(event, randomUUID(), point, 'busy')
    db.exec('COMMIT')
    return true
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
      let point: Point
      try {
        point = recover(event)
      } catch (error) {
        if (!event.fallback && error instanceof Failure && (error.code === 'integrity' || error.code === 'read_only')) {
          prepared = true
          if (quarantine(event)) return { ok: false, code: 'busy', requestId }
        }
        throw error
      }
      validate(event)
      const id = randomUUID()
      let value: T
      try {
        value = work(id)
      } catch (error) {
        // Before business writes, preserve the scan and its rejection together.
        if (!(error instanceof Failure && event.scan)) throw error
        prepared = true
        const next = audit(event, id, point, error.code)
        seal(event, next)
        return { ok: false, code: error.code, requestId }
      }
      const next = audit(event, id, point, 'ok')
      validate(event)
      const operation = event.action === 'commit' && event.intent && event.after !== undefined
        ? { project: event.intent.projectInstance, opId: event.intent.opId } : undefined
      prepared = true
      seal(event, next, operation)
      validate(event)
      if (event.decision && event.stamp) host.isolated(event.decision, event.stamp)
      return { ok: true, value }
    } catch (error) {
      if (started) rollback()
      let code = failureCode(error)
      if (!prepared && started && code !== 'read_only') {
        try {
          db.exec('BEGIN IMMEDIATE')
          guard()
          const point = recover(event)
          const next = audit(event, randomUUID(), point, code)
          seal(event, next)
        } catch {
          rollback()
          code = 'unavailable'
        }
      }
      return { ok: false, code, requestId }
    }
  }

  function ruleOrigin(rule: PolicyRevocation & { local?: boolean }) {
    return rule.local ? 'local' : 'upstream'
  }

  function rules() {
    return sql('SELECT rule FROM distribution_rules').all().map(row => JSON.parse(String(row.rule)) as PolicyRevocation)
      .filter(r => !r.liftApproval && r.effectiveAt <= host.now())
  }

  // Legacy hosts authorize a single source/publisher per grant via the intent.
  // Pin that authorization, never infer a grant from project contents.
  function grantKey(ctx: Ctx) {
    return hash([ctx.projectInstance, ctx.principal.identityDomain, ctx.principal.subjectId, ctx.grantId])
  }

  function checkScope(event: Event, intent: Intent) {
    const scope = event.scope
    check(!scope || (scope.sourceId === intent.sourceId && scope.publisher === intent.publisher))
  }

  type Row = Record<string, SQLOutputValue>
  function evidence(row: Row, marker: Row | undefined) {
    if (!marker || !row.receipt) return
    try {
      const i: Intent = JSON.parse(String(row.intent))
      const receipt: Receipt = JSON.parse(String(row.receipt))
      if (i.projectInstance !== row.project || i.opId !== row.opId || i.subjectId !== row.subject ||
        i.identityDomain !== row.identityDomain || i.sourceId !== row.source || i.publisher !== row.publisher ||
        i.action !== row.action || i.binding !== row.binding || i.requestKey !== row.requestKey || i.v !== row.v ||
        receipt.opId !== i.opId || receipt.epoch !== i.expectedEpoch + 1 || receipt.epoch !== marker.epoch ||
        marker.digest !== hash([i, receipt, marker.snapshot, marker.nonce])) return
      const audit = sql('SELECT payload FROM distribution_security_audit WHERE auditId=?').get(receipt.auditId)
      if (!audit) return
      const recorded = JSON.parse(String(audit.payload))
      if (recorded.action !== 'commit' || recorded.result !== 'ok' || recorded.opId !== i.opId ||
        recorded.markerDigest !== marker.digest || recorded.project !== hash(i.projectInstance) ||
        recorded.subject !== hash([i.identityDomain, i.subjectId]) || recorded.source !== i.sourceId ||
        recorded.publisher !== i.publisher || recorded.after !== receipt.epoch) return
      if (commits.get(hash(i.projectInstance))?.get(i.opId) !== receipt.auditId) return
      if (!recorded.historyDigest) return
      const archive = sql('SELECT proofs FROM distribution_history WHERE project=? AND opId=?').get(i.projectInstance, i.opId)
      if (!archive) return
      const proofs: Proof[] = JSON.parse(String(archive.proofs))
      if (recorded.historyDigest !== hash([i.projectInstance, receipt, proofs])) return
      const key: Partition = [i.projectInstance, i.identityDomain, i.sourceId, i.publisher]
      if (!recorded.partitions?.[hash(key)]) return
      const current = project(key)
      if (current.epoch < receipt.epoch) return
      return { receipt, recorded, current, proofs }
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof TypeError || error instanceof Failure)) throw error
    }
  }

  function uncertain(project: string, opId: string, event: Event, basis: string) {
    const inserted = sql('INSERT OR IGNORE INTO distribution_uncertain VALUES(?,?)').run(project, opId)
    if (sql("UPDATE distribution_ops SET state='unknown' WHERE project=? AND opId=? AND state<>'unknown'")
      .run(project, opId).changes || inserted.changes) event.recovery?.push({ opId, result: 'unknown', basis })
  }

  function scan(project: string, event: Event) {
    const committed = commits.get(hash(project))
    const missing = new Set(committed?.keys())
    for (const row of sql('SELECT opId FROM distribution_markers WHERE project=?').all(project)) {
      missing.add(String(row.opId))
    }
    for (const row of sql('SELECT * FROM distribution_ops WHERE project=?').all(project)) {
      const opId = String(row.opId)
      missing.delete(opId)
      const marker = sql('SELECT * FROM distribution_markers WHERE project=? AND opId=?').get(project, opId)
      if (row.state === 'committed' && evidence(row, marker)) continue
      if (!marker && !committed?.has(opId) && row.receipt === null) {
        if (row.state === 'aborted' || (row.state === 'pending' && live.has(encode([project, opId])))) continue
      }
      uncertain(project, opId, event, row.state === 'pending' ? 'abandoned_pending' : 'missing_terminal_proof')
    }
    for (const opId of missing) uncertain(project, opId, event, 'missing_operation')
  }

  function lookup(ctx: Ctx, opId: string, event: Event): Op {
    check(event.scope)
    const row = sql(`SELECT * FROM distribution_ops WHERE ${where} AND opId=? AND subject=?`)
      .get(...partition(ctx, event.scope), opId, ctx.principal.subjectId)
    check(row)
    const intent: Intent = JSON.parse(String(row.intent))
    check(intent.opId === opId && intent.projectInstance === ctx.projectInstance &&
      intent.identityDomain === ctx.principal.identityDomain && intent.subjectId === ctx.principal.subjectId)
    authorized(() => host.authorize(ctx, intent))
    checkScope(event, intent)
    event.intent = intent
    const marker = sql('SELECT * FROM distribution_markers WHERE project=? AND opId=?').get(ctx.projectInstance, opId)
    event.before = epochOf(ctx.projectInstance)
    function reconciled(state: 'committed' | 'aborted', basis: string) {
      if (ctx.action !== 'reconcile') return
      if (sql('DELETE FROM distribution_uncertain WHERE project=? AND opId=?').run(ctx.projectInstance, opId).changes) {
        event.recovery?.push({ opId, result: state, basis })
      }
    }
    const recovering = row.state === 'unknown' && ctx.action === 'reconcile'
    const verified = (row.state === 'committed' || recovering) && evidence(row, marker)
    if (verified) {
      event.policy ??= verified.recorded
      const { current, receipt } = verified
      historicalReceipts.set(receipt, { intent: structuredClone(intent), proofs: verified.proofs })
      const isolated = current.proofs.filter(p => current.isolated[p.sha256] === 'isolated')
      if (isolated.length && receipt.epoch < current.epoch) {
        const key = partition(ctx, intent)
        const row = sql(`SELECT data FROM distribution_partitions WHERE ${where}`).get(...key)
        const digest = hash([key, JSON.parse(String(row?.data))])
        if (sql(`SELECT 1 FROM distribution_security_audit a, json_each(a.payload,'$.isolation') j
          WHERE j.value=? AND json_extract(a.payload,'$.result')='ok'
          AND json_extract(a.payload,'$.action')='isolate'`).get(digest)) isolatedReceipts.set(receipt, isolated)
      }
      if (recovering) sql("UPDATE distribution_ops SET state='committed' WHERE project=? AND opId=?")
        .run(ctx.projectInstance, opId)
      reconciled('committed', 'verified_receipt')
      return { intent, state: 'committed', receipt: verified.receipt }
    }
    const noCommit = !marker && row.receipt === null && !commits.get(hash(ctx.projectInstance))?.has(opId)
    if (noCommit && recovering &&
      host.provesAbort?.(ctx, intent) === true) {
      sql("UPDATE distribution_ops SET state='aborted' WHERE project=? AND opId=?").run(ctx.projectInstance, opId)
      reconciled('aborted', 'protected_abort')
      return { intent, state: 'aborted' }
    }
    if (noCommit && (row.state === 'aborted' || row.state === 'pending')) {
      if (row.state === 'aborted') reconciled('aborted', 'recorded_abort')
      if (row.state === 'aborted' || (ctx.action !== 'reconcile' && live.has(encode([ctx.projectInstance, opId])))) {
        return { intent, state: row.state }
      }
    }
    uncertain(ctx.projectInstance, opId, event, 'missing_terminal_proof')
    return { intent, state: 'unknown' }
  }

  function available(i: Intent) {
    check(!sql('SELECT 1 FROM distribution_uncertain WHERE project=?').get(i.projectInstance), 'busy')
    check(!sql(`SELECT 1 FROM distribution_ops WHERE project=? AND state='pending' AND opId<>? AND binding=?`)
      .get(i.projectInstance, i.opId, i.binding), 'busy')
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
        check(event.scope || stamp.epoch === 0)
        const old: Project = event.scope ? project(partition(ctx, event.scope)) :
          { epoch: 0, proofs: [], locks: [], isolated: {} }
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
        authorized(() => host.authorize(ctx, i))
        checkScope(event, i)
        const pinGrant = !host.grant && !event.scope
        if (pinGrant) event.scope = { sourceId: i.sourceId, publisher: i.publisher }
        event.scan = true
        scan(i.projectInstance, event)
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
        event.scan = false
        event.before = epochOf(i.projectInstance)
        check(i.expectedEpoch === event.before, 'stale')
        if (pinGrant) sql('INSERT INTO distribution_grants VALUES(?,?,?)').run(grantKey(ctx), i.sourceId, i.publisher)
        sql("INSERT INTO distribution_ops VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending',NULL)")
          .run(...keys, i.publisher, i.opId, encode(i))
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
        event.scan = true
        scan(ctx.projectInstance, event)
        const prior = lookup(ctx, op.intent.opId, event)
        const i = prior.intent
        check(same(i, op.intent) && i.action === ctx.action)
        if (prior.state === 'committed') return prior.receipt
        check(prior.state === 'pending' && op.state === 'pending', 'busy')
        available(i)
        event.scan = false
        const id = ctx.projectInstance
        const key = partition(ctx, i)
        const old = project(key)
        check(old.epoch === i.expectedEpoch && plan.epoch === old.epoch && stamp.epoch === old.epoch &&
          same(stamp, plan.stamp) && plan.expiresAt > host.now() && confirmation.expiresAt > host.now(), 'stale')
        check(same(confirmation.principal, ctx.principal) && confirmation.projectInstance === id &&
          confirmation.root === ctx.root && confirmation.action === i.action && confirmation.planDigest === plan.digest &&
          confirmation.nonce && !sql('SELECT 1 FROM distribution_markers WHERE nonce=?').get(confirmation.nonce))
        const { proofs, locks, diff } = plan
        const owned = (p: Proof) => p.domain === domain && p.publisher === i.publisher && p.sourceId === i.sourceId
        check(proofs.every(owned) && locks.every(l => owned(l.consumerProof) && owned(l.providerProof)))
        host.verifyPlan(ctx, i, plan)
        event.proofs = proofs
        const before = old.proofs.map(p => p.sha256)
        const after = proofs.map(p => p.sha256)
        const bound = after.filter(d => !before.includes(d) || old.isolated[d])
        const removed = before.filter(d => !after.includes(d))
        const retained = after.filter(d => !bound.includes(d))
        for (const [k, list] of Object.entries({ bound, removed, retained })) {
          check(same([...diff[k as keyof typeof diff]].sort(), list.sort()), 'conflict')
        }
        if (i.action === 'repair') check(!bound.length && removed.length)
        const denied = rules()
        for (const p of proofs) {
          check(!denied.some(rule => matches(p, rule)))
          if (bound.includes(p.sha256)) check(same(p.target, i.target) && old.isolated[p.sha256] !== 'isolated')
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
        save(key, data, event)
        const receipt = { ...diff, epoch, opId: i.opId, auditId }
        const history = [...proofs, ...old.proofs.filter(p => removed.includes(p.sha256))]
        event.historyDigest = hash([id, receipt, history])
        sql('INSERT INTO distribution_history VALUES(?,?,?)').run(id, i.opId, encode(history))
        const snapshot = hash(data)
        event.markerDigest = hash([i, receipt, snapshot, confirmation.nonce])
        sql('INSERT INTO distribution_markers VALUES(?,?,?,?,?,?)')
          .run(id, i.opId, confirmation.nonce, epoch, snapshot, event.markerDigest)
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
          const origin = ruleOrigin(rule)
          const generation = origin === 'local' ? stamp.denyGeneration : stamp.sequence
          check(Number.isSafeInteger(generation) && generation > 0, 'stale')
          const row = sql('SELECT * FROM distribution_rules WHERE origin=? AND id=?').get(origin, rule.ruleId)
          if (row) {
            const prior: PolicyRevocation = JSON.parse(String(row.rule))
            check(generation >= Number(row.generation), 'stale')
            if (!same(prior, rule)) {
              check(generation > Number(row.generation), 'stale')
              if (rule.liftApproval) check(!prior.liftApproval && same(rule, { ...prior, liftApproval: rule.liftApproval }), 'stale')
              else check(origin === 'local' && prior.liftApproval, 'stale')
            }
          } else check(!rule.liftApproval)
          sql('INSERT OR REPLACE INTO distribution_rules VALUES(?,?,?,?)').run(origin, rule.ruleId, generation, encode(rule))
        }
        const active = rules()
        check(decision.state !== 'deny' || active.length)
        const epochs: Epochs = Object.create(null)
        event.epochs = epochs
        const affected = new Map<string, Partition>()
        for (const { scope } of decision.rules) {
          const [column, value] = 'publisher' in scope ? ['publisher', scope.publisher] :
            'sourceId' in scope ? ['source', scope.sourceId] :
            'keyId' in scope ? ['keyId', scope.keyId] : ['digest', scope.sha256]
          const rows = sql(`SELECT DISTINCT project,identityDomain,source,publisher FROM distribution_refs WHERE ${column}=?`)
          for (const row of rows.iterate(value)) {
            const key: Partition = [String(row.project), String(row.identityDomain), String(row.source), String(row.publisher)]
            affected.set(encode(key), key)
          }
        }
        for (const key of affected.values()) {
          const id = key[0]
          const old = project(key)
          const denied = blocked(old, active)
          const next: Project['isolated'] = {}
          for (const p of old.proofs) {
            if (denied.has(p.sha256)) next[p.sha256] = 'isolated'
            else if (old.isolated[p.sha256]) next[p.sha256] = 'pending_reapproval'
          }
          if (same(next, old.isolated)) continue
          old.isolated = next
          old.epoch = epochs[id] ?? old.epoch + 1
          epochs[id] = old.epoch
          save(key, old, event)
          event.isolation ??= []
          event.isolation.push(hash([key, old]))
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

// Neither legacy version guarantees sealed history. Populated catalogs need reconciliation.
export function migrateDistributionCatalog(db: DatabaseSync, host: DistributionHost) {
  db.exec('BEGIN IMMEDIATE')
  try {
    if (catalogVersion(db, host.domain, true) !== 5) {
      const head = host.checkpoint()
      check(!head.pending && same(head.sealed, { seq: 0, digest: origin }), 'read_only')
      const legacy = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'distribution_*'").all()
      for (const { name } of legacy) {
        check(!db.prepare(`SELECT 1 FROM "${name}" LIMIT 1`).get(), 'read_only')
      }
      db.exec('UPDATE catalog SET committed=0')
      if (!legacy.some(t => t.name === 'distribution_history')) db.exec(historyTable)
      db.exec('UPDATE catalog SET format=5,min_writer=5')
      host.fault?.('migration')
      db.exec('UPDATE catalog SET committed=1')
      catalogVersion(db, host.domain)
    }
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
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

