import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import {
  parseDistributionRequest, type AuthProof, type Confirmation, type Ctx, type DistributionPolicy,
  type DistributionError, type DistributionRequest, type DistributionRollout, type DistributionStore, type Intent, type Plan,
  type Principal, type Proof, type Receipt, type ReleaseFile, type Result, type Stamp,
} from '../../contracts/plugins/distribution'
import { isolatedAtRead, resolveDistribution } from './distribution-store'
import type { DesktopCaller } from './project-grants'

export const distributionChannel = 'plugins:distribution-v1'
type Caller = DesktopCaller & { requestId?: string; nativePrincipal?: unknown }
type Grant = {
  domain: string
  sourceId: string
  publisher: string
  // Selected by trusted policy. A rollout cannot fall back to an ordinary install.
  mode: Intent['action']
  expiresAt: number
}
export interface DistributionServices {
  policy: DistributionPolicy
  store: DistributionStore
  rollout: DistributionRollout
  resolvePrincipal(caller: Caller): Principal | undefined
  checkGrant(principal: Principal, scope: Ctx, authEpoch: number): Grant | undefined
  onRevoked(listener: (scope: string, newAuthEpoch: number) => void): () => void
  reauthenticate(principal: Principal, instance: string, action: 'rollback', digest: string, nonce: string): Promise<AuthProof | undefined>
  files(ctx: Ctx, releaseDigest: string): Promise<ReleaseFile>
  // Protected commit evidence for metadata only, including retired bindings. Reject foreign records.
  historicalProof(ctx: Ctx, receipt: Receipt, digest: string, stamp: Stamp): Proof | undefined
  // Protected lookup includes isolated tombstones, never their content.
  repairKeys(ctx: Ctx, grant: Grant): readonly string[]
  audit(requestId: string, action: string, result: 'allow' | 'denied'): void
}
type Environment = {
  current(request: DistributionRequest): { root: string; projectInstance: string }
  persist?(request: DistributionRequest, instance: string): void
  invalidate(): void
  changed(projectId: string, epoch: number): void
}
type Prepared = { plan: Plan; owner: string; mode: Intent['action']; confirmed?: Confirmation }
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
class Failure extends Error {
  constructor(readonly code: DistributionError) {
    super(code)
  }
}
function check(value: unknown, code: DistributionError = 'denied'): asserts value {
  if (!value) throw new Failure(code)
}
function unwrap<T>(result: Result<T>) {
  if (!result.ok) throw new Failure(result.code)
  return result.value
}
function failureCode(error: unknown): DistributionError {
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout'
  const code = error && typeof error === 'object' && 'code' in error ? error.code :
    error instanceof Error ? error.message : undefined
  switch (code) {
    case 'invalid': case 'too_large': case 'denied': case 'integrity': case 'incompatible':
    case 'stale': case 'conflict': case 'busy': case 'read_only': case 'unavailable': case 'timeout':
      return code
    default:
      return 'unavailable'
  }
}
function revision(s: Stamp) {
  return [s.domain, s.rootRevision, s.sequence, s.policyDigest, s.denyGeneration, s.authEpoch]
}

