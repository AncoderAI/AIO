import {
  type ArtifactExport,
  type ArtifactExportFormat,
  type ArtifactRevision,
  type ArtifactRevisionInput,
  type ArtifactVerification,
  isArtifactExportFormat,
  parseArtifactRevisionInput,
  PLATFORM_LIMITS,
  requireKey,
  requireText,
} from './platform-workflows'

type RevisionRef = Pick<ArtifactRevision, 'artifactId' | 'revision'>
export type ProjectArtifactInputRef = RevisionRef & { digest: string; projectId?: string }
export type ProjectArtifactDraft = Omit<ArtifactRevisionInput, 'projectId' | 'author' | 'inputs'> & {
  inputs?: readonly ProjectArtifactInputRef[] | null
}

interface Envelope {
  v: 1
  projectId: string
  projectPath: string
  grantId: string
}

export type ProjectArtifactRequest = Envelope & (
  | { action: 'list'; artifactId?: string; cursor?: string }
  | ({ action: 'get' } & RevisionRef)
  | ({ action: 'verify' } & RevisionRef)
  | ({ action: 'export'; expectedDigest: string; format: ArtifactExportFormat } & RevisionRef)
  | { action: 'previewAppend'; draft: ProjectArtifactDraft }
  | { action: 'append'; planId: string; opId: string }
  | { action: 'appendStatus'; opId: string }
)

export type ProjectArtifactReceipt = Pick<ArtifactRevision, 'artifactId' | 'revision' | 'digest' | 'createdAt'>
export type ProjectArtifactVerification = Omit<ArtifactVerification, 'signoffs'> & {
  signoffs: Array<{ valid: boolean }>
}

export interface ProjectArtifactResults {
  list: { items: ProjectArtifactReceipt[]; cursor?: string }
  get: ArtifactRevision
  verify: ProjectArtifactVerification
  export: ArtifactExport
  previewAppend: { planId: string; digest: string; summary: Pick<ProjectArtifactDraft, 'artifactId' | 'revision' | 'classification' | 'source'> }
  append: ProjectArtifactReceipt
  appendStatus: ProjectArtifactReceipt
}

export type ProjectArtifactErrorCode =
  | 'denied' | 'invalid' | 'too_large' | 'stale' | 'conflict' | 'integrity' | 'read_only' | 'unavailable' | 'busy' | 'timeout'

export type ProjectArtifactResponse<A extends keyof ProjectArtifactResults = keyof ProjectArtifactResults> =
  | { ok: true; value: ProjectArtifactResults[A] }
  | { ok: false; code: ProjectArtifactErrorCode; requestId: string }

export class ProjectArtifactError extends Error {
  constructor(readonly code: ProjectArtifactErrorCode) {
    super(code)
  }
}

function invalid(): never {
  throw new ProjectArtifactError('invalid')
}

// Copy data descriptors only. Bound work even for shared subtrees before canonical encoding.
function snapshot(input: unknown) {
  let remaining = PLATFORM_LIMITS.contentBytes + PLATFORM_LIMITS.inputsBytes + 16_384
  function copy(value: unknown, depth: number): unknown {
    remaining -= typeof value === 'string' ? value.length + 1 : 1
    if (depth > 34 || remaining < 0) throw new ProjectArtifactError('too_large')
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (!value || typeof value !== 'object') invalid()
    const array = Array.isArray(value)
    const proto = Object.getPrototypeOf(value)
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) invalid()
    const keys = Reflect.ownKeys(value)
    if (keys.length > remaining + 1) throw new ProjectArtifactError('too_large')
    const result: Record<string, unknown> = Object.create(null)
    const items: unknown[] = []
    for (const key of keys) {
      if (typeof key !== 'string' || key === '__proto__' || key === 'constructor' || key === 'prototype') invalid()
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid()
      if (array && key === 'length') {
        if (descriptor.value !== items.length) invalid()
        continue
      }
      if (!descriptor.enumerable) invalid()
      if (array) {
        if (key !== String(items.length)) invalid()
        items.push(copy(descriptor.value, depth + 1))
      } else {
        remaining -= key.length
        result[key] = copy(descriptor.value, depth + 1)
      }
    }
    return array ? items : result
  }
  return copy(input, 0)
}

