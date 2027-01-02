import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import type {
  AuthProof, Change, Confirmation, Ctx, DistributionError, DistributionPolicy, DistributionRollout,
  DistributionStore, Intent, Op, Plan, Proof, Receipt, ReleaseFile, Result, Rollout, Snapshot, Stamp,
} from '../../contracts/plugins/distribution'
import { assertSignedRollout } from './distribution-policy'
import { resolveDistribution } from './distribution-store'

type Action = 'promote' | 'rollback'
type Config = Record<string, unknown>
type Recovery = { base: Config; installed: Config; observed: Config; manual: string[] }
type Stage = 'pilot' | 'group' | 'all'
type Evidence = {
  rollout: Rollout
  channel: Rollout['channel']
  stage: Stage
  members: Rollout['allowed']
  affectedSubjects: string[]
  previous: 'rehearsal' | Stage
  observed: boolean
  pinned: boolean
  healthy: boolean
  dataCompatible: boolean
  recoveryRef: string
  config: Recovery
}

// Host-owned facts only. read selects the current signed rollout by stamp and
// supplies protected stage observations, recovery holds and the complete audience.
export interface RolloutHost {
  domain: string
  now(): number
  files(ctx: Ctx, change: Extract<Change, { releaseDigest: string }>): Promise<ReleaseFile>
  read(ctx: Ctx, stamp: Stamp, candidate: Proof, snapshot: Snapshot): Evidence
  // Check live grants, stage fence and revision under the same lease as D.
  authorize(ctx: Ctx, evidence: Evidence, action: Action): void
  // Atomically verify and consume host-issued credentials, including reauthentication.
  consume(ctx: Ctx, confirmation: Confirmation, auth?: AuthProof): void
  // Share D's lease with isolation, repair and collection when hosted together.
  acquire?(domain: string, projectInstance: string, sortedDigests: string[]): () => void
  freeze(domain: string, reason: DistributionError): void
  // Stage by digest. Only a matching committed marker may activate this overlay.
  stageConfig(ctx: Ctx, intent: Intent, recoveryRef: string, config: Config): void
}

export function mergeRollbackConfig({ base, installed, observed, manual }: Recovery): Config {
  const result = new Map(Object.entries(observed))
  const owned = new Set(manual)
  for (const key of new Set([...Object.keys(base), ...Object.keys(installed)])) {
    if (owned.has(key) || Object.hasOwn(installed, key) !== Object.hasOwn(observed, key) ||
      !same(installed[key], observed[key])) continue
    if (Object.hasOwn(base, key)) result.set(key, base[key])
    else result.delete(key)
  }
  return structuredClone(Object.fromEntries(result))
}

class Failure extends Error {
  constructor(readonly code: DistributionError) { super(code) }
}

function check(value: unknown, code: DistributionError = 'denied'): asserts value {
  if (!value) throw new Failure(code)
}

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Failure(result.code)
  return result.value
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const pair = (ctx: Ctx) => ({ projectInstance: ctx.projectInstance, subjectId: ctx.principal.subjectId })
const matches = (proof: Proof, ref: Rollout['from']) => proof.version === ref.version && proof.sha256 === ref.sha256
const previous = { pilot: 'rehearsal', group: 'pilot', all: 'group' }

function scope(ctx: Ctx, e: Evidence, action: Action, now: number) {
  const r = e.rollout
  check(r.approval && r.channel === e.channel && r.startsAt <= now && now < r.expiresAt)
  check(e.recoveryRef && e.healthy && e.dataCompatible, 'incompatible')
  const members = action === 'rollback' ? r.allowed : e.members
  check(members.some(m => same(m, pair(ctx))) && members.every(m => r.allowed.some(a => same(a, m))))
  check(e.affectedSubjects.includes(ctx.principal.subjectId) && e.affectedSubjects.every(subjectId =>
    members.some(m => m.projectInstance === ctx.projectInstance && m.subjectId === subjectId)))
  if (action === 'promote') {
    check(e.pinned === false && e.observed && Object.hasOwn(previous, e.stage) && previous[e.stage] === e.previous)
    if (e.stage === 'pilot') check(members.length === 1)
    if (e.stage === 'all') check(r.allowed.every(a => members.some(m => same(m, a))))
  }
}

type Prepared = {
  ctx: Ctx; change: Change; plan: Plan; evidence: Evidence; action: Action
  candidate: Proof; before: Snapshot; created: number
}
type Attempt = { op: Op; diff?: Plan['diff'] }

