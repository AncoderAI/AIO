import type { CapabilityLock, ResourcePackage } from './packages'
import type { GrantedScope, ProjectReply } from './static-packages'

export type DistributionError = 'invalid' | 'too_large' | 'denied' | 'integrity' | 'incompatible'
  | 'stale' | 'conflict' | 'busy' | 'read_only' | 'unavailable' | 'timeout'
export type Result<T> = Extract<ProjectReply<T>, { ok: true }> | {
  ok: false
  code: DistributionError
  requestId: string
}

type Target = { os: 'any'; arch: 'any'; abi: 'none' }
  | { os: 'windows'; arch: 'x64' | 'arm64'; abi: 'msvc' }
  | { os: 'linux'; arch: 'x64' | 'arm64'; abi: 'gnu' | 'musl' }
type Source = { sourceId: string; publisher: string }
type Artifact = Source & { id: string; target: Target; version: string; sha256: string }
type Range = { min: number; max: number }
type Versions = Record<string, number[]>
type Interfaces = { methods: Versions; events: Versions }
type Channel = 'trial' | 'stable'

export interface Release extends Artifact {
  format: 1
  byteLength: number
  keyId: string
  issuedAt: number
  expiresAt: number
  manifestVersion: 1
  sdkVersion: string
  hostApiRange: Range
  interfaces: Record<string, Interfaces>
  extensions: Record<string, unknown>
  critical: string[]
}
export interface ReleaseFile {
  manifest: Uint8Array
  release: Uint8Array
  signature: Uint8Array
}
export interface ReleaseSignature {
  alg: 'Ed25519'
  keyId: string
  signature: string
}

type Validity = { validFrom: number; expiresAt: number; keyId: string; channel: Channel }
type Scope = { publisher: string } | { sourceId: string } | { keyId: string }
  | { publisher: string; id: string; version: string } | { sha256: string }
export interface PolicyRevocation {
  ruleId: string
  scope: Scope
  effectiveAt: number
  reasonCode: string
  liftApproval?: string
}
type Revision = { version: string; sha256: string }
export interface Rollout extends Source {
  rolloutId: string
  revision: number
  id: string
  target: Target
  from: Revision
  to: Revision
  allowed: { projectInstance: string; subjectId: string }[]
  channel: Channel
  startsAt: number
  expiresAt: number
  approval: string
  expectedEpoch: number
  rollback: Revision
}
export interface Policy {
  format: 1
  domain: string
  rootRevision: number
  delegationDigest: string
  keyId: string
  sequence: number
  previousDigest: string
  publishedAt: number
  expiresAt: number
  publishers: (Source & Validity & { publicKey: string })[]
  approvals: (Artifact & Validity & { releaseDigest: string })[]
  revocations: PolicyRevocation[]
  rollouts: Rollout[]
}

export interface HostCapabilities extends Interfaces {
  hostApiRange: Range
  // Supplied by the trusted resolver after partitioning by source and publisher.
  dependencies?: Record<string, { missingRequired: string[]; missingOptional: string[] }>
}
type Selection = { methods: Record<string, number>; events: Record<string, number>; blocked: string[]; degraded: string[] }
export interface Compatibility {
  compatible: boolean
  hostApi: 1 | null
  blocked: string[]
  contributions: Record<string, Selection>
}

export type Change = { sourceId: string; releaseDigest: string; select?: Record<string, string> }
  | { sourceId: string; unbind: string[] }
export type DistributionRequest = GrantedScope & (
  | ({ action: 'preview' } & Change)
  | { action: 'repair'; sourceId: string; unbind: string[] }
  | { action: 'confirm'; planId: string }
  | { action: 'apply' | 'promote' | 'rollback'; planId: string; opId: string; expectedEpoch: number }
  | { action: 'status' | 'reconcile'; opId: string }
  | { action: 'list'; cursor?: string }
  | { action: 'openPanel' | 'runCommand' | 'readSkill'; handle: string }
)

