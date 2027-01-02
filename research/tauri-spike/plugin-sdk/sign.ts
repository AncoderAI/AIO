import { createHash, createPrivateKey, createPublicKey, sign as signBytes, verify as verifyBytes } from 'node:crypto'
import { fail, ok } from './result'
import { exactFields, isDigest, strictJsonBytes } from './strict'
import { SIGNATURE_DOMAINS, type ReleaseSignature, type SdkResult, type SignatureDomain, type TestSigningKey } from './types'

export const SPKI_PREFIX = '302a300506032b6570032100'
export const PKCS8_PREFIX = '302e020100300506032b657004220420'
export const MAX_KEY_FILE_BYTES = 4096

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export function domainMessage(domain: SignatureDomain, raw: Uint8Array): Buffer {
  const name = SIGNATURE_DOMAINS[domain]
  return Buffer.concat([Buffer.from(`${name}\0`, 'utf8'), Buffer.from(raw)])
}

export function canonicalBase64(value: string): Buffer | undefined {
  const decoded = Buffer.from(value, 'base64')
  return decoded.toString('base64') === value ? decoded : undefined
}

export function parseSpkiPublicKey(encoded: unknown): SdkResult<{ keyId: string; der: Buffer }> {
  if (typeof encoded !== 'string' || !encoded || encoded.length > 256) return fail('invalid', 'Invalid public key')
  const der = canonicalBase64(encoded)
  if (!der || der.length !== 44 || der.subarray(0, 12).toString('hex') !== SPKI_PREFIX) {
    return fail('invalid', 'Expected Ed25519 SPKI DER public key')
  }
  return ok({ keyId: sha256Hex(der), der })
}

// Only fixture test keys are accepted; production keys never enter the SDK.
export function validateTestSigningKey(input: unknown): SdkResult<TestSigningKey> {
  const row = exactFields(input, ['testOnly', 'alg', 'keyId', 'publicKey', 'privateKey'])
  if (!row.ok) return row
  const { testOnly, alg, keyId, publicKey, privateKey } = row.value
  if (testOnly !== true) return fail('denied', 'Signing key must be marked testOnly')
  if (alg !== 'Ed25519') return fail('invalid', 'Unsupported key algorithm')
  if (!isDigest(keyId)) return fail('invalid', 'Invalid keyId')
  const spki = parseSpkiPublicKey(publicKey)
  if (!spki.ok) return spki
  if (spki.value.keyId !== keyId) return fail('integrity', 'keyId does not match public key')
  if (typeof privateKey !== 'string' || privateKey.length > 1024) return fail('invalid', 'Invalid private key')
  const pkcs8 = canonicalBase64(privateKey)
  if (!pkcs8 || pkcs8.length !== 48 || pkcs8.subarray(0, 16).toString('hex') !== PKCS8_PREFIX) {
    return fail('invalid', 'Expected Ed25519 PKCS8 DER private key')
  }
  try {
    const derived = createPublicKey(createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' }))
      .export({ format: 'der', type: 'spki' })
    if (derived.toString('base64') !== publicKey) return fail('integrity', 'Private key does not match public key')
  } catch {
    return fail('invalid', 'Invalid private key')
  }
  return ok({ testOnly: true, alg: 'Ed25519', keyId, publicKey, privateKey })
}

export function parseTestSigningKey(bytes: Uint8Array): SdkResult<TestSigningKey> {
  const json = strictJsonBytes(bytes, MAX_KEY_FILE_BYTES, MAX_KEY_FILE_BYTES)
  if (!json.ok) return json
  return validateTestSigningKey(json.value.value)
}

export function signDetached(domain: SignatureDomain, raw: Uint8Array, key: TestSigningKey): SdkResult<ReleaseSignature> {
  const checked = validateTestSigningKey(key)
  if (!checked.ok) return checked
  try {
    const privateKey = createPrivateKey({ key: Buffer.from(key.privateKey, 'base64'), format: 'der', type: 'pkcs8' })
    const signature = signBytes(null, domainMessage(domain, raw), privateKey)
    if (signature.length !== 64) return fail('integrity', 'Unexpected signature length')
    return ok({ alg: 'Ed25519', keyId: key.keyId, signature: signature.toString('base64') })
  } catch {
    return fail('invalid', 'Signing failed')
  }
}

export function parseSignatureObject(value: unknown): SdkResult<ReleaseSignature> {
  const row = exactFields(value, ['alg', 'keyId', 'signature'])
  if (!row.ok) return row
  if (row.value.alg !== 'Ed25519') return fail('invalid', 'Unknown signature algorithm')
  if (!isDigest(row.value.keyId)) return fail('invalid', 'Invalid signature keyId')
  const signature = row.value.signature
  if (typeof signature !== 'string' || !/^[A-Za-z0-9+/]{85}[AQgw]==$/.test(signature)) {
    return fail('invalid', 'Invalid signature encoding')
  }
  const decoded = canonicalBase64(signature)
  if (!decoded || decoded.length !== 64) return fail('invalid', 'Invalid signature encoding')
  return ok({ alg: 'Ed25519', keyId: row.value.keyId, signature })
}

export function verifyDetached(
  domain: SignatureDomain,
  raw: Uint8Array,
  signature: ReleaseSignature,
  publicKey: string,
): SdkResult<true> {
  if (signature.alg !== 'Ed25519') return fail('invalid', 'Unknown signature algorithm')
  const spki = parseSpkiPublicKey(publicKey)
  if (!spki.ok) return spki
  if (signature.keyId !== spki.value.keyId) return fail('integrity', 'Signature keyId does not match public key')
  const decoded = canonicalBase64(signature.signature)
  if (!decoded || decoded.length !== 64) return fail('integrity', 'Invalid signature bytes')
  try {
    const key = createPublicKey({ key: spki.value.der, format: 'der', type: 'spki' })
    const valid = verifyBytes(null, domainMessage(domain, raw), key, decoded)
    if (!valid) return fail('integrity', 'Signature does not match')
  } catch {
    return fail('integrity', 'Signature verification failed')
  }
  return ok(true)
}
