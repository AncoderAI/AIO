import { parsePolicy, parseRelease, parseReleaseSignature, type Policy, type Release, type ReleaseSignature } from '../contracts/plugins/distribution'
import { fail, ok } from './result'
import { parseSpkiPublicKey, sha256Hex, verifyDetached } from './sign'
import { isChannel, isRecord, isSafeInteger, strictJsonBytes } from './strict'
import { validateManifestBytes } from './subset'
import {
  CHANNELS, type Channel, type PolicyValidationOptions, type ReleaseValidationOptions,
  type SdkResult, type ValidatedPolicy, type ValidatedRelease,
} from './types'

type PublisherEntry = Policy['publishers'][number]
type ApprovalEntry = Policy['approvals'][number]

interface ReleaseFiles {
  manifest: Uint8Array
  release: Uint8Array
  signature: Uint8Array
}

function response<T>(reply: { ok: true; value: T } | { ok: false; code: Parameters<typeof fail>[0] }, message: string): SdkResult<T> {
  return reply.ok ? ok(reply.value) : fail(reply.code, message)
}

function validPolicyShape(policy: unknown): policy is Policy {
  return isRecord(policy) && typeof policy.domain === 'string' && isSafeInteger(policy.publishedAt) &&
    isSafeInteger(policy.expiresAt) && Array.isArray(policy.publishers) && Array.isArray(policy.approvals) &&
    Array.isArray(policy.revocations)
}

function sameTarget(left: unknown, right: Release['target']): boolean {
  return isRecord(left) && left.os === right.os && left.arch === right.arch && left.abi === right.abi
}

function publisherEntry(entry: unknown): entry is PublisherEntry {
  return isRecord(entry) && typeof entry.sourceId === 'string' && typeof entry.publisher === 'string' &&
    typeof entry.channel === 'string' && typeof entry.keyId === 'string' && typeof entry.publicKey === 'string' &&
    isSafeInteger(entry.validFrom) && isSafeInteger(entry.expiresAt)
}

function approvalEntry(entry: unknown): entry is ApprovalEntry {
  return isRecord(entry) && typeof entry.sourceId === 'string' && typeof entry.publisher === 'string' &&
    typeof entry.id === 'string' && typeof entry.version === 'string' && typeof entry.channel === 'string' &&
    typeof entry.keyId === 'string' && typeof entry.sha256 === 'string' && typeof entry.releaseDigest === 'string' &&
    isSafeInteger(entry.validFrom) && isSafeInteger(entry.expiresAt) && isRecord(entry.target)
}

function revoked(policy: Policy, release: Release, now: number): string | undefined {
  for (const rule of policy.revocations) {
    if (!isRecord(rule) || !isRecord(rule.scope) || typeof rule.effectiveAt !== 'number' || rule.effectiveAt > now) continue
    const scope = rule.scope as Record<string, unknown>
    let matches = false
    if (Object.hasOwn(scope, 'version')) {
      matches = scope.publisher === release.publisher && scope.id === release.id && scope.version === release.version
    } else if (Object.hasOwn(scope, 'publisher')) {
      matches = scope.publisher === release.publisher
    } else if (Object.hasOwn(scope, 'sourceId')) {
      matches = scope.sourceId === release.sourceId
    } else if (Object.hasOwn(scope, 'keyId')) {
      matches = scope.keyId === release.keyId
    } else if (Object.hasOwn(scope, 'sha256')) {
      matches = scope.sha256 === release.sha256
    }
    if (matches) return typeof rule.ruleId === 'string' ? rule.ruleId : 'unknown'
  }
  return undefined
}

