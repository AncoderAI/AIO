import { parsePackage, type ResourcePackage } from '../contracts/plugins/packages'
import { fail, ok } from './result'
import { strictJsonBytes } from './strict'
import type { SdkResult } from './types'

// Mirrors G1 inspect (platform/plugins/static-package-host.ts) without importing host modules.
const reservedIds = new Set(['review-checklist', 'handoff-checklist', 'onboarding-guide', 'wiki-search', 'trace-summary'])
const reservedSymbols = /^symbols\.(lookup|read)$/i
const forbiddenText = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff<>~{}$%|&^=;\\/\x60]/u
const activeText = /(?:symbols\.(lookup|read)|[a-z][a-z0-9+.-]*:(?=\S)|[a-z0-9_-]+\.[a-z]{2,}\b|#!|!\[|\]\(|\w\s*\(|\b(?:eval|exec|import|require|function|javascript|vbscript|powershell|cmd|bash|sh|curl|wget|python|node|wscript|cscript|rundll32|start-process)\b)/i
const shellText = /^\s*(?:rm|del|echo|shutdown|sudo|chmod|start|reg|copy|move|mkdir|rmdir|net|ping|git|npm|pip|Invoke-\w+)\s/im

// Distribution subset §2: manual activation, empty permissions, only skill/command/panel,
// G1 prose filter, no query, no reserved symbols, paths, scripts or active content.
export function validateManifestBytes(bytes: Uint8Array): SdkResult<ResourcePackage> {
  const strict = strictJsonBytes(bytes)
  if (!strict.ok) return strict
  let manifest: ResourcePackage
  try {
    manifest = parsePackage(strict.value.text)
  } catch {
    return fail('invalid', 'Invalid package manifest')
  }
  if (reservedIds.has(manifest.id)) return fail('denied', 'Reserved package id')
  const ids = new Set<string>()
  for (const part of manifest.contributions) {
    if (ids.has(part.id)) return fail('invalid', 'Duplicate contribution id')
    ids.add(part.id)
    if (part.kind === 'query') return fail('invalid', 'query contributions are not part of the distribution subset')
    if (part.kind !== 'skill' && part.kind !== 'command' && part.kind !== 'panel') {
      return fail('invalid', 'Unsupported contribution kind')
    }
    if (part.activation !== 'manual') return fail('invalid', 'Activation must be manual')
    if (part.permissions.length) return fail('invalid', 'Permissions must be empty in the distribution subset')
    const names = [part.id, ...part.provides.map(cap => cap.name), ...part.requires.map(cap => cap.name),
      ...part.optional.map(cap => cap.name)]
    if (names.some(name => reservedSymbols.test(name))) return fail('denied', 'Reserved capability name')
    const text = part.entry.normalize('NFKC').replace(/\r\n/g, '\n')
    if (forbiddenText.test(text)) return fail('invalid', 'Entry contains forbidden characters or path syntax')
    if (activeText.test(text)) return fail('invalid', 'Entry contains active content or commands')
    if (shellText.test(text)) return fail('invalid', 'Entry starts a shell command')
  }
  return ok(manifest)
}