export interface Principal {
  identityDomain: string
  subjectId: string
  session: string
  window: string
  strength: string
  expiresAt: number
  authEpoch: number
}
export interface Ctx {
  principal: Principal
  projectInstance: string
  root: string
  action: DistributionRequest['action']
  grantId: string
  requestId: string
  deadline: number
}
export interface Stamp {
  domain: string
  rootRevision: number
  sequence: number
  policyDigest: string
  denyGeneration: number
  authEpoch: number
  epoch: number
  expiresAt: number
}
export interface Proof extends Artifact {
  domain: string
  releaseDigest: string
  keyId: string
  sequence: number
  policyDigest: string
  originalRef: string
  manifest: ResourcePackage
  compatibility: Compatibility
}
export interface Decision {
  state: 'allow' | 'deny' | 'unknown'
  rules: PolicyRevocation[]
  nextBoundary: number
}
export type Epochs = Record<string, number>
export interface Intent extends Source {
  v: 1
  identityDomain: string
  projectInstance: string
  subjectId: string
  binding: string
  action: 'apply' | 'promote' | 'rollback' | 'repair'
  opId: string
  requestKey: string
  parameterDigest: string
  target: Target
  expectedEpoch: number
}
type Diff = { bound: string[]; removed: string[]; retained: string[] }
export interface Receipt extends Diff {
  opId: string
  epoch: number
  auditId: string
}
export type Op = { intent: Intent } & (
  | { state: 'committed'; receipt: Receipt }
  | { state: 'planned' | 'confirmed' | 'pending' | 'unknown' | 'aborted'; receipt?: never }
)
export interface Snapshot {
  epoch: number
  proofs: Proof[]
  locks: (CapabilityLock & { consumerProof: Proof; providerProof: Proof })[]
}
export interface Plan extends Snapshot {
  planId: string
  diff: Diff
  stamp: Stamp
  digest: string
  expiresAt: number
}
export interface Confirmation {
  principal: Principal
  projectInstance: string
  root: string
  action: Intent['action']
  planDigest: string
  nonce: string
  expiresAt: number
}
export type AuthProof = Confirmation & { reauthenticatedAt: number }

export interface DistributionPolicy {
  refreshPolicy(ctx: Ctx, domain: string): Promise<Result<Stamp>>
  verifyRelease(ctx: Ctx, files: ReleaseFile, stamp: Stamp): Promise<Result<Proof>>
  checkRevocation(ctx: Ctx, proof: Proof, stamp: Stamp): Promise<Result<Decision>>
  assertCurrent(ctx: Ctx, stamp: Stamp): void
}

export interface DistributionStore {
  snapshot(ctx: Ctx, stamp: Stamp): Promise<Result<Snapshot>>
  beginIntent(ctx: Ctx, intent: Intent): Promise<Result<Op>>
  commit(ctx: Ctx, op: Op, plan: Plan, stamp: Stamp, confirmation: Confirmation): Promise<Result<Receipt>>
  status(ctx: Ctx, opId: string): Promise<Result<Op>>
  isolate(domain: string, decision: Decision, stamp: Stamp): Promise<Result<Epochs>>
}

export interface DistributionRollout {
  plan(ctx: Ctx, change: Change): Promise<Result<Plan>>
  promote(ctx: Ctx, planId: string, opId: string, confirmation: Confirmation): Promise<Result<Receipt>>
  rollback(ctx: Ctx, planId: string, opId: string, authProof: AuthProof, confirmation: Confirmation): Promise<Result<Receipt>>
  reconcile(ctx: Ctx, opId: string): Promise<Result<Op>>
}

type Row = Record<string, unknown>
const maxChars = 262144
const maxBytes = 4 * maxChars
const forbidden = new Set(['__proto__', 'constructor', 'prototype'])

class Invalid extends Error {
  constructor(readonly code: DistributionError) {
    super(code)
  }
}

function check(ok: unknown, code: DistributionError = 'invalid'): asserts ok {
  if (!ok) throw new Invalid(code)
}

function result<T>(requestId: string, parse: () => T): Result<T> {
  try {
    return { ok: true, value: parse() }
  } catch (error) {
    return { ok: false, code: error instanceof Invalid ? error.code : 'invalid', requestId }
  }
}

// Match G1's strictJson without importing a platform host into the contract.
function json(bytes: Uint8Array): unknown {
  check(bytes instanceof Uint8Array)
  check(bytes.byteLength <= maxBytes, 'too_large')
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  check(raw.length <= maxChars, 'too_large')
  check(!raw.startsWith('\uFEFF'))
  const value: unknown = JSON.parse(raw)
  const stack: Set<string>[] = []
  for (const match of raw.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
    const token = match[0]
    if (token === '{' || token === '[') {
      check(stack.length < 8, 'too_large')
      stack.push(new Set())
    } else if (token === '}' || token === ']') {
      stack.pop()
    } else {
      const decoded: string = JSON.parse(token)
      check(!/[\uD800-\uDFFF]/u.test(decoded))
      let end = match.index + token.length
      while (end < raw.length && /\s/.test(raw[end])) end++
      if (raw[end] === ':') {
        const keys = stack[stack.length - 1]
        check(keys && !keys.has(decoded) && !forbidden.has(decoded))
        keys.add(decoded)
      }
    }
  }
  return value
}