function validReceipt(receipt: Receipt, intent: Intent, attempt?: Attempt) {
  return receipt.opId === intent.opId && receipt.epoch === intent.expectedEpoch + 1 && !!receipt.auditId &&
    (!attempt?.diff || same(attempt.diff, { bound: receipt.bound, removed: receipt.removed, retained: receipt.retained }))
}

// Multiple callers can share a catalog. Acquire synchronously before the first await.
const leases = new WeakMap<DistributionStore, Set<string>>()

function acquire(store: DistributionStore, host: RolloutHost, project: string, plan: Plan) {
  const domain = host.domain
  const digests = [...new Set([...plan.diff.bound, ...plan.diff.removed, ...plan.diff.retained])].sort()
  const keys = [JSON.stringify([domain]), JSON.stringify([domain, project]),
    ...digests.map(digest => JSON.stringify([domain, 'artifact', digest]))]
  const held = leases.get(store) ?? new Set<string>()
  check(!keys.some(key => held.has(key)), 'conflict')
  leases.set(store, held)
  for (const key of keys) held.add(key)
  const clear = () => { for (const key of keys) held.delete(key) }
  try {
    const unlock = host.acquire?.(domain, project, digests)
    return () => {
      try { unlock?.() } finally { clear() }
    }
  } catch (error) {
    clear()
    throw error
  }
}

