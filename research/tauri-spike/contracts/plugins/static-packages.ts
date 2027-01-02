import { type ArtifactExportFormat, isArtifactExportFormat, PLATFORM_LIMITS, requireKey, requireText } from './platform-workflows'

export type ArtifactVersion = { artifactId: string; revision: string; digest: string }
export interface ArtifactScope {
  classifications: readonly string[]
  objects: '*' | readonly ArtifactVersion[]
  append?: { kind: 'new' } | ({ kind: 'existing' } & ArtifactVersion)
  export?: ArtifactVersion & { format: ArtifactExportFormat }
}

export const projectOperations = [
  'manage', 'discover', 'openPanel', 'runCommand', 'readSkill',
  'artifact.read', 'artifact.export', 'artifact.append',
] as const
export type ProjectOperation = typeof projectOperations[number]
export type ProjectScope = { v: 1; projectId: string; projectPath: string }
export type GrantedScope = ProjectScope & { grantId: string }
export type ProjectGrantRequest =
  | (ProjectScope & { action: 'request'; operations: ProjectOperation[]; artifactScope?: ArtifactScope })
  | (GrantedScope & { action: 'revoke' })

export type StaticPackageRequest = GrantedScope & (
  | { action: 'preview'; sourceId: 'aio'; rawJson?: string; unbind?: string[]; select?: Record<string, string> }
  | { action: 'apply'; planId: string; expectedEpoch: number; opId: string }
  | { action: 'status'; opId: string }
  | { action: 'list'; cursor?: string }
  | { action: 'openPanel'; handle: string }
  | { action: 'runCommand'; handle: string }
  | { action: 'readSkill'; handle: string }
)
export type ProjectReply<T> = { ok: true; value: T } | { ok: false; code: string; requestId: string }

function check(value: unknown): asserts value {
  if (!value) throw new TypeError('Invalid project request')
}

// Copy descriptors into a detached record. Never read properties through the input.
function record(input: unknown, max = 10): Record<string, unknown> {
  check(input && typeof input === 'object' && !Array.isArray(input))
  const proto = Object.getPrototypeOf(input)
  check(proto === null || proto === Object.prototype)
  const keys = Reflect.ownKeys(input)
  check(keys.length <= max)
  const result = Object.create(null)
  for (const key of keys) {
    check(typeof key === 'string' && !['__proto__', 'constructor', 'prototype'].includes(key))
    const field = Object.getOwnPropertyDescriptor(input, key)
    check(field?.enumerable && Object.hasOwn(field, 'value') && field.value !== undefined)
    result[key] = field.value
  }
  return result
}

function strings(value: unknown, max: number, valid: (item: string) => boolean) {
  check(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype)
  const size = Object.getOwnPropertyDescriptor(value, 'length')?.value
  check(Number.isSafeInteger(size) && size > 0 && size <= max && Reflect.ownKeys(value).length === size + 1)
  const result = new Set<string>()
  for (let i = 0; i < size; i++) {
    const field = Object.getOwnPropertyDescriptor(value, String(i))
    check(field?.enumerable && Object.hasOwn(field, 'value') && typeof field.value === 'string' && valid(field.value))
    result.add(field.value)
  }
  check(result.size === size)
  return [...result]
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && !!value.trim() && !/[\0\uD800-\uDFFF]/u.test(value)
}

function token(value: unknown) {
  check(text(value, 128) && /^[a-zA-Z0-9_-]+$/.test(value))
}

function envelope(input: unknown) {
  const data = record(input)
  check(data.v === 1 && text(data.projectId, 256) && text(data.projectPath, 4096))
  const fields = (...extra: string[]) => {
    const allowed = ['v', 'projectId', 'projectPath', 'action', ...extra]
    if (data.action !== 'request') {
      token(data.grantId)
      allowed.push('grantId')
    }
    check(Object.keys(data).every(key => allowed.includes(key)))
  }
  return { data, fields }
}

