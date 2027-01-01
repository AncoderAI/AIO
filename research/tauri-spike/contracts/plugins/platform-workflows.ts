// Pure artifact workflow contracts shared by renderer and host.
export const PLATFORM_LIMITS = Object.freeze({
  key: 128,
  revision: 64,
  source: 512,
  author: 128,
  tool: 128,
  environment: 512,
  classification: 64,
  signer: 128,
  statement: 4_096,
  contentBytes: 256 * 1024,
  inputsBytes: 256 * 1024,
  exportFormats: 2,
})

export const ARTIFACT_RELATIONS = Object.freeze(['derivesFrom', 'satisfies', 'verifiedBy', 'supersedes'] as const)
export type ArtifactRelation = (typeof ARTIFACT_RELATIONS)[number]

export const ARTIFACT_EXPORT_FORMATS = Object.freeze(['json', 'text'] as const)
export type ArtifactExportFormat = (typeof ARTIFACT_EXPORT_FORMATS)[number]

export interface ArtifactRevisionKey {
  projectId: string
  artifactId: string
  revision: string
}

export interface ArtifactListInput {
  projectId: string
  artifactId?: string
}

export interface ArtifactRevisionInput extends ArtifactRevisionKey {
  content: unknown
  exportFormats?: readonly ArtifactExportFormat[]
  source: string
  author: string
  tool: string
  environment: string
  inputs?: unknown
  classification: string
}

export interface ValidatedArtifactRevisionInput extends Omit<ArtifactRevisionInput, 'exportFormats' | 'inputs'> {
  exportFormats: ArtifactExportFormat[]
  inputs: unknown
  contentJson: string
  inputsJson: string
}

export interface ArtifactRelationInput {
  projectId: string
  fromArtifactId: string
  fromRevision: string
  relation: ArtifactRelation
  toArtifactId: string
  toRevision: string
}

export interface ArtifactRelationRecord {
  fromArtifactId: string
  fromRevision: string
  relation: ArtifactRelation
  toArtifactId: string
  toRevision: string
}

export interface ArtifactSignoffInput extends ArtifactRevisionKey {
  signer: string
  statement: string
}

export interface ArtifactSignoffRecord {
  artifactId: string
  revision: string
  digest: string
  signer: string
  signedAt: string
  statement: string
}

export interface ArtifactVerifiedSignoff extends ArtifactSignoffRecord {
  valid: boolean
}

export interface ArtifactRevision extends ArtifactRevisionKey {
  digest: string
  content: unknown
  contentJson: string
  exportFormats: ArtifactExportFormat[]
  source: string
  author: string
  tool: string
  environment: string
  inputs: unknown
  inputsJson: string
  classification: string
  createdAt: string
}

export interface ArtifactVerification extends ArtifactRevisionKey {
  storedDigest: string
  computedDigest: string | null
  valid: boolean
  signoffs: ArtifactVerifiedSignoff[]
}

export interface ArtifactExportInput extends ArtifactRevisionKey {
  format: ArtifactExportFormat
}

export interface ArtifactExport extends ArtifactRevisionKey {
  digest: string
  format: ArtifactExportFormat
  mediaType: 'application/json' | 'text/plain'
  content: string
}

function fail(field: string): never {
  throw new TypeError('Invalid ' + field)
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(field)
  return value as Record<string, unknown>
}

function exact(value: unknown, field: string, required: string[], optional: string[] = []) {
  const target = record(value, field)
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(target)) if (!allowed.has(key)) fail(field + '.' + key)
  for (const key of required) if (!Object.hasOwn(target, key)) fail(field + '.' + key)
  return target
}

export function utf8Bytes(value: string): number {
  if (typeof value !== 'string') fail('text')
  return new TextEncoder().encode(value).byteLength
}

function hasDisallowedControl(value: string, multiline: boolean) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code === 0x7f) return true
    if (code < 0x20 && !(multiline && (code === 0x09 || code === 0x0a || code === 0x0d))) return true
  }
  return false
}

export function requireText(value: unknown, field: string, max: number, multiline = false): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) fail(field)
  if (hasDisallowedControl(value, multiline)) fail(field)
  return value
}

export function requireKey(value: unknown, field: string, max: number): string {
  const text = requireText(value, field, max)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@+-]*$/.test(text)) fail(field)
  return text
}

export function canonicalJson(value: unknown): string {
  const active = new Set<object>()
  function encode(item: unknown): string {
    if (item === null) return 'null'
    if (typeof item === 'string') return JSON.stringify(item)
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) throw new TypeError('Invalid JSON value')
      return JSON.stringify(item)
    }
    if (typeof item === 'boolean') return item ? 'true' : 'false'
    if (!item || typeof item !== 'object') throw new TypeError('Invalid JSON value')
    if (active.has(item)) throw new TypeError('Invalid JSON value')
    active.add(item)
    try {
      if (Array.isArray(item)) {
        const parts: string[] = []
        for (let index = 0; index < item.length; index += 1) {
          if (!(index in item)) throw new TypeError('Invalid JSON value')
          parts.push(encode(item[index]))
        }
        return '[' + parts.join(',') + ']'
      }
      if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) {
        throw new TypeError('Invalid JSON value')
      }
      const source = item as Record<string, unknown>
      return (
        '{' +
        Object.keys(source)
          .sort()
          .map((key) => JSON.stringify(key) + ':' + encode(source[key]))
          .join(',') +
        '}'
      )
    } finally {
      active.delete(item)
    }
  }
  return encode(value)
}

