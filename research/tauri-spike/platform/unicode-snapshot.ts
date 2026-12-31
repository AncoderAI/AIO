// serde_json rejects lone surrogate escapes. Repair only the outgoing copy so
// the next provider update can still complete a pair in the live buffer.
export function unicodeSnapshot<T>(value: T): T {
  if (typeof value === 'string') return value.replace(/[\ud800-\udfff]/gu, '\ufffd') as T
  if (Array.isArray(value)) return value.map(unicodeSnapshot) as T
  if (!value || typeof value !== 'object') return value
  const copy = { ...value }
  for (const key in copy) copy[key] = unicodeSnapshot(copy[key])
  return copy
}