export function createDistributionRollout(
  policy: DistributionPolicy, store: DistributionStore, host: RolloutHost,
): DistributionRollout {
  const plans = new Map<string, Prepared>()
  const attempts = new Map<string, Attempt>()
  const blocked = new Map<string, Set<string>>()
  const consumed = new Set<string>()
  let frozen = false

  function block(project: string, opId: string) {
    const active = blocked.get(project) ?? new Set<string>()
    active.add(opId)
    blocked.set(project, active)
  }

  function release(project: string, opId: string) {
    const active = blocked.get(project)
    if (active?.delete(opId) && !active.size) blocked.delete(project)
  }

  function stop(code: DistributionError) {
    frozen = true
    host.freeze(host.domain, code)
  }

  async function run<T>(ctx: Ctx, work: () => Promise<T>): Promise<Result<T>> {
    try {
      check(ctx.principal.subjectId && ctx.principal.identityDomain && ctx.principal.expiresAt > host.now())
      check(ctx.deadline > host.now(), 'timeout')
      return { ok: true, value: await work() }
    } catch (error) {
      const code = (error as Failure)?.code
      const reason = (['invalid', 'too_large', 'denied', 'integrity', 'incompatible', 'stale', 'conflict',
        'busy', 'read_only', 'unavailable', 'timeout'] as DistributionError[]).includes(code) ? code : 'unavailable'
      if (reason !== 'busy' && reason !== 'conflict') {
        try { stop(reason) } catch { return { ok: false, code: 'unavailable', requestId: ctx.requestId } }
      }
      return { ok: false, code: reason, requestId: ctx.requestId }
    }
  }

  async function prepare(ctx: Ctx, change: Change, prior?: Prepared): Promise<Prepared> {
    check('releaseDigest' in change && !('unbind' in change), 'invalid')
    const stamp = unwrap(await policy.refreshPolicy(ctx, host.domain))
    check(stamp.domain === host.domain && stamp.authEpoch === ctx.principal.authEpoch)
    const files = await host.files(ctx, change)
    const candidate = unwrap(await policy.verifyRelease(ctx, files, stamp))
    check(candidate.compatibility.compatible, 'incompatible')
    check(candidate.domain === stamp.domain && candidate.sourceId === change.sourceId)
    check(candidate.releaseDigest === change.releaseDigest && candidate.sequence === stamp.sequence &&
      candidate.policyDigest === stamp.policyDigest, 'integrity')
    const before = unwrap(await store.snapshot(ctx, stamp))
    check(before.epoch === stamp.epoch, 'stale')
    const evidence = structuredClone(host.read(ctx, stamp, candidate, before))
    const r = evidence.rollout
    assertSignedRollout(stamp, r)
    const owned = (p: Proof) => p.domain === stamp.domain && p.sourceId === r.sourceId &&
      p.publisher === r.publisher && p.id === r.id && same(p.target, r.target)
    const current = before.proofs.filter(owned)
    check(owned(candidate) && current.length === 1)
    const action = matches(candidate, r.to) ? 'promote' : 'rollback'
    check(candidate.sha256 !== current[0].sha256 && (action === 'promote' ? matches(current[0], r.from) :
      matches(candidate, r.rollback) && matches(current[0], r.to)), 'integrity')
    check(r.expectedEpoch === before.epoch, 'stale')
    scope(ctx, evidence, action, host.now())
    host.authorize(ctx, evidence, action)
    check(action === 'rollback' || !frozen, 'busy')
    const proofs = before.proofs.map(p => p === current[0] ? candidate : p)
    let expiresAt = Math.min(stamp.expiresAt, ctx.principal.expiresAt, r.expiresAt,
      prior?.plan.expiresAt ?? ctx.deadline)
    for (const proof of proofs) {
      check(proof.domain === stamp.domain)
      const decision = unwrap(await policy.checkRevocation(ctx, proof, stamp))
      // System isolation belongs to C. Never synthesize a decision or call isolate as a user.
      check(decision.state === 'allow')
      expiresAt = Math.min(expiresAt, decision.nextBoundary)
    }
    const locks = resolveDistribution(proofs, before, change.select)
    policy.assertCurrent(ctx, stamp)
    check(host.now() < expiresAt, 'stale')
    const diff = { bound: [candidate.sha256], removed: [current[0].sha256],
      retained: proofs.filter(p => p !== candidate).map(p => p.sha256) }
    const planId = prior?.plan.planId ?? randomUUID()
    const body = { planId, epoch: before.epoch, proofs, locks, diff, expiresAt }
    // C leases are object-bound and may have a different request deadline.
    const digest = hash([body, { ...stamp, expiresAt }, action, evidence, before, change,
      ctx.principal, ctx.projectInstance, ctx.root])
    const plan = { ...body, stamp, digest }
    if (prior) check(digest === prior.plan.digest, 'stale')
    return { ctx, change, plan, evidence, action, candidate, before, created: host.now() }
  }

  function validate(ctx: Ctx, p: Prepared, c: Confirmation) {
    check(c && c.nonce && c.action === p.action && c.planDigest === p.plan.digest &&
      c.projectInstance === ctx.projectInstance && c.root === ctx.root && same(c.principal, ctx.principal))
    check(c.expiresAt > host.now() && p.plan.expiresAt > host.now(), 'stale')
  }

  async function submit(ctx: Ctx, action: Action, id: string, opId: string, c: Confirmation, auth?: AuthProof) {
    const prepared = plans.get(id)
    check(prepared, 'conflict')
    const p = prepared
    check(p.action === action && ctx.action === action && ctx.root === p.ctx.root &&
      ctx.projectInstance === p.ctx.projectInstance && same(ctx.principal, p.ctx.principal))
    check(!blocked.has(ctx.projectInstance), 'busy')
    validate(ctx, p, c)
    if (action === 'rollback') {
      check(auth && auth.nonce !== c.nonce && auth.reauthenticatedAt >= p.created && auth.reauthenticatedAt <= host.now())
      validate(ctx, p, auth)
    }
    const key = JSON.stringify([ctx.projectInstance, opId])
    check(opId && !attempts.has(key) && !consumed.has(c.nonce) && (!auth || !consumed.has(auth.nonce)), 'conflict')
    const deadline = Math.min(ctx.deadline, host.now() + 5000)
    const unlock = acquire(store, host, ctx.projectInstance, p.plan)
    plans.delete(id)
    consumed.add(c.nonce)
    if (auth) consumed.add(auth.nonce)
    block(ctx.projectInstance, opId)
    let attempt: Attempt | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let cancelled = false
    async function execute() {
      const { plan, candidate, evidence, before } = await prepare(ctx, p.change, p)
      const intent: Intent = {
        v: 1, ...pair(ctx), identityDomain: ctx.principal.identityDomain, action, opId,
        sourceId: candidate.sourceId, publisher: candidate.publisher, target: candidate.target,
        binding: `${candidate.publisher}/${candidate.id}`, expectedEpoch: plan.epoch,
        requestKey: id, parameterDigest: plan.digest,
      }
      function guard() {
        check(!cancelled && host.now() < deadline, 'timeout')
        check(action === 'rollback' || !frozen, 'busy')
        validate(ctx, p, c)
        if (auth) validate(ctx, p, auth)
        host.authorize(ctx, evidence, action)
        policy.assertCurrent(ctx, plan.stamp)
        check(same(structuredClone(host.read(ctx, plan.stamp, candidate, before).rollout), evidence.rollout), 'stale')
      }
      guard()
      host.consume(ctx, c, auth)
      if (action === 'rollback') host.stageConfig(ctx, intent, evidence.recoveryRef, mergeRollbackConfig(evidence.config))
      guard()
      attempt = { op: { intent, state: 'confirmed' }, diff: plan.diff }
      attempts.set(key, attempt)
      const op = unwrap(await store.beginIntent(ctx, intent))
      guard()
      check(same(op.intent, intent), 'conflict')
      check(op.state === 'pending', 'busy')
      attempt.op = { intent, state: 'pending' }
      let boundary = plan.expiresAt
      for (const proof of plan.proofs) {
        const decision = unwrap(await policy.checkRevocation(ctx, proof, plan.stamp))
        check(decision.state === 'allow')
        boundary = Math.min(boundary, decision.nextBoundary)
      }
      guard()
      check(host.now() < boundary, 'stale')
      const receipt = unwrap(await store.commit(ctx, op, plan, plan.stamp, c))
      check(!cancelled && host.now() < deadline, 'timeout')
      check(validReceipt(receipt, intent, attempt), 'integrity')
      attempt.op = { intent, state: 'committed', receipt: structuredClone(receipt) }
      release(ctx.projectInstance, opId)
      return receipt
    }
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { cancelled = true; reject(new Failure('timeout')) }, deadline - host.now())
      })
      return await Promise.race([execute(), timeout])
    } finally {
      clearTimeout(timer)
      try {
        if (!attempt) release(ctx.projectInstance, opId)
        else if (attempt.op.state === 'confirmed' || attempt.op.state === 'pending') {
          attempt.op = { intent: attempt.op.intent, state: 'unknown' }
          if (!frozen) stop('unavailable')
        }
      } finally { unlock() }
    }
  }

  return {
    plan(ctx, change) {
      return run(ctx, async () => {
        check(ctx.action === 'preview')
        check(!blocked.has(ctx.projectInstance), 'busy')
        const prepared = await prepare(structuredClone(ctx), structuredClone(change))
        for (const [id, p] of plans) if (p.plan.expiresAt <= host.now()) plans.delete(id)
        plans.set(prepared.plan.planId, prepared)
        return structuredClone(prepared.plan)
      })
    },
    promote(ctx, id, opId, confirmation) {
      return run(ctx, () => submit(structuredClone(ctx), 'promote', id, opId, structuredClone(confirmation)))
    },
    rollback(ctx, id, opId, auth, confirmation) {
      return run(ctx, () => submit(structuredClone(ctx), 'rollback', id, opId, structuredClone(confirmation), structuredClone(auth)))
    },
    reconcile(input, opId) {
      const ctx = structuredClone(input)
      return run(ctx, async () => {
        check(ctx.action === 'reconcile' || ctx.action === 'status')
        const key = JSON.stringify([ctx.projectInstance, opId])
        const live = attempts.get(key)?.op
        check(live?.state !== 'confirmed' && live?.state !== 'pending', 'busy')
        const op = unwrap(await store.status(ctx, opId))
        const i = op.intent
        check(i.opId === opId && i.identityDomain === ctx.principal.identityDomain &&
          i.projectInstance === ctx.projectInstance && i.subjectId === ctx.principal.subjectId)
        const attempt = attempts.get(key)
        const prior = attempt?.op
        if (prior) check(prior.intent.identityDomain === i.identityDomain && prior.intent.subjectId === i.subjectId)
        const terminal = prior?.state === 'committed' || prior?.state === 'aborted'
        if ((prior && !same(prior.intent, i)) || (terminal && !same(prior, op)) ||
          (op.state === 'committed' ? !validReceipt(op.receipt, i, attempt) : op.state !== 'aborted' || op.receipt)) {
          block(ctx.projectInstance, opId)
          const unknown: Op = { intent: structuredClone(prior?.intent ?? i), state: 'unknown' }
          if (!attempt) attempts.set(key, { op: structuredClone(unknown) })
          stop('integrity')
          return unknown
        }
        attempts.set(key, { op: structuredClone(op), diff: attempt?.diff })
        release(ctx.projectInstance, opId)
        return op
      })
    },
  }
}
