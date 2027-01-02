import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AuthProof, Ctx, Decision, Intent, Op, Plan, Policy, PolicyRevocation, Receipt, Release, Rollout, Stamp,
} from '../../../research/tauri-spike/contracts/plugins/distribution'
import { sha256Hex, signDetached } from '../../../research/tauri-spike/plugin-sdk/sign'
import type { SignatureDomain } from '../../../research/tauri-spike/plugin-sdk/types'
import {
  createDistributionHost, distributionChannel, type DistributionServices,
} from '../../../research/tauri-spike/platform/plugins/distribution-host'
import {
  createDistributionPolicy, type PolicyWatermark, type ProtectedDistribution, verifyEd25519,
} from '../../../research/tauri-spike/platform/plugins/distribution-policy'
import { createDistributionRollout, type RolloutHost } from '../../../research/tauri-spike/platform/plugins/distribution-rollout'
import {
  type DistributionHost, historicalProof as sealedProof, openDistributionStore,
} from '../../../research/tauri-spike/platform/plugins/distribution-store'
import v from './vectors/v1.json'

const now = v.initial.lastSync
const expiresAt = now + 60_000
const domain = 'lab'
const zero = '0'.repeat(64)
const principal = { identityDomain: 'corp', subjectId: 'alice', session: 'session', window: 'main',
  strength: 'mfa', authEpoch: 1, expiresAt }
const denied = { ok: false, code: 'denied' }
const json = (value: unknown) => Buffer.from(JSON.stringify(value))
const cleanup: (() => void)[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const close of cleanup.splice(0)) close()
})

function ok<T>(result: { ok: true; value: T } | { ok: false; code: string }): T {
  if (!result.ok) throw Error(result.code)
  return result.value
}

function dbState(db: DatabaseSync) {
  const rows = (table: string, order: string) => db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all()
  return {
    projects: rows('distribution_projects', 'project'),
    markers: rows('distribution_markers', 'project,opId'),
    ops: rows('distribution_ops', 'project,opId'),
    partitions: rows('distribution_partitions', 'project,identityDomain,source,publisher'),
    refs: rows('distribution_refs', 'project,identityDomain,source,publisher,digest'),
    artifacts: rows('distribution_artifacts', 'identity'),
    grants: rows('distribution_grants', 'grantHash'),
    history: rows('distribution_history', 'project,opId'),
    holds: rows('distribution_holds', 'digest,kind,owner'),
    rules: rows('distribution_rules', 'origin,id'),
    uncertain: rows('distribution_uncertain', 'project,opId'),
  }
}

type AuditEvent = { seq: number; requestId?: string; action?: string; result?: string; opId?: string }

function auditEvents(db: DatabaseSync, after = 0): AuditEvent[] {
  return (db.prepare('SELECT eventSeq,payload FROM distribution_security_audit WHERE eventSeq > ? ORDER BY eventSeq')
    .all(after) as { eventSeq: number; payload: string }[])
    .map(({ eventSeq, payload }) => ({ seq: eventSeq, ...(JSON.parse(String(payload)) as Omit<AuditEvent, 'seq'>) }))
}

function auditMark(db: DatabaseSync) {
  const row = db.prepare('SELECT max(eventSeq) seq FROM distribution_security_audit').get() as { seq: number | null }
  return Number(row.seq ?? 0)
}