function record(value: unknown, max = 256): Row {
  check(value && typeof value === 'object' && !Array.isArray(value))
  const proto = Object.getPrototypeOf(value)
  check(proto === Object.prototype || proto === null)
  const keys = Reflect.ownKeys(value)
  check(keys.length <= max, 'too_large')
  const copy: Row = Object.create(null)
  for (const key of keys) {
    check(typeof key === 'string' && !forbidden.has(key))
    const field = Object.getOwnPropertyDescriptor(value, key)
    check(field?.enumerable && Object.hasOwn(field, 'value') && field.value !== undefined)
    copy[key] = field.value
  }
  return copy
}

function exact(value: unknown, fields: string) {
  const row = record(value)
  const names = fields.split(' ')
  check(Object.keys(row).length === names.length && names.every(name => Object.hasOwn(row, name)))
  return row
}

function list(value: unknown, max: number, min = 0): unknown[] {
  check(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype)
  const size: unknown = Object.getOwnPropertyDescriptor(value, 'length')?.value
  check(typeof size === 'number' && Number.isSafeInteger(size) && size >= min)
  check(size <= max, 'too_large')
  check(Reflect.ownKeys(value).length === size + 1)
  return Array.from({ length: size }, (_, i) => {
    const field = Object.getOwnPropertyDescriptor(value, String(i))
    check(field?.enumerable && Object.hasOwn(field, 'value'))
    return field.value
  })
}

function unique<T>(items: T[]) {
  check(new Set(items).size === items.length)
  return items
}

function number(value: unknown, min = 0) {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= min)
  return value
}

function text(value: unknown, max = 128) {
  check(typeof value === 'string')
  check(value.length <= max, 'too_large')
  check(value.trim() && !/[\0\uD800-\uDFFF]/u.test(value))
  return value
}

function token(value: unknown) {
  const name = text(value)
  check(/^[a-zA-Z0-9_-]+$/.test(name))
  return name
}

function id(value: unknown) {
  const name = text(value, 64)
  check(/^[a-z][a-z0-9.-]{0,63}$/.test(name) && !forbidden.has(name))
  return name
}

function digest(value: unknown) {
  check(typeof value === 'string' && /^[0-9a-f]{64}$/.test(value))
  return value
}

function version(value: unknown) {
  check(typeof value === 'string' && /^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(value))
  return value
}

function target(value: unknown) {
  const { os, arch, abi } = exact(value, 'os arch abi')
  if (os === 'any') check(arch === 'any' && abi === 'none')
  else {
    check(arch === 'x64' || arch === 'arm64')
    check((os === 'windows' && abi === 'msvc') || (os === 'linux' && (abi === 'gnu' || abi === 'musl')))
  }
}

function interval(start: unknown, end: unknown) {
  check(number(start) < number(end))
}

function artifact(row: Row) {
  id(row.sourceId)
  id(row.publisher)
  id(row.id)
  version(row.version)
  digest(row.sha256)
  target(row.target)
}

function range(input: unknown) {
  const row = exact(input, 'min max')
  const min = number(row.min, 1)
  const max = number(row.max, min)
  return min <= 1 && max >= 1
}

function versions(input: unknown): Versions {
  const map: Versions = Object.create(null)
  for (const [name, values] of Object.entries(record(input, 32))) {
    check(/^[a-zA-Z][a-zA-Z0-9.-]*$/.test(text(name, 64)))
    map[name] = unique(list(values, 32, 1).map(item => number(item, 1)))
  }
  return map
}

function interfaces(input: unknown) {
  const parts = Object.entries(record(input, 64))
  check(parts.length)
  return parts.map(([key, entry]) => {
    const row = exact(entry, 'methods events')
    return { key: id(key), methods: versions(row.methods), events: versions(row.events) }
  })
}

function releaseFields(value: unknown) {
  const row = exact(value, 'format sourceId publisher id version target sha256 byteLength keyId issuedAt expiresAt manifestVersion sdkVersion hostApiRange interfaces extensions critical')
  check(row.format === 1 && row.manifestVersion === 1)
  artifact(row)
  check(number(row.byteLength, 1) <= maxBytes, 'too_large')
  digest(row.keyId)
  interval(row.issuedAt, row.expiresAt)
  version(row.sdkVersion)
  range(row.hostApiRange)
  record(row.extensions)
  check(Array.isArray(row.critical) && !row.critical.length)
  return interfaces(row.interfaces)
}

