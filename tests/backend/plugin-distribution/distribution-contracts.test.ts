import { createHash, createPublicKey, verify } from 'node:crypto'
import { expect, it } from 'vitest'
import {
  type DistributionError, type Policy, type Result, negotiate, parseDistributionRequest,
  parsePolicy, parseRelease, parseReleaseSignature,
} from '../../../research/tauri-spike/contracts/plugins/distribution'
import { parsePackage } from '../../../research/tauri-spike/contracts/plugins/packages'
import vectors from './vectors/v1.json'

const bytes = (raw: string) => Buffer.from(raw, 'utf8')
const encode = (value: unknown) => bytes(JSON.stringify(value))
const hash = (raw: string | Buffer) => createHash('sha256').update(raw).digest('hex')
const scope = { v: 1, projectId: 'p', projectPath: '/p', grantId: 'ticket' }
const { initial, host, release, policies, delegations, manifest } = vectors

function value<T>(reply: Result<T>) {
  if (!reply.ok) throw Error(reply.code)
  return reply.value
}

function denied(reply: Result<unknown>, code: DistributionError = 'invalid') {
  expect(reply).toEqual({ ok: false, code, requestId: expect.any(String) })
}

type Signed = { raw: string; sig: string }
type Key = { keyId: string; publicKey: string }

function verified(domain: string, file: Signed, key: Key) {
  const der = Buffer.from(key.publicKey, 'base64')
  const signature = value(parseReleaseSignature(bytes(file.sig)))
  return signature.keyId === key.keyId && key.keyId === hash(der) && verify(null,
    bytes(`aio.plugin.${domain}.v1\0${file.raw}`),
    createPublicKey({ key: der, format: 'der', type: 'spki' }), Buffer.from(signature.signature, 'base64'))
}

function chain(sequence: number) {
  const history: Policy[] = []
  for (const file of policies.slice(0, sequence)) {
    const policy = value(parsePolicy(bytes(file.raw)))
    const cert = delegations[policy.rootRevision - 1]
    expect(verified('delegation', cert, vectors.root)).toBe(true)
    const key: Key & { minSequence: number; maxSequence: number; checkpoint: string } = JSON.parse(cert.raw)
    expect(policy.delegationDigest).toBe(hash(cert.raw))
    expect(policy.keyId).toBe(key.keyId)
    expect(policy.sequence).toBe(history.length + 1)
    expect(policy.sequence).toBeGreaterThanOrEqual(key.minSequence)
    expect(policy.sequence).toBeLessThanOrEqual(key.maxSequence)
    if (policy.sequence === key.minSequence) expect(policy.previousDigest).toBe(key.checkpoint)
    if (history.length) expect(policy.previousDigest).toBe(hash(policies[history.length - 1].raw))
    expect(verified('policy', file, key)).toBe(true)
    history.push(policy)
  }
  return history
}

