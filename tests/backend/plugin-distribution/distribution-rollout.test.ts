import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type AuthProof, type Confirmation, type Ctx, type DistributionPolicy, type Intent,
  negotiate, type Plan, type Proof, type Result, type Stamp,
} from '../../../research/tauri-spike/contracts/plugins/distribution'
import {
  createDistributionRollout, type RolloutHost,
} from '../../../research/tauri-spike/platform/plugins/distribution-rollout'
import { type DistributionHost, openDistributionStore } from '../../../research/tauri-spike/platform/plugins/distribution-store'

const vectors = JSON.parse(readFileSync(new URL('./vectors/v1.json', import.meta.url), 'utf8'))
const release = JSON.parse(vectors.release.raw)
const now = vectors.initial.lastSync
const expiresAt = now + 60000
const alice = { projectInstance: 'one', subjectId: 'alice' }
const bob = { projectInstance: 'two', subjectId: 'bob' }
const databases: DatabaseSync[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const db of databases.splice(0)) db.close()
})

function ok<T>(r: Result<T>) {
  if (!r.ok) throw Error(r.code)
  return r.value
}

async function fixture(rollback = false) {
  const db = new DatabaseSync(':memory:')
  databases.push(db)
  const old: Proof = {
    domain: 'lab', sourceId: release.sourceId, publisher: release.publisher, id: release.id,
    target: release.target, sha256: release.sha256, version: release.version, keyId: release.keyId,
    releaseDigest: 'a'.repeat(64), sequence: 1, policyDigest: 'b'.repeat(64),
    originalRef: 'protected', manifest: JSON.parse(vectors.manifest), compatibility: ok(negotiate(release, vectors.host)),
  }
  const next = { ...old, version: '2.1.0', sha256: 'c'.repeat(64), releaseDigest: 'd'.repeat(64),
    manifest: { ...old.manifest, version: '2.1.0' } }
  const candidate = rollback ? old : next
  const current = rollback ? next : old
  const change = { sourceId: old.sourceId, releaseDigest: candidate.releaseDigest }
  const ctx: Ctx = {
    principal: { identityDomain: 'corp', subjectId: 'alice', session: 's', window: 'w', strength: 'mfa',
      authEpoch: 1, expiresAt },
    projectInstance: 'one', root: '/one', action: 'preview', grantId: 'grant', requestId: 'q', deadline: expiresAt,
  }
  const stamp: Stamp = { domain: 'lab', rootRevision: 1, sequence: 1, policyDigest: old.policyDigest,
    denyGeneration: 0, authEpoch: 1, epoch: 1, expiresAt }
  let head: ReturnType<DistributionHost['checkpoint']> = { sealed: { seq: 0, digest: '0'.repeat(64) } }
  const store = openDistributionStore(db, {
    domain: 'lab', now: () => now, assertCurrent() {}, assertIsolation() {}, authorize() {},
    verify() {}, verifyPlan() {}, fence() {}, isolated() {}, checkpoint: () => head,
    prepare(sealed, pending) { head = { sealed, pending } },
    finish(sealed) { head = { sealed } },
  })
  for (const member of [alice, bob]) {
    const seed: Ctx = { ...ctx, action: 'apply', projectInstance: member.projectInstance,
      root: '/' + member.projectInstance, principal: { ...ctx.principal, subjectId: member.subjectId } }
    const intent: Intent = { ...member, v: 1, action: 'apply', binding: old.id,
      identityDomain: 'corp', sourceId: old.sourceId, publisher: old.publisher, expectedEpoch: 0,
      opId: 'seed', requestKey: 'seed', parameterDigest: 'seed', target: old.target }
    const plan: Plan = { stamp: { ...stamp, epoch: 0 }, epoch: 0, locks: [], proofs: [current],
      planId: 'seed', digest: 'seed', expiresAt, diff: { bound: [current.sha256], removed: [], retained: [] } }
    ok(await store.commit(seed, ok(await store.beginIntent(seed, intent)), plan, plan.stamp, {
      ...member, principal: seed.principal, root: seed.root, action: 'apply', planDigest: 'seed',
      nonce: member.projectInstance, expiresAt,
    }))
  }
  const evidence: ReturnType<RolloutHost['read']> = {
    rollout: { rolloutId: 'r', revision: 1, sourceId: old.sourceId, publisher: old.publisher, id: old.id,
      target: old.target, channel: 'trial', allowed: [alice, bob], approval: 'approved', startsAt: now, expiresAt,
      expectedEpoch: 1, from: { version: old.version, sha256: old.sha256 },
      to: { version: next.version, sha256: next.sha256 }, rollback: { version: old.version, sha256: old.sha256 } },
    stage: 'pilot', previous: 'rehearsal', members: [alice], affectedSubjects: ['alice'], channel: 'trial',
    observed: true, pinned: false, healthy: true, dataCompatible: true, recoveryRef: 'hold',
    config: { base: { x: 1, y: 1, z: 1, removed: 1 }, installed: { x: 2, y: 2, z: 2, added: 1 },
      observed: { x: 2, y: 3, z: 2, added: 1, custom: 4 }, manual: ['z'] },
  }
  const host: RolloutHost = {
    domain: 'lab', now: () => now, files: async () => ({ manifest: Buffer.alloc(0), release: Buffer.alloc(0),
      signature: Buffer.alloc(0) }), read: () => evidence, authorize: vi.fn(), consume: vi.fn(),
    freeze: vi.fn(), stageConfig: vi.fn(),
  }
  const policy: DistributionPolicy = {
    async refreshPolicy() { return { ok: true, value: { ...stamp } } },
    async verifyRelease() { return { ok: true, value: structuredClone(candidate) } },
    async checkRevocation() { return { ok: true, value: { state: 'allow', rules: [], nextBoundary: expiresAt } } },
    assertCurrent: vi.fn(),
  }
  const real = store.commit
  const commit = vi.spyOn(store, 'commit')
  const api = createDistributionRollout(policy, store, host)
  const preview = () => api.plan(ctx, change)
  const plan = async () => ok(await preview())
  const confirm = (p: Plan): Confirmation => ({ principal: ctx.principal, projectInstance: ctx.projectInstance,
    root: ctx.root, action: rollback ? 'rollback' : 'promote', nonce: p.planId, expiresAt, planDigest: p.digest })
  const auth = (p: Plan): AuthProof => ({ ...confirm(p), nonce: 'auth', reauthenticatedAt: now })
  const promote = (p: Plan, op = 'op') => api.promote({ ...ctx, action: 'promote' }, p.planId, op, confirm(p))
  const revert = (p: Plan, a: AuthProof) => api.rollback({ ...ctx, action: 'rollback' }, p.planId, 'op', a, confirm(p))
  const reconcile = () => api.reconcile({ ...ctx, action: 'reconcile' }, 'op')
  return { real, db, api, ctx, host, evidence, policy, stamp, candidate, store, commit, preview, plan, promote, revert, auth, reconcile }
}

