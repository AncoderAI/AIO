import type { DistributionError, Policy, Release, ReleaseSignature } from '../contracts/plugins/distribution'
import type { Contribution, ResourcePackage } from '../contracts/plugins/packages'

export type { Contribution, DistributionError, Policy, Release, ReleaseSignature, ResourcePackage }

// P8 SDK v1. Bump only on an incompatible protocol change; see docs/plugin/P8-DESIGN.md §2.
export const SDK_VERSION = '1.0.0'
export const SDK_FORMAT = 1
export const MAX_JSON_BYTES = 4 * 262144
export const MAX_JSON_CHARS = 262144
export const MAX_DEPTH = 8

// Detached signature domains. Signed bytes are: utf8(domain) || 0x00 || raw file bytes.
export const SIGNATURE_DOMAINS = {
  release: 'aio.plugin.release.v1',
  policy: 'aio.plugin.policy.v1',
  sdk: 'aio.plugin.sdk.v1',
  delegation: 'aio.plugin.delegation.v1',
} as const
export type SignatureDomain = keyof typeof SIGNATURE_DOMAINS

export const CHANNELS = ['trial', 'stable'] as const
export type Channel = (typeof CHANNELS)[number]

export type Target = Release['target']
export type HostApiRange = Release['hostApiRange']
export type Interfaces = Release['interfaces']

export interface SdkSuccess<T> {
  readonly ok: true
  readonly value: T
}

export interface SdkFailure {
  readonly ok: false
  readonly code: DistributionError
  readonly message: string
}

export type SdkResult<T> = SdkSuccess<T> | SdkFailure

// §3.3 `<prefix>.sdk.json`. `zipDigest` is the SHA-256 of the original ZIP bytes.
export interface SdkDescriptor {
  format: 1
  sdkVersion: string
  channel: Channel
  filename: string
  byteLength: number
  zipDigest: string
  keyId: string
  delegationDigest: string
  issuedAt: number
  expiresAt: number
}

// Fixture-only key pair. `testOnly` must be true; SDK tooling validates and never accepts other keys.
export interface TestSigningKey {
  readonly testOnly: true
  readonly alg: 'Ed25519'
  readonly keyId: string
  readonly publicKey: string
  readonly privateKey: string
}

export interface ChecksumEntry {
  readonly name: string
  readonly sha256: string
}

export interface PackedFile {
  readonly name: string
  readonly bytes: Uint8Array
}

// Independent trust anchor supplied by the protected management channel (§3.3).
export interface SdkTrust {
  publicKey: string
  keyId: string
  delegationDigest: string
  sdkVersion: string
  channel: Channel
  zipDigest: string
  now: number
  revokedKeyIds?: readonly string[]
  revokedDelegations?: readonly string[]
  authorization?: { validFrom: number; expiresAt: number }
}

export interface ReleaseExpectation {
  sourceId?: string
  publisher?: string
  id?: string
  version?: string
  target?: Target
  channel?: Channel
  releaseDigest?: string
}

export interface ReleaseValidationOptions {
  now: number
  policy: Policy
  expected?: ReleaseExpectation
}

export interface PolicyValidationOptions {
  now: number
  publicKey: string
  keyId?: string
  delegationDigest?: string
  domain?: string
}

export interface PackReleaseOptions {
  inputDirectory: string
  outputDirectory: string
  sourceId: string
  channel: Channel
  target: Target
  signingKey: TestSigningKey
  issuedAt: number
  expiresAt: number
  hostApiRange: HostApiRange
  interfaces: Interfaces
  extensions?: Record<string, unknown>
  critical?: string[]
  sdkVersion?: string
  manifestFile?: string
}

export interface ReleasePackResult {
  prefix: string
  files: PackedFile[]
  manifest: ResourcePackage
  release: Release
  signature: ReleaseSignature
  releaseDigest: string
  checksums: ChecksumEntry[]
}

export interface PackSdkOptions {
  outputDirectory: string
  zipBytes: Uint8Array
  sdkVersion: string
  channel: Channel
  signingKey: TestSigningKey
  delegationDigest: string
  issuedAt: number
  expiresAt: number
  filename?: string
}

export interface SdkPackResult {
  prefix: string
  filename: string
  files: PackedFile[]
  descriptor: SdkDescriptor
  signature: ReleaseSignature
  checksums: ChecksumEntry[]
}

export interface ValidatedRelease {
  manifest: ResourcePackage
  release: Release
  signature: ReleaseSignature
  manifestDigest: string
  releaseDigest: string
}

export interface ValidatedPolicy {
  policy: Policy
  signature: ReleaseSignature
  digest: string
}

export interface SdkArtifactFiles {
  prefix: string
  zip: Uint8Array
  descriptor: Uint8Array
  signature: Uint8Array
  sums: Uint8Array
}

export interface VerifiedSdk {
  prefix: string
  descriptor: SdkDescriptor
  signature: ReleaseSignature
  zipDigest: string
}
