import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import {
  buildSha256Sums, parsePolicySnapshot, parseSha256Sums, parseTestSigningKey, packRelease, packSdk,
  runCli, sha256Hex, signDetached, validateManifestBytes, validatePolicyFile, validateReleaseGroup,
  validateTestSigningKey, verifySha256Sums, verifySdkArtifact, verifySdkDirectory,
  type PackReleaseOptions, type Policy, type Release, type ReleasePackResult, type ReleaseSignature, type SdkArtifactFiles,
  type SdkResult, type SdkTrust, type TestSigningKey, type VerifiedSdk, type ValidatedPolicy,
  type ValidatedRelease,
} from '../../../research/tauri-spike/plugin-sdk/index'

const sdkDir = fileURLToPath(new URL('../../../research/tauri-spike/plugin-sdk/', import.meta.url))
const NOW = 1800000000000
const VALID_FROM = 1799999994000
const ISSUED = 1799999995000
const PUBLISHED = 1799999998000
const EXPIRES = 1800172800000
const SAMPLE_PREFIX = 'AIO_plugin_acme_reader_1.0.0_any-any-none_trial'
const MANIFEST = '{"publisher":"acme","id":"reader","version":"1.0.0","hostApi":1,"contributions":[{"id":"panel","kind":"panel","entry":"Example","activation":"manual","permissions":[],"provides":[],"requires":[],"optional":[{"name":"theme","version":1}]}]}'
const INTERFACES = { panel: { methods: { openPanel: [2, 1, 3] }, events: { changed: [1, 2] } } }
const tempRoots: string[] = []

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true })
})