export function createDistributionHost(s: DistributionServices, env: Environment) {
  const plans = new Map<string, Prepared>()
  const handles = new Map<string, { owner: string; sha256: string; id: string }>()
  const cursors = new Map<string, { owner: string; offset: number }>()
  const challenges = new Map<string, { binding: string; expiresAt: number }>()
  let generation = 0
  let closed = false
  function reset() {
    generation++
    plans.clear()
    handles.clear()
    cursors.clear()
    challenges.clear()
    env.invalidate()
  }
  const unsubscribe = s.onRevoked(reset)
  check(typeof unsubscribe === 'function')

  function resolve(caller: Caller) {
    check(!closed && caller.windowId === 'main' && caller.subject === 'tauri:main' &&
      !caller.signal?.aborted && Number.isSafeInteger(caller.deadline) && caller.deadline > Date.now())
    // Resolve independently before comparing with the native transport's assertion.
    const { nativePrincipal, ...transport } = caller
    const p = structuredClone(s.resolvePrincipal(transport))
    check(p && p.window === caller.windowId && p.subjectId !== caller.subject &&
      [p.identityDomain, p.subjectId, p.session, p.strength].every(v => typeof v === 'string' && v.trim()) &&
      Number.isSafeInteger(p.authEpoch) && p.authEpoch >= 0 && Number.isSafeInteger(p.expiresAt) &&
      p.expiresAt > Date.now() && typeof s.reauthenticate === 'function' && typeof s.checkGrant === 'function' &&
      (nativePrincipal === undefined || same(p, nativePrincipal)))
    return p
  }

  function available(caller: Caller) {
    try { return resolve(caller).expiresAt > caller.deadline } catch { return false }
  }

  async function handle(channel: string, input: unknown, caller: Caller, prepare = false, token?: string) {
    const requestId = caller.requestId ?? randomUUID()
    const offered = token && challenges.get(token)
    if (token) challenges.delete(token)
    const start = generation
    let action = 'invalid'
    let recheck: (() => void) | undefined
    try {
      check(channel === distributionChannel)
      const r = unwrap(parseDistributionRequest(input))
      action = r.action
      const principal = resolve(caller)
      const project = structuredClone(env.current(r))
      check(project.projectInstance && project.root)
      const ctx: Ctx = { principal, ...project, requestId, action: r.action, grantId: r.grantId, deadline: caller.deadline }
      const grant = structuredClone(s.checkGrant(principal, ctx, principal.authEpoch))
      check(grant && grant.domain && grant.sourceId && grant.publisher && grant.sourceId !== 'aio' && grant.publisher !== 'aio' &&
        Number.isSafeInteger(grant.expiresAt) && ['apply', 'repair', 'promote', 'rollback'].includes(grant.mode))
      if ('sourceId' in r) check(r.sourceId === grant.sourceId)
      function live() {
        check(!closed && generation === start && !caller.signal?.aborted && Date.now() < ctx.deadline &&
          Date.now() < ctx.principal.expiresAt && Date.now() < grant!.expiresAt &&
          same(resolve(caller), ctx.principal) && same(env.current(r), project) &&
          same(s.checkGrant(ctx.principal, ctx, ctx.principal.authEpoch), grant))
      }
      const { policy, store, rollout } = s
      const owned = (p: Proof) => p.domain === grant.domain && p.sourceId === grant.sourceId && p.publisher === grant.publisher
      async function verify(p: Proof, stamp: Stamp) {
        live()
        check(owned(p) && p.compatibility.compatible && p.target.os === 'any' &&
          p.manifest.publisher === p.publisher && p.manifest.id === p.id && p.manifest.version === p.version &&
          p.manifest.contributions.every(c => ['panel', 'command', 'skill'].includes(c.kind) &&
            !c.permissions.length && c.activation === 'manual'))
        const original = unwrap(await policy.verifyRelease(ctx, await s.files(ctx, p.releaseDigest), stamp))
        // Negotiation uses null-prototype maps. SQLite and structuredClone restore plain objects.
        check(same(structuredClone(original), structuredClone({ ...p, sequence: stamp.sequence, policyDigest: stamp.policyDigest })))
        const decision = unwrap(await policy.checkRevocation(ctx, p, stamp))
        check(decision.state === 'allow' && Date.now() < decision.nextBoundary)
      }
      async function read() {
        live()
        const stamp = unwrap(await policy.refreshPolicy(ctx, grant!.domain))
        live()
        check(stamp.domain === grant!.domain && stamp.authEpoch === ctx.principal.authEpoch)
        check(stamp.expiresAt > Date.now(), 'stale')
        const snapshot = unwrap(await store.snapshot(ctx, stamp))
        check(snapshot.epoch === stamp.epoch, 'stale')
        const visible = snapshot.proofs.filter(owned)
        for (const proof of visible) await verify(proof, stamp)
        live()
        policy.assertCurrent(ctx, stamp)
        return { stamp, snapshot, visible }
      }
      live()
      recheck = live
      env.persist?.(r, project.projectInstance)
      const { stamp, snapshot, visible } = await read()
      const locks = snapshot.locks.filter(l => owned(l.consumerProof) && owned(l.providerProof))
      const owner = hash([principal, project, grant.domain, grant.sourceId, grant.publisher, revision(stamp), stamp.epoch])
      const repairAllowed = (c: Ctx, removed: string[]) => {
        live()
        const keys = s.repairKeys(c, grant)
        check(removed.every(key => keys.includes(key)))
      }
      const completeReceipt = (i: Intent, receipt: Receipt) =>
        receipt.opId === i.opId && typeof receipt.auditId === 'string' && receipt.auditId.length > 0 &&
        receipt.epoch === i.expectedEpoch + 1 && receipt.epoch <= stamp.epoch &&
        [receipt.bound, receipt.removed, receipt.retained].every(keys => Array.isArray(keys) &&
          keys.every(key => typeof key === 'string'))
      const validateCommittedReceipt = async (c: Ctx, i: Intent, receipt: Receipt) => {
        check(completeReceipt(i, receipt))
        const { bound, removed, retained } = receipt
        let repairRemoved: string[] | undefined
        if (i.action === 'repair') {
          check(grant.mode === 'repair' && !bound.length && removed.length)
          repairRemoved = [...removed]
          repairAllowed(c, repairRemoved)
        }
        for (const key of new Set([...bound, ...removed, ...retained])) {
          live()
          if (receipt.epoch === stamp.epoch && !removed.includes(key)) {
            check(visible.some(p => p.sha256 === key))
          }
          const proof = s.historicalProof(c, receipt, key, stamp)
          check(proof && owned(proof) && proof.sha256 === key && same(proof.target, i.target))
          const decision = unwrap(await policy.checkRevocation(c, proof, stamp))
          // A sealed isolation permits the owner to see the old transaction
          // metadata only. It never makes the package visible or usable.
          check(Date.now() < decision.nextBoundary)
          if (decision.state !== 'allow') {
            check(decision.state === 'deny' && decision.rules.length && !visible.some(p => p.sha256 === key))
            if (i.action !== 'repair' || !removed.includes(key)) check(isolatedAtRead(receipt, proof))
          }
          live()
        }
        return repairRemoved
      }
      if (r.action === 'repair') {
        check(grant.mode === 'repair')
        repairAllowed(ctx, r.unbind)
      }
      const native = ['confirm', 'apply', 'promote', 'rollback', 'repair'].includes(action)
      check(native === (prepare || !!token) && !(prepare && token))
      const entry = 'planId' in r ? plans.get(r.planId) : undefined
      let replay: { c: Ctx; intent: Intent; receipt: Receipt; repairRemoved?: string[] } | undefined
      if (entry === undefined && (r.action === 'apply' || r.action === 'promote' || r.action === 'rollback')) {
        const c: Ctx = { ...structuredClone(ctx), action: 'status' }
        const op = unwrap(await store.status(c, r.opId))
        const i = op.intent
        check(i.v === 1 && i.opId === r.opId && i.identityDomain === principal.identityDomain &&
          i.subjectId === principal.subjectId && i.projectInstance === project.projectInstance &&
          i.sourceId === grant.sourceId && i.publisher === grant.publisher &&
          i.requestKey === r.planId && i.expectedEpoch === r.expectedEpoch &&
          typeof i.parameterDigest === 'string' && /^[0-9a-f]{64}$/.test(i.parameterDigest))
        if (r.action === 'apply') {
          check((grant.mode === 'apply' && i.action === 'apply') || (grant.mode === 'repair' && i.action === 'repair'))
        } else {
          check(grant.mode === r.action && i.action === r.action)
        }
        if (op.state !== 'committed') throw new Failure('denied')
        const receipt = op.receipt
        check(completeReceipt(i, receipt))
        if (i.action === 'apply' || i.action === 'repair') {
          const target = { os: 'any', arch: 'any', abi: 'none' } as const
          check(same(i.target, target) &&
            i.binding === hash([grant.domain, grant.sourceId, grant.publisher, target, i.action]))
        } else {
          check(receipt.bound.length === 1 && receipt.removed.length === 1)
          const candidate = s.historicalProof(c, receipt, receipt.bound[0], stamp)
          check(candidate && owned(candidate) && candidate.sha256 === receipt.bound[0] &&
            same(candidate.target, i.target) && i.binding === `${candidate.publisher}/${candidate.id}`)
        }
        const repairRemoved = await validateCommittedReceipt(c, i, receipt)
        replay = { c, intent: i, receipt, repairRemoved }
      }
      if (!replay && 'planId' in r) {
        check(entry && entry.owner === owner && entry.mode === grant.mode)
        check(entry.plan.expiresAt > Date.now(), 'stale')
        if (entry.mode === 'repair') repairAllowed(ctx, entry.plan.diff.removed)
        for (const proof of entry.plan.proofs) await verify(proof, stamp)
        if ('expectedEpoch' in r) {
          check(r.action === entry.mode || (r.action === 'apply' && entry.mode === 'repair'))
          check(r.expectedEpoch === stamp.epoch, 'stale')
        }
      }
      const planDigest = entry?.plan.digest ?? replay?.intent.parameterDigest
      const binding = hash([owner, r, requestId, planDigest, grant.mode])
      live()
      policy.assertCurrent(ctx, stamp)
      let value: unknown
      let receipt: Receipt | undefined
      let repairRemoved: string[] | undefined
      let publish = () => {}
      if (prepare) {
        const challenge = randomUUID()
        const expiresAt = Math.min(stamp.expiresAt, entry?.plan.expiresAt ?? Infinity, grant.expiresAt,
          principal.expiresAt, Date.now() + 55_000)
        const lines = ['Distribution ' + action, 'Operation ' + grant.mode, 'Project ' + r.projectId,
          'Instance ' + project.projectInstance, 'Subject ' + principal.identityDomain + '/' + principal.subjectId,
          'Source ' + grant.sourceId, 'Publisher ' + grant.publisher, 'Epoch ' + stamp.epoch,
          'Policy ' + stamp.policyDigest, 'Digest ' + (planDigest ?? hash(r))]
        if ('opId' in r) lines.push('Operation ID ' + r.opId)
        const prompt = lines.join('\n')
        check(prompt.length <= 768 && lines.every(line => !/[\r\n\u202a-\u202e\u2066-\u2069]/u.test(line)))
        value = { prompt, challenge, expiresAt }
        publish = () => { challenges.clear(); challenges.set(challenge, { binding, expiresAt }) }
      } else {
        if (native) check(offered && offered.binding === binding && offered.expiresAt > Date.now())
        live()
        policy.assertCurrent(replay ? replay.c : ctx, stamp)
        if (replay) value = replay.intent.action === 'repair' ? { ...replay.receipt, retained: [] } : replay.receipt
        else switch (r.action) {
          case 'preview':
          case 'repair': {
            const mode = grant.mode
            check((r.action === 'repair') === (mode === 'repair'))
            // Never expose another partition's locks, counts or retained digests in a plan.
            check(visible.length === snapshot.proofs.length)
            let plan: Plan
            if (mode === 'promote' || mode === 'rollback') {
              check('releaseDigest' in r)
              const change = { sourceId: r.sourceId, releaseDigest: r.releaseDigest, ...(r.select && { select: r.select }) }
              plan = unwrap(await rollout.plan(ctx, change))
              check(plan.proofs.every(owned) && plan.proofs.some(p => p.releaseDigest === change.releaseDigest) &&
                plan.locks.every(l => owned(l.consumerProof) && owned(l.providerProof)))
            } else {
              const removed = 'unbind' in r ? r.unbind : []
              if (mode !== 'repair') check(removed.every(key => visible.some(p => p.sha256 === key)))
              const proofs = visible.filter(p => !removed.includes(p.sha256))
              const retained = proofs.map(p => p.sha256)
              const bound: string[] = []
              if ('releaseDigest' in r) {
                const candidate = unwrap(await policy.verifyRelease(ctx, await s.files(ctx, r.releaseDigest), stamp))
                check(owned(candidate) && candidate.releaseDigest === r.releaseDigest)
                await verify(candidate, stamp)
                proofs.push(candidate)
                bound.push(candidate.sha256)
              }
              const locks = resolveDistribution(proofs, snapshot, 'select' in r ? r.select : undefined)
              const body = { planId: randomUUID(), stamp, epoch: stamp.epoch, proofs, locks,
                diff: { bound, removed, retained }, expiresAt: stamp.expiresAt }
              plan = { ...body, digest: hash([owner, mode, body]) }
            }
            check(plan.epoch === stamp.epoch && same(revision(plan.stamp), revision(stamp)) && plan.expiresAt > Date.now())
            publish = () => {
              for (const [id, p] of plans) if (p.plan.expiresAt <= Date.now()) plans.delete(id)
              check(plans.size < 64 && !plans.has(plan.planId))
              plans.set(plan.planId, { plan: structuredClone(plan), owner, mode })
            }
            value = mode === 'repair' ? { ...plan, proofs: [], locks: [], diff: { ...plan.diff, retained: [] } } : plan
            break
          }
          case 'confirm': {
            check(entry && !entry.confirmed)
            const { plan, mode } = entry
            const confirmation = { principal, ...project, action: mode, planDigest: plan.digest,
              nonce: randomUUID(), expiresAt: Math.min(plan.expiresAt, grant.expiresAt, stamp.expiresAt) }
            publish = () => {
              check(plans.get(r.planId) === entry && !entry.confirmed)
              entry.confirmed = confirmation
            }
            value = mode === 'repair' ? { ...plan, proofs: [], locks: [], diff: { ...plan.diff, retained: [] } } : plan
            break
          }
          case 'apply':
          case 'promote':
          case 'rollback': {
            check(entry?.confirmed && entry.confirmed.expiresAt > Date.now() && plans.delete(r.planId))
            const { plan, mode, confirmed } = entry
            if (r.action === 'rollback') {
              const nonce = randomUUID()
              const issued = Date.now()
              const auth = await s.reauthenticate(principal, project.projectInstance, 'rollback', plan.digest, nonce)
              check(auth && same(auth.principal, principal) && auth.projectInstance === project.projectInstance &&
                auth.root === project.root && auth.action === 'rollback' && auth.planDigest === plan.digest &&
                auth.nonce === nonce && auth.reauthenticatedAt >= issued && auth.reauthenticatedAt <= Date.now() &&
                Number.isSafeInteger(auth.reauthenticatedAt) && Number.isSafeInteger(auth.expiresAt) &&
                auth.expiresAt > Date.now() && auth.expiresAt <= issued + 60_000 && confirmed.expiresAt > Date.now())
              live()
              policy.assertCurrent(ctx, stamp)
              receipt = unwrap(await rollout.rollback(ctx, r.planId, r.opId, auth, confirmed))
            } else if (r.action === 'promote') {
              receipt = unwrap(await rollout.promote(ctx, r.planId, r.opId, confirmed))
            } else {
              check(mode === 'apply' || mode === 'repair')
              const write = { ...ctx, action: mode }
              const target = { os: 'any', arch: 'any', abi: 'none' } as const
              const intent: Intent = { v: 1, identityDomain: principal.identityDomain, subjectId: principal.subjectId,
                projectInstance: project.projectInstance, action: mode, sourceId: grant.sourceId, publisher: grant.publisher,
                binding: hash([grant.domain, grant.sourceId, grant.publisher, target, mode]), target, expectedEpoch: stamp.epoch,
                requestKey: plan.planId, parameterDigest: plan.digest, opId: r.opId }
              const guard = () => {
                live()
                if (mode === 'repair') repairAllowed(ctx, plan.diff.removed)
                check(same(s.checkGrant(principal, write, principal.authEpoch), grant) && confirmed.expiresAt > Date.now())
                policy.assertCurrent(write, stamp)
              }
              guard()
              const op = unwrap(await store.beginIntent(write, intent))
              check(same(op.intent, intent))
              guard()
              if (op.state === 'committed') receipt = op.receipt
              else {
                check(op.state === 'pending', 'busy')
                receipt = unwrap(await store.commit(write, op, { ...plan, stamp }, stamp, confirmed))
              }
            }
            check(receipt.opId === r.opId && receipt.epoch === stamp.epoch + 1 && receipt.auditId &&
              same(plan.diff, { bound: receipt.bound, removed: receipt.removed, retained: receipt.retained }))
            value = receipt
            break
          }
          case 'status':
          case 'reconcile': {
            const op = unwrap(await (r.action === 'status' ? store.status(ctx, r.opId) : rollout.reconcile(ctx, r.opId)))
            const i = op.intent
            check(i.v === 1 && i.opId === r.opId && i.identityDomain === principal.identityDomain &&
              i.subjectId === principal.subjectId && i.projectInstance === project.projectInstance &&
              i.publisher === grant.publisher && i.sourceId === grant.sourceId)
            if (op.state === 'committed') {
              repairRemoved = await validateCommittedReceipt(ctx, i, op.receipt)
            }
            value = op.state === 'committed' && i.action === 'repair'
              ? { ...op, receipt: { ...op.receipt, retained: [] } } : op
            break
          }
          case 'list': {
            const cursor = r.cursor ? cursors.get(r.cursor) : undefined
            check(!r.cursor || cursor?.owner === owner)
            const offset = cursor?.offset ?? 0
            const all = visible.flatMap(p => p.manifest.contributions.map(part => ({ p, part })))
            const items = all.slice(offset, offset + 32).map(({ p, part }) => {
              check(part.kind !== 'query' && !part.permissions.length && part.activation === 'manual')
              const key = p.publisher + '/' + p.id + '#' + part.id
              const degraded = part.optional.filter(cap => !locks.some(l =>
                l.consumer === key && l.name === cap.name && l.version === cap.version))
              return { handle: randomUUID(), key, kind: part.kind, contributionId: part.id, sourceId: p.sourceId,
                publisher: p.publisher, id: p.id, version: p.version, digest: p.sha256,
                degraded: degraded.map(cap => ({ ...cap, consumer: key })) }
            })
            const next = offset + items.length < all.length ? randomUUID() : undefined
            publish = () => {
              if (r.cursor) cursors.delete(r.cursor)
              if (handles.size > 4096 || cursors.size > 128) { handles.clear(); cursors.clear() }
              for (const item of items) handles.set(item.handle, { owner, sha256: item.digest, id: item.contributionId })
              if (next) cursors.set(next, { owner, offset: offset + items.length })
            }
            value = { epoch: stamp.epoch, items, ...(next && { next }) }
            break
          }
          case 'openPanel':
          case 'runCommand':
          case 'readSkill': {
            const h = handles.get(r.handle)
            check(h && h.owner === owner)
            const p = visible.find(item => item.sha256 === h.sha256)
            const part = p?.manifest.contributions.find(item => item.id === h.id)
            const kind = { openPanel: 'panel', runCommand: 'command', readSkill: 'skill' }[r.action]
            check(p && part && part.kind === kind && !part.permissions.length && part.activation === 'manual')
            value = { kind, key: p.publisher + '/' + p.id + '#' + part.id, digest: p.sha256,
              text: part.entry, epoch: stamp.epoch, ...(kind === 'command' && { auditId: requestId }) }
            break
          }
        }
      }
      const after = await read()
      check(same(revision(stamp), revision(after.stamp)))
      check(after.stamp.epoch === (receipt?.epoch ?? stamp.epoch), 'stale')
      if (receipt) {
        check(entry && same(after.visible, entry.plan.proofs) && same(after.snapshot.locks, entry.plan.locks))
        if (entry.mode === 'repair') value = { ...receipt, retained: [] }
      } else {
        check(same(visible, after.visible) && same(snapshot.locks, after.snapshot.locks) && Date.now() < stamp.expiresAt)
        if (r.action === 'repair') repairAllowed(ctx, r.unbind)
        const pending = !prepare && (r.action === 'preview' || r.action === 'repair') ? value as Plan : entry?.plan
        if (pending) {
          check(pending.expiresAt > Date.now())
          for (const proof of pending.proofs) await verify(proof, after.stamp)
          if (grant.mode === 'repair') repairAllowed(ctx, pending.diff.removed)
        }
      }
      check(value)
      check(Buffer.byteLength(JSON.stringify(value)) <= 262144, 'too_large')
      if (native && !prepare) check(offered && offered.expiresAt > Date.now())
      s.audit(requestId, action, 'allow')
      live()
      policy.assertCurrent(replay ? replay.c : ctx, after.stamp)
      if (repairRemoved) repairAllowed(ctx, repairRemoved)
      if (replay?.repairRemoved) repairAllowed(replay.c, replay.repairRemoved)
      publish()
      if (receipt) {
        reset()
        env.changed(r.projectId, receipt.epoch)
      }
      return { ok: true as const, value }
    } catch (error) {
      let code: DistributionError = 'denied'
      let auditFailed = false
      try { s.audit(requestId, action, 'denied') } catch { auditFailed = true }
      if (recheck) {
        try {
          recheck()
          code = failureCode(error)
          if (auditFailed && code !== 'denied') code = 'unavailable'
        } catch {
          if (generation === start && Date.now() >= caller.deadline) code = 'timeout'
        }
      }
      if (auditFailed) reset()
      return { ok: false as const, code, requestId }
    }
  }
  return { handle, available, reset, close() { closed = true; unsubscribe(); reset() } }
}