// Reference facts for C/D/E fixtures only. No catalog, trusted clock or host is opened.
it.each(vectors.cases)('$name', ({ sequence, now, input, expected }) => {
  const history = chain(sequence)
  const policy = history[sequence - 1]
  const raw = input.raw ?? release.raw
  const descriptor = value(parseRelease(bytes(raw)))
  const approval = policy.approvals[0]
  expect(descriptor.keyId).toBe(approval.keyId)
  expect(descriptor.sha256).toBe(hash(manifest))
  expect(descriptor.byteLength).toBe(bytes(manifest).length)
  const dependencies = input.optional ? { panel: { missingRequired: [], missingOptional: ['theme'] } } : undefined
  const compat = value(negotiate(descriptor, {
    ...host, events: input.noEvent ? { changed: [3] } : host.events,
    ...(input.optional && { dependencies }),
  }))
  expect(compat.compatible).toBe(expected.compatible)
  expect(compat.contributions.panel).toEqual({
    methods: { openPanel: 2 }, events: input.noEvent ? {} : { changed: 1 },
    blocked: input.noEvent ? ['events.changed'] : [], degraded: expected.degraded,
  })
  const signed = verified('release', { raw, sig: release.sig }, policy.publishers[0])
  expect(signed).toBe(hash(raw) === approval.releaseDigest)
  let epoch = initial.epoch
  const audits: string[] = []
  function outcome(state: string, code: DistributionError | null = null) {
    if (input.audit !== false) audits.push(state)
    return { state, code, epoch, writes: epoch - initial.epoch, audits: audits.length, locks: initial.locks }
  }
  function evaluate() {
    if (!signed) {
      expect([...bytes(raw)].filter((b, i) => b !== bytes(release.raw)[i])).toHaveLength(1)
      return outcome('blocked', 'integrity')
    }
    if (!compat.compatible) return outcome('blocked', 'incompatible')
    if (input.cutover) expect(policy.rootRevision).toBe(sequence < input.cutover ? 1 : 2)
    if (input.backdated) {
      const forged = value(parsePolicy(bytes(input.backdated.raw)))
      expect(verified('policy', input.backdated, JSON.parse(delegations[0].raw))).toBe(true)
      expect(forged.publishedAt).toBeLessThan(policy.publishedAt)
      if (forged.keyId !== policy.keyId && forged.sequence >= Number(input.invalidFrom)) return outcome('blocked', 'integrity')
    }
    if (now < initial.lowerBound || now >= initial.lastSync + 86400000) return outcome('blocked', 'stale')
    for (const rule of policy.revocations) {
      if (!('publisher' in rule.scope) || rule.scope.publisher !== descriptor.publisher || now < rule.effectiveAt) continue
      epoch++
      if (rule.liftApproval) {
        expect(history[sequence - 2].revocations).toContainEqual({
          ruleId: rule.ruleId, scope: rule.scope, reasonCode: rule.reasonCode, effectiveAt: rule.effectiveAt,
        })
        expect(input.previous).toBe('isolated')
        return outcome('pending_reapproval', 'denied')
      }
      return outcome('isolated', 'denied')
    }
    if (input.select) {
      const request = parseDistributionRequest({ ...scope, action: 'preview', sourceId: descriptor.sourceId,
        releaseDigest: approval.releaseDigest, select: input.select })
      if (!request.ok) return outcome('blocked', request.code)
    }
    if (input.query) {
      const request = value(parseDistributionRequest({ ...scope, action: 'status', opId: input.opId }))
      expect(request).toMatchObject({ opId: initial.opId })
      return input.query === initial.subjectId ? outcome('committed') : outcome('blocked', 'denied')
    }
    if (input.order && input.epochs) {
      for (const [i, opId] of input.order.entries()) {
        value(parseDistributionRequest({ ...scope, action: 'apply', planId: 'p', opId, expectedEpoch: input.epochs[i] }))
        if (input.epochs[i] !== epoch) return outcome('committed', 'stale')
        audits.push('intent', 'commit')
        epoch++
      }
    }
    if (input.audit === false) return outcome('blocked', 'unavailable')
    if (input.marker !== undefined) {
      audits.push('intent')
      if (input.marker !== input.receipt) return outcome('unknown')
      if (!input.marker) return outcome('aborted')
      audits.push('commit')
      epoch++
      return outcome('committed')
    }
    return outcome('allow')
  }
  expect(evaluate()).toEqual({ state: expected.state, code: expected.code, epoch: expected.epoch,
    writes: expected.writes, audits: expected.audits, locks: expected.locks })
})

const descriptor = value(parseRelease(bytes(release.raw)))
const policy = value(parsePolicy(bytes(policies[0].raw)))

it('keeps the v1 manifest and strict field set unchanged', () => {
  const parsed = parsePackage(manifest)
  expect(parsed).toEqual(JSON.parse(manifest))
  expect(parsed.contributions.map(part => part.id)).toEqual(Object.keys(descriptor.interfaces))
  expect(hash(manifest)).toBe(descriptor.sha256)
  expect(() => parsePackage(JSON.stringify({ ...parsed, interfaces: descriptor.interfaces }))).toThrow()
  expect(() => parsePackage(JSON.stringify({ ...parsed, hostApi: 2 }))).toThrow()
  expect(() => parsePackage(release.raw)).toThrow()
  expect(descriptor.extensions).toEqual({ color: 'blue' })
})

it('bounds bytes, characters and nesting and rejects invalid Unicode and escaped duplicate keys', () => {
  for (const parse of [parseRelease, parsePolicy, parseReleaseSignature]) {
    denied(parse(new Uint8Array(4 * 262144 + 1)), 'too_large')
    denied(parse(bytes(' '.repeat(262145))), 'too_large')
    denied(parse(Uint8Array.of(0xc0, 0xaf)))
    denied(parse(bytes('['.repeat(9) + ']'.repeat(9))), 'too_large')
  }
  expect(parseRelease(bytes(release.raw.padEnd(262144))).ok).toBe(true)
  for (const extra of ['"__proto__":1', '"constructor":1', '"prototype":1', '"c\\u006flor":1', '"x":"\\ud800"']) {
    denied(parseRelease(bytes(release.raw.replace('"color"', `${extra},"color"`))))
  }
  denied(parseRelease(bytes(`\uFEFF${release.raw}`)))
  denied(parsePolicy(bytes(policies[0].raw.replace('"format"', '"format":1,"format"'))))
})