function value<T>(result: SdkResult<T>): T {
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`)
  return result.value
}

function failed<T>(result: SdkResult<T>) {
  if (result.ok) throw new Error('Expected failure')
  return result
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aio-plugin-sdk-'))
  tempRoots.push(dir)
  return dir
}

function bytes(raw: string | Buffer): Buffer {
  return Buffer.from(raw)
}

function sample(read: string): Buffer {
  return readFileSync(join(sdkDir, read))
}

function fixtureKey(label: string): TestSigningKey {
  const seed = createHash('sha256').update(`aio-plugin-sdk-fixture-${label}-key-v1`).digest()
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed])
  const privateKey = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
  return value(validateTestSigningKey({
    testOnly: true,
    alg: 'Ed25519',
    keyId: sha256Hex(spki),
    publicKey: spki.toString('base64'),
    privateKey: pkcs8.toString('base64'),
  }))
}

const releaseKey = value(parseTestSigningKey(sample('sample/keys/TEST-ONLY-fixture-release-key.json')))
const policyKey = value(parseTestSigningKey(sample('sample/keys/TEST-ONLY-fixture-policy-key.json')))
const otherKey = fixtureKey('other')

function pack(overrides: Record<string, unknown> = {}, manifest = MANIFEST) {
  const root = tempDir()
  const input = join(root, 'input')
  const output = join(root, 'output')
  mkdirSync(input)
  writeFileSync(join(input, 'manifest.json'), manifest)
  const result = packRelease({
    inputDirectory: input,
    outputDirectory: output,
    sourceId: 'lab',
    channel: 'trial',
    target: { os: 'any', arch: 'any', abi: 'none' },
    signingKey: releaseKey,
    issuedAt: ISSUED,
    expiresAt: EXPIRES,
    hostApiRange: { min: 1, max: 2 },
    interfaces: INTERFACES,
    extensions: { color: 'blue' },
    critical: [],
    sdkVersion: '1.0.0',
    ...overrides,
  } as Parameters<typeof packRelease>[0])
  return { result, input, output, root }
}

function packed(): ReleasePackResult {
  return value(pack().result)
}

function fileBytes(result: ReleasePackResult, name: string): Buffer {
  const file = result.files.find(entry => entry.name === name)
  if (!file) throw new Error(`Missing file ${name}`)
  return Buffer.from(file.bytes)
}

function makePolicy(release: Release, releaseDigest: string, key = releaseKey, overrides: Partial<Policy> = {}): Policy {
  return {
    format: 1,
    domain: 'lab',
    rootRevision: 1,
    delegationDigest: 'a'.repeat(64),
    keyId: policyKey.keyId,
    sequence: 1,
    previousDigest: '0'.repeat(64),
    publishedAt: PUBLISHED,
    expiresAt: EXPIRES,
    publishers: [{
      sourceId: release.sourceId, publisher: release.publisher, channel: 'trial', keyId: key.keyId,
      publicKey: key.publicKey, validFrom: VALID_FROM, expiresAt: EXPIRES,
    }],
    approvals: [{
      sourceId: release.sourceId, publisher: release.publisher, id: release.id, version: release.version,
      target: release.target, sha256: release.sha256, releaseDigest, keyId: key.keyId, channel: 'trial',
      validFrom: VALID_FROM, expiresAt: EXPIRES,
    }],
    revocations: [],
    rollouts: [],
    ...overrides,
  }
}

function signedRelease(base: ReleasePackResult, patch: Partial<Release>, key: TestSigningKey = releaseKey) {
  const release: Release = { ...base.release, ...patch }
  const raw = bytes(JSON.stringify(release))
  const signature = value(signDetached('release', raw, key))
  return { release, releaseBytes: raw, signatureBytes: bytes(JSON.stringify(signature)), signature }
}

function validatePacked(base: ReleasePackResult, policy?: Policy, expected?: Parameters<typeof validateReleaseGroup>[1]['expected'], now = NOW) {
  return validateReleaseGroup({
    manifest: fileBytes(base, `${base.prefix}.manifest.json`),
    release: fileBytes(base, `${base.prefix}.release.json`),
    signature: fileBytes(base, `${base.prefix}.sig.json`),
  }, { now, policy: policy ?? makePolicy(base.release, base.releaseDigest), expected })
}

function flipBase64Byte(encoded: string): string {
  const decoded = Buffer.from(encoded, 'base64')
  decoded[0] ^= 0xff
  return decoded.toString('base64')
}

function manifestWith(overrides: Record<string, unknown>, root: Record<string, unknown> = {}): Buffer {
  const part = {
    id: 'panel', kind: 'panel', entry: 'Example', activation: 'manual', permissions: [],
    provides: [], requires: [], optional: [], ...overrides,
  }
  return bytes(JSON.stringify({ publisher: 'acme', id: 'reader', version: '1.0.0', hostApi: 1, contributions: [part], ...root }))
}

describe('plugin SDK pack and validate', () => {
  it('packs from an empty directory deterministically and validates the signed group', () => {
    const first = value(pack().result)
    const second = value(pack().result)
    expect(first.prefix).toBe(SAMPLE_PREFIX)
    expect(first.files.map(file => file.name)).toEqual([
      `${SAMPLE_PREFIX}.manifest.json`,
      `${SAMPLE_PREFIX}.release.json`,
      `${SAMPLE_PREFIX}.sig.json`,
      `${SAMPLE_PREFIX}.SHA256SUMS.txt`,
    ])
    for (const file of first.files) {
      const twin = second.files.find(entry => entry.name === file.name)
      expect(twin?.bytes).toEqual(file.bytes)
    }
    expect(fileBytes(first, `${SAMPLE_PREFIX}.manifest.json`)).toEqual(sample('sample/package/AIO_plugin_acme_reader_1.0.0_any-any-none_trial.manifest.json'))
    expect(fileBytes(first, `${SAMPLE_PREFIX}.release.json`)).toEqual(sample('sample/package/AIO_plugin_acme_reader_1.0.0_any-any-none_trial.release.json'))
    expect(fileBytes(first, `${SAMPLE_PREFIX}.sig.json`)).toEqual(sample('sample/package/AIO_plugin_acme_reader_1.0.0_any-any-none_trial.sig.json'))
    expect(fileBytes(first, `${SAMPLE_PREFIX}.SHA256SUMS.txt`)).toEqual(sample('sample/package/AIO_plugin_acme_reader_1.0.0_any-any-none_trial.SHA256SUMS.txt'))

    const validated = value(validatePacked(first, undefined, { sourceId: 'lab', channel: 'trial', target: { os: 'any', arch: 'any', abi: 'none' } }))
    expect(validated.manifest.id).toBe('reader')
    expect(validated.releaseDigest).toBe(sha256Hex(fileBytes(first, `${SAMPLE_PREFIX}.release.json`)))
    expect(validated.manifestDigest).toBe(validated.release.sha256)

    const sums = value(verifySha256Sums(fileBytes(first, `${SAMPLE_PREFIX}.SHA256SUMS.txt`), [
      { name: `${SAMPLE_PREFIX}.manifest.json`, bytes: fileBytes(first, `${SAMPLE_PREFIX}.manifest.json`) },
      { name: `${SAMPLE_PREFIX}.release.json`, bytes: fileBytes(first, `${SAMPLE_PREFIX}.release.json`) },
      { name: `${SAMPLE_PREFIX}.sig.json`, bytes: fileBytes(first, `${SAMPLE_PREFIX}.sig.json`) },
    ], { exact: true }))
    expect(sums.map(entry => entry.name)).toEqual([
      `${SAMPLE_PREFIX}.manifest.json`, `${SAMPLE_PREFIX}.release.json`, `${SAMPLE_PREFIX}.sig.json`,
    ])
  })

  it('accepts a repeated pack into the same output directory without rewriting different bytes', () => {
    const root = tempDir()
    const input = join(root, 'input')
    const output = join(root, 'output')
    mkdirSync(input)
    writeFileSync(join(input, 'manifest.json'), MANIFEST)
    const options: PackReleaseOptions = {
      inputDirectory: input, outputDirectory: output, sourceId: 'lab', channel: 'trial',
      target: { os: 'any', arch: 'any', abi: 'none' }, signingKey: releaseKey, issuedAt: ISSUED,
      expiresAt: EXPIRES, hostApiRange: { min: 1, max: 2 }, interfaces: INTERFACES,
      extensions: { color: 'blue' }, critical: [], sdkVersion: '1.0.0',
    }
    value(packRelease(options))
    value(packRelease(options))
    writeFileSync(join(input, 'manifest.json'), MANIFEST.replace('Example', 'Examplf'))
    expect(failed(packRelease(options)).code).toBe('conflict')
  })

  it('rejects one-byte tampering of manifest, release, signature and checksums', () => {
    const base = packed()
    const manifest = fileBytes(base, `${base.prefix}.manifest.json`)
    const release = fileBytes(base, `${base.prefix}.release.json`)
    const sig = fileBytes(base, `${base.prefix}.sig.json`)
    const policy = makePolicy(base.release, base.releaseDigest)

    const badRelease = bytes(release.toString('utf8').replace('"color":"blue"', '"color":"Blue"'))
    expect(badRelease.length).toBe(release.length)
    expect(failed(validateReleaseGroup({ manifest, release: badRelease, signature: sig }, { now: NOW, policy })).code).toBe('integrity')

    const badManifest = bytes(manifest.toString('utf8').replace('Example', 'Examplf'))
    expect(failed(validateReleaseGroup({ manifest: badManifest, release, signature: sig }, { now: NOW, policy })).code).toBe('integrity')

    const sigObject = JSON.parse(sig.toString('utf8')) as ReleaseSignature
    const badSig = bytes(JSON.stringify({ ...sigObject, signature: flipBase64Byte(sigObject.signature) }))
    expect(failed(validateReleaseGroup({ manifest, release, signature: badSig }, { now: NOW, policy })).code).toBe('integrity')

    const sums = fileBytes(base, `${base.prefix}.SHA256SUMS.txt`).toString('utf8')
    const badSums = sums.replace(/^[0-9a-f]/, char => (char === '0' ? '1' : '0'))
    expect(failed(verifySha256Sums(badSums, [
      { name: `${base.prefix}.manifest.json`, bytes: manifest },
      { name: `${base.prefix}.release.json`, bytes: release },
      { name: `${base.prefix}.sig.json`, bytes: sig },
    ], { exact: true })).code).toBe('integrity')
  })

  it('rejects wrong source, target and channel, expiry, revocation and approval mismatch', () => {
    const base = packed()
    const policy = makePolicy(base.release, base.releaseDigest)
    expect(failed(validatePacked(base, policy, { sourceId: 'other' })).code).toBe('denied')
    expect(failed(validatePacked(base, policy, { publisher: 'other' })).code).toBe('denied')
    expect(failed(validatePacked(base, policy, { target: { os: 'linux', arch: 'x64', abi: 'gnu' } })).code).toBe('denied')
    expect(failed(validatePacked(base, policy, { channel: 'stable' })).code).toBe('denied')

    const wrongSource = signedRelease(base, { sourceId: 'other' })
    expect(failed(validateReleaseGroup({
      manifest: fileBytes(base, `${base.prefix}.manifest.json`),
      release: wrongSource.releaseBytes,
      signature: wrongSource.signatureBytes,
    }, { now: NOW, policy })).code).toBe('denied')

    const wrongTarget = signedRelease(base, { target: { os: 'linux', arch: 'x64', abi: 'gnu' } })
    expect(failed(validateReleaseGroup({
      manifest: fileBytes(base, `${base.prefix}.manifest.json`),
      release: wrongTarget.releaseBytes,
      signature: wrongTarget.signatureBytes,
    }, { now: NOW, policy })).code).toBe('denied')

    expect(failed(validatePacked(base, policy, undefined, base.release.expiresAt)).code).toBe('stale')
    expect(failed(validatePacked(base, policy, undefined, base.release.issuedAt - 1)).code).toBe('stale')
    expect(failed(validatePacked(base, policy, undefined, EXPIRES)).code).toBe('stale')

    const expiredApproval = makePolicy(base.release, base.releaseDigest, releaseKey, {
      approvals: [{ ...policy.approvals[0], validFrom: VALID_FROM, expiresAt: NOW }],
    })
    expect(failed(validatePacked(base, expiredApproval)).code).toBe('stale')

    for (const scope of [
      { publisher: 'acme' }, { sourceId: 'lab' }, { keyId: releaseKey.keyId },
      { publisher: 'acme', id: 'reader', version: '1.0.0' }, { sha256: base.release.sha256 },
    ]) {
      const revoked = makePolicy(base.release, base.releaseDigest, releaseKey, {
        revocations: [{ ruleId: 'r1', scope, effectiveAt: NOW, reasonCode: 'review' }],
      })
      expect(failed(validatePacked(base, revoked)).code).toBe('denied')
    }
    const future = makePolicy(base.release, base.releaseDigest, releaseKey, {
      revocations: [{ ruleId: 'r1', scope: { publisher: 'acme' }, effectiveAt: NOW + 1, reasonCode: 'review' }],
    })
    expect(validatePacked(base, future).ok).toBe(true)

    const swappedDigest = makePolicy(base.release, 'f'.repeat(64))
    expect(failed(validatePacked(base, swappedDigest)).code).toBe('denied')
  })

  it('rejects duplicate keys, unknown fields, unknown algorithms and signature mismatches', () => {
    const base = packed()
    const manifest = fileBytes(base, `${base.prefix}.manifest.json`)
    const release = fileBytes(base, `${base.prefix}.release.json`)
    const sig = fileBytes(base, `${base.prefix}.sig.json`)
    const policy = makePolicy(base.release, base.releaseDigest)
    const text = release.toString('utf8')

    const duplicate = bytes(text.replace('"format":1', '"format":1,"format":1'))
    expect(failed(validateReleaseGroup({ manifest, release: duplicate, signature: sig }, { now: NOW, policy })).code).toBe('invalid')
    const escapedDuplicate = bytes(text.replace('"format":1', '"format":1,"f\\u006frmat":1'))
    expect(failed(validateReleaseGroup({ manifest, release: escapedDuplicate, signature: sig }, { now: NOW, policy })).code).toBe('invalid')
    const unknown = bytes(`${text.slice(0, -1)},"extra":true}`)
    expect(failed(validateReleaseGroup({ manifest, release: unknown, signature: sig }, { now: NOW, policy })).code).toBe('invalid')
    expect(failed(validateManifestBytes(manifestWith({ extra: true }))).code).toBe('invalid')

    const alg = bytes(sig.toString('utf8').replace('"Ed25519"', '"Ed448"'))
    expect(failed(validateReleaseGroup({ manifest, release, signature: alg }, { now: NOW, policy })).code).toBe('invalid')

    const wrongKey = signedRelease(base, {}, otherKey)
    expect(failed(validateReleaseGroup({ manifest, release: wrongKey.releaseBytes, signature: wrongKey.signatureBytes }, { now: NOW, policy })).code).toBe('integrity')
    const mismatchedKeyId = bytes(JSON.stringify({ ...JSON.parse(sig.toString('utf8')), keyId: otherKey.keyId }))
    expect(failed(validateReleaseGroup({ manifest, release, signature: mismatchedKeyId }, { now: NOW, policy })).code).toBe('integrity')

    const prefixPolicy = parsePolicySnapshot(sample('sample/policy/distribution.json'))
    expect(prefixPolicy.ok).toBe(true)
    const policyBytes = sample('sample/policy/distribution.json')
    expect(failed(validatePolicyFile(
      bytes(policyBytes.toString('utf8').replace('"sequence":1', '"sequence":1,"sequence":1')),
      sample('sample/policy/distribution.sig.json'), { now: NOW, publicKey: policyKey.publicKey },
    )).code).toBe('invalid')
    expect(failed(validatePolicyFile(
      bytes(policyBytes.toString('utf8').replace('"format":1', '"format":1,"extra":true')),
      sample('sample/policy/distribution.sig.json'), { now: NOW, publicKey: policyKey.publicKey },
    )).code).toBe('invalid')
    expect(failed(validatePolicyFile(
      policyBytes, bytes(sample('sample/policy/distribution.sig.json').toString('utf8').replace('"Ed25519"', '"none"')),
      { now: NOW, publicKey: policyKey.publicKey },
    )).code).toBe('invalid')
  })

  it('enforces byte limits, strict UTF-8, nested depth and the distribution manifest subset', () => {
    const base = packed()
    const policy = makePolicy(base.release, base.releaseDigest)
    const manifest = fileBytes(base, `${base.prefix}.manifest.json`)
    const release = fileBytes(base, `${base.prefix}.release.json`)
    const sig = fileBytes(base, `${base.prefix}.sig.json`)

    expect(failed(validateReleaseGroup({
      manifest, release: bytes(release.toString('utf8').padEnd(262144)), signature: sig,
    }, { now: NOW, policy })).code).toBe('integrity')
    expect(failed(validateReleaseGroup({
      manifest, release: new Uint8Array(4 * 262144 + 1), signature: sig,
    }, { now: NOW, policy })).code).toBe('too_large')
    expect(failed(validateReleaseGroup({
      manifest, release: bytes(' '.repeat(262145)), signature: sig,
    }, { now: NOW, policy })).code).toBe('too_large')
    expect(failed(validateReleaseGroup({
      manifest, release: Uint8Array.of(0xc0, 0xaf), signature: sig,
    }, { now: NOW, policy })).code).toBe('invalid')
    expect(failed(validateReleaseGroup({
      manifest, release: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), release]), signature: sig,
    }, { now: NOW, policy })).code).toBe('invalid')
    expect(failed(validateReleaseGroup({
      manifest, release: bytes('['.repeat(9) + ']'.repeat(9)), signature: sig,
    }, { now: NOW, policy })).code).toBe('too_large')

    for (const bad of [
      manifestWith({ kind: 'query', entry: 'symbols.lookup', permissions: ['symbols.read'] }),
      manifestWith({ permissions: ['symbols.read'] }),
      manifestWith({ entry: '<b>Example</b>' }),
      manifestWith({ entry: 'javascript:alert' }),
      manifestWith({ entry: '../secret' }),
      manifestWith({ entry: 'npm install' }),
    ]) {
      expect(failed(validateManifestBytes(bad)).code).toBe('invalid')
    }
    expect(failed(validateManifestBytes(manifestWith({}, { id: 'wiki-search' }))).code).toBe('denied')
    expect(failed(validateManifestBytes(manifestWith({ optional: [{ name: 'symbols.read', version: 1 }] }))).code).toBe('denied')
    expect(validateManifestBytes(manifestWith({ kind: 'skill', entry: 'Guide' })).ok).toBe(true)
  })
})

describe('plugin SDK policy file group', () => {
  const policyBytes = sample('sample/policy/distribution.json')
  const policySig = sample('sample/policy/distribution.sig.json')
  const policy = value(parsePolicySnapshot(policyBytes))

  it('validates the signed sample policy and rejects tamper, expiry, key and domain errors', () => {
    const validated: ValidatedPolicy = value(validatePolicyFile(policyBytes, policySig, {
      now: NOW, publicKey: policyKey.publicKey, keyId: policyKey.keyId,
      delegationDigest: policy.delegationDigest, domain: 'lab',
    }))
    expect(validated.digest).toBe(sha256Hex(policyBytes))
    expect(validated.policy.keyId).toBe(policyKey.keyId)

    const tampered = bytes(policyBytes.toString('utf8').replace('"domain":"lab"', '"domain":"lac"'))
    expect(failed(validatePolicyFile(tampered, policySig, { now: NOW, publicKey: policyKey.publicKey })).code).toBe('integrity')
    expect(failed(validatePolicyFile(policyBytes, policySig, { now: EXPIRES, publicKey: policyKey.publicKey })).code).toBe('stale')
    expect(failed(validatePolicyFile(policyBytes, policySig, { now: PUBLISHED - 1, publicKey: policyKey.publicKey })).code).toBe('stale')
    expect(failed(validatePolicyFile(policyBytes, policySig, { now: NOW, publicKey: policyKey.publicKey, domain: 'other' })).code).toBe('denied')
    expect(failed(validatePolicyFile(policyBytes, policySig, { now: NOW, publicKey: policyKey.publicKey, keyId: releaseKey.keyId })).code).toBe('denied')
    expect(failed(validatePolicyFile(policyBytes, policySig, { now: NOW, publicKey: policyKey.publicKey, delegationDigest: '0'.repeat(64) })).code).toBe('integrity')
    expect(failed(validatePolicyFile(policyBytes, policySig, { now: NOW, publicKey: releaseKey.publicKey })).code).toBe('integrity')
    const badSig = bytes(policySig.toString('utf8').replace('"alg":"Ed25519"', '"alg":"Ed25519","alg":"Ed25519"'))
    expect(failed(validatePolicyFile(policyBytes, badSig, { now: NOW, publicKey: policyKey.publicKey })).code).toBe('invalid')
  })
})

describe('plugin SDK checksums', () => {
  it('generates deterministic sorted LF manifests without self and rejects malformed input', () => {
    const files = {
      'z.release.json': bytes('release'),
      'a.manifest.json': bytes('manifest'),
      'm.sig.json': bytes('sig'),
    }
    const first = value(buildSha256Sums(files, { self: 'x.SHA256SUMS.txt' }))
    const second = value(buildSha256Sums(Object.entries(files).reverse().map(([name, entry]) => ({ name, bytes: entry }))))
    expect(first.text).toBe(second.text)
    expect(first.text.endsWith('\n')).toBe(true)
    expect(first.text.includes('\r')).toBe(false)
    expect(first.entries.map(entry => entry.name)).toEqual(['a.manifest.json', 'm.sig.json', 'z.release.json'])
    expect(first.text).toMatch(/^[0-9a-f]{64} {2}a\.manifest\.json\n[0-9a-f]{64} {2}m\.sig\.json\n[0-9a-f]{64} {2}z\.release\.json\n$/)
    expect(first.text).toBe(first.text.toLowerCase())

    expect(failed(buildSha256Sums({ 'a.SHA256SUMS.txt': bytes('x') })).code).toBe('invalid')
    expect(failed(buildSha256Sums({ '../a': bytes('x') })).code).toBe('invalid')
    expect(failed(buildSha256Sums({ 'dir/a': bytes('x') })).code).toBe('invalid')
    expect(failed(buildSha256Sums({ a: bytes('x') }, { self: 'a' })).code).toBe('conflict')
    expect(failed(buildSha256Sums([
      { name: 'a', bytes: bytes('x') }, { name: 'a', bytes: bytes('y') },
    ])).code).toBe('conflict')

    const parsed = value(parseSha256Sums(first.text))
    expect(parsed.entries).toEqual(first.entries)
    expect(failed(parseSha256Sums(first.text.replace('\n', '\r\n'))).code).toBe('invalid')
    expect(failed(parseSha256Sums(first.text.slice(0, -1))).code).toBe('invalid')
    expect(failed(parseSha256Sums(first.text.replace(/[0-9a-f]{64}/, match => match.toUpperCase()))).code).toBe('invalid')
    const lines = first.text.trimEnd().split('\n')
    expect(failed(parseSha256Sums(`${[lines[1], lines[0], lines[2]].join('\n')}\n`)).code).toBe('invalid')
    expect(failed(parseSha256Sums(`${[lines[0], lines[0]].join('\n')}\n`)).code).toBe('invalid')
    expect(failed(parseSha256Sums(`${first.text}${'0'.repeat(64)}  x.SHA256SUMS.txt\n`)).code).toBe('invalid')
    expect(failed(parseSha256Sums(`${'0'.repeat(64)}  ../evil.txt\n`)).code).toBe('invalid')

    expect(value(verifySha256Sums(first.text, files, { exact: true }))).toEqual(first.entries)
    expect(failed(verifySha256Sums(first.text, { ...files, 'a.manifest.json': bytes('changed') }, { exact: true })).code).toBe('integrity')
    expect(failed(verifySha256Sums(first.text, { ...files, 'extra.txt': bytes('extra') }, { exact: true })).code).toBe('conflict')
  })
})

describe('plugin SDK verify', () => {
  const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), bytes('fixture-zip-bytes')])
  const sdkKey = fixtureKey('sdk')
  const delegationDigest = 'b'.repeat(64)
  const prefix = 'AIO_plugin-sdk_1.0.0_trial'
  const output = tempDir()
  const packedSdk = value(packSdk({
    outputDirectory: output,
    zipBytes: zip,
    sdkVersion: '1.0.0',
    channel: 'trial',
    signingKey: sdkKey,
    delegationDigest,
    issuedAt: ISSUED,
    expiresAt: EXPIRES,
  }))
  writeFileSync(join(output, packedSdk.filename), zip)
  const files: SdkArtifactFiles = {
    prefix,
    zip,
    descriptor: Buffer.from(packedSdk.files.find(file => file.name === `${prefix}.sdk.json`)!.bytes),
    signature: Buffer.from(packedSdk.files.find(file => file.name === `${prefix}.sdk.sig.json`)!.bytes),
    sums: Buffer.from(packedSdk.files.find(file => file.name === `${prefix}.SHA256SUMS.txt`)!.bytes),
  }
  const trust: SdkTrust = {
    publicKey: sdkKey.publicKey,
    keyId: sdkKey.keyId,
    delegationDigest,
    sdkVersion: '1.0.0',
    channel: 'trial',
    zipDigest: sha256Hex(zip),
    now: NOW,
    revokedKeyIds: [],
    revokedDelegations: [],
  }

  it('verifies the signed SDK package, ZIP bytes and SHA256SUMS from directory or bytes', () => {
    const verified: VerifiedSdk = value(verifySdkArtifact(files, trust))
    expect(verified.prefix).toBe(prefix)
    expect(verified.descriptor.filename).toBe(`${prefix}.zip`)
    expect(verified.zipDigest).toBe(sha256Hex(zip))
    expect(value(verifySdkDirectory(output, prefix, trust)).zipDigest).toBe(sha256Hex(zip))
    expect(packedSdk.checksums.map(entry => entry.name)).toEqual([`${prefix}.zip`])
  })

  it('rejects missing trusted digest, wrong channel, version, delegation, key, revocation and expiry', () => {
    const { zipDigest: _missing, ...withoutDigest } = trust
    expect(failed(verifySdkArtifact(files, withoutDigest as SdkTrust)).code).toBe('denied')
    expect(failed(verifySdkArtifact(files, { ...trust, zipDigest: '' })).code).toBe('denied')
    expect(failed(verifySdkArtifact(files, { ...trust, channel: 'stable' })).code).toBe('denied')
    expect(failed(verifySdkArtifact(files, { ...trust, sdkVersion: '1.0.1' })).code).toBe('denied')
    expect(failed(verifySdkArtifact(files, { ...trust, delegationDigest: 'c'.repeat(64) })).code).toBe('denied')
    expect(failed(verifySdkArtifact(files, { ...trust, keyId: 'd'.repeat(64) })).code).toBe('denied')
    expect(failed(verifySdkArtifact(files, { ...trust, revokedKeyIds: [sdkKey.keyId] })).code).toBe('denied')
    expect(failed(verifySdkArtifact(files, { ...trust, revokedDelegations: [delegationDigest] })).code).toBe('denied')
    expect(failed(verifySdkArtifact(files, { ...trust, now: EXPIRES })).code).toBe('stale')
    expect(failed(verifySdkArtifact(files, { ...trust, now: ISSUED - 1 })).code).toBe('stale')
    expect(failed(verifySdkArtifact(files, {
      ...trust, now: NOW + 1, authorization: { validFrom: NOW, expiresAt: NOW + 1 },
    })).code).toBe('stale')
  })

  it('rejects descriptor tamper, signature tamper, unknown algorithm, unknown field and ZIP tamper', () => {
    const descriptorText = Buffer.from(files.descriptor).toString('utf8')
    const tamperedDescriptor = bytes(descriptorText.replace('"issuedAt":1799999995000', '"issuedAt":1799999995001'))
    expect(failed(verifySdkArtifact({ ...files, descriptor: tamperedDescriptor }, trust)).code).toBe('integrity')

    const sigObject = JSON.parse(Buffer.from(files.signature).toString('utf8')) as ReleaseSignature
    const tamperedSig = bytes(JSON.stringify({ ...sigObject, signature: flipBase64Byte(sigObject.signature) }))
    expect(failed(verifySdkArtifact({ ...files, signature: tamperedSig }, trust)).code).toBe('integrity')

    const unknownAlg = bytes(Buffer.from(files.signature).toString('utf8').replace('"Ed25519"', '"Ed448"'))
    expect(failed(verifySdkArtifact({ ...files, signature: unknownAlg }, trust)).code).toBe('invalid')

    const unknownField = bytes(`${descriptorText.slice(0, -1)},"extra":true}`)
    expect(failed(verifySdkArtifact({ ...files, descriptor: unknownField }, trust)).code).toBe('invalid')
    const duplicateKey = bytes(descriptorText.replace('"format":1', '"format":1,"format":1'))
    expect(failed(verifySdkArtifact({ ...files, descriptor: duplicateKey }, trust)).code).toBe('invalid')

    const tamperedZip = Buffer.from(zip)
    tamperedZip[4] ^= 0xff
    expect(failed(verifySdkArtifact({ ...files, zip: tamperedZip }, trust)).code).toBe('integrity')
    expect(failed(verifySdkArtifact({ ...files, zip: Buffer.concat([zip, Buffer.from([0])]) }, trust)).code).toBe('integrity')

    const otherSignature = value(signDetached('sdk', files.descriptor, otherKey))
    expect(failed(verifySdkArtifact({ ...files, signature: bytes(JSON.stringify(otherSignature)) }, trust)).code).toBe('integrity')

    const sumsText = Buffer.from(files.sums).toString('utf8')
    const badSums = bytes(sumsText.replace(/^[0-9a-f]/, char => (char === '0' ? '1' : '0')))
    expect(failed(verifySdkArtifact({ ...files, sums: badSums }, trust)).code).toBe('integrity')
    expect(failed(verifySdkArtifact({ ...files, sums: bytes(sumsText.replace('\n', '\r\n')) }, trust)).code).toBe('invalid')
    expect(failed(verifySdkArtifact({ ...files, prefix: 'AIO_plugin-sdk_1.0.0_stable' }, trust)).code).toBe('conflict')
  })
})

describe('plugin SDK sample and boundaries', () => {
  it('ships a fixture-only sample that validates offline without host code', () => {
    const policyBytes = sample('sample/policy/distribution.json')
    const policySig = sample('sample/policy/distribution.sig.json')
    const parsedPolicy = value(parsePolicySnapshot(policyBytes))
    const validatedPolicy = value(validatePolicyFile(policyBytes, policySig, {
      now: NOW, publicKey: policyKey.publicKey, keyId: policyKey.keyId, delegationDigest: parsedPolicy.delegationDigest,
    }))
    const manifest = sample('sample/package/AIO_plugin_acme_reader_1.0.0_any-any-none_trial.manifest.json')
    const release = sample('sample/package/AIO_plugin_acme_reader_1.0.0_any-any-none_trial.release.json')
    const sig = sample('sample/package/AIO_plugin_acme_reader_1.0.0_any-any-none_trial.sig.json')
    const sums = sample('sample/package/AIO_plugin_acme_reader_1.0.0_any-any-none_trial.SHA256SUMS.txt')
    const validated: ValidatedRelease = value(validateReleaseGroup(
      { manifest, release, signature: sig },
      { now: NOW, policy: validatedPolicy.policy, expected: { sourceId: 'lab', channel: 'trial', target: { os: 'any', arch: 'any', abi: 'none' } } },
    ))
    expect(validated.manifest.publisher).toBe('acme')
    expect(validated.manifest.id).toBe('reader')
    expect(value(verifySha256Sums(sums, [
      { name: `${SAMPLE_PREFIX}.manifest.json`, bytes: manifest },
      { name: `${SAMPLE_PREFIX}.release.json`, bytes: release },
      { name: `${SAMPLE_PREFIX}.sig.json`, bytes: sig },
    ], { exact: true })).length).toBe(3)

    expect(releaseKey.testOnly).toBe(true)
    expect(policyKey.testOnly).toBe(true)
    expect(releaseKey.keyId).not.toBe(policyKey.keyId)
    expect(failed(validateTestSigningKey({ ...releaseKey, testOnly: false })).code).toBe('denied')
    expect(failed(validateTestSigningKey({ ...releaseKey, keyId: policyKey.keyId })).code).toBe('integrity')
    expect(failed(validateTestSigningKey({ ...releaseKey, privateKey: policyKey.privateKey })).code).toBe('integrity')
    expect(sample('README.md').toString('utf8')).toContain('仅夹具有效')
    expect(sample('README.md').toString('utf8')).toContain('testOnly')
  })

  it('keeps the SDK free of host imports, network code, exec hooks and production private keys', () => {
    const sources = [
      'types.ts', 'result.ts', 'strict.ts', 'sign.ts', 'checksums.ts', 'descriptor.ts', 'subset.ts',
      'validate.ts', 'pack.ts', 'verify.ts', 'cli.ts', 'index.ts', 'bin/aio-plugin-sdk.mjs',
    ]
    const allowed = (specifier: string) => specifier.startsWith('node:') || specifier.startsWith('./') ||
      specifier.startsWith('../contracts/plugins/') || specifier === '../cli.ts'
    for (const file of sources) {
      const text = sample(file).toString('utf8')
      for (const match of text.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
        expect(allowed(match[1]), `${file} imports ${match[1]}`).toBe(true)
      }
      expect(text.includes('child_process'), file).toBe(false)
      expect(text.includes('fetch('), file).toBe(false)
      expect(text.includes('BEGIN PRIVATE KEY'), file).toBe(false)
      expect(text.includes('https://'), file).toBe(false)
    }
    const everything = (dir: string, out: string[] = []): string[] => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) everything(path, out)
        else out.push(path)
      }
      return out
    }
    for (const key of [releaseKey, policyKey]) {
      for (const file of everything(sdkDir)) {
        if (file.includes(`${join('sample', 'keys')}`)) continue
        const content = existsSync(file) ? readFileSync(file).toString('utf8') : ''
        expect(content.includes(key.privateKey), file).toBe(false)
      }
    }
    const keyFiles = readdirSync(join(sdkDir, 'sample', 'keys')).filter(name => name.endsWith('.json'))
    expect(keyFiles.length).toBe(2)
    for (const name of keyFiles) {
      const parsed = JSON.parse(readFileSync(join(sdkDir, 'sample', 'keys', name), 'utf8')) as TestSigningKey
      expect(parsed.testOnly).toBe(true)
    }
  })
})

describe('plugin SDK CLI', () => {
  it('packs, validates and verifies the sample package through the offline CLI entry', () => {
    const output = tempDir()
    const logs: string[] = []
    const io = { stdout: (text: string) => logs.push(text), stderr: (text: string) => logs.push(text) }
    const code = runCli([
      'pack', join(sdkDir, 'sample/input'), output, '--source', 'lab', '--channel', 'trial',
      '--target', 'any-any-none', '--key', join(sdkDir, 'sample/keys/TEST-ONLY-fixture-release-key.json'),
      '--issued-at', String(ISSUED), '--expires-at', String(EXPIRES), '--host-api', '1-2',
      '--interfaces', JSON.stringify(INTERFACES), '--extensions', JSON.stringify({ color: 'blue' }),
    ], io)
    expect(code).toBe(0)
    expect(JSON.parse(logs[0]).ok).toBe(true)
    for (const suffix of ['manifest.json', 'release.json', 'sig.json', 'SHA256SUMS.txt']) {
      expect(readFileSync(join(output, `${SAMPLE_PREFIX}.${suffix}`))).toEqual(
        sample(`sample/package/${SAMPLE_PREFIX}.${suffix}`),
      )
    }
    logs.length = 0
    expect(runCli([
      'validate', 'release',
      join(output, `${SAMPLE_PREFIX}.manifest.json`), join(output, `${SAMPLE_PREFIX}.release.json`),
      join(output, `${SAMPLE_PREFIX}.sig.json`), join(sdkDir, 'sample/policy/distribution.json'),
      '--now', String(NOW), '--source', 'lab', '--channel', 'trial', '--target', 'any-any-none',
    ], io)).toBe(0)
    expect(JSON.parse(logs[0]).ok).toBe(true)
    expect(runCli([
      'verify', 'sums', join(output, `${SAMPLE_PREFIX}.SHA256SUMS.txt`),
      join(output, `${SAMPLE_PREFIX}.manifest.json`), join(output, `${SAMPLE_PREFIX}.release.json`),
      join(output, `${SAMPLE_PREFIX}.sig.json`),
    ], io)).toBe(0)
    expect(JSON.parse(logs[0]).ok).toBe(true)
    expect(runCli(['validate', 'release'], io)).toBe(1)
  })
})
