import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { expect, it } from 'vitest'
import {
  type Ctx, type Policy, type Result, parseDistributionRequest,
} from '../../../research/tauri-spike/contracts/plugins/distribution'
import {
  type DistributionPolicyOptions, type PolicyWatermark, type ProtectedDistribution,
  assertSignedRollout, createDistributionPolicy, verifyEd25519,
} from '../../../research/tauri-spike/platform/plugins/distribution-policy'
import v from './vectors/v1.json'

const start = v.initial.lastSync
const zero = '0'.repeat(64)
const hash = (raw: Uint8Array | string) => createHash('sha256').update(raw).digest('hex')
const bytes = (file: { raw: string; sig: string }) => ({ raw: Buffer.from(file.raw), sig: Buffer.from(file.sig) })
const files = { manifest: Buffer.from(v.manifest), release: Buffer.from(v.release.raw), signature: Buffer.from(v.release.sig) }
const ctx: Ctx = {
  principal: { identityDomain: 'lab', subjectId: 'alice', session: 's', window: 'w', strength: 'strong',
    expiresAt: start + 300000000, authEpoch: 1 },
  projectInstance: 'p1', root: '/p', action: 'preview', grantId: 'g', requestId: 'req', deadline: start + 300000000,
}
function value<T>(r: Result<T>) {
  if (!r.ok) throw Error(r.code)
  return r.value
}
function blocked(r: Result<unknown>, code: string) {
  expect(r).toEqual({ ok: false, code, requestId: 'req' })
}

function fixture(count = 1) {
  const input: ProtectedDistribution = {
    device: 'pc', domain: 'lab', sourceId: 'lab', channel: 'trial', host: structuredClone(v.host),
    epoch: 4, sdkKeyIds: [], root: v.root, delegations: [], history: [], head: bytes(v.policies[0]),
    local: [], catalogGeneration: 4, auditTail: zero, pending: false, reapproved: () => false,
  }
  function load(n: number) {
    input.delegations = v.delegations.slice(0, n).map(bytes)
    input.history = v.policies.slice(0, n).map(f => ({ ...bytes(f), receivedAt: Math.max(start, JSON.parse(f.raw).publishedAt) }))
    input.head = bytes(v.policies[n - 1])
  }
  load(count)
  const state = {
    now: count === 3 ? start + 2000 : start, audits: [] as string[], closed: false,
    saved: {
      domain: 'lab', device: 'pc', rootId: v.root.keyId, rootRevision: 0, rootDigest: zero,
      sequence: 0, policyDigest: zero, denyGeneration: 0, denyDigest: zero, lowerBound: start,
      lastSync: start, catalogGeneration: 4, auditTail: zero,
    } as PolicyWatermark | undefined,
  }
  const options: DistributionPolicyOptions = {
    read: () => input, now: () => state.now, verify: verifyEd25519,
    audit: event => { state.audits.push(event.code) },
    store: {
      read: () => state.saved,
      publish(previous, next) {
        expect(previous).toEqual(state.saved)
        state.saved = structuredClone(next)
      },
      close() { state.closed = true },
    },
  }
  const api = createDistributionPolicy(options)
  const refresh = () => api.refreshPolicy(ctx, 'lab')
  const stamp = async () => value(await refresh())
  const verify = async () => api.verifyRelease(ctx, files, await stamp())
  return { state, input, options, api, refresh, stamp, verify, load }
}

it('checks the raw signature, exact approval and contribution negotiation', async () => {
  const f = fixture()
  const stamp = await f.stamp()
  f.state.audits.length = 0
  const proof = value(await f.api.verifyRelease(ctx, files, stamp))
  expect(proof.compatibility.contributions.panel).toEqual({
    methods: { openPanel: 2 }, events: { changed: 1 }, blocked: [], degraded: [],
  })
  expect(proof.originalRef).toBe(hash(files.release))
  expect(f.state.audits).toEqual(['allow'])
  expect(value(await f.api.checkRevocation(ctx, proof, stamp)).state).toBe('allow')
  f.input.host.events.changed = [3]
  blocked(await f.verify(), 'incompatible')
})

it.each(['manifest', 'release', 'signature'] as const)('rejects a byte change in %s', async key => {
  const f = fixture()
  const changed = Buffer.from(files[key])
  const at = changed.indexOf({ manifest: 'Example', release: 'blue', signature: 'NTLy' }[key])
  expect(at).toBeGreaterThan(0)
  changed[at] ^= 1
  blocked(await f.api.verifyRelease(ctx, { ...files, [key]: changed }, await f.stamp()), 'integrity')
})

