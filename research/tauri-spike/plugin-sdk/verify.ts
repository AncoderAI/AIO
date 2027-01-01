import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { parseReleaseSignature } from '../contracts/plugins/distribution'
import { verifySha256Sums, isSafeFileName } from './checksums'
import { parseSdkDescriptorBytes, sdkPrefix } from './descriptor'
import { fail, ok } from './result'
import { parseSpkiPublicKey, sha256Hex, verifyDetached } from './sign'
import { isChannel, isDigest, isRecord, isSafeInteger, isVersion } from './strict'
import {
  MAX_JSON_BYTES, MAX_JSON_CHARS, type ReleaseSignature, type SdkArtifactFiles, type SdkDescriptor,
  type SdkResult, type SdkTrust, type VerifiedSdk,
} from './types'

const MAX_ZIP_BYTES = 512 * 1024 * 1024

function invalidLimits(bytes: Uint8Array, maxBytes: number, label: string): SdkResult<Uint8Array> {
  if (!(bytes instanceof Uint8Array)) return fail('invalid', `Expected ${label} bytes`)
  if (bytes.byteLength > maxBytes) return fail('too_large', `${label} is too large`)
  return ok(bytes)
}

// §3.3 independent SDK verifier: signature first, then trust anchor, bytes and SHA256SUMS.
export function verifySdkArtifact(files: SdkArtifactFiles, trust: SdkTrust): SdkResult<VerifiedSdk> {
  if (!files || !isRecord(files)) return fail('invalid', 'Invalid SDK artifact')
  if (typeof files.prefix !== 'string' || !isSafeFileName(files.prefix)) return fail('invalid', 'Invalid SDK prefix')
  if (!isRecord(trust) || !isSafeInteger(trust.now)) return fail('invalid', 'Invalid trust anchor')
  if (typeof trust.zipDigest !== 'string' || !isDigest(trust.zipDigest)) {
    return fail('denied', 'Missing or invalid trusted ZIP digest')
  }
  if (typeof trust.publicKey !== 'string' || !isDigest(trust.keyId) || !isDigest(trust.delegationDigest) ||
    !isVersion(trust.sdkVersion) || !isChannel(trust.channel)) {
    return fail('denied', 'Missing trusted SDK authorization')
  }
  if (!Array.isArray(trust.revokedKeyIds) && trust.revokedKeyIds !== undefined) {
    return fail('invalid', 'Invalid revoked key list')
  }
  if (!Array.isArray(trust.revokedDelegations) && trust.revokedDelegations !== undefined) {
    return fail('invalid', 'Invalid revoked delegation list')
  }
  if (trust.authorization !== undefined) {
    if (!isRecord(trust.authorization) || !isSafeInteger(trust.authorization.validFrom) ||
      !isSafeInteger(trust.authorization.expiresAt) || trust.authorization.validFrom >= trust.authorization.expiresAt) {
      return fail('invalid', 'Invalid trust authorization window')
    }
    if (trust.now < trust.authorization.validFrom || trust.now >= trust.authorization.expiresAt) {
      return fail('stale', 'Trusted authorization is not valid at this time')
    }
  }

  const zip = invalidLimits(files.zip, MAX_ZIP_BYTES, 'ZIP')
  if (!zip.ok) return zip
  const descriptorBytes = invalidLimits(files.descriptor, MAX_JSON_BYTES, 'SDK descriptor')
  if (!descriptorBytes.ok) return descriptorBytes
  const signatureBytes = invalidLimits(files.signature, MAX_JSON_BYTES, 'SDK signature')
  if (!signatureBytes.ok) return signatureBytes
  const sumsBytes = invalidLimits(files.sums, MAX_JSON_CHARS, 'SDK checksum manifest')
  if (!sumsBytes.ok) return sumsBytes

  const parsed = parseSdkDescriptorBytes(descriptorBytes.value)
  if (!parsed.ok) return parsed
  const descriptor: SdkDescriptor = parsed.value.descriptor
  const signatureReply = parseReleaseSignature(signatureBytes.value)
  if (!signatureReply.ok) return fail(signatureReply.code, 'Invalid SDK signature')
  const signature: ReleaseSignature = signatureReply.value

  const spki = parseSpkiPublicKey(trust.publicKey)
  if (!spki.ok) return fail('invalid', 'Invalid trusted SDK public key')
  if (spki.value.keyId !== trust.keyId) return fail('denied', 'Trusted keyId does not match trusted public key')
  if (signature.keyId !== descriptor.keyId) return fail('integrity', 'Signature keyId does not match SDK descriptor')
  const verified = verifyDetached('sdk', descriptorBytes.value, signature, trust.publicKey)
  if (!verified.ok) return fail('integrity', verified.message)

  if (trust.revokedKeyIds?.some(id => id === descriptor.keyId || id === trust.keyId)) {
    return fail('denied', 'SDK signing key is revoked')
  }
  if (trust.revokedDelegations?.some(digest => digest === descriptor.delegationDigest || digest === trust.delegationDigest)) {
    return fail('denied', 'SDK delegation is revoked')
  }
  if (descriptor.keyId !== trust.keyId) return fail('denied', 'SDK keyId does not match trusted keyId')
  if (descriptor.channel !== trust.channel) return fail('denied', 'SDK channel does not match trusted channel')
  if (descriptor.sdkVersion !== trust.sdkVersion) return fail('denied', 'SDK version does not match trusted version')
  if (descriptor.delegationDigest !== trust.delegationDigest) {
    return fail('denied', 'SDK delegation digest does not match trusted anchor')
  }
  if (descriptor.zipDigest !== trust.zipDigest) return fail('denied', 'SDK ZIP digest is not the approved digest')
  if (trust.now < descriptor.issuedAt || trust.now >= descriptor.expiresAt) {
    return fail('stale', 'SDK descriptor is not valid at this time')
  }
  if (zip.value.byteLength !== descriptor.byteLength) return fail('integrity', 'SDK ZIP length does not match descriptor')
  const digest = sha256Hex(zip.value)
  if (digest !== descriptor.zipDigest) return fail('integrity', 'SDK ZIP digest does not match descriptor')

  const sums = verifySha256Sums(sumsBytes.value, [{ name: descriptor.filename, bytes: zip.value }], { exact: true })
  if (!sums.ok) return sums
  const expectedPrefix = sdkPrefix(descriptor.sdkVersion, descriptor.channel)
  if (files.prefix !== expectedPrefix) return fail('conflict', 'SDK prefix does not match descriptor')

  return ok({ prefix: expectedPrefix, descriptor, signature, zipDigest: digest })
}