export function requireJson(value: unknown, field: string, maxBytes: number): string {
  let encoded: string
  try {
    encoded = canonicalJson(value)
  } catch {
    fail(field)
  }
  if (utf8Bytes(encoded) > maxBytes) fail(field + '.length')
  return encoded
}

export function isArtifactRelation(value: unknown): value is ArtifactRelation {
  return ARTIFACT_RELATIONS.includes(value as ArtifactRelation)
}

export function isArtifactExportFormat(value: unknown): value is ArtifactExportFormat {
  return ARTIFACT_EXPORT_FORMATS.includes(value as ArtifactExportFormat)
}

function requireRelation(value: unknown): ArtifactRelation {
  if (!isArtifactRelation(value)) fail('relation')
  return value
}

function requireExportFormat(value: unknown): ArtifactExportFormat {
  if (!isArtifactExportFormat(value)) fail('format')
  return value
}

function parseExportFormats(value: unknown): ArtifactExportFormat[] {
  if (value === undefined) return ['json']
  if (!Array.isArray(value) || !value.length || value.length > PLATFORM_LIMITS.exportFormats) fail('exportFormats')
  const formats = value.map(requireExportFormat)
  if (new Set(formats).size !== formats.length || !formats.includes('json')) fail('exportFormats')
  return formats
}

export function parseArtifactRevisionRef(input: unknown): ArtifactRevisionKey {
  const value = exact(input, 'artifact revision reference', ['projectId', 'artifactId', 'revision'])
  return {
    projectId: requireKey(value.projectId, 'projectId', PLATFORM_LIMITS.key),
    artifactId: requireKey(value.artifactId, 'artifactId', PLATFORM_LIMITS.key),
    revision: requireKey(value.revision, 'revision', PLATFORM_LIMITS.revision),
  }
}

export function parseArtifactListInput(input: unknown): ArtifactListInput {
  const value = exact(input, 'artifact list input', ['projectId'], ['artifactId'])
  const result: ArtifactListInput = { projectId: requireKey(value.projectId, 'projectId', PLATFORM_LIMITS.key) }
  if (value.artifactId !== undefined) result.artifactId = requireKey(value.artifactId, 'artifactId', PLATFORM_LIMITS.key)
  return result
}

export function parseArtifactRevisionInput(input: unknown): ValidatedArtifactRevisionInput {
  const value = exact(input, 'artifact revision input', ['projectId', 'artifactId', 'revision', 'content', 'source', 'author', 'tool', 'environment', 'classification'], ['exportFormats', 'inputs'])
  const inputs = value.inputs ?? null
  return {
    projectId: requireKey(value.projectId, 'projectId', PLATFORM_LIMITS.key),
    artifactId: requireKey(value.artifactId, 'artifactId', PLATFORM_LIMITS.key),
    revision: requireKey(value.revision, 'revision', PLATFORM_LIMITS.revision),
    content: value.content,
    contentJson: requireJson(value.content, 'content', PLATFORM_LIMITS.contentBytes),
    exportFormats: parseExportFormats(value.exportFormats),
    source: requireText(value.source, 'source', PLATFORM_LIMITS.source),
    author: requireText(value.author, 'author', PLATFORM_LIMITS.author),
    tool: requireText(value.tool, 'tool', PLATFORM_LIMITS.tool),
    environment: requireText(value.environment, 'environment', PLATFORM_LIMITS.environment),
    inputs,
    inputsJson: requireJson(inputs, 'inputs', PLATFORM_LIMITS.inputsBytes),
    classification: requireText(value.classification, 'classification', PLATFORM_LIMITS.classification),
  }
}

export function parseArtifactRelationInput(input: unknown): ArtifactRelationInput {
  const value = exact(input, 'artifact relation input', ['projectId', 'fromArtifactId', 'fromRevision', 'relation', 'toArtifactId', 'toRevision'])
  return {
    projectId: requireKey(value.projectId, 'projectId', PLATFORM_LIMITS.key),
    fromArtifactId: requireKey(value.fromArtifactId, 'fromArtifactId', PLATFORM_LIMITS.key),
    fromRevision: requireKey(value.fromRevision, 'fromRevision', PLATFORM_LIMITS.revision),
    relation: requireRelation(value.relation),
    toArtifactId: requireKey(value.toArtifactId, 'toArtifactId', PLATFORM_LIMITS.key),
    toRevision: requireKey(value.toRevision, 'toRevision', PLATFORM_LIMITS.revision),
  }
}

export function parseArtifactSignoffInput(input: unknown): ArtifactSignoffInput {
  const value = exact(input, 'artifact signoff input', ['projectId', 'artifactId', 'revision', 'signer', 'statement'])
  return {
    projectId: requireKey(value.projectId, 'projectId', PLATFORM_LIMITS.key),
    artifactId: requireKey(value.artifactId, 'artifactId', PLATFORM_LIMITS.key),
    revision: requireKey(value.revision, 'revision', PLATFORM_LIMITS.revision),
    signer: requireText(value.signer, 'signer', PLATFORM_LIMITS.signer),
    statement: requireText(value.statement, 'statement', PLATFORM_LIMITS.statement, true),
  }
}

export function parseArtifactExportInput(input: unknown): ArtifactExportInput {
  const value = exact(input, 'artifact export input', ['projectId', 'artifactId', 'revision', 'format'])
  return {
    ...parseArtifactRevisionRef({ projectId: value.projectId, artifactId: value.artifactId, revision: value.revision }),
    format: requireExportFormat(value.format),
  }
}