it('rejects wrong source, target, channel, principal and cross-domain selection', async () => {
  const f = fixture()
  const stamp = await f.stamp()
  const proof = value(await f.api.verifyRelease(ctx, files, stamp))
  blocked(await f.api.checkRevocation(ctx, { ...proof, domain: 'other' }, stamp), 'denied')
  blocked(await f.api.verifyRelease({ ...ctx, projectInstance: 'other' }, files, stamp), 'denied')
  f.input.sourceId = 'other'
  blocked(await f.verify(), 'denied')
  f.input.sourceId = 'lab'
  const release = JSON.parse(v.release.raw)
  release.target = { os: 'windows', arch: 'x64', abi: 'msvc' }
  blocked(await f.api.verifyRelease(ctx, { ...files, release: Buffer.from(JSON.stringify(release)) }, stamp), 'denied')
  f.input.channel = 'stable'
  blocked(await f.refresh(), 'integrity')
  expect(parseDistributionRequest({ v: 1, projectId: 'p', projectPath: '/p', grantId: 'g',
    action: 'preview', sourceId: 'lab', releaseDigest: proof.releaseDigest,
    select: v.cases.find(c => c.name === 'cross domain select')?.input.select })).toMatchObject({ ok: false, code: 'denied' })
})

it('accepts N-1 then N, invalidates the lease and rejects a compromised back-signature', async () => {
  const f = fixture()
  const old = await f.stamp()
  f.load(2)
  expect((await f.stamp()).sequence).toBe(2)
  expect(() => f.api.assertCurrent(ctx, old)).toThrow('stale')
  const bad = v.cases.find(c => c.name === 'compromised backdating')?.input.backdated
  if (!bad) throw Error('vector missing')
  f.input.head = bytes(bad)
  f.input.history[1] = { ...bytes(bad), receivedAt: start }
  blocked(await f.refresh(), 'integrity')
})

it.each(['clock rollback', 'before offline limit', 'offline limit'])('enforces %s across restarts', async name => {
  const f = fixture()
  await f.stamp()
  const c = v.cases.find(row => row.name === name)
  if (!c) throw Error(name)
  f.state.now = c.now
  const result = await createDistributionPolicy(f.options).refreshPolicy(ctx, 'lab')
  if (c.expected.code) blocked(result, c.expected.code)
  else expect(value(result).expiresAt).toBe(start + 86400000)
})

it('sweeps at effectiveAt and keeps lifted bindings pending reapproval', async () => {
  const f = fixture(2)
  const s = await f.stamp()
  const proof = value(await f.api.verifyRelease(ctx, files, s))
  expect(s.expiresAt).toBe(start + 1000)
  f.state.now = s.expiresAt - 1
  f.api.assertCurrent(ctx, s)
  f.state.now++
  expect(() => f.api.assertCurrent(ctx, s)).toThrow('stale')
  expect(value(await f.api.checkRevocation(ctx, proof, await f.stamp()))).toMatchObject({ state: 'deny', rules: [{ ruleId: 'r1' }] })
  blocked(await f.verify(), 'denied')
  f.state.now += 1000
  f.load(3)
  blocked(await f.verify(), 'denied')
  f.input.reapproved = () => true
  expect((await f.verify()).ok).toBe(true)
})

const rule = { ruleId: 'local', scope: { publisher: 'acme' }, effectiveAt: start, reasonCode: 'review' }
it('requires a higher local generation, exact rule and approval, and keeps upstream deny dominant', async () => {
  const f = fixture()
  f.input.local.push({ generation: 1, receivedAt: start, rules: [rule] })
  blocked(await f.verify(), 'denied')
  f.input.local.push({ generation: 2, receivedAt: start, rules: [{ ...rule, liftApproval: 'admin' }] })
  blocked(await f.verify(), 'denied')
  f.input.reapproved = () => true
  expect((await f.verify()).ok).toBe(true)
  f.load(2)
  f.state.now += 1000
  blocked(await f.verify(), 'denied')
  f.input.local.pop()
  blocked(await f.refresh(), 'stale')
})

it.each(['generation', 'ruleId', 'reason', 'scope'])('rejects invalid local lift %s', async field => {
  const f = fixture()
  const lift = { ...structuredClone(rule), liftApproval: 'admin' }
  if (field === 'ruleId') lift.ruleId = 'another'
  if (field === 'reason') lift.reasonCode = 'another'
  if (field === 'scope') lift.scope.publisher = 'other'
  f.input.local = [{ generation: 1, receivedAt: start, rules: [rule] },
    { generation: field === 'generation' ? 1 : 2, receivedAt: start, rules: [lift] }]
  blocked(await f.refresh(), 'integrity')
})

