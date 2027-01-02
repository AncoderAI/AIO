import { createHash, createPublicKey, verify } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  type Ctx, type Decision, type DistributionError, type DistributionPolicy, type HostCapabilities,
  type Policy, type PolicyRevocation, type Proof, type Release, type ReleaseFile, type Result, type Stamp,
  negotiate, parsePolicy, parseRelease, parseReleaseSignature,
} from '../../contracts/plugins/distribution'
import { parsePackage } from '../../contracts/plugins/packages'
import { decodeStaticJson } from './static-package-host'

type Key = { keyId: string; publicKey: string }
type Signed = { raw: Uint8Array; sig: Uint8Array }
type Channel = 'trial' | 'stable'
// Origin is attached only after validation, never accepted in a signed policy page.
type Rule = PolicyRevocation & { local?: boolean }
const signedRollouts = new WeakMap<Stamp, Policy['rollouts']>()

export function assertSignedRollout(stamp: Stamp, rollout: Policy['rollouts'][number]) {
  const page = signedRollouts.get(stamp)
  ensure(page, 'denied')
  const signed = page.find(r => r.rolloutId === rollout.rolloutId)
  ensure(signed, 'denied')
  ensure(signed.revision === rollout.revision, 'stale')
  ensure(isDeepStrictEqual(signed, rollout))
}
type Recovery = {
  compromisedKeyId: string
  invalidFrom: number
  highestSequence: number
  highestDigest: string
}
type Delegation = Key & {
  domain: string
  rootRevision: number
  previousDigest: string
  purpose: 'policy'
  validFrom: number
  expiresAt: number
  channel: Channel
  minSequence: number
  maxSequence: number
  revocations: string[]
  checkpoint: string
  recovery?: Recovery
}

export interface PolicyWatermark {
  device: string
  domain: string
  rootId: string
  rootRevision: number
  rootDigest: string
  sequence: number
  policyDigest: string
  denyGeneration: number
  denyDigest: string
  lowerBound: number
  lastSync: number
  catalogGeneration: number
  auditTail: string
}

export interface ProtectedDistribution {
  device: string
  domain: string
  root: Key
  channel: Channel
  sourceId: string
  host: HostCapabilities
  epoch: number
  // Authenticated SDK key inventory, including retired keys.
  sdkKeyIds: string[]
  delegations: Signed[]
  history: (Signed & { receivedAt: number })[]
  head: Signed
  // Complete protected administrator log, one independently audited change per generation.
  local: { generation: number; receivedAt: number; rules: Rule[] }[]
  catalogGeneration: number
  auditTail: string
  pending: boolean
  // Only after device challenge, authoritative head, deny, receipt and audit reconciliation.
  sync?: { at: number; baseline: PolicyWatermark }
  // D must attest a fresh exact approval after isolation, never infer it from an omitted rule.
  reapproved: (proof: Artifact, rule: Rule, local: boolean) => boolean
}

type Artifact = Pick<Proof, 'publisher' | 'sourceId' | 'id' | 'version' | 'sha256' | 'target' | 'keyId' | 'releaseDigest'>
type Transition = { local: boolean; rule: Rule; generation: number; at: number }
export interface DistributionPolicyOptions {
  // Synchronous protected lease. Throw on ACL, clock continuity, session or provenance failure.
  read(ctx: Ctx, domain: string): ProtectedDistribution
  now(): number
  verify: (der: Buffer, message: Buffer, signature: Buffer) => boolean
  store: {
    read(domain: string): PolicyWatermark | undefined
    // CAS under the protected lease. Persist schedule, isolation, audit and checkpoint
    // before switching the visible head. Arm a wake-up at boundary and process
    // due transitions before opening. Replays must be idempotent.
    publish(previous: PolicyWatermark | undefined, next: PolicyWatermark, transitions: Transition[], boundary: number): void
    close(domain: string): void
  }
  audit(event: { requestId: string; domain: string; action: Ctx['action']; code: DistributionError | 'allow' }): void
}