// §3.1/§3.2 release group: strict files, manifest subset, signature, approval, expiry and revocation.
export function validateReleaseGroup(files: ReleaseFiles, options: ReleaseValidationOptions): SdkResult<ValidatedRelease> {
  if (!files || !(files.manifest instanceof Uint8Array) || !(files.release instanceof Uint8Array) || !(files.signature instanceof Uint8Array)) {
    return fail('invalid', 'Expected manifest, release and signature bytes')
  }
  if (!options || !isSafeInteger(options.now)) return fail('invalid', 'Invalid validation time')
  if (!validPolicyShape(options.policy)) return fail('invalid', 'Invalid policy snapshot')
  const now = options.now
  const policy = options.policy
  if (now < policy.publishedAt || now >= policy.expiresAt) return fail('stale', 'Policy is not valid at this time')

  const manifest = validateManifestBytes(files.manifest)
  if (!manifest.ok) return manifest
  const release = response<Release>(parseRelease(files.release), 'Invalid release descriptor')
  if (!release.ok) return release
  const signature = response<ReleaseSignature>(parseReleaseSignature(files.signature), 'Invalid release signature')
  if (!signature.ok) return signature

  const value = release.value
  const sig = signature.value
  if (sig.keyId !== value.keyId) return fail('integrity', 'Signature keyId does not match release')
  const manifestDigest = sha256Hex(files.manifest)
  const releaseDigest = sha256Hex(files.release)
  if (value.sha256 !== manifestDigest) return fail('integrity', 'Manifest digest does not match release')
  if (value.byteLength !== files.manifest.byteLength) return fail('integrity', 'Manifest length does not match release')
  if (manifest.value.publisher !== value.publisher || manifest.value.id !== value.id ||
    manifest.value.version !== value.version) {
    return fail('integrity', 'Manifest identity does not match release')
  }

  const expected = options.expected ?? {}
  if (expected.channel !== undefined && !isChannel(expected.channel)) return fail('invalid', 'Invalid expected channel')
  const channels: readonly Channel[] = expected.channel ? [expected.channel] : CHANNELS
  const identity = (policy.publishers as unknown[]).filter((entry): entry is PublisherEntry =>
    publisherEntry(entry) && entry.sourceId === value.sourceId && entry.publisher === value.publisher &&
    entry.keyId === value.keyId && channels.includes(entry.channel as Channel))
  if (!identity.length) return fail('denied', 'Source, publisher or key is not authorized by policy')
  const active = identity.filter(entry => entry.validFrom <= now && now < entry.expiresAt)
  if (!active.length) return fail('stale', 'Publisher key is not valid at this time')

  let publisher: PublisherEntry | undefined
  let signatureError = 'Signature does not match'
  for (const candidate of active) {
    const verified = verifyDetached('release', files.release, sig, candidate.publicKey)
    if (verified.ok) {
      publisher = candidate
      break
    }
    signatureError = verified.message
  }
  if (!publisher) return fail('integrity', signatureError)

  if (expected.sourceId !== undefined && expected.sourceId !== value.sourceId) return fail('denied', 'Unexpected source')
  if (expected.publisher !== undefined && expected.publisher !== value.publisher) return fail('denied', 'Unexpected publisher')
  if (expected.id !== undefined && expected.id !== value.id) return fail('denied', 'Unexpected package id')
  if (expected.version !== undefined && expected.version !== value.version) return fail('denied', 'Unexpected version')
  if (expected.target !== undefined && !sameTarget(expected.target, value.target)) return fail('denied', 'Unexpected target')
  if (expected.channel !== undefined && expected.channel !== publisher.channel) return fail('denied', 'Unexpected channel')
  if (expected.releaseDigest !== undefined && expected.releaseDigest !== releaseDigest) {
    return fail('integrity', 'Release digest does not match expectation')
  }

  if (now < value.issuedAt) return fail('stale', 'Release is not valid yet')
  if (now >= value.expiresAt) return fail('stale', 'Release has expired')

  const identityApprovals = (policy.approvals as unknown[]).filter((entry): entry is ApprovalEntry =>
    approvalEntry(entry) && entry.sourceId === value.sourceId && entry.publisher === value.publisher &&
    entry.id === value.id && entry.version === value.version && entry.channel === publisher.channel &&
    entry.keyId === value.keyId && entry.sha256 === value.sha256 && sameTarget(entry.target, value.target))
  if (!identityApprovals.length) return fail('denied', 'Release artifact is not approved by policy')
  const digestApprovals = identityApprovals.filter(entry => entry.releaseDigest === releaseDigest)
  if (!digestApprovals.length) return fail('denied', 'Release descriptor digest is not approved by policy')
  if (!digestApprovals.some(entry => entry.validFrom <= now && now < entry.expiresAt)) {
    return fail('stale', 'Release approval is not valid at this time')
  }

  const contributionIds = manifest.value.contributions.map(part => part.id).sort()
  const interfaceIds = Object.keys(value.interfaces).sort()
  if (contributionIds.length !== interfaceIds.length || contributionIds.some((id, index) => id !== interfaceIds[index])) {
    return fail('integrity', 'Interfaces do not match manifest contributions')
  }

  const ruleId = revoked(policy, value, now)
  if (ruleId) return fail('denied', `Revoked by rule ${ruleId}`)

  return ok({ manifest: manifest.value, release: value, signature: sig, manifestDigest, releaseDigest })
}

// §3.1 policy file group: strict policy snapshot and detached Ed25519 signature by a trusted policy key.
export function validatePolicyFile(
  policyBytes: Uint8Array,
  signatureBytes: Uint8Array,
  options: PolicyValidationOptions,
): SdkResult<ValidatedPolicy> {
  if (!(policyBytes instanceof Uint8Array) || !(signatureBytes instanceof Uint8Array)) {
    return fail('invalid', 'Expected policy and signature bytes')
  }
  if (!options || !isSafeInteger(options.now) || typeof options.publicKey !== 'string') {
    return fail('invalid', 'Invalid policy validation options')
  }
  const policyResult = response<Policy>(parsePolicy(policyBytes), 'Invalid policy snapshot')
  if (!policyResult.ok) return policyResult
  const signatureResult = response<ReleaseSignature>(parseReleaseSignature(signatureBytes), 'Invalid policy signature')
  if (!signatureResult.ok) return signatureResult
  const policy = policyResult.value
  const signature = signatureResult.value
  if (options.now < policy.publishedAt || options.now >= policy.expiresAt) {
    return fail('stale', 'Policy is not valid at this time')
  }
  if (options.domain !== undefined && policy.domain !== options.domain) return fail('denied', 'Unexpected policy domain')
  const spki = parseSpkiPublicKey(options.publicKey)
  if (!spki.ok) return spki
  if (options.keyId !== undefined && options.keyId !== spki.value.keyId) {
    return fail('denied', 'Trusted policy keyId does not match public key')
  }
  if (signature.keyId !== spki.value.keyId || policy.keyId !== spki.value.keyId) {
    return fail('integrity', 'Policy keyId does not match trusted key')
  }
  if (options.delegationDigest !== undefined && policy.delegationDigest !== options.delegationDigest) {
    return fail('integrity', 'Policy delegation digest does not match trusted anchor')
  }
  const verified = verifyDetached('policy', policyBytes, signature, options.publicKey)
  if (!verified.ok) return fail('integrity', verified.message)
  return ok({ policy, signature, digest: sha256Hex(policyBytes) })
}

// Parse helper used by the CLI and tests: strict policy JSON alone, without signature verification.
export function parsePolicySnapshot(policyBytes: Uint8Array): SdkResult<Policy> {
  const strict = strictJsonBytes(policyBytes)
  if (!strict.ok) return strict
  return response<Policy>(parsePolicy(policyBytes), 'Invalid policy snapshot')
}