export function parseRelease(bytes: Uint8Array): Result<Release> {
  return result('release', () => {
    const value = json(bytes)
    releaseFields(value)
    return value as Release
  })
}

export function parseReleaseSignature(bytes: Uint8Array): Result<ReleaseSignature> {
  return result('signature', () => {
    const row = exact(json(bytes), 'alg keyId signature')
    check(row.alg === 'Ed25519')
    const signature = text(row.signature)
    check(/^[A-Za-z0-9+/]{85}[AQgw]==$/.test(signature) && atob(signature).length === 64)
    return { alg: 'Ed25519' as const, keyId: digest(row.keyId), signature }
  })
}

function channel(row: Row) {
  check(row.channel === 'trial' || row.channel === 'stable')
}

function validity(row: Row) {
  id(row.sourceId)
  id(row.publisher)
  interval(row.validFrom, row.expiresAt)
  digest(row.keyId)
  channel(row)
}

function revocation(item: unknown) {
  const row = exact(item, Object.hasOwn(record(item), 'liftApproval')
    ? 'ruleId scope effectiveAt reasonCode liftApproval' : 'ruleId scope effectiveAt reasonCode')
  if (row.liftApproval !== undefined) token(row.liftApproval)
  token(row.reasonCode)
  number(row.effectiveAt)
  const scope = record(row.scope)
  if (Object.hasOwn(scope, 'version')) {
    exact(scope, 'publisher id version')
    id(scope.publisher)
    id(scope.id)
    version(scope.version)
  } else {
    check(Object.keys(scope).length === 1)
    if (scope.publisher !== undefined) id(scope.publisher)
    else if (scope.sourceId !== undefined) id(scope.sourceId)
    else if (scope.keyId !== undefined) digest(scope.keyId)
    else digest(scope.sha256)
  }
  return token(row.ruleId)
}

function rollout(item: unknown) {
  const row = exact(item, 'rolloutId revision sourceId publisher id target from to allowed channel startsAt expiresAt approval expectedEpoch rollback')
  number(row.revision, 1)
  id(row.sourceId)
  id(row.publisher)
  id(row.id)
  target(row.target)
  for (const ref of [row.from, row.to, row.rollback]) {
    const value = exact(ref, 'version sha256')
    version(value.version)
    digest(value.sha256)
  }
  unique(list(row.allowed, 256, 1).map(entry => {
    const pair = exact(entry, 'projectInstance subjectId')
    return `${token(pair.projectInstance)}:${token(pair.subjectId)}`
  }))
  channel(row)
  interval(row.startsAt, row.expiresAt)
  token(row.approval)
  number(row.expectedEpoch)
  return token(row.rolloutId)
}

// Resolve lazily so browser bundles can import the request parser without a node:crypto import.
function nodeCrypto(): typeof import('node:crypto') {
  const crypto = (globalThis as typeof globalThis & {
    process?: { getBuiltinModule?: (id: string) => unknown }
  }).process?.getBuiltinModule?.('node:crypto')
  check(crypto && typeof crypto === 'object', 'unavailable')
  return crypto as typeof import('node:crypto')
}

export function parsePolicy(bytes: Uint8Array): Result<Policy> {
  return result('policy', () => {
    const value = json(bytes)
    const row = exact(value, 'format domain rootRevision delegationDigest keyId sequence previousDigest publishedAt expiresAt publishers approvals revocations rollouts')
    check(row.format === 1)
    id(row.domain)
    number(row.rootRevision, 1)
    number(row.sequence, 1)
    digest(row.delegationDigest)
    digest(row.keyId)
    digest(row.previousDigest)
    interval(row.publishedAt, row.expiresAt)
    unique(list(row.publishers, 256).map(entry => {
      const key = exact(entry, 'sourceId publisher channel keyId publicKey validFrom expiresAt')
      validity(key)
      const encoded = text(key.publicKey)
      const der = Buffer.from(encoded, 'base64')
      check(der.length === 44 && der.toString('base64') === encoded &&
        der.subarray(0, 12).toString('hex') === '302a300506032b6570032100')
      check(nodeCrypto().createHash('sha256').update(der).digest('hex') === key.keyId, 'integrity')
      return [key.sourceId, key.publisher, key.channel, key.keyId].join(':')
    }))
    unique(list(row.approvals, 256).map(entry => {
      const approval = exact(entry, 'sourceId publisher id version target sha256 releaseDigest keyId channel validFrom expiresAt')
      validity(approval)
      artifact(approval)
      digest(approval.releaseDigest)
      const { os, arch, abi } = record(approval.target)
      return [approval.publisher, approval.id, approval.version, os, arch, abi, approval.channel].join(':')
    }))
    unique(list(row.revocations, 256).map(revocation))
    unique(list(row.rollouts, 256).map(rollout))
    return value as Policy
  })
}