export function verifyEd25519(der: Buffer, message: Buffer, signature: Buffer) {
  return verify(null, message, createPublicKey({ key: der, format: 'der', type: 'spki' }), signature)
}

const zero = '0'.repeat(64)
const hash = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex')
const integer = (n: number) => Number.isSafeInteger(n) && n >= 0
const digest = (s: string) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
class Failure extends Error {
  constructor(readonly code: DistributionError) { super(code) }
}
function ensure(ok: unknown, code: DistributionError = 'integrity'): asserts ok {
  if (!ok) throw new Failure(code)
}
function unwrap<T>(result: Result<T>) {
  if (!result.ok) throw new Failure(result.code)
  return result.value
}
function exact(row: object, fields: string) {
  const names = fields.split(' ')
  ensure(row && Object.keys(row).length === names.length && names.every(name => Object.hasOwn(row, name)))
}

function signed(options: DistributionPolicyOptions, kind: 'policy' | 'delegation' | 'release', key: Key, file: Signed) {
  const sig = unwrap(parseReleaseSignature(file.sig))
  const der = Buffer.from(key.publicKey, 'base64')
  ensure(der.length === 44 && der.toString('base64') === key.publicKey &&
    der.subarray(0, 12).toString('hex') === '302a300506032b6570032100' &&
    hash(der) === key.keyId && sig.keyId === key.keyId)
  const message = Buffer.concat([Buffer.from(`aio.plugin.${kind}.v1\0`), file.raw])
  ensure(options.verify(der, message, Buffer.from(sig.signature, 'base64')) === true)
}

// G1's strictJson and inspect are private. Keep their static text restrictions in sync.
const reserved = new Set(['review-checklist', 'handoff-checklist', 'onboarding-guide', 'wiki-search', 'trace-summary'])
function strictJson(raw: string) {
  ensure(typeof raw === 'string' && raw.length <= 262144 && !raw.startsWith('\uFEFF') &&
    Buffer.from(raw).toString() === raw)
  const result = JSON.parse(raw)
  const stack: Set<string>[] = []
  const tokens = /"(?:[^"\\]|\\.)*"|[{}[\]]/g
  for (const match of raw.matchAll(tokens)) {
    const token = match[0]
    if (token === '{' || token === '[') {
      ensure(stack.length < 8)
      stack.push(new Set())
    } else if (token === '}' || token === ']') {
      stack.pop()
    } else {
      const decoded: string = JSON.parse(token)
      ensure(Buffer.from(decoded).toString() === decoded)
      let index = match.index! + token.length
      while (index < raw.length && /\s/.test(raw[index])) index++
      if (raw[index] === ':') {
        const fields = stack[stack.length - 1]
        ensure(fields && !fields.has(decoded) && !['__proto__', 'constructor', 'prototype'].includes(decoded))
        fields.add(decoded)
      }
    }
  }
  return result
}


function strict(bytes: Uint8Array) {
  ensure(bytes instanceof Uint8Array, 'invalid')
  ensure(bytes.length <= 1048576, 'too_large')
  try {
    const raw = decodeStaticJson(bytes)
    return { raw, value: strictJson(raw) }
  } catch {
    throw new Failure('invalid')
  }
}