it('rejects malformed artifacts, algorithms, signatures and policy fields', () => {
  for (const patch of [
    { sdkVersion: '01.0.0' }, { critical: ['color'] }, { alg: 'none' }, { version: '1' },
    { manifestVersion: 2 }, { keyId: 'A'.repeat(64) }, { sha256: '0' }, { issuedAt: descriptor.expiresAt },
    { expiresAt: 2 ** 53 }, { byteLength: 0 }, { target: { os: 'any', arch: 'any', abi: 'native' } },
    { hostApiRange: { min: 2, max: 1 } }, { interfaces: {} },
  ]) denied(parseRelease(encode({ ...descriptor, ...patch })))
  for (const versions of [[], [1, 1], [0], [1.1], ['1'], [2 ** 53]]) {
    denied(parseRelease(encode({ ...descriptor, interfaces: { panel: { methods: { open: versions }, events: {} } } })))
  }
  const sig = value(parseReleaseSignature(bytes(release.sig)))
  for (const patch of [{ alg: 'Ed448' }, { extra: true }, { signature: sig.signature.slice(0, -2) },
    { signature: `${'A'.repeat(85)}B==` }, { signature: 'A'.repeat(84) }]) {
    denied(parseReleaseSignature(encode({ ...sig, ...patch })))
  }
  for (const patch of [{ sequence: 0 }, { publishedAt: 1.2 }, { previousDigest: null }, { extra: 0 },
    { approvals: [{ ...policy.approvals[0], path: '/' }] }, { revocations: [{}] }, { rollouts: [{}] }]) {
    denied(parsePolicy(encode({ ...policy, ...patch })))
  }
  denied(parsePolicy(encode({ ...policy, publishers: [{ ...policy.publishers[0], keyId: '0'.repeat(64) }] })), 'integrity')
})

it('validates rollout pairs, revisions and times', () => {
  const from = { version: descriptor.version, sha256: descriptor.sha256 }
  const rollout = {
    rolloutId: 'pilot', revision: 1, sourceId: 'lab', publisher: 'acme', id: 'reader', target: descriptor.target,
    from, to: { version: '2.0.0', sha256: '1'.repeat(64) }, rollback: from, channel: 'trial',
    allowed: [{ projectInstance: 'p1', subjectId: 'alice' }], startsAt: policy.publishedAt,
    expiresAt: policy.expiresAt, expectedEpoch: 4, approval: 'pilot1',
  }
  expect(value(parsePolicy(encode({ ...policy, rollouts: [rollout] }))).rollouts).toEqual([rollout])
  for (const patch of [{ allowed: [] }, { revision: 0 }, { startsAt: rollout.expiresAt }, { channel: 'beta' }]) {
    denied(parsePolicy(encode({ ...policy, rollouts: [{ ...rollout, ...patch }] })))
  }
})

it('blocks the whole v1 binding on an incompatible API, method, target or required edge', () => {
  const api = value(negotiate(descriptor, { ...host, hostApiRange: { min: 2, max: 3 } }))
  expect(api).toMatchObject({ compatible: false, hostApi: null, blocked: ['hostApi'] })
  const result = value(negotiate(descriptor, { ...host, methods: {},
    dependencies: { panel: { missingRequired: ['reader'], missingOptional: [] } } }))
  expect(result.compatible).toBe(false)
  expect(result.contributions.panel.blocked).toEqual(['methods.openPanel', 'requires.reader'])
  expect(value(negotiate({ ...descriptor, target: { os: 'linux', arch: 'x64', abi: 'gnu' } }, host)).blocked).toEqual(['target'])
  denied(negotiate(descriptor, { ...host, events: { changed: [0] } }))
})

it('detaches requests, rejects accessors and keeps host authority out of every action', () => {
  const unbind = [descriptor.sha256]
  const request = value(parseDistributionRequest({ ...scope, action: 'repair', sourceId: 'lab', unbind }))
  unbind.length = 0
  expect(request).toMatchObject({ unbind: [descriptor.sha256] })
  let read = false
  denied(parseDistributionRequest({ ...scope, get action() {
    read = true
    return 'list'
  } }))
  expect(read).toBe(false)
  for (const fields of [
    { action: 'list' }, { action: 'confirm', planId: 'test' }, { action: 'reconcile', opId: 'op' },
    ...['apply', 'promote', 'rollback'].map(action => ({ action, planId: 'test', opId: 'op', expectedEpoch: 0 })),
    ...['openPanel', 'readSkill', 'runCommand'].map(action => ({ action, handle: 'item' })),
  ]) {
    const input = { ...scope, ...fields }
    expect(value(parseDistributionRequest(input))).toEqual(input)
    for (const key of ['principal', 'authProof', 'stamp', 'confirmation', 'rawJson', 'requestId']) {
      denied(parseDistributionRequest({ ...input, [key]: 'forged' }))
    }
  }
  denied(parseDistributionRequest({ ...scope, action: 'preview', sourceId: 'lab', rawJson: manifest }))
})
