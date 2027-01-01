import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { parseRelease, parseReleaseSignature } from '../contracts/plugins/distribution'
import { buildSha256Sums, isSafeFileName, writeDeterministicFiles } from './checksums'
import { createSdkDescriptor, sdkFilename, sdkPrefix } from './descriptor'
import { fail, ok } from './result'
import { sha256Hex, signDetached, validateTestSigningKey } from './sign'
import { isChannel, isDigest, isIdentifier, isRecord, isSafeInteger, isVersion } from './strict'
import { validateManifestBytes } from './subset'
import {
  MAX_JSON_BYTES, SDK_VERSION, type HostApiRange, type Interfaces, type PackReleaseOptions,
  type PackSdkOptions, type PackedFile, type Release, type ReleasePackResult,
  type SdkPackResult, type SdkResult, type Target,
} from './types'

function targetParts(value: unknown): SdkResult<Target> {
  if (!isRecord(value) || typeof value.os !== 'string' || typeof value.arch !== 'string' || typeof value.abi !== 'string') {
    return fail('invalid', 'Invalid target')
  }
  if (value.os.length > 16 || value.arch.length > 16 || value.abi.length > 16) return fail('invalid', 'Invalid target')
  return ok({ os: value.os, arch: value.arch, abi: value.abi } as Target)
}

function rangeParts(value: unknown): SdkResult<HostApiRange> {
  if (!isRecord(value) || !isSafeInteger(value.min, 1) || !isSafeInteger(value.max, 1)) {
    return fail('invalid', 'Invalid hostApiRange')
  }
  return ok({ min: value.min, max: value.max })
}

function normalizeVersions(value: unknown): SdkResult<Record<string, number[]>> {
  if (!isRecord(value)) return fail('invalid', 'Invalid interface versions')
  const result: Record<string, number[]> = {}
  for (const name of Object.keys(value).sort()) {
    const list = value[name]
    if (!Array.isArray(list)) return fail('invalid', `Invalid versions for ${name}`)
    result[name] = [...list] as number[]
  }
  return ok(result)
}

function normalizeInterfaces(value: unknown): SdkResult<Interfaces> {
  if (!isRecord(value)) return fail('invalid', 'Invalid interfaces')
  const result: Interfaces = {}
  for (const key of Object.keys(value).sort()) {
    const entry = value[key]
    if (!isRecord(entry)) return fail('invalid', `Invalid interface ${key}`)
    const methods = normalizeVersions(entry.methods)
    if (!methods.ok) return methods
    const events = normalizeVersions(entry.events)
    if (!events.ok) return events
    result[key] = { methods: methods.value, events: events.value }
  }
  return ok(result)
}

function jsonBytes(value: unknown): SdkResult<Buffer> {
  try {
    return ok(Buffer.from(JSON.stringify(value), 'utf8'))
  } catch {
    return fail('invalid', 'Value is not serializable JSON')
  }
}

function readManifest(inputDirectory: string, manifestFile: string): SdkResult<Uint8Array> {
  let directory
  try {
    directory = lstatSync(inputDirectory)
  } catch {
    return fail('unavailable', 'Input directory is not accessible')
  }
  if (!directory.isDirectory() || directory.isSymbolicLink()) return fail('invalid', 'Input must be a regular directory')
  let entries: string[]
  try {
    entries = readdirSync(inputDirectory).sort()
  } catch {
    return fail('unavailable', 'Cannot list input directory')
  }
  if (entries.length !== 1 || entries[0] !== manifestFile) {
    return fail('invalid', 'Input directory must contain only the manifest file')
  }
  const path = join(inputDirectory, manifestFile)
  let link
  try {
    link = lstatSync(path)
  } catch {
    return fail('unavailable', 'Cannot read manifest')
  }
  if (!link.isFile() || link.isSymbolicLink()) return fail('invalid', 'Manifest must be a regular file')
  let fd: number | undefined
  try {
    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
    fd = openSync(path, constants.O_RDONLY | noFollow)
    const info = fstatSync(fd)
    if (!info.isFile() || info.isSymbolicLink() || info.dev !== link.dev || info.ino !== link.ino) {
      return fail('invalid', 'Manifest must be a regular file')
    }
    if (info.size > MAX_JSON_BYTES) return fail('too_large', 'Manifest is too large')
    const bytes = Buffer.allocUnsafe(info.size)
    let offset = 0
    while (offset < bytes.byteLength) {
      const count = readSync(fd, bytes, offset, bytes.byteLength - offset, null)
      if (count <= 0) return fail('unavailable', 'Cannot read manifest')
      offset += count
    }
    const extra = Buffer.allocUnsafe(1)
    if (readSync(fd, extra, 0, 1, null) > 0) return fail('too_large', 'Manifest is too large')
    return ok(bytes)
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error &&
      (error.code === 'ELOOP' || error.code === 'EMLINK')) {
      return fail('invalid', 'Manifest must be a regular file')
    }
    return fail('unavailable', 'Cannot read manifest')
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close failures after read completes.
      }
    }
  }
}