it.each(['audit', 'read', 'publish'] as const)('closes on %s failure', async fault => {
  const f = fixture()
  const fail = () => { throw Error('offline') }
  if (fault === 'publish') f.options.store.publish = fail
  else f.options[fault] = fail
  blocked(await f.refresh(), 'unavailable')
  expect(f.state.closed).toBe(true)
})

it('rejects interrupted publication, stale head, restored catalog and mismatched audit tail', async () => {
  const f = fixture(2)
  await f.stamp()
  f.load(1)
  blocked(await f.refresh(), 'stale')
  f.load(2)
  f.input.head = bytes(v.policies[0])
  blocked(await f.refresh(), 'integrity')
  f.load(2)
  f.input.catalogGeneration--
  blocked(await f.refresh(), 'stale')
  f.input.catalogGeneration++
  f.input.auditTail = 'a'.repeat(64)
  blocked(await f.refresh(), 'integrity')
  f.input.pending = true
  blocked(await f.refresh(), 'unavailable')
})

it('requires authenticated recovery after state loss and verifies publication by readback', async () => {
  const f = fixture(2)
  await f.stamp()
  const baseline = f.state.saved
  if (!baseline) throw Error('checkpoint missing')
  f.state.saved = undefined
  blocked(await f.refresh(), 'unavailable')
  f.input.sync = { baseline, at: start }
  expect((await f.stamp()).sequence).toBe(2)
  f.options.store.publish = () => {}
  f.state.now++
  blocked(await f.refresh(), 'integrity')
})

it('rejects deadline equality and lease changes during audit', async () => {
  const f = fixture()
  blocked(await f.api.refreshPolicy({ ...ctx, deadline: start }, 'lab'), 'timeout')
  f.options.audit = () => { f.input.epoch++ }
  blocked(await f.refresh(), 'stale')
})

function signer() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const der = publicKey.export({ type: 'spki', format: 'der' })
  const key = { keyId: hash(der), publicKey: der.toString('base64') }
  return {
    key,
    sign(kind: string, data: unknown) {
      const raw = Buffer.from(JSON.stringify(data))
      const signature = sign(null, Buffer.concat([Buffer.from(`aio.plugin.${kind}.v1\0`), raw]), privateKey)
      return { raw, sig: Buffer.from(JSON.stringify({ alg: 'Ed25519', keyId: key.keyId, signature: signature.toString('base64') })) }
    },
  }
}

function custom(mode: string, revisions?: [number, number]) {
  const f = fixture(2)
  const root = signer()
  const old = signer()
  const next = signer()
  f.input.root = root.key
  if (!f.state.saved) throw Error('baseline')
  f.state.saved.rootId = root.key.keyId
  const recovery = mode.startsWith('recover')
  const first = root.sign('delegation', { ...JSON.parse(v.delegations[0].raw), ...old.key,
    maxSequence: recovery ? 10 : mode === 'overlap' ? 2 : 1 })
  const p: Policy = JSON.parse(v.policies[0].raw)
  if (revisions) {
    const { sourceId, publisher, id, target, version, sha256 } = p.approvals[0]
    p.rollouts = [{ rolloutId: 'pilot', revision: revisions[0], sourceId, publisher, id, target,
      from: { version, sha256 }, to: { version: '2.1.0', sha256: 'c'.repeat(64) }, rollback: { version, sha256 },
      allowed: [{ projectInstance: 'p1', subjectId: 'alice' }], channel: 'trial', startsAt: start,
      expiresAt: start + 60000, approval: 'first', expectedEpoch: 4 }]
  }
  if (mode === 'expiry') p.approvals[0].expiresAt = start + 50
  const page = old.sign('policy', { ...p, keyId: old.key.keyId, delegationDigest: hash(first.raw),
    revocations: mode === 'expiry' ? [] : [rule] })
  const badLift = old.sign('policy', { ...p, sequence: 2, previousDigest: hash(page.raw),
    keyId: old.key.keyId, delegationDigest: hash(first.raw), revocations: [{ ...rule, liftApproval: 'forged' }] })
  const d = { ...JSON.parse(v.delegations[1].raw), ...next.key, previousDigest: hash(first.raw),
    checkpoint: hash(page.raw), minSequence: mode === 'gap' ? 3 : 2, purpose: mode === 'sdk' ? 'sdk' : 'policy' }
  if (recovery) {
    d.checkpoint = zero
    d.revocations = [old.key.keyId]
    d.recovery = { compromisedKeyId: old.key.keyId, invalidFrom: 1, highestSequence: 1,
      highestDigest: mode === 'recover-bad' ? zero : hash(page.raw) }
  }
  if (mode === 'recover-lift') {
    d.minSequence = 3
    d.checkpoint = hash(page.raw)
    d.recovery = { compromisedKeyId: old.key.keyId, invalidFrom: 2, highestSequence: 2, highestDigest: hash(badLift.raw) }
    f.input.reapproved = () => true
  }
  const second = root.sign('delegation', d)
  if (revisions) {
    p.rollouts[0].revision = revisions[1]
    if (mode === 'changed') p.rollouts[0].approval = 'second'
  }
  const head = next.sign('policy', { ...p, sequence: d.minSequence, rootRevision: 2, keyId: next.key.keyId,
    previousDigest: recovery ? hash(second.raw) : hash(page.raw), delegationDigest: hash(second.raw),
    revocations: mode === 'bad-lift' ? [{ ...rule, ruleId: 'unknown', liftApproval: 'yes' }] : [] })
  f.input.delegations = mode === 'reverse' ? [second, first] : [first, second]
  const pages = mode === 'recover-lift' ? [page, badLift, head] : [page, head]
  f.input.history = pages.map(file => ({ ...file, receivedAt: start }))
  f.input.head = head
  if (recovery) f.input.sync = { at: start, baseline: { ...f.state.saved, sequence: pages.length,
    policyDigest: hash(head.raw), rootRevision: 2, rootDigest: hash(second.raw) } }
  return f
}