export function negotiate(release: Release, host: HostCapabilities): Result<Compatibility> {
  return result('negotiate', () => {
    const parts = releaseFields(release)
    const data = record(host)
    exact(data, data.dependencies === undefined ? 'hostApiRange methods events' : 'hostApiRange methods events dependencies')
    const supported = { methods: versions(data.methods), events: versions(data.events) }
    const dependencies = record(data.dependencies === undefined ? {} : data.dependencies, 64)
    const common = range(data.hostApiRange) && range(release.hostApiRange)
    const blocked: string[] = []
    if (!common) blocked.push('hostApi')
    if (!release.sdkVersion.startsWith('1.')) blocked.push('sdkVersion')
    if (release.target.os !== 'any') blocked.push('target')
    const contributions: Record<string, Selection> = Object.create(null)
    for (const part of parts) {
      const choice: Selection = { methods: Object.create(null), events: Object.create(null), blocked: [], degraded: [] }
      contributions[part.key] = choice
      for (const kind of ['methods', 'events'] as const) {
        for (const [name, offered] of Object.entries(part[kind])) {
          const matches = offered.filter(v => supported[kind][name]?.includes(v))
          if (matches.length) choice[kind][name] = Math.max(...matches)
          else choice.blocked.push(`${kind}.${name}`)
        }
      }
      if (Object.hasOwn(dependencies, part.key)) {
        const deps = exact(dependencies[part.key], 'missingRequired missingOptional')
        const required = list(deps.missingRequired, 32).map(id)
        choice.degraded = list(deps.missingOptional, 32).map(id)
        unique([...required, ...choice.degraded])
        choice.blocked.push(...required.map(name => `requires.${name}`))
        delete dependencies[part.key]
      }
      if (choice.blocked.length) blocked.push(part.key)
    }
    check(!Object.keys(dependencies).length)
    return { compatible: !blocked.length, hostApi: common ? 1 as const : null, blocked, contributions }
  })
}

function selection(input: unknown) {
  const choices = record(input)
  check(Object.keys(choices).length)
  const name = '[a-z][a-z0-9.-]{0,63}'
  const part = `${name}/${name}#${name}`
  const consumer = new RegExp(`^${part}:${name}$`)
  const provider = new RegExp(`^${part}$`)
  for (const [key, value] of Object.entries(choices)) {
    const selected = text(value, 194)
    check(consumer.test(key) && provider.test(selected))
    // The host still checks both endpoints against its trusted source and publisher.
    check(key.split('/')[0] === selected.split('/')[0], 'denied')
  }
  return choices
}

export function parseDistributionRequest(input: unknown): Result<DistributionRequest> {
  return result('distribution-v1', () => {
    const row = record(input, 10)
    check(row.v === 1)
    text(row.projectId, 256)
    text(row.projectPath, 4096)
    token(row.grantId)
    const fields = (extra = '') => exact(row, `v projectId projectPath grantId action${extra && ` ${extra}`}`)
    switch (row.action) {
      case 'preview':
      case 'repair':
        id(row.sourceId)
        if (row.unbind !== undefined) {
          fields('sourceId unbind')
          row.unbind = unique(list(row.unbind, 256, 1).map(digest))
        } else {
          check(row.action === 'preview')
          fields(row.select === undefined ? 'sourceId releaseDigest' : 'sourceId releaseDigest select')
          digest(row.releaseDigest)
          if (row.select !== undefined) row.select = selection(row.select)
        }
        break
      case 'confirm':
        fields('planId')
        token(row.planId)
        break
      case 'apply':
      case 'promote':
      case 'rollback':
        fields('planId opId expectedEpoch')
        token(row.planId)
        token(row.opId)
        number(row.expectedEpoch)
        break
      case 'status':
      case 'reconcile':
        fields('opId')
        token(row.opId)
        break
      case 'list':
        fields(row.cursor === undefined ? '' : 'cursor')
        if (row.cursor !== undefined) token(row.cursor)
        break
      case 'openPanel':
      case 'runCommand':
      case 'readSkill':
        fields('handle')
        token(row.handle)
        break
      default:
        throw new Invalid('invalid')
    }
    return row as DistributionRequest
  })
}