export function readSdkFiles(directory: string, prefix: string): SdkResult<SdkArtifactFiles> {
  if (typeof directory !== 'string' || !directory) return fail('invalid', 'Invalid SDK directory')
  if (!isSafeFileName(prefix)) return fail('invalid', 'Invalid SDK prefix')
  try {
    const info = lstatSync(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) return fail('invalid', 'SDK path must be a regular directory')
  } catch {
    return fail('unavailable', 'SDK directory is not accessible')
  }
  const read = (name: string, max: number): SdkResult<Uint8Array> => {
    const path = join(directory, name)
    let link
    try {
      link = lstatSync(path)
    } catch {
      return fail('unavailable', `Cannot read ${name}`)
    }
    if (!link.isFile() || link.isSymbolicLink()) return fail('invalid', `Not a regular file: ${name}`)
    let fd: number | undefined
    try {
      const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
      fd = openSync(path, constants.O_RDONLY | noFollow)
      const info = fstatSync(fd)
      if (!info.isFile() || info.isSymbolicLink() || info.dev !== link.dev || info.ino !== link.ino) {
        return fail('invalid', `Not a regular file: ${name}`)
      }
      if (info.size > max) return fail('too_large', `File is too large: ${name}`)
      const bytes = Buffer.allocUnsafe(info.size)
      let offset = 0
      while (offset < bytes.byteLength) {
        const count = readSync(fd, bytes, offset, bytes.byteLength - offset, null)
        if (count <= 0) return fail('unavailable', `Cannot read ${name}`)
        offset += count
      }
      const extra = Buffer.allocUnsafe(1)
      if (readSync(fd, extra, 0, 1, null) > 0) return fail('too_large', `File is too large: ${name}`)
      return ok(bytes)
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error &&
        (error.code === 'ELOOP' || error.code === 'EMLINK')) {
        return fail('invalid', `Not a regular file: ${name}`)
      }
      return fail('unavailable', `Cannot read ${name}`)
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
  const zip = read(`${prefix}.zip`, MAX_ZIP_BYTES)
  if (!zip.ok) return zip
  const descriptor = read(`${prefix}.sdk.json`, MAX_JSON_BYTES)
  if (!descriptor.ok) return descriptor
  const signature = read(`${prefix}.sdk.sig.json`, MAX_JSON_BYTES)
  if (!signature.ok) return signature
  const sums = read(`${prefix}.SHA256SUMS.txt`, MAX_JSON_CHARS)
  if (!sums.ok) return sums
  return ok({ prefix, zip: zip.value, descriptor: descriptor.value, signature: signature.value, sums: sums.value })
}

export function verifySdkDirectory(directory: string, prefix: string, trust: SdkTrust): SdkResult<VerifiedSdk> {
  const files = readSdkFiles(directory, prefix)
  if (!files.ok) return files
  return verifySdkArtifact(files.value, trust)
}