describe('distribution rollout', () => {
  it('rechecks the rollout after consuming confirmation and before writing an intent', async () => {
    const f = await fixture()
    const plan = await f.plan()
    f.host.consume = () => { f.evidence.rollout.revision++ }
    expect(await f.promote(plan)).toMatchObject({ code: 'stale' })
    expect(f.commit).not.toHaveBeenCalled()
    expect(f.db.prepare("SELECT 1 FROM distribution_ops WHERE opId='op'").get()).toBeUndefined()
  })

  it('requires a separate confirmed plan for each project and explicit group expansion', async () => {
    const f = await fixture()
    const p = await f.plan()
    expect(f.commit).not.toHaveBeenCalled()
    expect(ok(await f.promote(p)).epoch).toBe(2)
    Object.assign(f.ctx, { projectInstance: 'two', root: '/two' })
    f.ctx.principal.subjectId = 'bob'
    Object.assign(f.evidence, { stage: 'group', previous: 'pilot', members: [alice, bob], affectedSubjects: ['bob'] })
    f.evidence.rollout.revision++
    const second = await f.plan()
    expect(second.digest).not.toBe(p.digest)
    expect(f.commit).toHaveBeenCalledTimes(1)
    expect(ok(await f.promote(second)).epoch).toBe(2)
    expect(f.commit).toHaveBeenCalledTimes(2)
  })

  it.each(['pinned', 'wrong pair', 'shared project', 'skipped pilot', 'missing evidence', 'foreign source',
    'expired', 'channel', 'unapproved group', 'cross-domain select'])('blocks %s before a write', async reason => {
    const f = await fixture()
    const e = f.evidence
    if (reason === 'pinned') e.pinned = true
    if (reason === 'wrong pair') f.ctx.principal.subjectId = 'bob'
    if (reason === 'shared project') e.affectedSubjects.push('bob')
    if (reason === 'skipped pilot') e.stage = 'group'
    if (reason === 'missing evidence') e.observed = false
    if (reason === 'foreign source') e.rollout.sourceId = 'foreign'
    if (reason === 'expired') e.rollout.expiresAt = now
    if (reason === 'channel') e.channel = 'stable'
    if (reason === 'unapproved group') Object.assign(e, { stage: 'group', previous: 'pilot',
      members: [alice, { ...bob, projectInstance: 'one' }] })
    const result = reason === 'cross-domain select' ? await f.api.plan(f.ctx, {
      sourceId: f.candidate.sourceId, releaseDigest: f.candidate.releaseDigest,
      select: { 'acme/a#reader:read': 'other/b#provider' },
    }) : await f.preview()
    expect(result.ok).toBe(false)
    expect(f.host.freeze).toHaveBeenCalled()
    expect(f.commit).not.toHaveBeenCalled()
  })

  it.each(['missing', 'expired', 'epoch', 'subject', 'session', 'digest', 'future', 'rejected', 'same nonce'])(
    'denies rollback with %s authentication', async reason => {
      const f = await fixture(true)
      const p = await f.plan()
      const a = structuredClone(f.auth(p))
      if (reason === 'expired') a.expiresAt = now
      if (reason === 'epoch') f.ctx.principal.authEpoch++
      if (reason === 'subject') f.ctx.principal.subjectId = 'bob'
      if (reason === 'session') a.principal.session = 'other'
      if (reason === 'digest') a.planDigest = 'other'
      if (reason === 'future') a.reauthenticatedAt++
      if (reason === 'same nonce') a.nonce = p.planId
      if (reason === 'rejected') f.host.consume = () => { throw Object.assign(Error(), { code: 'denied' }) }
      expect((await f.revert(p, reason === 'missing' ? undefined as unknown as AuthProof : a)).ok).toBe(false)
      expect(f.commit).not.toHaveBeenCalled()
    })

  it('rolls back only the binding and stages a three-way overlay preserving manual changes and new data', async () => {
    const f = await fixture(true)
    f.db.exec('CREATE TABLE user_data(item TEXT); INSERT INTO user_data VALUES(42)')
    const p = await f.plan()
    expect(ok(await f.revert(p, f.auth(p)))).toMatchObject({ epoch: 2, bound: [f.candidate.sha256] })
    expect(f.host.stageConfig).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ parameterDigest: p.digest }),
      'hold', { x: 1, y: 3, z: 2, custom: 4, removed: 1 })
    expect(f.db.prepare('SELECT item FROM user_data').get()?.item).toBe('42')
    expect((await f.revert(p, f.auth(p))).ok).toBe(false)
    expect(f.commit).toHaveBeenCalledTimes(1)
  })

  it.each(['digest', 'publisher', 'unapproved', 'revoked publisher', 'unknown', 'incompatible data', 'config drift'])(
    'revalidates rollback and rejects %s', async reason => {
      const f = await fixture(true)
      const p = await f.plan()
      if (reason === 'digest') f.evidence.rollout.rollback.sha256 = '0'.repeat(64)
      if (reason === 'publisher') f.candidate.publisher = 'other'
      if (reason === 'unapproved') f.policy.verifyRelease = async () => ({ ok: false, code: 'denied', requestId: 'q' })
      if (reason === 'revoked publisher' || reason === 'unknown') f.policy.checkRevocation = async () => ({
        ok: true, value: { state: reason === 'unknown' ? 'unknown' : 'deny', nextBoundary: expiresAt,
          rules: [{ ruleId: 'r', scope: { publisher: f.candidate.publisher }, effectiveAt: now, reasonCode: 'revoked' }] },
      })
      if (reason === 'incompatible data') f.evidence.dataCompatible = false
      if (reason === 'config drift') f.evidence.config.observed.x = 4
      expect((await f.revert(p, f.auth(p))).ok).toBe(false)
      expect(f.commit).not.toHaveBeenCalled()
      expect(f.host.stageConfig).not.toHaveBeenCalled()
    })

  it('serializes competing plans before consuming confirmation and releases the sorted digest lease', async () => {
    const f = await fixture()
    const first = await f.plan()
    const second = await f.plan()
    const unlock = vi.fn()
    f.host.acquire = vi.fn(() => unlock)
    const winner = f.promote(first)
    expect(await f.promote(second, 'other')).toMatchObject({ code: 'busy' })
    expect(ok(await winner).epoch).toBe(2)
    expect(f.host.acquire).toHaveBeenCalledWith('lab', 'one', [...first.diff.bound, ...first.diff.removed].sort())
    expect(unlock).toHaveBeenCalledTimes(1)
    expect((await f.promote(first)).ok).toBe(false)
    expect((await f.promote(second, 'other')).ok).toBe(false)
    expect(f.host.consume).toHaveBeenCalledTimes(1)
    expect(f.commit).toHaveBeenCalledTimes(1)
  })

  it('rejects a competing lease across rollout instances sharing the same catalog', async () => {
    const f = await fixture()
    const other = createDistributionRollout(f.policy, f.store, f.host)
    const p = await f.plan()
    const q = ok(await other.plan(f.ctx, { sourceId: f.candidate.sourceId, releaseDigest: f.candidate.releaseDigest }))
    const winner = f.promote(p)
    expect(await other.promote({ ...f.ctx, action: 'promote' }, q.planId, 'other', {
      principal: f.ctx.principal, projectInstance: 'one', root: '/one', action: 'promote',
      planDigest: q.digest, nonce: q.planId, expiresAt,
    })).toMatchObject({ code: 'conflict' })
    expect(ok(await winner).epoch).toBe(2)
    expect(f.host.consume).toHaveBeenCalledTimes(1)
    expect(f.commit).toHaveBeenCalledTimes(1)
  })

  it.each(['rootRevision', 'denyGeneration'] as const)('rejects changed %s before consumption', async field => {
    const f = await fixture()
    const p = await f.plan()
    f.stamp[field]++
    expect(await f.promote(p)).toMatchObject({ code: 'stale' })
    expect(f.host.consume).not.toHaveBeenCalled()
    expect(f.commit).not.toHaveBeenCalled()
  })

  it('checks publisher revocation again after the rollback intent is durable', async () => {
    const f = await fixture(true)
    const p = await f.plan()
    const begin = f.store.beginIntent
    f.store.beginIntent = async (...args) => {
      const op = await begin(...args)
      f.policy.checkRevocation = async () => ({ ok: true, value: { state: 'deny', nextBoundary: expiresAt,
        rules: [{ ruleId: 'pub', scope: { publisher: f.candidate.publisher }, effectiveAt: now, reasonCode: 'revoked' }] } })
      return op
    }
    expect(await f.revert(p, f.auth(p))).toMatchObject({ code: 'denied' })
    expect(ok(await f.reconcile()).state).toBe('unknown')
    expect(f.host.freeze).toHaveBeenCalled()
    expect(f.commit).not.toHaveBeenCalled()
  })

  it.each(['timeout', 'lost reply'])('only queries facts after %s, even with a different key', async reason => {
    vi.useFakeTimers()
    const f = await fixture()
    const p = await f.plan()
    const other = await f.plan()
    f.commit.mockImplementationOnce(async (...args) => {
      ok(await f.real(...args))
      if (reason === 'timeout') return new Promise<never>(() => {})
      throw Error('lost')
    })
    const pending = f.promote(p)
    await vi.advanceTimersByTimeAsync(5000)
    expect(await pending).toMatchObject({ code: reason === 'timeout' ? 'timeout' : 'unavailable' })
    expect((await f.promote(p)).ok).toBe(false)
    expect((await f.promote(other, 'another')).ok).toBe(false)
    const status = vi.spyOn(f.store, 'status')
    const begin = vi.spyOn(f.store, 'beginIntent')
    const refresh = vi.spyOn(f.policy, 'refreshPolicy')
    expect(ok(await f.reconcile()).state).toBe('committed')
    expect(ok(await f.reconcile()).state).toBe('committed')
    expect(status).toHaveBeenCalledTimes(2)
    expect(begin).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(f.host.consume).toHaveBeenCalledTimes(1)
    expect(f.commit).toHaveBeenCalledTimes(1)
  })

  it.each(['committed', 'aborted'])('preserves the first reconciled %s fact across contradictory replies', async state => {
    const f = await fixture()
    const receipt = ok(await f.promote(await f.plan()))
    const { intent } = ok(await f.reconcile())
    const reader = createDistributionRollout(f.policy, f.store, f.host)
    const status = vi.spyOn(f.store, 'status')
    const read = async () => ok(await reader.reconcile({ ...f.ctx, action: 'reconcile' }, 'op')).state
    const committed = { intent, state: 'committed' as const, receipt }
    const aborted = { intent, state: 'aborted' as const }
    const first = state === 'committed' ? committed : aborted
    const opposite = state === 'committed' ? aborted : committed
    for (const fact of [first, opposite, opposite, first]) status.mockResolvedValueOnce({ ok: true, value: fact })
    expect(await read()).toBe(state)
    expect(await read()).toBe('unknown')
    expect(await read()).toBe('unknown')
    expect(await read()).toBe(state)
    expect(f.host.freeze).toHaveBeenCalled()
    expect(f.commit).toHaveBeenCalledTimes(1)
  })

  it('freezes expansion when the stored receipt contradicts the marker', async () => {
    const f = await fixture()
    ok(await f.promote(await f.plan()))
    f.db.exec("UPDATE distribution_ops SET receipt='{}' WHERE opId='op'")
    expect(ok(await f.reconcile()).state).toBe('unknown')
    expect(f.host.freeze).toHaveBeenCalled()
    expect(f.commit).toHaveBeenCalledTimes(1)
  })

  it('does not unlock a different unknown operation by reading an older success', async () => {
    const f = await fixture()
    ok(await f.promote(await f.plan()))
    const { intent } = ok(await f.reconcile())
    vi.spyOn(f.store, 'status').mockResolvedValueOnce({
      ok: true, value: { state: 'unknown', intent: { ...intent, opId: 'later' } },
    })
    expect(ok(await f.api.reconcile({ ...f.ctx, action: 'reconcile' }, 'later')).state).toBe('unknown')
    expect(ok(await f.reconcile()).state).toBe('committed')
    const refresh = vi.spyOn(f.policy, 'refreshPolicy')
    expect(await f.preview()).toMatchObject({ code: 'busy' })
    expect(refresh).not.toHaveBeenCalled()
    expect(f.commit).toHaveBeenCalledTimes(1)
  })

  it('never starts a late commit after the intent response times out', async () => {
    vi.useFakeTimers()
    const f = await fixture()
    const p = await f.plan()
    const begin = f.store.beginIntent
    f.store.beginIntent = async (...args) => {
      const op = await begin(...args)
      await new Promise(resolve => setTimeout(resolve, 6000))
      return op
    }
    const pending = f.promote(p)
    await vi.advanceTimersByTimeAsync(5000)
    expect(await pending).toMatchObject({ code: 'timeout' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(ok(await f.reconcile()).state).toBe('unknown')
    expect(f.commit).not.toHaveBeenCalled()
  })

  it('freezes another project after a cross-subject confirmation attempt', async () => {
    const f = await fixture()
    const p = await f.plan()
    f.ctx.principal.subjectId = 'bob'
    expect(await f.promote(p)).toMatchObject({ code: 'denied' })
    Object.assign(f.ctx, { projectInstance: 'two', root: '/two' })
    Object.assign(f.evidence, { stage: 'all', previous: 'group', members: [alice, bob], affectedSubjects: ['bob'] })
    expect(await f.preview()).toMatchObject({ code: 'busy' })
    expect(f.commit).not.toHaveBeenCalled()
  })

  it('rechecks the live authorization after beginIntent and never commits a revoked request', async () => {
    const f = await fixture()
    const p = await f.plan()
    const begin = f.store.beginIntent
    f.store.beginIntent = async (...args) => {
      const op = await begin(...args)
      f.policy.assertCurrent = () => { throw Object.assign(Error(), { code: 'denied' }) }
      return op
    }
    expect(await f.promote(p)).toMatchObject({ code: 'denied' })
    expect(ok(await f.reconcile()).state).toBe('unknown')
    expect(f.commit).not.toHaveBeenCalled()
  })
})