export function parseArtifactScope(input: unknown, operations: readonly ProjectOperation[]): ArtifactScope {
  const data = record(input, 4)
  check(Object.keys(data).every(key => ['classifications', 'objects', 'append', 'export'].includes(key)))
  const classifications = strings(data.classifications, 64, item => text(item, 64) && !!requireText(item, 'classification', 64))
  function version(ref: Record<string, unknown>): ArtifactVersion {
    const artifactId = requireKey(ref.artifactId, 'artifactId', PLATFORM_LIMITS.key)
    const revision = requireKey(ref.revision, 'revision', PLATFORM_LIMITS.revision)
    check(typeof ref.digest === 'string' && /^[0-9a-f]{64}$/.test(ref.digest))
    return Object.freeze({ artifactId, revision, digest: ref.digest })
  }
  const refs: ArtifactVersion[] = []
  if (data.objects !== '*') {
    const items = data.objects
    check(Array.isArray(items) && Object.getPrototypeOf(items) === Array.prototype)
    const size = Object.getOwnPropertyDescriptor(items, 'length')?.value
    check(Number.isSafeInteger(size) && size > 0 && size <= 16 && Reflect.ownKeys(items).length === size + 1)
    for (let index = 0; index < size; index++) {
      const field = Object.getOwnPropertyDescriptor(items, String(index))
      check(field?.enumerable && Object.hasOwn(field, 'value'))
      const ref = version(record(field.value, 3))
      check(!refs.some(item => item.artifactId === ref.artifactId && item.revision === ref.revision))
      refs.push(ref)
    }
  }
  const scope: ArtifactScope = { classifications: Object.freeze(classifications),
    objects: data.objects === '*' ? '*' : Object.freeze(refs) }
  function readable(ref: ArtifactVersion) {
    check(operations.includes('artifact.read') && (scope.objects === '*' || refs.some(item =>
      item.artifactId === ref.artifactId && item.revision === ref.revision && item.digest === ref.digest)))
  }
  check(operations.includes('artifact.export') === (data.export !== undefined))
  check(operations.includes('artifact.append') === (data.append !== undefined))
  if (data.export !== undefined) {
    const target = record(data.export, 4)
    check(isArtifactExportFormat(target.format))
    const ref = version(target)
    readable(ref)
    scope.export = Object.freeze({ ...ref, format: target.format })
  }
  if (data.append !== undefined) {
    const target = record(data.append, 4)
    if (target.kind === 'new') {
      check(Object.keys(target).length === 1)
      scope.append = Object.freeze({ kind: 'new' })
    } else {
      check(target.kind === 'existing')
      const ref = version(target)
      readable(ref)
      scope.append = Object.freeze({ kind: 'existing', ...ref })
    }
  }
  return Object.freeze(scope)
}

export function parseProjectGrantRequest(input: unknown): ProjectGrantRequest {
  const { data, fields } = envelope(input)
  if (data.action === 'request') {
    fields('operations', 'artifactScope')
    const operations = strings(data.operations, projectOperations.length, item => projectOperations.some(op => op === item)) as ProjectOperation[]
    data.operations = operations
    check(operations.some(op => op.startsWith('artifact.')) === (data.artifactScope !== undefined))
    if (data.artifactScope !== undefined) data.artifactScope = parseArtifactScope(data.artifactScope, operations)
  } else {
    check(data.action === 'revoke')
    fields()
  }
  return data as ProjectGrantRequest
}

const id = '[a-z][a-z0-9.-]{0,63}'
const part = id + '/' + id + '#' + id
const consumer = new RegExp('^' + part + ':' + id + '$')
const provider = new RegExp('^' + part + '$')

export function parseStaticPackageRequest(input: unknown): StaticPackageRequest {
  const { data, fields } = envelope(input)
  switch (data.action) {
    case 'preview': {
      fields('sourceId', 'rawJson', 'unbind', 'select')
      check(data.sourceId === 'aio' && (data.rawJson !== undefined || data.unbind !== undefined || data.select !== undefined))
      if (data.rawJson !== undefined) check(text(data.rawJson, 262144) && !data.rawJson.startsWith('\uFEFF'))
      if (data.unbind !== undefined) data.unbind = strings(data.unbind, 256, item => /^[a-f0-9]{64}$/.test(item))
      if (data.select !== undefined) {
        const choices = record(data.select, 256)
        check(Object.keys(choices).length)
        for (const [key, value] of Object.entries(choices)) {
          check(consumer.test(key) && text(value, 194) && provider.test(value))
        }
        data.select = choices
      }
      break
    }
    case 'apply':
      fields('planId', 'expectedEpoch', 'opId')
      token(data.planId)
      token(data.opId)
      check(typeof data.expectedEpoch === 'number' && Number.isSafeInteger(data.expectedEpoch) && data.expectedEpoch >= 0)
      break
    case 'status':
      fields('opId')
      token(data.opId)
      break
    case 'list':
      fields('cursor')
      if (data.cursor !== undefined) token(data.cursor)
      break
    case 'openPanel':
    case 'runCommand':
    case 'readSkill':
      fields('handle')
      token(data.handle)
      break
    default:
      throw new TypeError('Unknown static action')
  }
  return data as StaticPackageRequest
}
