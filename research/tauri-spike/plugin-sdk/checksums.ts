import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sha256Hex } from './sign'
import { decodeStrictText, isDigest } from './strict'
import { fail, ok } from './result'
import { MAX_JSON_CHARS, type ChecksumEntry, type PackedFile, type SdkResult } from './types'

const SUFFIX = '.SHA256SUMS.txt'
const namePattern = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,254}$/
const linePattern = /^([0-9a-f]{64})  ([A-Za-z0-9][A-Za-z0-9._+-]{0,254})$/

export function isSafeFileName(name: unknown): name is string {
  return typeof name === 'string' && namePattern.test(name) && !name.includes('..')
}

export function isPlainFileName(name: unknown): name is string {
  return isSafeFileName(name) && !name.endsWith(SUFFIX)
}

function collect(files: Record<string, Uint8Array> | readonly PackedFile[]): SdkResult<ChecksumEntry[]> {
  const entries: ChecksumEntry[] = []
  const items = Array.isArray(files)
    ? files.map(file => [file.name, file.bytes] as const)
    : Object.entries(files as Record<string, Uint8Array>)
  for (const [name, bytes] of items) {
    if (!isPlainFileName(name)) return fail('invalid', `Invalid or self-referential file name: ${name}`)
    if (!(bytes instanceof Uint8Array)) return fail('invalid', `Invalid bytes for ${name}`)
    entries.push({ name, sha256: sha256Hex(bytes) })
  }
  if (!entries.length) return fail('invalid', 'At least one file is required')
  if (entries.length > 1024) return fail('too_large', 'Too many files')
  if (new Set(entries.map(entry => entry.name)).size !== entries.length) return fail('conflict', 'Duplicate file name')
  return ok(entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)))
}

// Deterministic manifest: lowercase SHA-256, two spaces, plain file name, LF, ascending, never itself.
export function buildSha256Sums(
  files: Record<string, Uint8Array> | readonly PackedFile[],
  options: { self?: string } = {},
): SdkResult<{ text: string; entries: ChecksumEntry[] }> {
  const entries = collect(files)
  if (!entries.ok) return entries
  if (options.self !== undefined && entries.value.some(entry => entry.name === options.self)) {
    return fail('conflict', 'Checksum manifest must not include itself')
  }
  const text = entries.value.map(entry => `${entry.sha256}  ${entry.name}\n`).join('')
  return ok({ text, entries: entries.value })
}

export function parseSha256Sums(input: Uint8Array | string): SdkResult<{ text: string; entries: ChecksumEntry[] }> {
  let text: string
  if (typeof input === 'string') {
    if (input.length > MAX_JSON_CHARS) return fail('too_large', 'Checksum manifest is too large')
    if (input.charCodeAt(0) === 0xfeff) return fail('invalid', 'BOM is not allowed')
    text = input
  } else {
    const decoded = decodeStrictText(input, MAX_JSON_CHARS, MAX_JSON_CHARS)
    if (!decoded.ok) return decoded
    text = decoded.value
  }
  if (!text.length) return fail('invalid', 'Empty checksum manifest')
  if (text.includes('\r')) return fail('invalid', 'Checksum manifest must use LF line endings')
  if (!text.endsWith('\n')) return fail('invalid', 'Checksum manifest must end with LF')
  const lines = text.slice(0, -1).split('\n')
  if (lines.length > 1024) return fail('too_large', 'Too many checksum lines')
  const entries: ChecksumEntry[] = []
  for (const line of lines) {
    const match = linePattern.exec(line)
    if (!match) return fail('invalid', 'Malformed checksum line')
    const [, sha256, name] = match
    if (!isPlainFileName(name)) return fail('invalid', 'Invalid or self-referential file name')
    if (!isDigest(sha256)) return fail('invalid', 'Invalid checksum')
    const previous = entries[entries.length - 1]
    if (previous && !(previous.name < name)) return fail('invalid', 'Checksums must be unique and sorted ascending')
    entries.push({ name, sha256 })
  }
  if (!entries.length) return fail('invalid', 'Empty checksum manifest')
  return ok({ text, entries })
}

export function verifySha256Sums(
  sums: Uint8Array | string,
  files: Record<string, Uint8Array> | readonly PackedFile[],
  options: { self?: string; exact?: boolean } = {},
): SdkResult<ChecksumEntry[]> {
  const parsed = parseSha256Sums(sums)
  if (!parsed.ok) return parsed
  const items = Array.isArray(files)
    ? files.map(file => [file.name, file.bytes] as const)
    : Object.entries(files as Record<string, Uint8Array>)
  const map = new Map<string, Uint8Array>()
  for (const [name, bytes] of items) {
    if (!isPlainFileName(name)) return fail('invalid', `Invalid file name: ${name}`)
    if (!(bytes instanceof Uint8Array)) return fail('invalid', `Invalid bytes for ${name}`)
    if (map.has(name)) return fail('conflict', `Duplicate file name: ${name}`)
    map.set(name, bytes)
  }
  if (options.self !== undefined && parsed.value.entries.some(entry => entry.name === options.self)) {
    return fail('conflict', 'Checksum manifest must not include itself')
  }
  for (const entry of parsed.value.entries) {
    const bytes = map.get(entry.name)
    if (!bytes) return fail('integrity', `Missing file listed in checksums: ${entry.name}`)
    if (sha256Hex(bytes) !== entry.sha256) return fail('integrity', `Checksum mismatch: ${entry.name}`)
    map.delete(entry.name)
  }
  if (options.exact && map.size) return fail('conflict', `Unlisted file: ${[...map.keys()][0]}`)
  return ok(parsed.value.entries)
}

// Write outputs without overwriting different content; identical existing bytes are idempotent.
export function writeDeterministicFiles(directory: string, files: readonly PackedFile[]): SdkResult<string[]> {
  const names = new Set<string>()
  for (const file of files) {
    if (!isSafeFileName(file.name)) return fail('invalid', `Invalid output file name: ${file.name}`)
    if (names.has(file.name)) return fail('conflict', `Duplicate output file name: ${file.name}`)
    names.add(file.name)
  }
  const written: string[] = []
  try {
    mkdirSync(directory, { recursive: true })
    for (const file of files) {
      const path = join(directory, file.name)
      let existing: Buffer | undefined
      try {
        existing = readFileSync(path)
      } catch {
        existing = undefined
      }
      if (existing) {
        if (!existing.equals(file.bytes)) return fail('conflict', `Refusing to overwrite different content: ${file.name}`)
        written.push(path)
        continue
      }
      writeFileSync(path, file.bytes, { flag: 'wx' })
      written.push(path)
    }
  } catch {
    return fail('unavailable', `Failed to write outputs in ${directory}`)
  }
  return ok(written)
}