// Offline pack: input directory with one manifest.json -> .manifest/.release/.sig + SHA256SUMS.
export function packRelease(options: PackReleaseOptions): SdkResult<ReleasePackResult> {
  if (!options || !isRecord(options)) return fail('invalid', 'Invalid pack options')
  if (!isIdentifier(options.sourceId)) return fail('invalid', 'Invalid sourceId')
  if (!isChannel(options.channel)) return fail('invalid', 'Unknown channel')
  if (!isSafeInteger(options.issuedAt) || !isSafeInteger(options.expiresAt) || options.issuedAt >= options.expiresAt) {
    return fail('invalid', 'Invalid validity interval')
  }
  const sdkVersion = options.sdkVersion ?? SDK_VERSION
  if (!isVersion(sdkVersion)) return fail('invalid', 'Invalid sdkVersion')
  if (typeof options.inputDirectory !== 'string' || typeof options.outputDirectory !== 'string') {
    return fail('invalid', 'Invalid directories')
  }
  const key = validateTestSigningKey(options.signingKey)
  if (!key.ok) return key
  const manifestFile = options.manifestFile ?? 'manifest.json'
  if (!isSafeFileName(manifestFile)) return fail('invalid', 'Invalid manifest file name')
  const target = targetParts(options.target)
  if (!target.ok) return target
  const range = rangeParts(options.hostApiRange)
  if (!range.ok) return range
  const interfaces = normalizeInterfaces(options.interfaces)
  if (!interfaces.ok) return interfaces
  const manifestBytes = readManifest(options.inputDirectory, manifestFile)
  if (!manifestBytes.ok) return manifestBytes
  const manifest = validateManifestBytes(manifestBytes.value)
  if (!manifest.ok) return manifest

  const contributionIds = manifest.value.contributions.map(part => part.id).sort()
  const interfaceIds = Object.keys(interfaces.value).sort()
  if (contributionIds.length !== interfaceIds.length || contributionIds.some((id, index) => id !== interfaceIds[index])) {
    return fail('invalid', 'Interfaces must match manifest contributions')
  }
  const prefix = `AIO_plugin_${manifest.value.publisher}_${manifest.value.id}_${manifest.value.version}_` +
    `${target.value.os}-${target.value.arch}-${target.value.abi}_${options.channel}`
  if (!isSafeFileName(prefix)) return fail('invalid', 'Invalid artifact prefix')

  const release: Release = {
    format: 1,
    sourceId: options.sourceId,
    publisher: manifest.value.publisher,
    id: manifest.value.id,
    version: manifest.value.version,
    target: { os: target.value.os, arch: target.value.arch, abi: target.value.abi } as Target,
    sha256: sha256Hex(manifestBytes.value),
    byteLength: manifestBytes.value.byteLength,
    keyId: key.value.keyId,
    issuedAt: options.issuedAt,
    expiresAt: options.expiresAt,
    manifestVersion: 1,
    sdkVersion,
    hostApiRange: { min: range.value.min, max: range.value.max },
    interfaces: interfaces.value,
    extensions: options.extensions ?? {},
    critical: options.critical ?? [],
  }
  const releaseBytes = jsonBytes(release)
  if (!releaseBytes.ok) return releaseBytes
  const checkedRelease = parseRelease(releaseBytes.value)
  if (!checkedRelease.ok) return fail(checkedRelease.code, 'Generated release is invalid')
  const releaseValue = checkedRelease.value
  const signature = signDetached('release', releaseBytes.value, key.value)
  if (!signature.ok) return signature
  const sigBytes = jsonBytes({ alg: 'Ed25519', keyId: signature.value.keyId, signature: signature.value.signature })
  if (!sigBytes.ok) return sigBytes
  const checkedSignature = parseReleaseSignature(sigBytes.value)
  if (!checkedSignature.ok) return fail(checkedSignature.code, 'Generated signature is invalid')

  const manifestName = `${prefix}.manifest.json`
  const releaseName = `${prefix}.release.json`
  const sigName = `${prefix}.sig.json`
  const sums = buildSha256Sums([
    { name: manifestName, bytes: manifestBytes.value },
    { name: releaseName, bytes: releaseBytes.value },
    { name: sigName, bytes: sigBytes.value },
  ])
  if (!sums.ok) return sums
  const files: PackedFile[] = [
    { name: manifestName, bytes: manifestBytes.value },
    { name: releaseName, bytes: releaseBytes.value },
    { name: sigName, bytes: sigBytes.value },
    { name: `${prefix}.SHA256SUMS.txt`, bytes: Buffer.from(sums.value.text, 'utf8') },
  ]
  const written = writeDeterministicFiles(options.outputDirectory, files)
  if (!written.ok) return written
  return ok({
    prefix,
    files,
    manifest: manifest.value,
    release: releaseValue,
    signature: checkedSignature.value,
    releaseDigest: sha256Hex(releaseBytes.value),
    checksums: sums.value.entries,
  })
}

