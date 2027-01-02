import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import type {
  Intent, Op, Plan, Proof, Stamp,
} from '../../../research/tauri-spike/contracts/plugins/distribution'
import {
  createDistributionHost, distributionChannel, type DistributionServices,
} from '../../../research/tauri-spike/platform/plugins/distribution-host'
import { RootBudget } from '../../../research/tauri-spike/headless/root-budget'
import {
  createProductionDistribution, createWorkbenchPluginHosts, projectChannels,
} from '../../../research/tauri-spike/platform/plugins/workbench-production'

const vectors = JSON.parse(readFileSync(new URL('./vectors/v1.json', import.meta.url), 'utf8'))
const release = JSON.parse(vectors.release.raw)
const scope = { v: 1, projectId: 'one', projectPath: '/one', grantId: 'ticket' }
const denied = { ok: false, code: 'denied' }
const ok = <T>(value: T) => ({ ok: true as const, value })

function fixture(mode: Intent['action'] = 'apply') {
  const expiresAt = Date.now() + 120_000
  const principal = { identityDomain: 'corp', subjectId: 'alice', session: 's', window: 'main',
    strength: 'mfa', authEpoch: 1, expiresAt }
  const caller = { windowId: 'main', subject: 'tauri:main', requestId: randomUUID(), deadline: Date.now() + 5000 }
  const project = { projectInstance: 'one', root: '/one' }
  const stamp: Stamp = { domain: 'lab', rootRevision: 1, sequence: 1, policyDigest: 'b'.repeat(64),
    denyGeneration: 0, authEpoch: 1, epoch: 1, expiresAt }
  const proof: Proof = { domain: 'lab', sourceId: release.sourceId, publisher: release.publisher,
    id: release.id, version: release.version, target: release.target, keyId: release.keyId, sha256: release.sha256,
    releaseDigest: 'a'.repeat(64), policyDigest: stamp.policyDigest, sequence: 1, originalRef: 'protected',
    manifest: JSON.parse(vectors.manifest), compatibility: { compatible: true, hostApi: 1, blocked: [], contributions: {} } }
  const grant = { domain: stamp.domain, sourceId: proof.sourceId, publisher: proof.publisher, mode, expiresAt }
  const plan: Plan = { planId: 'plan', stamp, epoch: 1, proofs: [proof], locks: [], digest: 'e'.repeat(64),
    diff: { bound: [proof.sha256], removed: [], retained: [] }, expiresAt }
  const intent: Intent = { v: 1, projectInstance: 'one', subjectId: 'alice', identityDomain: 'corp',
    action: mode, sourceId: proof.sourceId, publisher: proof.publisher, target: proof.target, expectedEpoch: 1,
    opId: 'op', binding: 'binding', requestKey: 'plan', parameterDigest: plan.digest }
  const unknown: Op = { intent, state: 'unknown' }
  const write = vi.fn(async (): Promise<never> => { throw Error('unexpected write') })
  const invalidate = vi.fn()
  let revoke: () => void = () => {}
  const services: DistributionServices = {
    resolvePrincipal: () => principal,
    checkGrant: (_, ctx) => ctx.grantId === 'ticket' ? grant : undefined,
    onRevoked(listener) {
      revoke = () => listener('one', 2)
      return () => {}
    },
    reauthenticate: async () => undefined,
    files: async () => ({ manifest: new Uint8Array(), release: new Uint8Array(), signature: new Uint8Array() }),
    historicalProof: () => proof,
    repairKeys: () => [proof.sha256],
    audit: vi.fn(),
    policy: {
      refreshPolicy: async () => ok({ ...stamp }),
      assertCurrent() {},
      verifyRelease: async () => ok(proof),
      checkRevocation: async () => ok({ state: 'allow' as const, rules: [], nextBoundary: expiresAt }),
    },
    store: {
      snapshot: async () => ok({ epoch: stamp.epoch, proofs: [proof], locks: [] }),
      beginIntent: write, commit: write, isolate: write, status: async () => ok(unknown),
    },
    rollout: { plan: async () => ok(plan), promote: write, rollback: write, reconcile: async () => ok(unknown) },
  }
  const host = createDistributionHost(services, { current: () => project, invalidate, changed: vi.fn() })
  const call = (request: object, prepare = false, token?: string) =>
    host.handle(distributionChannel, { ...scope, ...request }, caller, prepare, token)
  async function prepare(request: object) {
    const result = await call(request, true)
    if (!result.ok) throw Error('preparation denied')
    return (result.value as { challenge: string }).challenge
  }
  async function rollback() {
    const preview = await call({ action: 'preview', sourceId: proof.sourceId, releaseDigest: proof.releaseDigest })
    expect(preview.ok).toBe(true)
    const confirm = { action: 'confirm', planId: plan.planId }
    expect((await call(confirm, false, await prepare(confirm))).ok).toBe(true)
    const request = { action: 'rollback', planId: plan.planId, opId: 'op', expectedEpoch: 1 }
    return call(request, false, await prepare(request))
  }
  return { services, principal, caller, proof, stamp, intent, host, call, prepare, rollback, write, invalidate, revoke: () => revoke() }
}