function inspect(bytes: Uint8Array, release: Release) {
  const { raw } = strict(bytes)
  let manifest: ReturnType<typeof parsePackage>
  try { manifest = parsePackage(raw) } catch { throw new Failure('invalid') }
  ensure(manifest.publisher === release.publisher && manifest.id === release.id && manifest.version === release.version)
  ensure(!reserved.has(manifest.id), 'denied')
  ensure(manifest.contributions.length === Object.keys(release.interfaces).length, 'incompatible')
  for (const part of manifest.contributions) {
    ensure(Object.hasOwn(release.interfaces, part.id), 'incompatible')
    ensure(part.kind !== 'query' && part.activation === 'manual' && !part.permissions.length)
    const names = [part.id, ...[...part.provides, ...part.requires, ...part.optional].map(cap => cap.name)]
    ensure(names.every(name => !/^symbols\.(lookup|read)$/i.test(name)))
    const text = part.entry.normalize('NFKC')
    // Deliberately narrow prose subset. The desktop must render only a text node.
    const singleLine = text.replace(/\r\n|[\t\n]/g, '')
    ensure(!/[\p{Cc}\u200b-\u200f\u202a-\u202e\u2066-\u2069\uFEFF<>~{}$%|&^=;\\/\x60]/u.test(singleLine), 'denied')
    ensure(!/(?:symbols\.(lookup|read)|[a-z][a-z0-9+.-]*:(?=\S)|[a-z0-9_-]+\.[a-z]{2,}\b|#!|!\[|\]\(|\w\s*\(|\b(?:eval|exec|import|require|function|javascript|vbscript|powershell|cmd|bash|sh|curl|wget|python|node|wscript|cscript|rundll32|start-process)\b)/i.test(text))
    ensure(!/^\s*(?:rm|del|echo|shutdown|sudo|chmod|start|reg|copy|move|mkdir|rmdir|net|ping|git|npm|pip|Invoke-\w+)\s/im.test(text))
  }

  return manifest
}

function delegation(options: DistributionPolicyOptions, input: ProtectedDistribution, file: Signed) {
  const d: Delegation = strict(file.raw).value
  signed(options, 'delegation', input.root, file)
  exact(d, 'domain rootRevision previousDigest purpose keyId publicKey validFrom expiresAt channel minSequence maxSequence revocations checkpoint' +
    (d.recovery ? ' recovery' : ''))
  ensure(d.purpose === 'policy' && d.domain === input.domain && d.channel === input.channel)
  ensure(integer(d.validFrom) && integer(d.expiresAt) && d.validFrom < d.expiresAt &&
    integer(d.minSequence) && d.minSequence > 0 && integer(d.maxSequence) && d.maxSequence >= d.minSequence)
  ensure(Array.isArray(d.revocations) && d.revocations.every(digest) && digest(d.keyId) && typeof d.publicKey === 'string')
  if (d.recovery) {
    exact(d.recovery, 'compromisedKeyId invalidFrom highestSequence highestDigest')
    ensure(integer(d.recovery.invalidFrom) && integer(d.recovery.highestSequence))
  }
  return d
}

function applyRules(map: Map<string, Rule>, changes: Rule[], generation: number, local: boolean,
  transitions: Transition[], at: number) {
  const seen = new Set<string>()
  for (const rule of changes) {
    ensure(!seen.has(rule.ruleId))
    seen.add(rule.ruleId)
    const old = map.get(rule.ruleId)
    if (isDeepStrictEqual(old, rule)) continue
    if (rule.liftApproval) {
      const { liftApproval, ...original } = rule
      ensure(liftApproval.trim() && old && isDeepStrictEqual(old, original))
    } else ensure(!old || (local && old.liftApproval))
    map.set(rule.ruleId, rule)
    transitions.push({ local, rule: local ? { ...rule, local } : rule, generation, at: rule.liftApproval ? at : rule.effectiveAt })
  }
}

function replay(options: DistributionPolicyOptions, input: ProtectedDistribution, previous: PolicyWatermark, now: number) {
  const { history, delegations, head, local } = input
  ensure(history.length && delegations.length, 'unavailable')
  ensure(history.length >= previous.sequence && delegations.length >= previous.rootRevision &&
    local.length >= previous.denyGeneration, 'stale')
  const last = history[history.length - 1]
  ensure(hash(last.raw) === hash(head.raw) && hash(last.sig) === hash(head.sig))
  const transitions: Transition[] = []
  const upstream = new Map<string, Rule>()
  const overrides = new Map<string, Rule>()
  const revisions = new Map<string, { revision: number; digest: string }>()
  const keys = new Set([input.root.keyId, ...input.sdkKeyIds])
  const revoked = new Set<string>()
  const publishers = new Set<string>()
  const digests = [zero]
  const historical = new Map<number, Policy>()
  let rootDigest = zero
  let received = 0
  let current: Policy | undefined
  let expires = 0
  let prior: Delegation | undefined
  const chain = delegations.map(file => delegation(options, input, file))
  for (const [index, d] of chain.entries()) {
    const file = delegations[index]
    ensure(d.rootRevision === index + 1 && d.previousDigest === rootDigest && d.minSequence === digests.length)
    rootDigest = hash(file.raw)
    if (d.rootRevision === previous.rootRevision) ensure(rootDigest === previous.rootDigest)
    for (const id of d.revocations) revoked.add(id)
    ensure(!keys.has(d.keyId) && !revoked.has(d.keyId))
    keys.add(d.keyId)
    let parent = digests[d.minSequence - 1]
    if (d.recovery) {
      // The root-signed delegation itself is the recovery statement. minSequence
      // starts the replacement snapshot, checkpoint is the last trusted digest.
      const r = d.recovery
      ensure(prior && r.compromisedKeyId === prior.keyId && revoked.has(prior.keyId) &&
        r.invalidFrom >= prior.minSequence && r.invalidFrom <= d.minSequence &&
        r.highestSequence === d.minSequence - 1 && r.highestDigest === parent &&
        d.checkpoint === digests[r.invalidFrom - 1])
      if (previous.sequence < d.minSequence) ensure(input.sync, 'unavailable')
      parent = rootDigest
    } else {
      ensure(d.checkpoint === parent && (!prior || prior.maxSequence + 1 === d.minSequence))
      ensure(!prior || !revoked.has(prior.keyId))
    }
    const next = chain[index + 1]
    const end = Math.min(d.maxSequence, history.length, next?.recovery ? next.minSequence - 1 : history.length)
    ensure(end >= d.minSequence)
    for (let n = d.minSequence; n <= end; n++) {
      const page = history[n - 1]
      const p = unwrap(parsePolicy(page.raw))
      ensure(p.domain === input.domain && p.rootRevision === d.rootRevision && p.delegationDigest === rootDigest &&
        p.keyId === d.keyId && p.sequence === n && p.previousDigest === parent)
      signed(options, 'policy', d, page)
      ensure(integer(page.receivedAt) && page.receivedAt >= received && p.publishedAt >= d.validFrom &&
        p.publishedAt <= page.receivedAt && page.receivedAt < Math.min(p.expiresAt, d.expiresAt))
      ensure(page.receivedAt <= now, 'stale')
      received = page.receivedAt
      parent = hash(page.raw)
      digests.push(parent)
      if (n === previous.sequence) ensure(parent === previous.policyDigest)
      for (const publisher of p.publishers) publishers.add(publisher.keyId)
      // Compromised pages can tighten the baseline but cannot lift a denial.
      const discarded = next?.recovery && n >= next.recovery.invalidFrom
      if (!discarded) historical.set(n, p)
      for (const rollout of discarded ? [] : p.rollouts) {
        const old = revisions.get(rollout.rolloutId)
        const digest = hash(JSON.stringify(rollout))
        ensure(!old || rollout.revision >= old.revision, 'stale')
        ensure(!old || rollout.revision !== old.revision || old.digest === digest)
        revisions.set(rollout.rolloutId, { revision: rollout.revision, digest })
      }
      applyRules(upstream, discarded ? p.revocations.filter(rule => !rule.liftApproval) : p.revocations,
        n, false, transitions, received)
      current = p
    }
    prior = d
    expires = d.expiresAt
  }
  ensure(current && current.sequence === history.length)
  for (const id of publishers) ensure(!keys.has(id))
  let denyDigest = zero
  for (const [i, change] of local.entries()) {
    ensure(change.generation === i + 1 && change.rules.length && integer(change.receivedAt) &&
      change.receivedAt <= now && (!i || change.receivedAt >= local[i - 1].receivedAt))
    // Reuse A's exact rule schema for the authenticated administrator journal.
    const page = unwrap(parsePolicy(Buffer.from(JSON.stringify({ ...current, revocations: change.rules }))))
    applyRules(overrides, page.revocations, i + 1, true, transitions, change.receivedAt)
    denyDigest = hash(denyDigest + JSON.stringify(change))
    if (i + 1 === previous.denyGeneration) ensure(denyDigest === previous.denyDigest)
  }
  const rules = [...upstream.values(), ...overrides.values()]
  for (const rule of rules) {
    if (!rule.liftApproval && rule.effectiveAt > now) expires = Math.min(expires, rule.effectiveAt)
  }
  transitions.sort((a, b) => a.at - b.at)
  return { current, rootDigest, denyDigest, upstream, overrides, transitions, historical, digests,
    expires: Math.min(expires, current.expiresAt), policyDigest: digests[current.sequence] }
}

function decision(input: ProtectedDistribution, chain: ReturnType<typeof replay>, artifact: Artifact, now: number, boundary: number): Decision {
  ensure(artifact.sourceId === input.sourceId && artifact.publisher !== 'aio' && artifact.sourceId !== 'aio', 'denied')
  const rules: Rule[] = []
  for (const map of [chain.upstream, chain.overrides]) {
    for (const rule of map.values()) {
      if (!Object.entries(rule.scope).every(([key, value]) => artifact[key as keyof Artifact] === value)) continue
      const local = map === chain.overrides
      if (rule.liftApproval ? input.reapproved(artifact, rule, local) !== true : rule.effectiveAt <= now) {
        rules.push(local ? { ...rule, local } : rule)
      }
    }
  }
  return { state: rules.length ? 'deny' : 'allow', rules, nextBoundary: boundary }
}

function approval(input: ProtectedDistribution, policy: Policy, a: Artifact, now?: number) {
  const key = policy.publishers.find(k => k.sourceId === a.sourceId && k.publisher === a.publisher &&
    k.channel === input.channel && k.keyId === a.keyId)
  const row = policy.approvals.find(r => r.sourceId === a.sourceId && r.publisher === a.publisher &&
    r.channel === input.channel && r.keyId === a.keyId && r.id === a.id && r.version === a.version &&
    isDeepStrictEqual(r.target, a.target))
  ensure(key && row, 'denied')
  ensure(row.sha256 === a.sha256 && row.releaseDigest === a.releaseDigest)
  const expires = Math.min(row.expiresAt, key.expiresAt)
  if (now !== undefined) ensure(now >= Math.max(row.validFrom, key.validFrom) && now < expires, 'stale')
  return { key, expires }
}

function codeOf(error: unknown): DistributionError {
  if (error instanceof Failure) return error.code
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return 'timeout'
    switch (error.message) {
      case 'timeout': case 'denied': case 'stale': case 'integrity': case 'busy': case 'read_only':
        return error.message
    }
  }
  return 'unavailable'
}

export function createDistributionPolicy(options: DistributionPolicyOptions): DistributionPolicy {
  const { store } = options
  const closed = new Set<string>()
  const observed = new Map<string, number>()
  const generations = new Map<string, number>()
  const leases = new WeakMap<Stamp, { stamp: Stamp; owner: string; generation: number; source: string; channel: Channel }>()
  const owner = (ctx: Ctx) => JSON.stringify([ctx.principal, ctx.projectInstance, ctx.root, ctx.grantId])
  function close(domain: string) {
    closed.add(domain)
    generations.set(domain, (generations.get(domain) ?? 0) + 1)
    try { store.close(domain) } catch { throw new Failure('unavailable') }
  }

  function read(ctx: Ctx, domain: string, refresh: boolean) {
    const input = options.read(ctx, domain)
    ensure(input.domain === domain, 'denied')
    const now = options.now()
    ensure(integer(now), 'unavailable')
    ensure(now < ctx.deadline, 'timeout')
    ensure(now < ctx.principal.expiresAt, 'stale')
    const saved = store.read(domain)
    const sync = refresh ? input.sync : undefined
    const previous = saved ?? sync?.baseline
    ensure(previous && (!closed.has(domain) || sync), 'unavailable')
    ensure(previous.device && previous.device === input.device && previous.domain === domain &&
      previous.rootId === input.root.keyId && digest(previous.rootId))
    ensure([previous.lowerBound, previous.lastSync, previous.sequence, previous.rootRevision,
      previous.denyGeneration, previous.catalogGeneration, input.epoch, input.catalogGeneration].every(integer))
    if (previous.lastSync > previous.lowerBound || now < Math.max(previous.lowerBound, observed.get(domain) ?? 0)) {
      close(domain)
      throw new Failure('stale')
    }
    observed.set(domain, now)
    ensure(!input.pending, 'unavailable')
    ensure(input.catalogGeneration >= previous.catalogGeneration, 'stale')
    ensure(digest(input.auditTail) && (input.catalogGeneration !== previous.catalogGeneration ||
      input.auditTail === previous.auditTail))
    const chain = replay(options, input, previous, now)
    const { current, rootDigest, denyDigest, policyDigest } = chain
    const lastSync = sync?.at ?? previous.lastSync
    ensure(integer(lastSync) && lastSync >= previous.lastSync && lastSync <= now, 'stale')
    const next: PolicyWatermark = {
      device: input.device, domain, rootId: input.root.keyId, rootRevision: current.rootRevision,
      rootDigest, sequence: current.sequence, policyDigest, denyGeneration: input.local.length,
      denyDigest, lowerBound: now, lastSync, catalogGeneration: input.catalogGeneration, auditTail: input.auditTail,
    }
    if (sync) {
      const baseline = sync.baseline
      ensure(isDeepStrictEqual(baseline, { ...next, lowerBound: lastSync }))
    }
    const expiresAt = Math.min(chain.expires, lastSync + 86400000, ctx.principal.expiresAt, ctx.deadline)
    ensure(now < expiresAt, 'stale')
    const stamp: Stamp = {
      domain, rootRevision: current.rootRevision, sequence: current.sequence, policyDigest,
      denyGeneration: next.denyGeneration, authEpoch: ctx.principal.authEpoch, epoch: input.epoch, expiresAt,
    }
    if (refresh) {
      signedRollouts.set(stamp, current.rollouts)
      store.publish(saved, next, chain.transitions, expiresAt)
      ensure(isDeepStrictEqual(store.read(domain), next))
      closed.delete(domain)
    } else {
      ensure(isDeepStrictEqual(previous, { ...next, lowerBound: previous.lowerBound }), 'stale')
    }
    return { input, now, chain, stamp }
  }

  function current(ctx: Ctx, stamp: Stamp) {
    const lease = leases.get(stamp)
    ensure(lease && owner(ctx) === lease.owner, 'denied')
    ensure(isDeepStrictEqual(stamp, lease.stamp), 'stale')
    const state = read(ctx, stamp.domain, false)
    ensure(lease.source === state.input.sourceId && lease.channel === state.input.channel, 'denied')
    ensure(lease.generation === (generations.get(stamp.domain) ?? 0) && state.now < stamp.expiresAt &&
      stamp.expiresAt <= state.stamp.expiresAt && isDeepStrictEqual({ ...state.stamp, expiresAt: stamp.expiresAt }, stamp), 'stale')
    return { ...state, lease }
  }

  function run<T>(ctx: Ctx, domain: string, work: () => { value: T; stamp: Stamp; denied?: boolean }): Result<T> {
    let audited = false
    const audit = (code: DistributionError | 'allow') => {
      audited = true
      try { options.audit({ requestId: ctx.requestId, domain, action: ctx.action, code }) }
      catch { throw new Failure('unavailable') }
    }
    try {
      const result = work()
      audit(result.denied ? 'denied' : 'allow')
      current(ctx, result.stamp)
      return { ok: true, value: result.value }
    } catch (error) {
      let code = codeOf(error)
      try {
        if (!audited) audit(code)
      } catch { code = 'unavailable' }
      if (code === 'unavailable') {
        try { close(domain) } catch { code = 'unavailable' }
      }
      return { ok: false, requestId: ctx.requestId, code }
    }
  }

  return {
    async refreshPolicy(ctx, domain) {
      return run(ctx, domain, () => {
        const { stamp, input } = read(ctx, domain, true)
        leases.set(stamp, { stamp: { ...stamp }, owner: owner(ctx), generation: generations.get(domain) ?? 0,
          source: input.sourceId, channel: input.channel })
        return { value: stamp, stamp }
      })
    },
    async verifyRelease(ctx, files: ReleaseFile, stamp) {
      return run(ctx, stamp.domain, () => {
        const { input, now, chain, lease } = current(ctx, stamp)
        for (const bytes of [files.manifest, files.release, files.signature]) {
          ensure(bytes instanceof Uint8Array, 'invalid')
          ensure(bytes.length <= 1048576, 'too_large')
        }
        const raw = Buffer.from(files.release)
        const release = unwrap(parseRelease(raw))
        const { sourceId, publisher, id, version, target, sha256, keyId } = release
        const releaseDigest = hash(raw)
        const artifact = { sourceId, publisher, id, version, target, sha256, keyId, releaseDigest }
        ensure(decision(input, chain, artifact, now, stamp.expiresAt).state === 'allow', 'denied')
        const { key, expires } = approval(input, chain.current, artifact, now)
        signed(options, 'release', key, { raw, sig: files.signature })
        ensure(key.validFrom <= release.issuedAt && release.issuedAt <= now && now < release.expiresAt, 'stale')
        const bytes = Buffer.from(files.manifest)
        ensure(bytes.length === release.byteLength && hash(bytes) === sha256)
        const manifest = inspect(bytes, release)
        const compatibility = unwrap(negotiate(release, input.host))
        ensure(compatibility.compatible, 'incompatible')
        // Expose the tightest verified deadline to the caller building the plan.
        stamp.expiresAt = lease.stamp.expiresAt = Math.min(stamp.expiresAt, expires, release.expiresAt)
        const proof: Proof = { ...artifact, domain: stamp.domain, sequence: stamp.sequence,
          policyDigest: stamp.policyDigest, originalRef: releaseDigest, manifest, compatibility }
        return { value: proof, stamp }
      })
    },
    async checkRevocation(ctx, proof, stamp) {
      return run(ctx, stamp.domain, () => {
        const { input, now, chain, lease } = current(ctx, stamp)
        ensure(proof.domain === stamp.domain, 'denied')
        const value = decision(input, chain, proof, now, lease.stamp.expiresAt)
        if (ctx.action === 'status' || ctx.action === 'reconcile') {
          // D attests the original commit. Recheck its signed page, excluding
          // compromised intervals. Only activation requires approval valid today.
          const page = chain.historical.get(proof.sequence)
          ensure(page && chain.digests[proof.sequence] === proof.policyDigest)
          approval(input, page, proof)
        } else if (value.state === 'allow') {
          const { expires } = approval(input, chain.current, proof, now)
          value.nextBoundary = Math.min(value.nextBoundary, expires)
        }
        return { value, stamp, denied: value.state === 'deny' }
      })
    },
    assertCurrent(ctx, stamp) {
      try { current(ctx, stamp) }
      catch (error) {
        const code = codeOf(error)
        if (code === 'unavailable') close(stamp.domain)
        throw new Failure(code)
      }
    },
  }
}