function signer() {
  const pair = generateKeyPairSync('ed25519')
  const der = pair.publicKey.export({ format: 'der', type: 'spki' })
  const key = { keyId: sha256Hex(der), publicKey: der.toString('base64') }
  function sign(domain: SignatureDomain, body: object) {
    const raw = json(body)
    const sig = ok(signDetached(domain, raw, { ...key, alg: 'Ed25519', testOnly: true,
      privateKey: pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64') }))
    return { raw, sig: json(sig) }
  }
  return { key, sign }
}

function publisher(sourceId: string, publisher: string) {
  const { key, sign } = signer()
  const template: Policy = JSON.parse(v.policies[0].raw)
  const identity = { sourceId, publisher }
  const registration = { ...template.publishers[0], ...identity, ...key }
  function build(version: string) {
    const original = JSON.parse(v.manifest)
    const panel = original.contributions[0]
    const command = { ...panel, kind: 'command', id: 'run', entry: 'Report', provides: panel.optional, optional: [] }
    const manifest = json({ ...original, publisher, version, contributions: [panel, command] })
    const ref = { version, sha256: sha256Hex(manifest) }
    const release: Release = JSON.parse(v.release.raw)
    const signed = sign('release', { ...release, ...identity, ...ref, keyId: key.keyId, byteLength: manifest.length,
      interfaces: { ...release.interfaces, run: { methods: { runCommand: [1] }, events: {} } } })
    const releaseDigest = sha256Hex(signed.raw)
    return { ref, releaseDigest, files: { manifest, release: signed.raw, signature: signed.sig },
      approval: { ...template.approvals[0], ...identity, ...ref, keyId: key.keyId, releaseDigest } }
  }
  return { ...identity, registration, first: build('1.0.0'), next: build('2.0.0') }
}

function fixture() {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const dir = mkdtempSync(join(tmpdir(), 'p8-composition-'))
  const path = join(dir, 'catalog.sqlite')
  let db = new DatabaseSync(path)
  cleanup.push(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const a = publisher('lab', 'acme')
  const b = publisher('second', 'beta')
  const packages = [a.first, a.next, b.first, b.next]
  const root = signer()
  const authority = signer()
  const delegation = root.sign('delegation', { ...JSON.parse(v.delegations[0].raw), ...authority.key, maxSequence: 100 })
  const history: ProtectedDistribution['history'] = []
  const local: ProtectedDistribution['local'] = []
  const rollout: Rollout = { rolloutId: 'pilot', revision: 1, sourceId: a.sourceId, publisher: a.publisher,
    id: 'reader', target: a.first.approval.target, from: a.first.ref, to: a.next.ref, rollback: a.first.ref,
    allowed: [{ projectInstance: 'one', subjectId: 'alice' }], channel: 'trial', startsAt: now,
    expiresAt, approval: 'approved', expectedEpoch: 1 }
  function publish(rollouts: Rollout[] = [], revocations: PolicyRevocation[] = [], retire = false) {
    const page: Policy = { ...JSON.parse(v.policies[0].raw), keyId: authority.key.keyId,
      delegationDigest: sha256Hex(delegation.raw), sequence: history.length + 1,
      previousDigest: history.length ? sha256Hex(history.at(-1)!.raw) : zero,
      publishers: retire ? [b.registration] : [a.registration, b.registration],
      approvals: (retire ? [b.first, b.next] : packages).map(p => p.approval), rollouts, revocations }
    history.push({ ...authority.sign('policy', page), receivedAt: now })
  }
  publish()
  let saved: PolicyWatermark = { device: 'pc', domain, rootId: root.key.keyId, rootRevision: 0, rootDigest: zero,
    sequence: 0, policyDigest: zero, denyGeneration: 0, denyDigest: zero, lowerBound: now,
    lastSync: now, catalogGeneration: 0, auditTail: zero }
  let head: ReturnType<DistributionHost['checkpoint']> = { sealed: { seq: 0, digest: zero } }
  const scope = (ctx: Ctx) => {
    const source = [a, b].find(p => p.sourceId === ctx.grantId)
    if (!source) throw Error('denied')
    return { sourceId: source.sourceId, publisher: source.publisher }
  }
  const epoch = (ctx: Ctx) => Number(db.prepare('SELECT epoch FROM distribution_projects WHERE project=?')
    .get(ctx.projectInstance)?.epoch ?? 0)
  // D revalidates the original lease before and after sealing its own epoch increment.
  let transactionEpoch: number | undefined
  let transitions: Decision['rules'] = []
  const policy = createDistributionPolicy({
    now: Date.now, verify: verifyEd25519, audit() {},
    read: ctx => ({
      domain, device: 'pc', sourceId: scope(ctx).sourceId, channel: 'trial', root: root.key,
      host: { ...v.host, methods: { ...v.host.methods, runCommand: [1] } }, sdkKeyIds: [],
      epoch: transactionEpoch ?? epoch(ctx), delegations: [delegation], history, head: history.at(-1)!, local,
      pending: false, catalogGeneration: head.sealed.seq, auditTail: head.sealed.digest, reapproved: () => false,
    }),
    store: {
      read: () => saved,
      publish(previous, next, changes) {
        expect(previous).toEqual(saved)
        saved = next
        transitions = changes.map(c => c.rule)
      },
      close() {},
    },
  })
  let fenced = false
  const aborts = new Set<string>()
  const catalog: DistributionHost = {
    domain, now: Date.now,
    authorize(ctx) {
      if (fenced || ctx.principal.subjectId !== principal.subjectId) throw Error('denied')
    },
    grant: ctx => ({ ...scope(ctx), stamp: { domain, rootRevision: saved.rootRevision, sequence: saved.sequence,
      policyDigest: saved.policyDigest, denyGeneration: saved.denyGeneration, epoch: epoch(ctx),
      authEpoch: principal.authEpoch, expiresAt } }),
    assertCurrent(ctx, stamp) {
      transactionEpoch = stamp.epoch
      try { policy.assertCurrent(ctx, stamp) } finally { transactionEpoch = undefined }
    },
    assertIsolation(decision, stamp) {
      expect(stamp.policyDigest).toBe(saved.policyDigest)
      for (const rule of decision.rules) expect(transitions).toContainEqual(rule)
    },
    fence() { fenced = true },
    isolated() { fenced = false },
    verify(ctx, proof) {
      expect(proof).toMatchObject(scope(ctx))
      expect(packages.find(p => p.releaseDigest === proof.releaseDigest)?.ref.sha256).toBe(proof.sha256)
    },
    verifyPlan(_, intent, plan) { expect(plan.digest).toBe(intent.parameterDigest) },
    checkpoint: () => head,
    prepare(sealed, pending) {
      expect(sealed).toEqual(head.sealed)
      head = { sealed, pending }
    },
    finish(sealed) {
      head = { sealed }
      saved = { ...saved, catalogGeneration: sealed.seq, auditTail: sealed.digest }
    },
    provesAbort: (_, intent) => aborts.has(intent.opId),
  }
  const files = async (_: Ctx, digest: string) => {
    const pkg = packages.find(p => p.releaseDigest === digest)
    if (!pkg) throw Error('denied')
    return pkg.files
  }
  const stageConfig = vi.fn()
  const consume = vi.fn()
  const audits: { requestId: string; action: string; result: 'allow' | 'denied' }[] = []
  const changed: { projectId: string; epoch: number }[] = []
  let invalidations = 0
  const evidence: RolloutHost = {
    domain, now: Date.now, files: (ctx, change) => files(ctx, change.releaseDigest),
    read: () => ({ rollout, channel: 'trial', stage: 'pilot', previous: 'rehearsal',
      members: rollout.allowed, affectedSubjects: ['alice'], observed: true, pinned: false,
      healthy: true, dataCompatible: true, recoveryRef: 'hold',
      config: { base: { x: 1 }, installed: { x: 2 }, observed: { x: 2, user: 3 }, manual: [] } }),
    authorize(ctx, e) { expect(e.rollout).toMatchObject(scope(ctx)) },
    consume, stageConfig, freeze: vi.fn(),
  }
  const historicalProof = vi.fn<DistributionServices['historicalProof']>(sealedProof)
  const repairGrant = new Set<string>()
  const repairKeys = vi.fn<DistributionServices['repairKeys']>((ctx, grant) =>
    grant.mode === 'repair' && ctx.projectInstance === 'one' && grant.sourceId === a.sourceId
      ? [...repairGrant] : [])
  const auth = vi.fn<DistributionServices['reauthenticate']>(async (principal, projectInstance, action, planDigest, nonce) =>
    ({ principal, projectInstance, root: '/' + projectInstance, action, planDigest, nonce, reauthenticatedAt: now, expiresAt }))
  let mode: Intent['action'] = 'apply'
  function open() {
    const store = openDistributionStore(db, catalog)
    const host = createDistributionHost({
      policy, store, rollout: createDistributionRollout(policy, store, evidence), files, historicalProof, repairKeys,
      resolvePrincipal: () => principal, reauthenticate: auth, onRevoked: () => () => {},
      audit(requestId, action, result) { audits.push({ requestId, action, result }) },
      checkGrant: (_, ctx) => ({ domain, ...scope(ctx), mode, expiresAt }),
    }, {
      current: r => ({ projectInstance: r.projectId, root: r.projectPath }),
      invalidate() { invalidations++ }, changed(projectId, epoch) { changed.push({ projectId, epoch }) },
    })
    return { store, host }
  }
  let runtime = open()
  cleanup.unshift(() => runtime.host.close())
  function restart() {
    runtime.host.close()
    db.close()
    db = new DatabaseSync(path)
    runtime = open()
  }
  let serial = 0
  function client(source = a, projectInstance = 'one') {
    const { sourceId } = source
    const ctx: Ctx = { principal, projectInstance, root: '/' + projectInstance, grantId: sourceId,
      action: 'preview', deadline: expiresAt, requestId: 'direct' }
    async function call(request: object, native = false) {
      const caller = { windowId: 'main', subject: 'tauri:main', nativePrincipal: principal,
        requestId: 'request-' + ++serial, deadline: expiresAt }
      const body = { v: 1, grantId: sourceId, projectId: projectInstance, projectPath: ctx.root, ...request }
      const send = (prepare: boolean, token?: string) =>
        runtime.host.handle(distributionChannel, body, caller, prepare, token)
      if (!native) return send(false)
      const result = await send(true)
      if (!result.ok) return result
      const { challenge } = result.value as { challenge: string }
      expect(challenge).toBeTruthy()
      return send(false, challenge)
    }
    async function callAs(action: Intent['action'], request: object, native = true) {
      mode = action
      try { return await call(request, native) } finally { mode = 'apply' }
    }
    const stamp = async () => ok(await policy.refreshPolicy(ctx, domain))
    const snapshot = async () => ok(await runtime.store.snapshot(ctx, await stamp()))
    const preview = (pkg = source.first) => ({ action: 'preview', sourceId, releaseDigest: pkg.releaseDigest })
    async function submit(opId: string, request: object = preview(), action: Intent['action'] = 'apply') {
      mode = action
      try {
        const plan = ok(await call(request, action === 'repair')) as Plan
        const { planId, epoch } = plan
        expect(ok(await call({ action: 'confirm', planId }, true))).toEqual(plan)
        return await call({ action: action === 'repair' ? 'apply' : action, planId, expectedEpoch: epoch, opId }, true)
      } finally { mode = 'apply' }
    }
    const install = async (opId = 'install') => ok(await submit(opId)) as Receipt
    const status = (opId: string) => call({ action: 'status', opId })
    const list = async () => (ok(await call({ action: 'list' })) as { items: { kind: string; handle: string }[] }).items
    return { call, callAs, ctx, preview, stamp, snapshot, submit, install, status, list }
  }
  return { a, b, client, publish, rollout, policy, local, restart, auth, stageConfig, consume, historicalProof,
    repairKeys, repairGrant, useRepairGrant() { mode = 'repair' }, aborts, audits, changed,
    get invalidations() { return invalidations },
    get db() { return db }, get store() { return runtime.store },
    get transitions() { return transitions } }
}

function controls(f: {
  audits: unknown[]
  changed: unknown[]
  readonly invalidations: number
  stageConfig: { mock: { calls: unknown[] } }
  consume: { mock: { calls: unknown[] } }
  auth: { mock: { calls: unknown[] } }
}) {
  return {
    audits: f.audits.length,
    changed: f.changed.length,
    invalidations: f.invalidations,
    stageConfig: f.stageConfig.mock.calls.length,
    consume: f.consume.mock.calls.length,
    auth: f.auth.mock.calls.length,
  }
}

it('installs, opens and runs, promotes, rolls back with fresh authentication and unbinds without repair', async () => {
  const f = fixture()
  const c = f.client()
  const first = await c.install()
  expect(first).toMatchObject({ epoch: 1, bound: [f.a.first.ref.sha256] })
  const [panel, command] = await c.list()
  expect(ok(await c.call({ action: 'openPanel', handle: panel.handle }))).toMatchObject({ text: 'Example', epoch: 1 })
  expect(ok(await c.call({ action: 'runCommand', handle: command.handle }))).toMatchObject({ text: 'Report', auditId: expect.any(String) })
  f.publish([f.rollout])
  const promoted = ok(await c.submit('upgrade', c.preview(f.a.next), 'promote')) as Receipt
  expect(promoted).toMatchObject({ epoch: 2, removed: first.bound, bound: [f.a.next.ref.sha256] })
  expect(ok(await c.status('install'))).toMatchObject({ state: 'committed', receipt: first })
  expect(await c.call({ action: 'openPanel', handle: panel.handle })).toMatchObject(denied)
  Object.assign(f.rollout, { revision: 2, expectedEpoch: 2 })
  f.publish([f.rollout])
  expect(ok(await c.submit('restore', c.preview(), 'rollback'))).toMatchObject({
    epoch: 3, bound: first.bound, removed: promoted.bound,
  })
  expect(f.auth).toHaveBeenCalledOnce()
  expect(f.consume).toHaveBeenCalledTimes(2)
  expect(f.stageConfig).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ opId: 'restore' }),
    'hold', { x: 1, user: 3 })
  const unbind = { action: 'preview', sourceId: f.a.sourceId, unbind: first.bound }
  expect(ok(await c.submit('remove', unbind))).toMatchObject({ epoch: 4, removed: first.bound, bound: [] })
  expect(f.repairKeys).not.toHaveBeenCalled()
  f.restart()
  expect(await c.list()).toEqual([])
  expect(await c.snapshot()).toEqual({ epoch: 4, proofs: [], locks: [] })
  expect(ok(await c.status('install'))).toMatchObject({ receipt: first })
  expect(ok(await c.status('upgrade'))).toMatchObject({ receipt: promoted })
  expect(f.historicalProof).toHaveBeenCalledTimes(4)
  f.publish([], [], true)
  expect(ok(await c.status('install'))).toMatchObject({ receipt: first })
  expect(ok(await c.status('remove'))).toMatchObject({ receipt: { removed: first.bound } })
  expect(await c.call(c.preview())).toMatchObject(denied)
  expect(f.db.prepare('SELECT count(*) n FROM distribution_markers').get()?.n).toBe(4)
})

it('scans abandoned pending before a different binding, requires abort evidence and reuses opId', async () => {
  const f = fixture()
  const c = f.client()
  const ctx = { ...c.ctx, action: 'apply' as const }
  const plan = ok(await c.call(c.preview())) as Plan
  const intent: Intent = { v: 1, action: 'apply', identityDomain: principal.identityDomain, subjectId: principal.subjectId,
    projectInstance: ctx.projectInstance, binding: 'abandoned', sourceId: f.a.sourceId, publisher: f.a.publisher,
    target: plan.proofs[0].target, expectedEpoch: 0, opId: 'old', requestKey: plan.planId, parameterDigest: plan.digest }
  const pending = ok(await f.store.beginIntent(ctx, intent))
  expect(pending.state).toBe('pending')
  expect(ok(await f.store.beginIntent(ctx, intent))).toEqual(pending)
  f.restart()
  expect(await c.submit('new')).toMatchObject({ ok: false, code: 'busy' })
  expect(f.db.prepare('SELECT opId,state FROM distribution_ops').all()).toEqual([{ opId: 'old', state: 'unknown' }])
  expect(f.db.prepare('SELECT opId FROM distribution_uncertain').all()).toEqual([{ opId: 'old' }])
  const reconcile = { action: 'reconcile', opId: 'old' }
  expect(ok(await c.call(reconcile))).toMatchObject({ state: 'unknown' })
  expect(await c.submit('new')).toMatchObject({ ok: false, code: 'busy' })
  f.aborts.add('old')
  expect(ok(await c.call(reconcile))).toMatchObject({ state: 'aborted' })
  expect(f.db.prepare('SELECT * FROM distribution_uncertain').all()).toEqual([])
  const receipt = await c.install('new')
  const op = ok(await c.status('new')) as Op
  expect(op.intent.binding).not.toBe(intent.binding)
  expect(ok(await f.store.beginIntent(ctx, op.intent))).toEqual({ ...op, state: 'committed', receipt })
  expect(f.db.prepare('SELECT opId FROM distribution_markers').all()).toEqual([{ opId: 'new' }])
  const audit = f.db.prepare('SELECT payload FROM distribution_security_audit ORDER BY eventSeq').all()
  expect(JSON.stringify(audit)).toContain('abandoned_pending')
  expect(JSON.stringify(audit)).toContain('protected_abort')
  expect(JSON.stringify(audit)).not.toMatch(/alice|Example/)
})

const upstream = { ruleId: 'stop', scope: { publisher: 'acme' }, reasonCode: 'remote', effectiveAt: now }
const override = { ...upstream, scope: { sourceId: 'lab' }, reasonCode: 'local' }

it('keeps same-name rules independent across projects and preserves the other source’s locks and proofs', async () => {
  const f = fixture()
  const a = f.client()
  const other = f.client(f.a, 'two')
  const b = f.client(f.b)
  await a.install()
  await other.install()
  const beta = await b.install('beta')
  const before = await b.snapshot()
  expect(before.locks).toMatchObject([{ consumer: 'beta/reader#panel', provider: 'beta/reader#run',
    providerProof: { sourceId: 'second' }, consumerProof: { publisher: 'beta' } }])
  const [proof] = (await a.snapshot()).proofs
  expect(await b.status('install')).toMatchObject(denied)
  expect(await a.status('beta')).toMatchObject(denied)
  expect(await b.call(a.preview())).toMatchObject(denied)
  f.publish([], [upstream])
  f.local.push({ generation: 1, receivedAt: now, rules: [override] })
  const stamp = await a.stamp()
  expect(stamp).toMatchObject({ sequence: 2, denyGeneration: 1 })
  const decision = ok(await f.policy.checkRevocation(a.ctx, proof, stamp))
  expect(decision).toMatchObject({ state: 'deny', rules: [upstream, { ...override, local: true }] })
  expect(ok(await f.store.isolate(domain, decision, stamp))).toEqual({ one: 3, two: 2 })
  f.restart()
  const rows = f.db.prepare('SELECT data FROM distribution_partitions WHERE publisher=?').all('acme')
  expect(rows.map(row => JSON.parse(String(row.data)).isolated[proof.sha256])).toEqual(['isolated', 'isolated'])
  for (const client of [a, other]) {
    expect(await client.snapshot()).toMatchObject({ proofs: [], locks: [] })
    expect(await client.list()).toEqual([])
    expect(await client.call(client.preview())).toMatchObject(denied)
  }
  const lift = { ...override, liftApproval: 'admin' }
  f.local.push({ generation: 2, receivedAt: now, rules: [lift] })
  const lifted = await a.stamp()
  const transition = f.transitions.find(r => r.liftApproval)!
  expect(transition).toEqual({ ...lift, local: true })
  const pendingApproval = ok(await f.policy.checkRevocation(a.ctx, proof, lifted))
  expect(pendingApproval).toMatchObject({ state: 'deny', rules: [upstream, transition] })
  ok(await f.store.isolate(domain, pendingApproval, lifted))
  expect(await a.list()).toEqual([])
  f.local.push({ generation: 3, receivedAt: now, rules: [override] })
  const again = await a.stamp()
  expect(again).toMatchObject({ sequence: 2, denyGeneration: 3 })
  const combined = ok(await f.policy.checkRevocation(a.ctx, proof, again))
  expect(combined.rules).toEqual([upstream, { ...override, local: true }])
  ok(await f.store.isolate(domain, combined, again))
  expect(f.db.prepare('SELECT origin,generation FROM distribution_rules WHERE id=? ORDER BY origin').all('stop'))
    .toEqual([{ origin: 'local', generation: 3 }, { origin: 'upstream', generation: 2 }])
  expect(await b.snapshot()).toEqual({ ...before, epoch: 3 })
  expect(await b.list()).toHaveLength(2)
  expect(ok(await b.status('beta'))).toMatchObject({ receipt: beta })
  expect(await b.status('install')).toMatchObject(denied)
})

it.each([[1, 'stale'], [2, 'integrity']] as const)('rejects signed revision 2 -> %i during history replay (%s)', async (revision, code) => {
  const f = fixture()
  const c = f.client()
  f.publish([{ ...f.rollout, revision: 2 }])
  f.publish([{ ...f.rollout, revision, approval: 'changed' }])
  f.publish([{ ...f.rollout, revision: 3 }])
  expect(await c.call({ action: 'list' })).toMatchObject({ ok: false, code })
  expect(await c.call({ action: 'list', grantId: 'foreign' })).toMatchObject(denied)
})

it.each(['stale', 'integrity'] as const)('checks live rollout evidence against the signed page (%s)', async code => {
  const f = fixture()
  const c = f.client()
  await c.install()
  f.publish([f.rollout])
  if (code === 'stale') f.rollout.revision++
  else f.rollout.approval = 'unsigned'
  await expect(c.submit('upgrade', c.preview(f.a.next), 'promote')).rejects.toThrow(code)
  expect(f.consume).not.toHaveBeenCalled()
  expect(f.db.prepare('SELECT opId FROM distribution_ops').all()).toEqual([{ opId: 'install' }])
})

it('denies a copied policy lease even if an alternate policy accepts it', async () => {
  const f = fixture()
  const c = f.client()
  await c.install()
  f.publish([f.rollout])
  const refresh = f.policy.refreshPolicy
  const originals = new WeakMap<Stamp, Stamp>()
  f.policy.refreshPolicy = async (ctx, domain) => {
    const original = ok(await refresh(ctx, domain))
    const copy = { ...original }
    originals.set(copy, original)
    return { ok: true, value: copy }
  }
  const verify = f.policy.verifyRelease
  const check = f.policy.checkRevocation
  const assert = f.policy.assertCurrent
  f.policy.verifyRelease = (ctx, files, stamp) => verify(ctx, files, originals.get(stamp) ?? stamp)
  f.policy.checkRevocation = (ctx, proof, stamp) => check(ctx, proof, originals.get(stamp) ?? stamp)
  f.policy.assertCurrent = (ctx, stamp) => assert(ctx, originals.get(stamp) ?? stamp)
  await expect(c.submit('upgrade', c.preview(f.a.next), 'promote')).rejects.toThrow('denied')
  expect(f.consume).not.toHaveBeenCalled()
})

it('distinguishes tampered release signatures from a foreign grant before writing', async () => {
  const f = fixture()
  const c = f.client()
  f.a.first.files.signature = f.a.next.files.signature
  expect(await c.call(c.preview())).toMatchObject({ ok: false, code: 'integrity' })
  expect(await f.client(f.b).call(c.preview())).toMatchObject(denied)
  expect(f.db.prepare('SELECT * FROM distribution_ops').all()).toEqual([])
})

it('retains original proofs through removal, collection, restart and same-digest reapproval', async () => {
  const f = fixture()
  const c = f.client()
  const first = await c.install()
  const [original] = (await c.snapshot()).proofs
  const generation = String(f.db.prepare('SELECT generation FROM distribution_artifacts').get()?.generation)
  const removed = ok(await c.submit('remove', { action: 'preview', sourceId: f.a.sourceId, unbind: first.bound }))
  expect(ok(f.store.collect({ digest: original.sha256, generation }))).toBe(true)
  f.restart()
  for (const action of ['status', 'reconcile']) {
    for (const [opId, receipt] of [['install', first], ['remove', removed]] as const) {
      expect(ok(await c.call({ action, opId }))).toMatchObject({ state: 'committed', receipt })
      expect(f.historicalProof).toHaveLastReturnedWith(original)
    }
  }
  f.publish()
  await c.install('again')
  expect((await c.snapshot()).proofs[0]).toMatchObject({ sha256: original.sha256, sequence: 2 })
  f.restart()
  expect(ok(await c.status('install'))).toMatchObject({ receipt: first })
  expect(f.historicalProof).toHaveLastReturnedWith(original)
})

it('repairs an isolated package with native confirmation and rechecks the tombstone grant after restart', async () => {
  const f = fixture()
  const c = f.client()
  const first = await c.install()
  const [original] = (await c.snapshot()).proofs
  f.publish([], [upstream])
  const stamp = await c.stamp()
  ok(await f.store.isolate(domain, ok(await f.policy.checkRevocation(c.ctx, original, stamp)), stamp))
  f.repairGrant.add(original.sha256)
  const receipt = ok(await c.submit('fix', { action: 'repair', sourceId: f.a.sourceId, unbind: first.bound }, 'repair'))
  expect(receipt).toMatchObject({ epoch: 3, removed: first.bound, retained: [] })
  expect(await c.snapshot()).toEqual({ epoch: 3, proofs: [], locks: [] })
  f.restart()
  f.useRepairGrant()
  for (const action of ['status', 'reconcile']) {
    expect(ok(await c.call({ action, opId: 'fix' }))).toMatchObject({ state: 'committed', receipt })
    expect(f.historicalProof).toHaveLastReturnedWith(original)
  }
  f.repairGrant.clear()
  expect(await c.status('fix')).toMatchObject(denied)
  expect(await c.call({ action: 'reconcile', opId: 'fix' })).toMatchObject(denied)
})

describe('retired receipt after publisher revocation', () => {
  let response: unknown
  let receipt: Receipt
  beforeEach(async () => {
    const f = fixture()
    const c = f.client()
    receipt = await c.install()
    const [proof] = (await c.snapshot()).proofs
    f.publish([], [upstream])
    const stamp = await c.stamp()
    const decision = ok(await f.policy.checkRevocation(c.ctx, proof, stamp))
    expect(decision.state).toBe('deny')
    ok(await f.store.isolate(domain, decision, stamp))
    f.restart()
    expect(await c.list()).toEqual([])
    expect(await c.snapshot()).toEqual({ epoch: 2, proofs: [], locks: [] })
    expect(await f.client(f.b).status('install')).toMatchObject(denied)
    expect(f.historicalProof).not.toHaveBeenCalled()
    expect(ok(await f.store.status({ ...c.ctx, action: 'status' }, 'install'))).toMatchObject({ receipt })
    response = await c.status('install')
    expect(f.historicalProof).toHaveReturnedWith(proof)
  })
  it('returns the historical receipt to the authorized source', () => {
    expect(response).toMatchObject({ ok: true, value: { state: 'committed', receipt } })
  })
})

it('replays duplicate submissions from the same user through the real host and rejects new plans reusing opId', async () => {
  const f = fixture()
  const c = f.client()
  const first = ok(await c.submit('install')) as Receipt
  const plan = ok(await c.call({ action: 'preview', sourceId: f.a.sourceId, unbind: first.bound })) as Plan
  ok(await c.call({ action: 'confirm', planId: plan.planId }, true))
  const write = { action: 'apply', planId: plan.planId, expectedEpoch: plan.epoch, opId: 'remove' }
  const committed = ok(await c.call(write, true)) as Receipt
  expect(committed).toMatchObject({ epoch: 2, bound: [], removed: first.bound })

  const controls = () => ({
    audits: f.audits.length,
    changed: f.changed.length,
    invalidations: f.invalidations,
    stageConfig: f.stageConfig.mock.calls.length,
    consume: f.consume.mock.calls.length,
  })
  // Replay the exact confirmed request (same user, plan and opId) after commit.
  const replayStart = auditMark(f.db)
  const replayBefore = dbState(f.db)
  const replayControls = controls()
  const replay = await c.call(write, true)
  const replayState = dbState(f.db)
  const replayAudits = auditEvents(f.db, replayStart)
  const replayHost = f.audits.slice(replayControls.audits)
  if (!replay.ok) throw Error('expected duplicate replay receipt reuse')
  expect(replay.value).toEqual(committed)
  expect(replayState).toEqual(replayBefore)
  expect(replayAudits).toHaveLength(6)
  expect(replayAudits.every(row => row.requestId === replayAudits[0]?.requestId && row.result === 'ok')).toBe(true)
  expect(replayAudits.map(row => row.action))
    .toEqual(['snapshot', 'status', 'snapshot', 'snapshot', 'status', 'snapshot'])
  expect(replayHost).toHaveLength(2)
  expect(replayHost.every(row => row.requestId === replayHost[0]?.requestId &&
    row.action === 'apply' && row.result === 'allow')).toBe(true)
  expect(controls()).toEqual({ ...replayControls, audits: replayControls.audits + 2 })
  expect(replayState.projects).toEqual([{ project: 'one', epoch: 2 }])
  expect(replayState.markers).toEqual(replayBefore.markers)
  expect(replayState.markers).toHaveLength(2)
  expect(replayState.markers.map(row => ({ opId: row.opId, epoch: row.epoch })))
    .toEqual([{ opId: 'install', epoch: 1 }, { opId: 'remove', epoch: 2 }])

  // A fresh confirmed plan from the same user reusing the committed opId collides in D.
  const next = ok(await c.call({ action: 'preview', sourceId: f.a.sourceId, releaseDigest: f.a.first.releaseDigest })) as Plan
  ok(await c.call({ action: 'confirm', planId: next.planId }, true))
  const conflictStart = auditMark(f.db)
  const conflictBefore = dbState(f.db)
  const conflictControls = controls()
  const conflict = await c.call({ action: 'apply', planId: next.planId, expectedEpoch: next.epoch, opId: 'remove' }, true)
  const conflictState = dbState(f.db)
  const conflictAudits = auditEvents(f.db, conflictStart)
  const conflictHost = f.audits.slice(conflictControls.audits)
  const conflictFailed = conflict.ok ? 0 : 1
  if (conflict.ok) throw Error('expected opId conflict rejection')
  expect(conflict).toEqual({ ok: false, code: 'conflict', requestId: expect.any(String) })
  expect(conflictState).toEqual(conflictBefore)
  expect(conflictAudits).toHaveLength(4)
  expect(conflictAudits.slice(0, 3).every(row => row.requestId === conflict.requestId &&
    row.action === 'snapshot' && row.result === 'ok')).toBe(true)
  expect(conflictAudits[3]).toMatchObject({ requestId: conflict.requestId, action: 'begin', result: 'conflict', opId: 'remove' })
  expect(conflictHost).toEqual([
    { requestId: conflict.requestId, action: 'apply', result: 'allow' },
    { requestId: conflict.requestId, action: 'apply', result: 'denied' },
  ])
  expect(controls()).toEqual({ ...conflictControls, audits: conflictControls.audits + 2 })
  expect(conflictState.projects).toEqual([{ project: 'one', epoch: 2 }])
  expect(conflictState.markers).toEqual(conflictBefore.markers)
  expect(conflictState.markers).toHaveLength(2)
  expect(conflictState.ops.map(row => ({ opId: row.opId, state: row.state })))
    .toEqual([{ opId: 'install', state: 'committed' }, { opId: 'remove', state: 'committed' }])

  // The committed replay is a read; only the fresh opId collision is rejected.
  expect(conflictFailed).toBe(1)
  expect(conflict.code).toBe('conflict')
  expect([...replayHost, ...conflictHost].filter(row => row.result === 'denied')).toHaveLength(1)
  expect(conflictAudits.filter(row => row.action === 'begin' && row.result === 'conflict')).toHaveLength(1)
  expect(replayAudits.filter(row => row.action === 'status' && row.result === 'ok')).toHaveLength(2)
})

it('replays a committed apply through prepare and token without business writes', async () => {
  const f = fixture()
  const c = f.client()
  const receipt = await c.install('install')
  const op = ok(await c.status('install')) as Op
  const write = { action: 'apply', planId: op.intent.requestKey, expectedEpoch: op.intent.expectedEpoch, opId: 'install' }
  const beforeSnapshot = await c.snapshot()
  const beforeStamp = await c.stamp()
  const mark = auditMark(f.db)
  const beforeState = dbState(f.db)
  const start = controls(f)
  const replay = await c.call(write, true)
  const afterState = dbState(f.db)
  const audits = auditEvents(f.db, mark)
  const hostAudits = f.audits.slice(start.audits)
  if (!replay.ok) throw Error('expected apply replay')
  expect(replay.value).toEqual(receipt)
  expect(afterState).toEqual(beforeState)
  expect(controls(f)).toEqual({ ...start, audits: start.audits + 2 })
  expect(audits.filter(row => row.action === 'status' && row.result === 'ok')).toHaveLength(2)
  expect(audits.some(row => row.action === 'commit' || row.action === 'begin')).toBe(false)
  expect(hostAudits).toHaveLength(2)
  expect(hostAudits.every(row => row.action === 'apply' && row.result === 'allow')).toBe(true)
  expect(afterState.projects).toEqual([{ project: 'one', epoch: 1 }])
  expect(afterState.markers).toEqual(beforeState.markers)
  expect(afterState.ops).toEqual(beforeState.ops)
  expect(afterState.history).toEqual(beforeState.history)
  expect(await c.snapshot()).toEqual(beforeSnapshot)
  expect(await c.stamp()).toEqual(beforeStamp)
})

it('replays a committed promote without stage config, confirmation consumption or epoch advance', async () => {
  const f = fixture()
  const c = f.client()
  await c.install()
  f.publish([f.rollout])
  const promoted = ok(await c.submit('upgrade', c.preview(f.a.next), 'promote')) as Receipt
  expect(promoted).toMatchObject({ epoch: 2, bound: [f.a.next.ref.sha256] })
  const op = ok(await c.status('upgrade')) as Op
  const write = { action: 'promote', planId: op.intent.requestKey, expectedEpoch: op.intent.expectedEpoch, opId: 'upgrade' }
  const beforeSnapshot = await c.snapshot()
  const beforeStamp = await c.stamp()
  const mark = auditMark(f.db)
  const before = dbState(f.db)
  const start = controls(f)
  const replay = await c.callAs('promote', write)
  const afterState = dbState(f.db)
  const audits = auditEvents(f.db, mark)
  const hostAudits = f.audits.slice(start.audits)
  if (!replay.ok) throw Error('expected promote replay')
  expect(replay.value).toEqual(promoted)
  expect(afterState).toEqual(before)
  expect(controls(f)).toEqual({ ...start, audits: start.audits + 2 })
  expect(audits.filter(row => row.action === 'status' && row.result === 'ok')).toHaveLength(2)
  expect(audits.some(row => row.action === 'commit' || row.action === 'begin')).toBe(false)
  expect(hostAudits).toHaveLength(2)
  expect(hostAudits.every(row => row.action === 'promote' && row.result === 'allow')).toBe(true)
  expect(afterState.projects).toEqual([{ project: 'one', epoch: 2 }])
  expect(afterState.markers).toEqual(before.markers)
  expect(afterState.markers.map(row => ({ opId: row.opId, epoch: row.epoch })))
    .toEqual([{ opId: 'install', epoch: 1 }, { opId: 'upgrade', epoch: 2 }])
  expect(afterState.ops).toEqual(before.ops)
  expect(await c.snapshot()).toEqual(beforeSnapshot)
  expect(await c.stamp()).toEqual(beforeStamp)
})

it('replays a committed rollback without reauthentication, stage config or epoch advance', async () => {
  const f = fixture()
  const c = f.client()
  await c.install()
  f.publish([f.rollout])
  const promoted = ok(await c.submit('upgrade', c.preview(f.a.next), 'promote')) as Receipt
  Object.assign(f.rollout, { revision: 2, expectedEpoch: 2 })
  f.publish([f.rollout])
  const restored = ok(await c.submit('restore', c.preview(), 'rollback')) as Receipt
  expect(restored).toMatchObject({ epoch: 3, bound: [f.a.first.ref.sha256], removed: promoted.bound })
  expect(f.auth).toHaveBeenCalledOnce()
  expect(f.stageConfig).toHaveBeenCalledOnce()
  const op = ok(await c.status('restore')) as Op
  const write = { action: 'rollback', planId: op.intent.requestKey, expectedEpoch: op.intent.expectedEpoch, opId: 'restore' }
  const beforeSnapshot = await c.snapshot()
  const beforeStamp = await c.stamp()
  const mark = auditMark(f.db)
  const before = dbState(f.db)
  const start = controls(f)
  const replay = await c.callAs('rollback', write)
  const afterState = dbState(f.db)
  const audits = auditEvents(f.db, mark)
  const hostAudits = f.audits.slice(start.audits)
  if (!replay.ok) throw Error('expected rollback replay')
  expect(replay.value).toEqual(restored)
  expect(afterState).toEqual(before)
  expect(controls(f)).toEqual({ ...start, audits: start.audits + 2 })
  expect(f.auth).toHaveBeenCalledOnce()
  expect(f.stageConfig).toHaveBeenCalledOnce()
  expect(audits.filter(row => row.action === 'status' && row.result === 'ok')).toHaveLength(2)
  expect(audits.some(row => row.action === 'commit' || row.action === 'begin')).toBe(false)
  expect(hostAudits).toHaveLength(2)
  expect(hostAudits.every(row => row.action === 'rollback' && row.result === 'allow')).toBe(true)
  expect(afterState.projects).toEqual([{ project: 'one', epoch: 3 }])
  expect(afterState.markers).toEqual(before.markers)
  expect(afterState.markers).toHaveLength(3)
  expect(afterState.ops).toEqual(before.ops)
  expect(await c.snapshot()).toEqual(beforeSnapshot)
  expect(await c.stamp()).toEqual(beforeStamp)
})

it('rejects mismatched, unknown and cross-scope replays without business writes', async () => {
  const f = fixture()
  const c = f.client()
  const otherProject = f.client(f.a, 'two')
  const otherSource = f.client(f.b)
  await c.install('install')
  const op = ok(await c.status('install')) as Op
  const write = { action: 'apply', planId: op.intent.requestKey, expectedEpoch: op.intent.expectedEpoch, opId: 'install' }
  const beforeSnapshot = await c.snapshot()
  const beforeStamp = await c.stamp()
  const mark = auditMark(f.db)
  const before = dbState(f.db)
  const start = controls(f)
  const attempts = [
    await c.call({ ...write, expectedEpoch: write.expectedEpoch + 1 }, true),
    await c.call({ ...write, planId: 'altered-plan' }, true),
    await c.callAs('promote', { ...write, action: 'promote' }),
    await c.call({ ...write, opId: 'missing' }, true),
    await otherSource.call(write, true),
    await otherProject.call(write, true),
  ]
  const afterState = dbState(f.db)
  const audits = auditEvents(f.db, mark)
  const hostAudits = f.audits.slice(start.audits)
  if (attempts.some(result => result.ok)) throw Error('expected all replay variants rejected')
  expect(attempts.map(result => result.ok ? 'ok' : result.code)).toEqual(Array(6).fill('denied'))
  expect(afterState).toEqual(before)
  expect(controls(f)).toEqual({ ...start, audits: start.audits + 6 })
  expect(audits.some(row => row.action === 'commit' || row.action === 'begin')).toBe(false)
  expect(hostAudits).toHaveLength(6)
  expect(hostAudits.every(row => row.result === 'denied')).toBe(true)
  expect(await c.snapshot()).toEqual(beforeSnapshot)
  expect(await c.stamp()).toEqual(beforeStamp)
})

it('rejects replay of a committed proof after revocation without business writes', async () => {
  const f = fixture()
  const c = f.client()
  await c.install('install')
  const op = ok(await c.status('install')) as Op
  const write = { action: 'apply', planId: op.intent.requestKey, expectedEpoch: op.intent.expectedEpoch, opId: 'install' }
  f.publish([], [upstream])
  const mark = auditMark(f.db)
  const before = dbState(f.db)
  const start = controls(f)
  const replay = await c.call(write, true)
  const afterState = dbState(f.db)
  const audits = auditEvents(f.db, mark)
  if (replay.ok) throw Error('expected revoked replay rejection')
  expect(replay).toMatchObject({ ok: false, code: 'denied' })
  expect(afterState).toEqual(before)
  expect(controls(f)).toEqual({ ...start, audits: start.audits + 1 })
  expect(audits.some(row => row.action === 'commit' || row.action === 'begin')).toBe(false)
})

it('replays a committed repair only while the repair grant is live', async () => {
  const f = fixture()
  const c = f.client()
  const first = await c.install()
  const [original] = (await c.snapshot()).proofs
  f.publish([], [upstream])
  const stamp = await c.stamp()
  ok(await f.store.isolate(domain, ok(await f.policy.checkRevocation(c.ctx, original, stamp)), stamp))
  f.repairGrant.add(original.sha256)
  const receipt = ok(await c.submit('fix', { action: 'repair', sourceId: f.a.sourceId, unbind: first.bound }, 'repair')) as Receipt
  expect(receipt).toMatchObject({ epoch: 3, removed: first.bound, retained: [] })
  const op = ok(await c.callAs('repair', { action: 'status', opId: 'fix' }, false)) as Op
  const write = { action: 'apply', planId: op.intent.requestKey, expectedEpoch: op.intent.expectedEpoch, opId: 'fix' }
  const beforeSnapshot = await c.snapshot()
  const beforeStamp = await c.stamp()
  const mark = auditMark(f.db)
  const before = dbState(f.db)
  const start = controls(f)
  const replay = await c.callAs('repair', write)
  const afterState = dbState(f.db)
  const audits = auditEvents(f.db, mark)
  const hostAudits = f.audits.slice(start.audits)
  if (!replay.ok) throw Error('expected repair replay')
  expect(replay.value).toEqual(receipt)
  expect(afterState).toEqual(before)
  expect(controls(f)).toEqual({ ...start, audits: start.audits + 2 })
  expect(audits.filter(row => row.action === 'status' && row.result === 'ok')).toHaveLength(2)
  expect(hostAudits).toHaveLength(2)
  expect(hostAudits.every(row => row.action === 'apply' && row.result === 'allow')).toBe(true)
  expect(await c.snapshot()).toEqual(beforeSnapshot)
  expect(await c.stamp()).toEqual(beforeStamp)

  f.repairGrant.clear()
  const deniedBefore = dbState(f.db)
  const deniedStart = controls(f)
  const denied = await c.callAs('repair', write)
  if (denied.ok) throw Error('expected replay without repair grant to fail')
  expect(denied).toMatchObject({ ok: false, code: 'denied' })
  expect(dbState(f.db)).toEqual(deniedBefore)
  expect(controls(f)).toEqual({ ...deniedStart, audits: deniedStart.audits + 1 })
})

it('rejects expired rollback reauthentication inside the real host with zero writes', async () => {
  const f = fixture()
  const c = f.client()
  await c.install()
  f.publish([f.rollout])
  const promoted = ok(await c.submit('upgrade', c.preview(f.a.next), 'promote')) as Receipt
  expect(promoted).toMatchObject({ epoch: 2, bound: [f.a.next.ref.sha256] })
  Object.assign(f.rollout, { revision: 2, expectedEpoch: 2 })
  f.publish([f.rollout])
  const beforeBinding = await c.snapshot()
  expect(beforeBinding).toMatchObject({ epoch: 2, proofs: [{ sha256: f.a.next.ref.sha256 }] })

  const controls = () => ({
    audits: f.audits.length,
    changed: f.changed.length,
    invalidations: f.invalidations,
    stageConfig: f.stageConfig.mock.calls.length,
    consume: f.consume.mock.calls.length,
  })
  f.auth.mockImplementationOnce(async (principal, projectInstance, action, planDigest, nonce) =>
    ({ principal, projectInstance, root: '/' + projectInstance, action, planDigest, nonce, reauthenticatedAt: now, expiresAt: now }))
  const mark = auditMark(f.db)
  const before = dbState(f.db)
  const start = controls()
  const result = await c.submit('restore', c.preview(), 'rollback')
  const after = dbState(f.db)
  const dAudits = auditEvents(f.db, mark)
  const hostAudits = f.audits.slice(start.audits)
  const end = controls()
  const afterBinding = await c.snapshot()

  const failed = result.ok ? 0 : 1
  if (result.ok) throw Error('expected expired rollback rejection')
  expect(result).toEqual({ ok: false, code: 'denied', requestId: expect.any(String) })
  expect(f.auth).toHaveBeenCalledOnce()
  expect(f.auth.mock.calls[0]![2]).toBe('rollback')
  const proof = await f.auth.mock.results[0]!.value as AuthProof
  expect(proof).toMatchObject({ action: 'rollback', expiresAt: now })
  expect(proof.expiresAt).toBe(Date.now())

  expect(failed).toBe(1)
  expect(hostAudits.map(row => `${row.action}/${row.result}`)).toEqual([
    'preview/allow', 'confirm/allow', 'confirm/allow', 'rollback/allow', 'rollback/denied',
  ])
  const rollbackAudits = hostAudits.filter(row => row.action === 'rollback')
  expect(rollbackAudits).toEqual([
    { requestId: result.requestId, action: 'rollback', result: 'allow' },
    { requestId: result.requestId, action: 'rollback', result: 'denied' },
  ])
  expect(hostAudits.filter(row => row.result === 'denied')).toHaveLength(failed)
  expect(dAudits).toHaveLength(10)
  expect(dAudits.every(row => row.action === 'snapshot' && row.result === 'ok')).toBe(true)
  expect(dAudits.filter(row => row.requestId === result.requestId)).toHaveLength(3)

  expect(after).toEqual(before)
  expect(after.projects).toEqual([{ project: 'one', epoch: 2 }])
  expect(after.markers).toEqual(before.markers)
  expect(after.markers).toHaveLength(2)
  expect(after.markers.map(row => ({ opId: row.opId, epoch: row.epoch })))
    .toEqual([{ opId: 'install', epoch: 1 }, { opId: 'upgrade', epoch: 2 }])
  expect({ changed: end.changed, invalidations: end.invalidations, stageConfig: end.stageConfig, consume: end.consume })
    .toEqual({ changed: start.changed, invalidations: start.invalidations, stageConfig: start.stageConfig, consume: start.consume })
  expect(afterBinding).toEqual(beforeBinding)
  expect(afterBinding).toEqual({ epoch: 2, proofs: [expect.objectContaining({ sha256: f.a.next.ref.sha256 })], locks: expect.any(Array) })
})