function record(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  return value as Record<string, unknown>
}

function fields(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some((key) => !allowed.includes(key))) invalid()
}

export function requireArtifactDigest(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) invalid()
  return value
}

function key(value: unknown, field: string) {
  return requireKey(value, field, PLATFORM_LIMITS.key)
}

function reference(value: Record<string, unknown>) {
  return {
    artifactId: key(value.artifactId, 'artifactId'),
    revision: requireKey(value.revision, 'revision', PLATFORM_LIMITS.revision),
  }
}

function draftFromSnapshot(input: unknown): ProjectArtifactDraft {
  const draft = record(input)
  fields(draft, ['artifactId', 'revision', 'content', 'inputs', 'exportFormats', 'source', 'tool', 'environment', 'classification'])
  const value = parseArtifactRevisionInput({ ...draft, projectId: 'host', author: 'host' })
  if (value.inputs !== null && !Array.isArray(value.inputs)) invalid()
  const inputs = value.inputs === null ? null : value.inputs.map((item: unknown) => {
    const ref = record(item)
    fields(ref, ['projectId', 'artifactId', 'revision', 'digest'])
    return {
      ...reference(ref),
      digest: requireArtifactDigest(ref.digest),
      ...(ref.projectId === undefined ? {} : { projectId: key(ref.projectId, 'projectId') }),
    }
  })
  const { artifactId, revision, content, exportFormats, source, tool, environment, classification } = value
  return { artifactId, revision, content, inputs, exportFormats, source, tool, environment, classification }
}

function parse<T>(input: unknown, read: (data: unknown) => T): T {
  try {
    return read(snapshot(input))
  } catch (error) {
    if (error instanceof ProjectArtifactError) throw error
    if (error instanceof TypeError && /^Invalid (content|inputs)\.length$/.test(error.message)) {
      throw new ProjectArtifactError('too_large')
    }
    invalid()
  }
}

export function parseProjectArtifactDraft(input: unknown) {
  return parse(input, draftFromSnapshot)
}

export function parseProjectArtifactRequest(input: unknown): ProjectArtifactRequest {
  return parse<ProjectArtifactRequest>(input, (data) => {
    const value = record(data)
    if (value.v !== 1) invalid()
    const envelope: Envelope = {
      v: 1,
      projectId: key(value.projectId, 'projectId'),
      projectPath: requireText(value.projectPath, 'projectPath', 4096),
      grantId: key(value.grantId, 'grantId'),
    }
    const exact = (...names: string[]) => fields(value, ['v', 'projectId', 'projectPath', 'grantId', 'action', ...names])
    const { action } = value
    switch (action) {
      case 'list':
        exact('artifactId', 'cursor')
        return {
          ...envelope, action,
          ...(value.artifactId === undefined ? {} : { artifactId: key(value.artifactId, 'artifactId') }),
          ...(value.cursor === undefined ? {} : { cursor: requireText(value.cursor, 'cursor', 1024) }),
        }
      case 'get':
      case 'verify':
        exact('artifactId', 'revision')
        return { ...envelope, action, ...reference(value) }
      case 'export':
        exact('artifactId', 'revision', 'expectedDigest', 'format')
        if (!isArtifactExportFormat(value.format)) invalid()
        return { ...envelope, action, ...reference(value), expectedDigest: requireArtifactDigest(value.expectedDigest), format: value.format }
      case 'previewAppend':
        exact('draft')
        return { ...envelope, action, draft: draftFromSnapshot(value.draft) }
      case 'append':
        exact('planId', 'opId')
        return { ...envelope, action, planId: key(value.planId, 'planId'), opId: key(value.opId, 'opId') }
      case 'appendStatus':
        exact('opId')
        return { ...envelope, action, opId: key(value.opId, 'opId') }
      default:
        invalid()
    }
  })
}