// Offline SDK pack: produce <prefix>.sdk.json, <prefix>.sdk.sig.json and SHA256SUMS for the ZIP.
export function packSdk(options: PackSdkOptions): SdkResult<SdkPackResult> {
  if (!options || !isRecord(options)) return fail('invalid', 'Invalid SDK pack options')
  if (!(options.zipBytes instanceof Uint8Array) || !options.zipBytes.byteLength) return fail('invalid', 'Expected ZIP bytes')
  if (!isVersion(options.sdkVersion)) return fail('invalid', 'Invalid sdkVersion')
  if (!isChannel(options.channel)) return fail('invalid', 'Unknown channel')
  if (!isDigest(options.delegationDigest)) return fail('invalid', 'Invalid delegation digest')
  if (!isSafeInteger(options.issuedAt) || !isSafeInteger(options.expiresAt) || options.issuedAt >= options.expiresAt) {
    return fail('invalid', 'Invalid validity interval')
  }
  if (typeof options.outputDirectory !== 'string') return fail('invalid', 'Invalid output directory')
  const key = validateTestSigningKey(options.signingKey)
  if (!key.ok) return key
  const filename = options.filename ?? sdkFilename(options.sdkVersion, options.channel)
  if (filename !== sdkFilename(options.sdkVersion, options.channel) || !isSafeFileName(filename)) {
    return fail('conflict', 'SDK filename does not match version and channel')
  }
  const prefix = sdkPrefix(options.sdkVersion, options.channel)
  const descriptor = createSdkDescriptor({
    sdkVersion: options.sdkVersion,
    channel: options.channel,
    filename,
    byteLength: options.zipBytes.byteLength,
    zipDigest: sha256Hex(options.zipBytes),
    keyId: key.value.keyId,
    delegationDigest: options.delegationDigest,
    issuedAt: options.issuedAt,
    expiresAt: options.expiresAt,
  })
  if (!descriptor.ok) return descriptor
  const descriptorBytes = jsonBytes(descriptor.value)
  if (!descriptorBytes.ok) return descriptorBytes
  const signature = signDetached('sdk', descriptorBytes.value, key.value)
  if (!signature.ok) return signature
  const sigBytes = jsonBytes({ alg: 'Ed25519', keyId: signature.value.keyId, signature: signature.value.signature })
  if (!sigBytes.ok) return sigBytes
  const checkedSignature = parseReleaseSignature(sigBytes.value)
  if (!checkedSignature.ok) return fail(checkedSignature.code, 'Generated SDK signature is invalid')
  const sums = buildSha256Sums([{ name: filename, bytes: options.zipBytes }])
  if (!sums.ok) return sums
  const files: PackedFile[] = [
    { name: `${prefix}.sdk.json`, bytes: descriptorBytes.value },
    { name: `${prefix}.sdk.sig.json`, bytes: sigBytes.value },
    { name: `${prefix}.SHA256SUMS.txt`, bytes: Buffer.from(sums.value.text, 'utf8') },
  ]
  const written = writeDeterministicFiles(options.outputDirectory, files)
  if (!written.ok) return written
  return ok({
    prefix,
    filename,
    files,
    descriptor: descriptor.value,
    signature: checkedSignature.value,
    checksums: sums.value.entries,
  })
}
