import { fail, ok } from './result'
import { MAX_DEPTH, MAX_JSON_BYTES, MAX_JSON_CHARS, type SdkResult } from './types'

const forbidden = new Set(['__proto__', 'constructor', 'prototype'])
const tokens = /"(?:[^"\\]|\\.)*"|[{}[\]]/g
const hasBom = (text: string) => text.charCodeAt(0) === 0xfeff

// Strict UTF-8 without BOM. Returns the decoded text or a coded failure.
export function decodeStrictText(
  bytes: Uint8Array,
  maxBytes = MAX_JSON_BYTES,
  maxChars = MAX_JSON_CHARS,
): SdkResult<string> {
  if (!(bytes instanceof Uint8Array)) return fail('invalid', 'Expected bytes')
  if (bytes.byteLength > maxBytes) return fail('too_large', `Bytes exceed ${maxBytes}`)
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return fail('invalid', 'Invalid UTF-8')
  }
  if (hasBom(text)) return fail('invalid', 'BOM is not allowed')
  if (text.length > maxChars) return fail('too_large', `Characters exceed ${maxChars}`)
  if (/[\uD800-\uDFFF]/u.test(text)) return fail('invalid', 'Invalid Unicode surrogate')
  return ok(text)
}

// JSON.parse plus a token scan over the original text: rejects duplicate keys
// (including escaped spellings), prototype keys, lone surrogates and deep nesting.
export function strictJsonText(text: string): SdkResult<unknown> {
  if (typeof text !== 'string') return fail('invalid', 'Expected JSON text')
  if (text.length > MAX_JSON_CHARS) return fail('too_large', `Characters exceed ${MAX_JSON_CHARS}`)
  if (hasBom(text)) return fail('invalid', 'BOM is not allowed')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return fail('invalid', 'Malformed JSON')
  }
  const stack: Set<string>[] = []
  for (const match of text.matchAll(tokens)) {
    const token = match[0]
    if (token === '{' || token === '[') {
      if (stack.length >= MAX_DEPTH) return fail('too_large', `Nesting exceeds ${MAX_DEPTH}`)
      stack.push(new Set())
    } else if (token === '}' || token === ']') {
      stack.pop()
    } else {
      let decoded: string
      try {
        decoded = JSON.parse(token)
      } catch {
        return fail('invalid', 'Malformed JSON string')
      }
      if (/[\uD800-\uDFFF]/u.test(decoded)) return fail('invalid', 'Invalid Unicode surrogate')
      let index = (match.index ?? 0) + token.length
      while (index < text.length && /\s/.test(text[index])) index++
      if (text[index] === ':') {
        const keys = stack[stack.length - 1]
        if (!keys || keys.has(decoded) || forbidden.has(decoded)) return fail('invalid', 'Duplicate or forbidden key')
        keys.add(decoded)
      }
    }
  }
  return ok(value)
}

export function strictJsonBytes(
  bytes: Uint8Array,
  maxBytes = MAX_JSON_BYTES,
  maxChars = MAX_JSON_CHARS,
): SdkResult<{ text: string; value: unknown }> {
  const text = decodeStrictText(bytes, maxBytes, maxChars)
  if (!text.ok) return text
  const value = strictJsonText(text.value)
  if (!value.ok) return value
  return ok({ text: text.value, value: value.value })
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

export function exactFields(value: unknown, fields: readonly string[]): SdkResult<Record<string, unknown>> {
  if (!isRecord(value)) return fail('invalid', 'Expected object')
  const keys = Object.keys(value)
  if (keys.length !== fields.length || !fields.every(field => Object.hasOwn(value, field))) {
    return fail('invalid', 'Unknown or missing field')
  }
  for (const key of keys) {
    if (forbidden.has(key)) return fail('invalid', 'Forbidden key')
  }
  return ok(value)
}

export function isSafeInteger(value: unknown, min = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min
}

export function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

export function isVersion(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(value)
}

export function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9.-]{0,63}$/.test(value) && !forbidden.has(value)
}

export function isChannel(value: unknown): value is 'trial' | 'stable' {
  return value === 'trial' || value === 'stable'
}