it('checks signed rollout revisions across delegations and binds the lease to the latest page', async () => {
  const f = custom('changed', [1, 2])
  const stamp = await f.stamp()
  const latest: Policy = JSON.parse(Buffer.from(f.input.head.raw).toString())
  const r = latest.rollouts[0]
  assertSignedRollout(stamp, r)
  expect(() => assertSignedRollout({ ...stamp }, r)).toThrow('denied')
  expect(() => assertSignedRollout(stamp, { ...r, revision: 1 })).toThrow('stale')
  expect(() => assertSignedRollout(stamp, { ...r, approval: 'other' })).toThrow('integrity')
  expect((await custom('unchanged', [2, 2]).stamp()).sequence).toBe(2)
  blocked(await custom('changed', [2, 1]).refresh(), 'stale')
  blocked(await custom('changed', [2, 2]).refresh(), 'integrity')
})

it('replays a fresh local denial after an approved lift', async () => {
  const f = fixture()
  f.input.local = [rule, { ...rule, liftApproval: 'admin' }, rule].map((entry, index) =>
    ({ generation: index + 1, receivedAt: start, rules: [entry] }))
  f.input.reapproved = () => true
  expect((await f.stamp()).denyGeneration).toBe(3)
  blocked(await f.verify(), 'denied')
})

it.each(['gap', 'overlap', 'reverse', 'sdk', 'bad-lift', 'recover-bad'])('rejects signed %s', async mode => {
  blocked(await custom(mode).refresh(), 'integrity')
})
it.each(['omit', 'recover', 'recover-lift'])('retains prior denials across %s', async mode => {
  const f = custom(mode)
  expect((await f.stamp()).sequence).toBe(f.input.history.length)
  blocked(await f.verify(), 'denied')
})
it('rejects SDK key reuse and requires authoritative recovery', async () => {
  const f = fixture()
  f.input.sdkKeyIds.push(JSON.parse(v.delegations[0].raw).keyId)
  blocked(await f.refresh(), 'integrity')
  const g = custom('recover')
  g.input.sync = undefined
  blocked(await g.refresh(), 'unavailable')
})

it('expires the transaction at the earliest verified approval boundary', async () => {
  const f = custom('expiry')
  const s = await f.stamp()
  value(await f.api.verifyRelease(ctx, files, s))
  expect(s.expiresAt).toBe(start + 50)
  f.state.now += 50
  expect(() => f.api.assertCurrent(ctx, s)).toThrow('stale')
  blocked(await f.verify(), 'stale')
})

it('closes on rollback between transaction checks and never revives the old lease', async () => {
  const f = fixture()
  const s = await f.stamp()
  f.state.now += 10
  f.api.assertCurrent(ctx, s)
  f.state.now--
  expect(() => f.api.assertCurrent(ctx, s)).toThrow('stale')
  expect(f.state.closed).toBe(true)
  f.state.now++
  blocked(await f.refresh(), 'unavailable')
  if (!f.state.saved) throw Error('missing checkpoint')
  f.input.sync = { at: f.state.now, baseline: { ...f.state.saved, lastSync: f.state.now, lowerBound: f.state.now } }
  await f.stamp()
  expect(() => f.api.assertCurrent(ctx, s)).toThrow('stale')
})