describe('distribution v1 host', () => {
  it('constructs distribution in production context and stays closed without a protected bootstrap', () => {
    const service = readFileSync(new URL('../../../research/tauri-spike/workbench-service.ts', import.meta.url), 'utf8')
    expect(service).toMatch(/createWorkbenchPluginHosts\(\{\s*distribution: createProductionDistribution\(appDataPath, diagnostic\)/)
    expect(createProductionDistribution('/one', vi.fn())).toBeUndefined()
  })

  it('keeps the binding stable across changed diffs while binding native approval to the exact request', async () => {
    const { services, proof, call, prepare, write } = fixture('repair')
    const intents: Intent[] = []
    const keys = [proof.sha256, 'f'.repeat(64)]
    services.repairKeys = () => keys
    services.store.beginIntent = async (ctx, intent) => {
      intents.push(intent)
      return { ok: false, code: 'busy', requestId: ctx.requestId }
    }
    for (const unbind of [[proof.sha256], keys]) {
      const repair = { action: 'repair', sourceId: proof.sourceId, unbind }
      const preview = await call(repair, false, await prepare(repair))
      if (!preview.ok) throw Error('repair denied')
      const { planId } = preview.value as Plan
      const confirm = { action: 'confirm', planId }
      expect((await call(confirm, false, await prepare(confirm))).ok).toBe(true)
      const apply = { action: 'apply', planId, expectedEpoch: 1, opId: randomUUID() }
      const token = await prepare(apply)
      expect(await call({ ...apply, opId: randomUUID() }, false, token)).toMatchObject(denied)
      expect(await call(apply, false, token)).toMatchObject(denied)
      expect(await call(apply, false, await prepare(apply))).toMatchObject({ ok: false, code: 'busy' })
    }
    expect(intents).toHaveLength(2)
    expect(intents[0].binding).toBe(intents[1].binding)
    expect(intents[0].parameterDigest).not.toBe(intents[1].parameterDigest)
    expect(intents[0].requestKey).not.toBe(intents[1].requestKey)
    expect(write).not.toHaveBeenCalled()
  })

  it('returns a matching committed intent without a second commit', async () => {
    const { services, call, proof, stamp, prepare, write } = fixture()
    const preview = await call({ action: 'preview', sourceId: proof.sourceId, unbind: [proof.sha256] })
    if (!preview.ok) throw Error('preview denied')
    const { planId, diff, digest } = preview.value as Plan
    const confirm = { action: 'confirm', planId }
    expect((await call(confirm, false, await prepare(confirm))).ok).toBe(true)
    const apply = { action: 'apply', planId, expectedEpoch: 1, opId: 'retry' }
    const receipt = { ...diff, opId: apply.opId, epoch: 2, auditId: 'audit' }
    services.store.beginIntent = async (_, intent) => {
      expect(intent).toMatchObject({ requestKey: planId, parameterDigest: digest, opId: apply.opId })
      stamp.epoch = receipt.epoch
      services.store.snapshot = async () => ok({ epoch: stamp.epoch, proofs: [], locks: [] })
      return ok({ intent, state: 'committed' as const, receipt })
    }
    expect(await call(apply, false, await prepare(apply))).toMatchObject(ok(receipt))
    expect(write).not.toHaveBeenCalled()
  })

  it.each(['removed', 'retained'] as const)('requires historical evidence for %s even without bound keys', async field => {
    const { services, intent, proof, stamp, call } = fixture()
    stamp.epoch = 3
    const receipt = { opId: intent.opId, epoch: 2, auditId: 'audit', bound: [], removed: [], retained: [],
      [field]: [proof.sha256] }
    const op: Op = { state: 'committed', intent, receipt }
    services.store.status = async () => ok(op)
    const query = () => call({ action: 'status', opId: intent.opId })
    services.historicalProof = () => undefined
    expect(await query()).toMatchObject(denied)
    services.historicalProof = () => proof
    expect(await query()).toMatchObject(ok(op))
  })

  it('limits a repair receipt to authorized removal keys and suppresses retained keys', async () => {
    const { services, intent, proof, stamp, call } = fixture('repair')
    stamp.epoch = 2
    const retired = { ...proof, sha256: 'd'.repeat(64) }
    const receipt = { opId: intent.opId, epoch: 2, auditId: 'audit', bound: [], removed: [retired.sha256],
      retained: [proof.sha256] }
    services.store.status = async () => ok({ state: 'committed' as const, intent, receipt })
    services.historicalProof = (_, __, digest) => digest === retired.sha256 ? retired : proof
    services.policy.checkRevocation = async (_, p) => ok(p === retired
      ? { state: 'deny' as const, nextBoundary: Infinity, rules: [{ ruleId: 'stop', scope: { sha256: p.sha256 },
        reasonCode: 'revoked', effectiveAt: 1 }] }
      : { state: 'allow' as const, nextBoundary: Infinity, rules: [] })
    const query = () => call({ action: 'status', opId: intent.opId })
    expect(await query()).toMatchObject(denied)
    services.repairKeys = () => [retired.sha256]
    expect(await query()).toMatchObject(ok({ state: 'committed', intent, receipt: { ...receipt, retained: [] } }))
  })

  it.each(['status', 'reconcile'])('rechecks every repair key after a lift and before returning %s', async action => {
    const { services, intent, proof, stamp, call } = fixture('repair')
    stamp.epoch = 3
    const removed = ['c'.repeat(64), 'd'.repeat(64)]
    const receipt = { opId: intent.opId, epoch: 2, auditId: 'audit', bound: [], removed, retained: [] }
    const op: Op = { state: 'committed', intent, receipt }
    services.store.status = services.rollout.reconcile = async () => ok(op)
    services.historicalProof = (_, __, sha256) => ({ ...proof, sha256 })
    const query = () => call({ action, opId: intent.opId })
    let keys = [...removed]
    services.repairKeys = () => keys
    const allowed = services.policy.checkRevocation
    services.policy.checkRevocation = async (ctx, p, stamp) => removed.includes(p.sha256)
      ? ok({ state: 'deny' as const, nextBoundary: Infinity, rules: [{ ruleId: 'stop',
        scope: { sha256: p.sha256 }, reasonCode: 'revoked', effectiveAt: 1 }] })
      : allowed(ctx, p, stamp)
    expect(await query()).toMatchObject(ok(op))
    services.policy.checkRevocation = allowed
    keys = removed.slice(0, 1)
    expect(await query()).toMatchObject(denied)
    keys = [...removed]
    expect(await query()).toMatchObject(ok(op))
    const snapshot = services.store.snapshot
    let reads = 0
    services.store.snapshot = async (...args) => {
      const result = await snapshot(...args)
      if (++reads === 2) keys = removed.slice(1)
      return result
    }
    expect(await query()).toMatchObject(denied)
    expect(reads).toBe(2)
  })

  it.each(['status', 'reconcile'])('checks historical evidence after upgrade and uninstall on %s', async action => {
    const { services, intent, proof, stamp, call } = fixture()
    const previous = { ...proof, sha256: 'c'.repeat(64), version: '0.9.0' }
    const receipt = { opId: intent.opId, epoch: 2, auditId: 'audit', bound: [previous.sha256], removed: [], retained: [] }
    const op: Op = { state: 'committed', intent, receipt }
    services.store.status = services.rollout.reconcile = async () => ok(op)
    services.historicalProof = () => previous
    const query = () => call({ action, opId: intent.opId })
    stamp.epoch = 3
    expect(await query()).toMatchObject(ok(op))
    stamp.epoch++
    services.store.snapshot = async () => ok({ epoch: stamp.epoch, proofs: [], locks: [] })
    expect(await query()).toMatchObject(ok(op))
    for (const field of ['sourceId', 'publisher'] as const) {
      const original = intent[field]
      intent[field] = 'foreign'
      expect(await query()).toMatchObject(denied)
      intent[field] = original
      services.historicalProof = () => ({ ...previous, [field]: 'foreign' })
      expect(await query()).toMatchObject(denied)
    }
    services.historicalProof = () => undefined
    expect(await query()).toMatchObject(denied)
    services.historicalProof = () => previous
    services.policy.checkRevocation = async () => ok({ state: 'deny' as const, rules: [], nextBoundary: Infinity })
    expect(await query()).toMatchObject(denied)
  })

  it.each(['invalid', 'too_large', 'integrity', 'incompatible', 'stale', 'conflict', 'busy',
    'read_only', 'unavailable', 'timeout'] as const)('preserves %s only for authorized reads', async code => {
    const { services, call, caller, revoke } = fixture()
    services.store.snapshot = async () => ({ ok: false, code, requestId: 'internal' })
    expect(await call({ action: 'list' })).toEqual({ ok: false, code, requestId: caller.requestId })
    expect(await call({ action: 'list', grantId: 'foreign' })).toMatchObject(denied)
    services.store.snapshot = async () => {
      revoke()
      throw Object.assign(Error('internal'), { code })
    }
    expect(await call({ action: 'list' })).toMatchObject(denied)
  })

  it('sanitizes unexpected service failures and preserves structured synchronous failures', async () => {
    const { services, call, caller } = fixture()
    services.policy.assertCurrent = () => { throw Object.assign(Error('internal'), { code: 'stale' }) }
    expect(await call({ action: 'list' })).toMatchObject({ ok: false, code: 'stale' })
    services.policy.assertCurrent = () => { throw Error('internal') }
    expect(await call({ action: 'list' })).toEqual({ ok: false, code: 'unavailable', requestId: caller.requestId })
  })

  it('negotiates only matching native identity and never forwards static calls to the distribution store', async () => {
    const { services, principal } = fixture()
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'aio-distribution-')))
    const db = new DatabaseSync(':memory:')
    const start = vi.fn(async (): Promise<never> => { throw Error('unexpected dispatch') })
    const hosts = createWorkbenchPluginHosts({
      root, session: randomUUID(), distribution: services, budget: new RootBudget(db),
      current: (id, path) => id === scope.projectId && path === root,
      canonicalRoot: () => root, projectRoots: () => [root], authorize: async () => {},
      headless: { start, get: () => { throw Error('unexpected dispatch') } },
      diagnostic: vi.fn(), emit: vi.fn(),
    })
    try {
      const bridge = hosts.projectHost
      if (!bridge) throw Error('project bridge unavailable')
      const caller = { windowId: 'main', subject: 'tauri:main', source: 'tauri-workbench', deadline: Date.now() + 4000 }
      const trusted = { ...caller, nativePrincipal: principal, requestId: randomUUID() }
      const request = { ...scope, projectPath: root, action: 'list' }
      const snapshot = vi.spyOn(services.store, 'snapshot')
      expect(await bridge.handle('plugins:project-capabilities', [caller])).not.toHaveProperty('distributionV1')
      expect(await bridge.handle('plugins:project-capabilities', [trusted])).toMatchObject({ distributionV1: true })
      expect(await bridge.handle('plugins:static-packages', [request, caller])).toMatchObject({ ok: false })
      expect(await bridge.handle(distributionChannel, [request, caller])).toMatchObject(denied)
      expect(snapshot).not.toHaveBeenCalled()
      expect(await bridge.handle(distributionChannel, [request, trusted])).toMatchObject({ ok: true })
      expect(snapshot).toHaveBeenCalledTimes(2)
      expect(start).not.toHaveBeenCalled()
    } finally {
      hosts.projectHost?.close()
      hosts.platformHost.close()
      db.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('requires independent identity and rejects forged callers and legacy channel access before lookup', async () => {
    const { services, host, caller, call, principal } = fixture()
    const snapshot = vi.spyOn(services.store, 'snapshot')
    const request = { ...scope, action: 'list' }
    expect(projectChannels.has(distributionChannel)).toBe(true)
    expect(projectChannels.has('plugins:distribution-v2')).toBe(false)
    expect(host.available(caller)).toBe(true)
    expect(await host.handle('plugins:static-packages', request, caller)).toMatchObject(denied)
    expect(await host.handle(distributionChannel, request, { ...caller, subject: 'alice' })).toMatchObject(denied)
    expect(await host.handle(distributionChannel, request, { ...caller, nativePrincipal: { ...principal, session: 'x' } }))
      .toMatchObject(denied)
    expect(await call({ ...request, principal })).toMatchObject(denied)
    expect(await call({ ...request, grantId: 'other' })).toMatchObject(denied)
    principal.subjectId = 'tauri:main'
    expect(host.available(caller)).toBe(false)
    services.resolvePrincipal = () => undefined
    expect(await call(request)).toMatchObject(denied)
    expect(snapshot).not.toHaveBeenCalled()
  })

  it.each(['missing', 'expired', 'changed epoch'])('rejects rollback with %s authentication', async failure => {
    const { services, write, rollback, principal } = fixture('rollback')
    const auth = vi.spyOn(services, 'reauthenticate').mockImplementation(async (p, projectInstance, action, planDigest, nonce) => {
      if (failure === 'missing') return
      if (failure === 'changed epoch') principal.authEpoch++
      return { principal: p, projectInstance, root: '/one', action, planDigest, nonce,
        reauthenticatedAt: Date.now(), expiresAt: Date.now() + (failure === 'expired' ? -1 : 1000) }
    })
    expect(await rollback()).toMatchObject(denied)
    expect(auth).toHaveBeenCalledOnce()
    expect(write).not.toHaveBeenCalled()
  })

  it('burns a native challenge once, including a mismatched attempt', async () => {
    const { call, prepare, proof } = fixture('repair')
    const repair = { action: 'repair', sourceId: proof.sourceId, unbind: [proof.sha256] }
    const first = await prepare(repair)
    expect(await call({ ...repair, grantId: 'other' }, false, first)).toMatchObject(denied)
    expect(await call(repair, false, first)).toMatchObject(denied)
    const second = await prepare(repair)
    expect(await call(repair, false, second)).toMatchObject({ ok: true, value: { proofs: [], locks: [] } })
    expect(await call(repair, false, second)).toMatchObject(denied)
  })

  it('drops late results even if a revocation races the last snapshot', async () => {
    const { services, revoke, invalidate, call } = fixture()
    const snapshot = services.store.snapshot
    let reads = 0
    services.store.snapshot = async (...args) => {
      const result = await snapshot(...args)
      if (++reads === 2) revoke()
      return result
    }
    expect(await call({ action: 'list' })).toMatchObject(denied)
    expect(invalidate).toHaveBeenCalledOnce()
  })

  it('keeps handles session-bound and rejects high-risk contributions and dispatch channels', async () => {
    const { call, principal, proof, write } = fixture()
    const result = await call({ action: 'list' })
    if (!result.ok) throw Error('list denied')
    const [item] = (result.value as { items: { kind: string; handle: string }[] }).items
    const action = item.kind === 'panel' ? 'openPanel' : item.kind === 'command' ? 'runCommand' : 'readSkill'
    expect((await call({ action, handle: item.handle })).ok).toBe(true)
    principal.session = 'other'
    expect(await call({ action, handle: item.handle })).toMatchObject(denied)
    Object.assign(proof.manifest.contributions[0], { permissions: ['shell'] })
    expect(await call({ action: 'list' })).toMatchObject(denied)
    for (const action of ['execute', 'workflow', 'connector', 'query']) expect(await call({ action })).toMatchObject(denied)
    expect(write).not.toHaveBeenCalled()
  })

  it('only queries unknown operations and suppresses foreign receipts and newly denied content', async () => {
    const { services, call, write } = fixture()
    for (const action of ['status', 'reconcile']) {
      expect(await call({ action, opId: 'op' })).toMatchObject({ ok: true, value: { state: 'unknown' } })
    }
    const status = services.store.status
    services.store.status = async (...args) => {
      const result = await status(...args)
      if (result.ok) result.value.intent.subjectId = 'other'
      return result
    }
    expect(await call({ action: 'status', opId: 'op' })).toMatchObject(denied)
    services.policy.checkRevocation = async () => ok({ state: 'deny' as const, rules: [], nextBoundary: Infinity })
    expect(await call({ action: 'list' })).toMatchObject(denied)
    expect(write).not.toHaveBeenCalled()
  })
})
