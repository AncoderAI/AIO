import { isSafeFileName } from './checksums'
import { fail, ok } from './result'
import { exactFields, isChannel, isDigest, isSafeInteger, isVersion, strictJsonBytes } from './strict'
import { SDK_FORMAT, type SdkDescriptor, type SdkResult } from './types'

const fields = ['format', 'sdkVersion', 'channel', 'filename', 'byteLength', 'zipDigest', 'keyId', 'delegationDigest', 'issuedAt', 'expiresAt'] as const

export function sdkPrefix(sdkVersion: string, channel: string): string {
  return `AIO_plugin-sdk_${sdkVersion}_${channel}`
}

export function sdkFilename(sdkVersion: string, channel: string): string {
  return `${sdkPrefix(sdkVersion, channel)}.zip`
}

export function parseSdkDescriptorBytes(bytes: Uint8Array): SdkResult<{ descriptor: SdkDescriptor; text: string }> {
  const strict = strictJsonBytes(bytes)
  if (!strict.ok) return strict
  const row = exactFields(strict.value.value, fields)
  if (!row.ok) return row
  const value = row.value
  if (value.format !== SDK_FORMAT) return fail('invalid', 'Unsupported SDK descriptor format')
  if (!isVersion(value.sdkVersion)) return fail('invalid', 'Invalid sdkVersion')
  if (!isChannel(value.channel)) return fail('invalid', 'Unknown channel')
  if (!isSafeFileName(value.filename) || value.filename !== sdkFilename(value.sdkVersion, value.channel)) {
    return fail('invalid', 'Unexpected SDK filename')
  }
  if (!isSafeInteger(value.byteLength, 1) || value.byteLength > Number.MAX_SAFE_INTEGER) {
    return fail('invalid', 'Invalid ZIP byte length')
  }
  if (!isDigest(value.zipDigest) || !isDigest(value.keyId) || !isDigest(value.delegationDigest)) {
    return fail('invalid', 'Invalid SDK digest or keyId')
  }
  if (!isSafeInteger(value.issuedAt) || !isSafeInteger(value.expiresAt) || value.issuedAt >= value.expiresAt) {
    return fail('invalid', 'Invalid SDK validity interval')
  }
  const descriptor: SdkDescriptor = {
    format: 1,
    sdkVersion: value.sdkVersion,
    channel: value.channel,
    filename: value.filename,
    byteLength: value.byteLength,
    zipDigest: value.zipDigest,
    keyId: value.keyId,
    delegationDigest: value.delegationDigest,
    issuedAt: value.issuedAt,
    expiresAt: value.expiresAt,
  }
  return ok({ descriptor, text: strict.value.text })
}

export function createSdkDescriptor(input: Omit<SdkDescriptor, 'format'>): SdkResult<SdkDescriptor> {
  if (!input || typeof input !== 'object') return fail('invalid', 'Invalid SDK descriptor input')
  const descriptor: SdkDescriptor = {
    format: 1,
    sdkVersion: input.sdkVersion,
    channel: input.channel,
    filename: input.filename,
    byteLength: input.byteLength,
    zipDigest: input.zipDigest,
    keyId: input.keyId,
    delegationDigest: input.delegationDigest,
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
  }
  const checked = parseSdkDescriptorBytes(Buffer.from(JSON.stringify(descriptor), 'utf8'))
  return checked.ok ? ok(checked.value.descriptor) : checked
}
