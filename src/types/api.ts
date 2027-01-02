/**
 * Session partition shared by the in-app browser webviews. The renderer's
 * webview attribute must match the main process's will-attach-webview gate
 * exactly, or webview attach is silently blocked.
 */
import type { Capability, CapabilityLock } from '../../research/tauri-spike/contracts/plugins/packages'
import type { ProjectArtifactRequest, ProjectArtifactResponse } from '../../research/tauri-spike/contracts/plugins/project-artifacts'
import type { HeadlessProvider, TerminalAgent } from '../../research/tauri-spike/contracts/plugins/providers'
import type { GrantedScope, ProjectGrantRequest, ProjectReply, StaticPackageRequest } from '../../research/tauri-spike/contracts/plugins/static-packages'
import type { CodingActivity, CodingMessage } from './coding'
import type { ScheduledTaskRecord } from './scheduled-tasks'
import type { UsageQuery, UsageRequest, UsageResult } from './usage'

export const BROWSER_PARTITION = 'persist:prime-work-browser'

export interface ProjectGrantResults {
  request: { grantId: string; expiresAt: number }
  revoke: { revoked: true }
}

type StaticDiff = { bound: string[]; removed: string[]; retained: string[] }
type StaticIdentity = { sourceId: 'aio'; publisher: string; id: string; version: string; digest: string }
type StaticDegraded = Array<Capability & { consumer: string }>
type StaticText<K extends 'panel' | 'command' | 'skill'> = {
  kind: K; key: string; digest: string; text: string; epoch: number
}

export interface StaticPackageResults {
  preview: {
    planId: string; epoch: number; diff: StaticDiff; repair: boolean
    locks: CapabilityLock[]; degraded: StaticDegraded; expiresAt: number
  } & Partial<StaticIdentity & { permissions: never[] }>
  apply: StaticDiff & { epoch: number }
  status: { state: 'committed'; epoch: number } | { state: 'unknown' }
  list: {
    epoch: number
    items: Array<StaticIdentity & {
      handle: string; key: string; kind: 'panel' | 'command' | 'skill'; contributionId: string; degraded: StaticDegraded
    }>
    next?: string
  }
  openPanel: StaticText<'panel'>
  runCommand: StaticText<'command'> & { auditId: string }
  readSkill: StaticText<'skill'>
}

export type PluginProjectInvalidation = { projectId: string }
export type StaticPackagesChanged = PluginProjectInvalidation & { epoch: number }

export type DistributionAction = 'preview' | 'confirm' | 'apply' | 'status' | 'list' | 'openPanel'
  | 'runCommand' | 'readSkill' | 'repair' | 'promote' | 'rollback' | 'reconcile'
// Mirrors contracts/plugins/distribution.ts without node-only imports. Renderer
// types expose requests and results only; native confirmation stays in the host.
export type DistributionRequest = GrantedScope & (
  | { action: 'preview'; sourceId: string; releaseDigest: string; select?: Record<string, string> }
  | { action: 'preview' | 'repair'; sourceId: string; unbind: string[] }
  | { action: 'confirm'; planId: string }
  | { action: 'apply' | 'promote' | 'rollback'; planId: string; opId: string; expectedEpoch: number }
  | { action: 'status' | 'reconcile'; opId: string }
  | { action: 'list'; cursor?: string }
  | { action: 'openPanel' | 'runCommand' | 'readSkill'; handle: string }
)
export type DistributionError = 'invalid' | 'too_large' | 'denied' | 'integrity' | 'incompatible'
  | 'stale' | 'conflict' | 'busy' | 'read_only' | 'unavailable' | 'timeout'
export type DistributionReply<T> = { ok: true; value: T } | { ok: false; code: DistributionError; requestId: string }
export type DistributionMode = 'apply' | 'promote' | 'rollback' | 'repair'
export interface DistributionCapabilities {
  readonly repair: boolean
  readonly mode: DistributionMode
}
export type DistributionApi = (<R extends DistributionRequest>(input: R) => Promise<DistributionReply<DistributionResults[R['action']]>>) & {
  readonly capabilities?: DistributionCapabilities
}

export interface DistributionPlan {
  planId: string
  epoch: number
  diff: { bound: string[]; removed: string[]; retained: string[] }
  stamp: {
    domain: string; rootRevision: number; sequence: number; policyDigest: string
    denyGeneration: number; authEpoch: number; epoch: number; expiresAt: number
  }
  digest: string
  expiresAt: number
  proofs: unknown[]
  locks: unknown[]
}
export interface DistributionReceipt {
  opId: string; epoch: number; auditId: string
  bound: string[]; removed: string[]; retained: string[]
}
export interface DistributionOp {
  intent: unknown
  state: 'planned' | 'confirmed' | 'pending' | 'committed' | 'unknown' | 'aborted'
  receipt?: DistributionReceipt
}
type DistributionIdentity = {
  sourceId: string; publisher: string; id: string; version: string; digest: string
}
export type DistributionDegraded = Array<Capability & { consumer: string }>
type DistributionText<K extends 'panel' | 'command' | 'skill'> = {
  kind: K; key: string; digest: string; text: string; epoch: number
}
export interface DistributionList {
  epoch: number
  items: Array<DistributionIdentity & {
    handle: string; key: string; kind: 'panel' | 'command' | 'skill'; contributionId: string
    degraded: DistributionDegraded
  }>
  next?: string
}
export interface DistributionResults {
  preview: DistributionPlan
  confirm: DistributionPlan
  apply: DistributionReceipt
  promote: DistributionReceipt
  rollback: DistributionReceipt
  repair: DistributionPlan
  status: DistributionOp
  reconcile: DistributionOp
  list: DistributionList
  openPanel: DistributionText<'panel'>
  runCommand: DistributionText<'command'> & { auditId: string }
  readSkill: DistributionText<'skill'>
}
export type DistributionChanged = PluginProjectInvalidation & { epoch: number }

const distributionForbidden = new Set(['__proto__', 'constructor', 'prototype'])
const distributionStates = new Set(['planned', 'confirmed', 'pending', 'committed', 'unknown', 'aborted'])
const distributionIntentActions = new Set(['apply', 'promote', 'rollback', 'repair'])

function rejectDistribution(): never {
  throw new Error('Invalid distribution response')
}

function distributionRecord(value: unknown, max = 256): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) rejectDistribution()
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) rejectDistribution()
  const keys = Reflect.ownKeys(value)
  if (keys.length > max) rejectDistribution()
  const copy = Object.create(null) as Record<string, unknown>
  for (const key of keys) {
    if (typeof key !== 'string' || distributionForbidden.has(key)) rejectDistribution()
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value') || descriptor.value === undefined) rejectDistribution()
    copy[key] = descriptor.value
  }
  return copy
}

function distributionShape(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  const row = distributionRecord(value)
  for (const key of Object.keys(row)) {
    if (!required.includes(key) && !optional.includes(key)) rejectDistribution()
  }
  for (const key of required) if (!Object.hasOwn(row, key)) rejectDistribution()
  return row
}

function distributionExact(value: unknown, fields: readonly string[]): Record<string, unknown> {
  return distributionShape(value, fields)
}

function distributionList(value: unknown, max: number, min = 0): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) rejectDistribution()
  const size: unknown = Object.getOwnPropertyDescriptor(value, 'length')?.value
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < min || size > max) rejectDistribution()
  if (Reflect.ownKeys(value).length !== size + 1) rejectDistribution()
  const copy: unknown[] = []
  for (let index = 0; index < size; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) rejectDistribution()
    copy.push(descriptor.value)
  }
  return copy
}

function distributionString(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) rejectDistribution()
  if (value.includes('\0') || /[\uD800-\uDFFF]/u.test(value)) rejectDistribution()
  return value
}

function distributionToken(value: unknown): string {
  const text = distributionString(value, 128)
  if (!/^[A-Za-z0-9_-]+$/.test(text)) rejectDistribution()
  return text
}

function distributionId(value: unknown): string {
  const text = distributionString(value, 64)
  if (!/^[a-z][a-z0-9.-]{0,63}$/.test(text) || distributionForbidden.has(text)) rejectDistribution()
  return text
}

function distributionDigest(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) rejectDistribution()
  return value
}

function distributionVersion(value: unknown): string {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(value)) rejectDistribution()
  return value
}

function distributionInteger(value: unknown, min = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) rejectDistribution()
  return value
}

function distributionContributionKey(value: unknown): string {
  const text = distributionString(value, 194)
  if (!/^[a-z][a-z0-9.-]{0,63}\/[a-z][a-z0-9.-]{0,63}#[a-z][a-z0-9.-]{0,63}$/.test(text)) rejectDistribution()
  return text
}

function distributionDigestList(value: unknown, max = 256): void {
  for (const item of distributionList(value, max)) distributionDigest(item)
}

function distributionLetters(value: unknown): void {
  for (const item of distributionList(value, 256)) distributionString(item, 256)
}

function distributionTarget(value: unknown): void {
  const row = distributionExact(value, ['os', 'arch', 'abi'])
  if (row.os === 'any') {
    if (row.arch !== 'any' || row.abi !== 'none') rejectDistribution()
  } else if (row.os === 'windows') {
    if ((row.arch !== 'x64' && row.arch !== 'arm64') || row.abi !== 'msvc') rejectDistribution()
  } else if (row.os === 'linux') {
    if ((row.arch !== 'x64' && row.arch !== 'arm64') || (row.abi !== 'gnu' && row.abi !== 'musl')) rejectDistribution()
  } else rejectDistribution()
}

function distributionCapability(value: unknown): string {
  const row = distributionExact(value, ['name', 'version'])
  const name = distributionId(row.name)
  distributionInteger(row.version, 1)
  return name
}

function distributionCapabilities(value: unknown, seen: Set<string>, max = 32): void {
  for (const item of distributionList(value, max)) {
    const name = distributionCapability(item)
    if (seen.has(name)) rejectDistribution()
    seen.add(name)
  }
}

function distributionManifest(value: unknown): void {
  const row = distributionExact(value, ['publisher', 'id', 'version', 'hostApi', 'contributions'])
  distributionId(row.publisher)
  distributionId(row.id)
  distributionVersion(row.version)
  if (row.hostApi !== 1) rejectDistribution()
  const ids = new Set<string>()
  for (const item of distributionList(row.contributions, 64, 1)) {
    const part = distributionExact(item, ['id', 'kind', 'entry', 'activation', 'permissions', 'provides', 'requires', 'optional'])
    const id = distributionId(part.id)
    if (ids.has(id)) rejectDistribution()
    ids.add(id)
    if (part.kind !== 'panel' && part.kind !== 'command' && part.kind !== 'skill') rejectDistribution()
    distributionString(part.entry, 16384)
    if (part.activation !== 'manual') rejectDistribution()
    if (distributionList(part.permissions, 0).length) rejectDistribution()
    distributionCapabilities(part.provides, new Set())
    const needs = new Set<string>()
    distributionCapabilities(part.requires, needs)
    distributionCapabilities(part.optional, needs)
  }
}

// Release descriptors negotiate with version arrays, but a negotiated Selection
// records the single chosen version per interface (for example { openPanel: 2 }).
function distributionSelectionMap(value: unknown): void {
  for (const [name, version] of Object.entries(distributionRecord(value, 64))) {
    if (!/^[a-zA-Z][a-zA-Z0-9.-]{0,63}$/.test(distributionString(name, 64))) rejectDistribution()
    distributionInteger(version, 1)
  }
}

function distributionCompatibility(value: unknown): void {
  const row = distributionExact(value, ['compatible', 'hostApi', 'blocked', 'contributions'])
  if (typeof row.compatible !== 'boolean') rejectDistribution()
  if (row.hostApi !== 1 && row.hostApi !== null) rejectDistribution()
  distributionLetters(row.blocked)
  for (const [key, selection] of Object.entries(distributionRecord(row.contributions, 256))) {
    distributionId(key)
    const entry = distributionExact(selection, ['methods', 'events', 'blocked', 'degraded'])
    distributionSelectionMap(entry.methods)
    distributionSelectionMap(entry.events)
    distributionLetters(entry.blocked)
    for (const item of distributionList(entry.degraded, 32)) distributionId(item)
  }
}

export function normalizeDistributionCapabilities(value: unknown): DistributionCapabilities {
  try {
    const row = distributionRecord(value)
    if (row.mode === 'repair') return { repair: true, mode: 'repair' }
    if (row.mode === 'promote' || row.mode === 'rollback' || row.mode === 'apply') {
      return { repair: false, mode: row.mode }
    }
    if (row.repair === true) return { repair: true, mode: 'repair' }
  } catch {
    // Fail closed to ordinary management without repair capability.
  }
  return { repair: false, mode: 'apply' }
}

function distributionProof(value: unknown): void {
  const row = distributionExact(value, [
    'sourceId', 'publisher', 'id', 'target', 'version', 'sha256', 'domain', 'releaseDigest',
    'keyId', 'sequence', 'policyDigest', 'originalRef', 'manifest', 'compatibility',
  ])
  distributionId(row.sourceId)
  distributionId(row.publisher)
  distributionId(row.id)
  distributionTarget(row.target)
  distributionVersion(row.version)
  distributionDigest(row.sha256)
  distributionId(row.domain)
  distributionDigest(row.releaseDigest)
  distributionDigest(row.keyId)
  distributionInteger(row.sequence, 1)
  distributionDigest(row.policyDigest)
  distributionString(row.originalRef, 4096)
  distributionManifest(row.manifest)
  distributionCompatibility(row.compatibility)
}

function distributionLock(value: unknown): void {
  const row = distributionExact(value, [
    'name', 'version', 'consumer', 'provider', 'versionOfPackage', 'digest', 'optional',
    'consumerProof', 'providerProof',
  ])
  distributionId(row.name)
  distributionInteger(row.version, 1)
  distributionContributionKey(row.consumer)
  distributionContributionKey(row.provider)
  distributionVersion(row.versionOfPackage)
  distributionDigest(row.digest)
  if (typeof row.optional !== 'boolean') rejectDistribution()
  distributionProof(row.consumerProof)
  distributionProof(row.providerProof)
}

function distributionDiff(value: unknown): void {
  const row = distributionExact(value, ['bound', 'removed', 'retained'])
  distributionDigestList(row.bound)
  distributionDigestList(row.removed)
  distributionDigestList(row.retained)
}

function distributionPlan(value: unknown): string {
  const row = distributionExact(value, ['planId', 'epoch', 'diff', 'stamp', 'digest', 'expiresAt', 'proofs', 'locks'])
  const planId = distributionToken(row.planId)
  const epoch = distributionInteger(row.epoch)
  distributionDiff(row.diff)
  const stamp = distributionExact(row.stamp, [
    'domain', 'rootRevision', 'sequence', 'policyDigest', 'denyGeneration', 'authEpoch', 'epoch', 'expiresAt',
  ])
  distributionId(stamp.domain)
  distributionInteger(stamp.rootRevision, 1)
  distributionInteger(stamp.sequence, 1)
  distributionDigest(stamp.policyDigest)
  distributionInteger(stamp.denyGeneration)
  distributionInteger(stamp.authEpoch)
  if (distributionInteger(stamp.epoch) !== epoch) rejectDistribution()
  distributionInteger(stamp.expiresAt, 1)
  distributionDigest(row.digest)
  distributionInteger(row.expiresAt, 1)
  for (const item of distributionList(row.proofs, 256)) distributionProof(item)
  for (const item of distributionList(row.locks, 256)) distributionLock(item)
  return planId
}

function distributionReceipt(value: unknown, match?: { opId?: string; epoch?: number }): { opId: string; epoch: number } {
  const row = distributionExact(value, ['opId', 'epoch', 'auditId', 'bound', 'removed', 'retained'])
  const opId = distributionToken(row.opId)
  const epoch = distributionInteger(row.epoch)
  distributionToken(row.auditId)
  distributionDigestList(row.bound)
  distributionDigestList(row.removed)
  distributionDigestList(row.retained)
  if (match?.opId !== undefined && opId !== match.opId) rejectDistribution()
  if (match?.epoch !== undefined && epoch !== match.epoch) rejectDistribution()
  return { opId, epoch }
}

function distributionIntent(value: unknown): { opId: string; expectedEpoch: number } {
  const row = distributionExact(value, [
    'v', 'identityDomain', 'projectInstance', 'subjectId', 'binding', 'action', 'opId', 'requestKey',
    'parameterDigest', 'target', 'expectedEpoch', 'sourceId', 'publisher',
  ])
  if (row.v !== 1) rejectDistribution()
  distributionString(row.identityDomain, 256)
  distributionString(row.projectInstance, 256)
  distributionString(row.subjectId, 256)
  distributionString(row.binding, 256)
  if (typeof row.action !== 'string' || !distributionIntentActions.has(row.action)) rejectDistribution()
  const opId = distributionToken(row.opId)
  distributionToken(row.requestKey)
  distributionDigest(row.parameterDigest)
  distributionTarget(row.target)
  const expectedEpoch = distributionInteger(row.expectedEpoch)
  distributionId(row.sourceId)
  distributionId(row.publisher)
  return { opId, expectedEpoch }
}

function distributionOp(value: unknown, expectedOpId?: string): void {
  const row = distributionShape(value, ['intent', 'state'], ['receipt'])
  if (typeof row.state !== 'string' || !distributionStates.has(row.state)) rejectDistribution()
  const intent = distributionIntent(row.intent)
  if (expectedOpId !== undefined && intent.opId !== expectedOpId) rejectDistribution()
  if (row.state === 'committed') {
    if (!Object.hasOwn(row, 'receipt')) rejectDistribution()
    distributionReceipt(row.receipt, { opId: intent.opId, epoch: intent.expectedEpoch + 1 })
  } else if (Object.hasOwn(row, 'receipt')) rejectDistribution()
}

function distributionResultList(value: unknown): void {
  const row = distributionShape(value, ['epoch', 'items'], ['next'])
  distributionInteger(row.epoch)
  for (const item of distributionList(row.items, 256)) {
    const entry = distributionExact(item, [
      'sourceId', 'publisher', 'id', 'version', 'digest', 'handle', 'key', 'kind', 'contributionId', 'degraded',
    ])
    distributionId(entry.sourceId)
    distributionId(entry.publisher)
    distributionId(entry.id)
    distributionVersion(entry.version)
    distributionDigest(entry.digest)
    distributionToken(entry.handle)
    distributionContributionKey(entry.key)
    if (entry.kind !== 'panel' && entry.kind !== 'command' && entry.kind !== 'skill') rejectDistribution()
    distributionId(entry.contributionId)
    for (const item of distributionList(entry.degraded, 32)) {
      const degraded = distributionExact(item, ['name', 'version', 'consumer'])
      distributionId(degraded.name)
      distributionInteger(degraded.version, 1)
      distributionContributionKey(degraded.consumer)
    }
  }
  if (Object.hasOwn(row, 'next')) distributionToken(row.next)
}

function distributionText(value: unknown, kind: 'panel' | 'command' | 'skill'): void {
  const row = kind === 'command'
    ? distributionExact(value, ['kind', 'key', 'digest', 'text', 'epoch', 'auditId'])
    : distributionExact(value, ['kind', 'key', 'digest', 'text', 'epoch'])
  if (row.kind !== kind) rejectDistribution()
  distributionContributionKey(row.key)
  distributionDigest(row.digest)
  distributionString(row.text, 16384)
  distributionInteger(row.epoch)
  if (kind === 'command') distributionToken(row.auditId)
}

export function isValidDistributionResult(
  request: { action: DistributionAction; planId?: string; opId?: string; expectedEpoch?: number },
  value: unknown,
): boolean {
  try {
    switch (request.action) {
      case 'preview':
      case 'repair':
        distributionPlan(value)
        return true
      case 'confirm':
        return typeof request.planId === 'string' && distributionPlan(value) === request.planId
      case 'apply':
      case 'promote':
      case 'rollback': {
        if (typeof request.opId !== 'string' || typeof request.expectedEpoch !== 'number') return false
        const receipt = distributionReceipt(value)
        return receipt.opId === request.opId && receipt.epoch === request.expectedEpoch + 1
      }
      case 'status':
      case 'reconcile':
        if (typeof request.opId !== 'string') return false
        distributionOp(value, request.opId)
        return true
      case 'list':
        distributionResultList(value)
        return true
      case 'openPanel':
        distributionText(value, 'panel')
        return true
      case 'runCommand':
        distributionText(value, 'command')
        return true
      case 'readSkill':
        distributionText(value, 'skill')
        return true
      default:
        return false
    }
  } catch {
    return false
  }
}

export type ThemeMode = 'system' | 'light' | 'dark'
export type WorkspaceView = 'memory' | 'session' | 'projects' | 'activity' | 'plugins' | 'skills' | 'settings' | 'gateway' | 'usage'
export type InspectorTab = 'summary' | 'changes' | 'browser' | 'files'
export type SessionStatus = 'idle' | 'running' | 'waiting' | 'complete' | 'failed' | 'unknown'

export const HARNESS_IDS = ['omp'] as const
export type HarnessId = (typeof HARNESS_IDS)[number]

/**
 * OMP tool-approval preference. 'inherit' defers to OMP's own
 * `~/.omp/agent/config.yml`; the other values are passed to the omp CLI as
 * `--approval-mode` when starting an OMP runtime.
 */
export const OMP_APPROVAL_MODES = ['inherit', 'always-ask', 'write', 'yolo'] as const
export type OmpApprovalMode = (typeof OMP_APPROVAL_MODES)[number]

export interface HarnessStatus {
  path: string | null
  version: string | null
}

export interface AppMeta {
  version: string
  platform: NodeJS.Platform
  homeDir: string
  harnesses: Record<HarnessId, HarnessStatus>
}

export type OmpInstallPhase = 'checking' | 'downloading' | 'verifying' | 'installing'
export interface InstalledOmp { path: string; version: string }

export type ApplicationMenuName = 'file' | 'edit' | 'view' | 'window' | 'help'

export type AppUpdatePhase = 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'not-available' | 'error' | 'unsupported'

export interface AppUpdateState {
  phase: AppUpdatePhase
  version?: string
  percent?: number
  message?: string
}

export interface ProjectRecord {
  id: string
  /** Agent harness this project grant belongs to; grants never cross harnesses. */
  harness: HarnessId
  name: string
  path: string
  folders: string[]
  primaryFolder: string
  pinned: boolean
  createdAt: string
  lastOpenedAt: string
  sessionCount: number
  gitBranch?: string
  inferred?: boolean
}

export interface SessionRecord {
  id: string
  /** Agent harness that owns this session; populated by the owning session service. */
  harness: HarnessId
  filePath: string
  projectPath: string
  title: string
  createdAt: string
  updatedAt: string
  lastUserMessageAt?: string
  status: SessionStatus
  model?: string
  provider?: string
  thinkingLevel?: string
  depth: number
  pinned?: boolean
  unread?: boolean
  /** Monotonic renderer lifecycle revision used to distinguish attention events. */
  eventRevision?: number
  /** Lifecycle revision that authored the current status; absent when the catalog owns it. */
  statusEventRevision?: number
  preview?: string
  lastUserInput?: string
  archived?: boolean
  syncRevision?: number
  /** Present while this session is being driven by an unattended long-run task; absent for ordinary interactive sessions. */
  longRun?: LongRunSessionSnapshot
}

export interface PromptImage {
  type: 'image'
  mimeType: string
  data: string
}

export interface BrowserAnnotationRect {
  x: number
  y: number
  width: number
  height: number
}

/** Element info captured from the embedded browser page. Every field is untrusted page data: bounded on capture, rendered as plain text only. */
export interface BrowserAnnotationElement {
  selector: string
  tagName: string
  id: string
  classes: string[]
  text: string
  href?: string
  src?: string
  rect: BrowserAnnotationRect
}

export interface BrowserAnnotation {
  id: string
  comment: string
  element: BrowserAnnotationElement
  pageUrl: string
  pageTitle: string
  /** True once the page navigated away after capture: the live marker is gone but the captured info remains valid. */
  stale: boolean
  createdAt: number
}

export type PrimeCompactionReason = 'manual' | 'threshold' | 'overflow' | 'requested'
export type PrimeCompactionStatus = 'running' | 'done' | 'failed' | 'cancelled'
export type PrimeCompactionOutcome = 'failed' | 'cancelled' | 'skipped'

export type MessagePart =
  | { type: 'text'; partId?: string; text: string }
  | { type: 'thinking'; partId?: string; text: string }
  | { type: 'toolCall'; partId?: string; id?: string; name: string; args?: unknown }
  | { type: 'toolResult'; partId?: string; name?: string; text: string; isError?: boolean; streaming?: boolean }
  | { type: 'agentMessage'; partId?: string; text: string; agentName?: string }
  | { type: 'image'; partId?: string; mimeType?: string; data?: string; dataTruncated?: boolean }
  | {
      type: 'compaction'
      partId?: string
      status: PrimeCompactionStatus
      reason?: PrimeCompactionReason
      outcome?: PrimeCompactionOutcome
      tokensBefore?: number
      firstKeptEntryId?: string
      summary?: string
      error?: string
      customInstructions?: string
      willRetry?: boolean
    }

export interface TranscriptMessage {
  id: string
  role: 'user' | 'assistant' | 'agent' | 'goal' | 'tool' | 'system'
  /** Renderer-local steering lifecycle. Persisted transcripts remain harness-owned. */
  steerState?: 'accepted' | 'read'
  /** Lightweight renderer-only boundary showing where an accepted steer was consumed. */
  kind?: 'steer-read-marker'
  timestamp?: string | number
  agentName?: string
  startedAt?: string | number
  completedAt?: string | number
  parts: MessagePart[]
  streaming?: boolean
}

export interface PrimeContextUsage {
  tokens: number | null
  contextWindow: number
  percent: number | null
}

export interface RuntimeInfo {
  runtimeId: string
  harness: HarnessId
  sessionId?: string
  sessionFile?: string
  cwd: string
  isStreaming: boolean
  sessionActions?: SessionActionSnapshot
  isCompacting?: boolean
  model?: { provider?: string; id?: string; name?: string } | null
  thinkingLevel?: string
  availableThinkingLevels?: PrimeThinkingLevel[]
  fastModeSupported?: boolean
  imageInputSupported?: boolean
  fastModeAvailable?: boolean
  serviceTier?: PrimeServiceTier
  contextUsage?: PrimeContextUsage
}

export const PRIME_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type PrimeThinkingLevel = (typeof PRIME_THINKING_LEVELS)[number]
export type PrimeServiceTier = 'auto' | 'default' | 'flex' | 'scale' | 'priority' | null
export type ProviderAuthMethod = 'oauth' | 'api_key' | 'external'
export type ProviderAuthSource = 'stored' | 'runtime' | 'environment' | 'prime_cli' | 'fallback' | 'models_json_key' | 'models_json_command' | 'stale'

export interface PrimeModelDescriptor {
  key: string
  provider: string
  id: string
  name: string
  reasoning: boolean
  input: Array<'text' | 'image'>
  contextWindow: number
  maxTokens: number
  availableThinkingLevels: PrimeThinkingLevel[]
  fastModeSupported: boolean
  available: boolean
  /** AncoderWork visibility policy for this harness; absent catalogs predate per-model controls. */
  enabled?: boolean
}

export interface PrimeProviderDescriptor {
  id: string
  name: string
  authMethod: ProviderAuthMethod
  configured: boolean
  authSource?: ProviderAuthSource
  authLabel?: string
  modelCount: number
  availableModelCount: number
  enabled: boolean
}

export interface PrimeModelCatalog {
  primeVersion: string
  refreshedAt: string
  models: PrimeModelDescriptor[]
  providers: PrimeProviderDescriptor[]
  warning?: string
}

export interface PrimeEventEnvelope {
  runtimeId: string
  event: Record<string, unknown>
}

export interface SessionChangeEvent {
  filePath?: string
  /** Harness whose session catalog changed; absent events predate harness scoping. */
  harness?: HarnessId
}

export interface SkillRecord {
  id: string
  name: string
  description: string
  kind: 'skill' | 'extension' | 'prompt' | 'package' | 'mcp'
  location: 'bundled' | 'user' | 'project' | 'system'
  path?: string
  enabled: boolean
  icon?: string
  source?: string
  /** MCP server ids this package exists to bridge. Used to collapse duplicate capability rows. */
  associatedMcpServers?: string[]
  associatedPackageSource?: string
  /** Exact bounded map key used only for definition removal; never rendered as display copy. */
  definitionKey?: string
  /** False when an external definition key cannot be represented safely by the app removal API. */
  definitionRemovalAvailable?: boolean
  availability?: {
    available: boolean
    detail: string
    actionUrl?: string
  }
}

export interface PluginWarning {
  scope: 'user' | 'project'
  path: string
  message: string
}

export interface SkillDocumentFile {
  name: string
  isDirectory: boolean
  /** True when this subdirectory itself contains a SKILL.md that omp's non-recursive discovery will never see. */
  hasNestedSkill: boolean
}

/** Full contents of one SKILL.md, read on demand for the skill detail view. */
export interface SkillDocument {
  frontmatter: {
    name?: string
    description?: string
    globs?: string
    alwaysApply?: string
    disableModelInvocation?: string
  }
  body: string
  truncated: boolean
  baseDir: string
  files: SkillDocumentFile[]
}

export type SkillRunPhase = 'planning' | 'generating' | 'static-check' | 'executing' | 'reviewing' | 'completed' | 'stopped'
export type SkillRunStopReason = 'completed' | 'budget' | 'cost-budget' | 'no-improvement' | 'runtime-failure' | 'user-stopped' | 'interrupted'

export interface SkillRunSample {
  id: string
  title: string
  input: string
  expected?: string
  generated: boolean
}

export interface SkillRunEvidence {
  sampleId: string
  status: 'passed' | 'failed' | 'pending' | 'unavailable'
  summary: string
  outputPath?: string
  reviewerPath?: string
}

export interface SkillRunReport {
  runId: string
  objective: string
  draftPath: string
  candidate: number
  staticCheck: { passed: boolean; issues: string[] }
  samples: SkillRunSample[]
  evidence: SkillRunEvidence[]
  costUsd: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  unpricedRequests: number
  completedAt?: string
}

export interface SkillRunSnapshot {
  runId: string
  phase: SkillRunPhase
  objective: string
  worktreePath: string
  draftPath?: string
  candidate: number
  maxCandidates: number
  startedAt: string
  elapsedMs: number
  budgetMs: number
  maxCostUsd?: number
  costUsd: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  unpricedRequests: number
  samplesPassed: number
  samplesTotal: number
  stopReason?: SkillRunStopReason
  message?: string
}

export interface SkillRunStartOptions {
  objective: string
  examples?: Array<{ input: string; expected?: string }>
  referencePaths?: string[]
  sourceSkillPath?: string
  model?: string
  budgetMs?: number
  maxCandidates?: number
  maxCostUsd?: number | null
}

export interface PluginCatalog {
  skills: SkillRecord[]
  warnings: PluginWarning[]
}

export type McpConnectionInput = {
  name: string
  scope: 'user' | 'project'
  projectPath?: string
} & (
  | { type: 'http'; url: string; auth?: 'none' | 'oauth' | 'bearer'; bearerTokenEnvVar?: string }
  | { type: 'stdio'; command: string; args?: string[] }
)

export interface McpStateInput {
  name: string
  scope: 'user' | 'project'
  projectPath?: string
  enabled: boolean
}

export interface ProjectResource {
  id: string
  title: string
  version: string
  bound: boolean
  text?: string
}

export type PluginArtifactSignoffState = 'unsigned' | 'valid' | 'invalid'

export interface PluginArtifactSignoffSummary {
  state: PluginArtifactSignoffState
  count: number
  validCount: number
}

export interface PluginArtifactListItem {
  artifactId: string
  revision: string
  digest: string
  createdAt: string
  signoff: PluginArtifactSignoffSummary
}

export interface PluginArtifactDetail extends PluginArtifactListItem {
  projectId: string
  content: unknown
  contentJson: string
  exportFormats: Array<'json' | 'text'>
  source: string
  author: string
  tool: string
  environment: string
  inputs: unknown
  inputsJson: string
  classification: string
}

export interface PluginArtifactVerification {
  projectId: string
  artifactId: string
  revision: string
  storedDigest: string
  computedDigest: string | null
  valid: boolean
  signoffs: Array<{
    artifactId: string
    revision: string
    digest: string
    signer: string
    signedAt: string
    statement: string
    valid: boolean
  }>
}

export interface PluginArtifactExport {
  projectId: string
  artifactId: string
  revision: string
  digest: string
  format: 'json' | 'text'
  mediaType: 'application/json' | 'text/plain'
  content: string
}

export type PluginArtifactInput =
  | { projectId: string; projectPath: string; action: 'list'; artifactId?: string }
  | { projectId: string; projectPath: string; action: 'get' | 'verify'; artifactId: string; revision: string }
  | { projectId: string; projectPath: string; action: 'export'; artifactId: string; revision: string; format: 'json' | 'text' }

export type PluginArtifactResult = PluginArtifactListItem[] | PluginArtifactDetail | PluginArtifactVerification | PluginArtifactExport

export type PluginWorkflowRunState = 'active' | 'paused' | 'cancelled' | 'failed' | 'completed'
export type PluginWorkflowNodeState = 'waiting' | 'executing' | 'pending_approval' | 'pending_reconcile' | 'succeeded' | 'failed' | 'cancelled' | 'missing_dependency'

export interface PluginWorkflowNodeStatus {
  nodeId: string
  state: PluginWorkflowNodeState
  pluginVersion: string
  agent: string
  model: string
  attempt: number
}

export interface PluginWorkflowRunStatus {
  runId: string
  name: string
  state: PluginWorkflowRunState
  createdAt?: string
  nodes: PluginWorkflowNodeStatus[]
}

export interface PluginWorkflowInput {
  projectId: string
  projectPath: string
  action: 'status' | 'getView'
  runId: string
}

export interface PluginRunMetrics {
  schemaVersion: 1
  status: 'exited' | 'timed_out' | 'revoked' | 'failed'
  exitCode: number | null
  durationMs: number
  prepareMs: number
  launchMs: number
  runMs: number
  cleanupMs: number
  peakCommitBytes: number
  outputBytes: number
  stdoutBytes: number
  stderrBytes: number
  eventCount: number
  error?: string
}

export interface PluginExecutionResult extends PluginRunMetrics {
  targetId: string
  projectId: string
  requestId?: string
}

export type PluginOperationRequest = { projectPath?: string } & (
  | { type: 'start'; requestKey: string; source: string; action: 'install' }
  | { type: 'start'; requestKey: string; source: string; action: CapabilityMutationInput['action']; scope: 'user' | 'project'; name: string }
  | { type: 'list' }
  | { type: 'get' | 'cancel'; operationId: string }
  | { type: 'reconcile'; operationId: string; confirmedStopped: true }
)

export interface PluginReceipt {
  operationId: string
  action: 'install' | CapabilityMutationInput['action']
  status: 'queued' | 'running' | 'cancelRequested' | 'cancelled' | 'succeeded' | 'failed' | 'unknown' | 'reviewed'
  reason: string | null
  target: string
}

export interface CapabilityMutationInput {
  kind: 'package' | 'mcp'
  action: 'enable' | 'disable' | 'remove'
  name: string
  /** Exact bounded MCP map key for definition-only removal. */
  definitionKey?: string
  source?: string
  scope: 'user' | 'project'
  projectPath?: string
}

export interface ExtensionInstallInput {
  source: string
  scope: 'user' | 'project'
  projectPath?: string
}

export interface ProjectFileEntry { path: string; type: 'file' | 'directory' }
export interface ProjectFileListing { entries: ProjectFileEntry[]; skipped: number; truncated: boolean }
export type CodeFileKind = 'source' | 'markdown' | 'json'
export interface CodeFileHandle {
  id: string
  fileName: string
  byteLength: number
  totalLines: number
  kind: CodeFileKind
}
export interface CodeLinePage { start: number; lines: string[] }
export interface ProjectCodeSearchMatch { path: string; line: number; column: number; preview: string }
export interface ProjectCodeSearchResult { matches: ProjectCodeSearchMatch[]; truncated: boolean }
export interface ProjectFileSearchResult { paths: string[]; truncated: boolean }

export type DesktopIdeId = 'vscode' | 'cursor' | 'trae'
export interface DesktopIde { id: DesktopIdeId; name: string }

export interface GitWorktree {
  path: string
  name: string
  branch?: string
  head: string
  current: boolean
  detached: boolean
}

export interface UnassignedIntegration {
  ownerProjectId: string
  cwd: string
  branch: string
  head: string
}

export interface UnassignedIntegrationReleaseResult {
  status: 'refused' | 'released' | 'released-unverified'
}

export type AgentWorktreeKind = 'terminal' | 'headless'
export type AgentWorktreeStatus = 'ready' | 'missing' | 'failed'

export interface AgentWorktreeAutomationStatus {
  phase: 'queued' | 'integrating' | 'merged' | 'blocked'
  deliveryCommit: string
  integrationPath?: string
  integrationBranch?: string
  baselineCommit?: string
  integrationCommit?: string
  verifiedCommit?: string
  integratedCommit?: string
  reason?: string
  conflictedPaths?: string[]
  retryWhenClean?: boolean
  /** Newest completed session commit waiting to be published after a retained integration settles. */
  pendingDeliveryCommit?: string
  /** Integration worktrees that could not be removed and must remain tracked across restarts. */
  retainedIntegrations?: Array<{
    integrationPath: string
    integrationBranch: string
    integrationCommit: string
  }>
}

export interface AgentWorktreeCreateOptions {
  baseBranch?: string
  kind: AgentWorktreeKind
  agent: HeadlessProvider
  role?: 'bot'
}

export interface AgentWorktreeRecord {
  createdFrom?: string
  recoveryWarning?: string
  id: string
  ownerProjectId: string
  /** Project grant used to authorize processes inside the worktree. */
  projectId: string
  cwd: string
  branch: string
  baseCommit: string
  targetBranch?: string
  kind: AgentWorktreeKind
  agent: HeadlessProvider
  role?: 'bot'
  status: AgentWorktreeStatus
  createdAt: string
  updatedAt: string
  dirty: boolean
  changeCount: number
  error?: string
  released?: boolean
  /** Durable close request while the worktree is busy or disposal is incomplete. */
  disposeRequestedAt?: string
  automation?: AgentWorktreeAutomationStatus
  recovery?: { phase: 'running' | 'interrupted'; error?: string }
}

export interface AgentWorktreeTrashTab {
  id: string
  projectId: string
  cwd: string
  ownerProjectId: string
  sourceCwd: string
  sourceBranch?: string
  provider: HeadlessProvider
  companionProvider?: HeadlessProvider
  role?: 'bot'
  botConversationId?: string
  ordinal: number
  codexModel?: string
  codexReasoningEffort?: string
  grokBuildModel?: string
  resume?: string
  branch?: string
  worktreeId: string
  submitted?: boolean
}

export interface AgentWorktreeTrashEntry {
  released?: boolean
  id: string
  ownerProjectId: string
  branch: string
  cwd: string
  trashedAt: string
  tab: AgentWorktreeTrashTab
}

export interface AgentWorktreeTrashClearResult {
  removed: string[]
  retained: { id: string; reason: string }[]
}

export interface GitFileChange {
  path: string
  status: string
  staged: boolean
  additions: number
  deletions: number
}
export interface GitStatus {
  isRepo: boolean
  branch?: string
  unborn?: boolean
  upstream?: string
  ahead?: number
  behind?: number
  files: GitFileChange[]
  truncated?: boolean
  error?: string
}
export interface GitDiff { path?: string; staged: boolean; text: string; truncated: boolean; error?: string }
export interface GitHistoryCommit { hash: string; parents: string[]; subject: string; author: string; date: string; refs: string[] }
export interface GitHistoryBranch { name: string; ref: string; remote: boolean }
export const GIT_HISTORY_MAX_LIMIT = 500
export interface GitHistory { commits: GitHistoryCommit[]; branches: GitHistoryBranch[]; head?: string; truncated: boolean; refsIncomplete?: boolean }
export interface GitCommitFile { path: string; status: string; previousPath?: string }
export interface GitCommitDetails { hash: string; subject: string; body: string; author: string; date: string; files: GitCommitFile[] }

/**
 * The one result shape for subprocess-backed operations (git commit, package
 * install, MCP settings updates). `reason` classifies failures: the subprocess
 * timed out, exceeded its output limit, exited non-zero, or the operation was
 * blocked before or instead of running the subprocess.
 */
export type ProcessFailureReason = 'timeout' | 'overflow' | 'exit' | 'blocked'
export interface ProcessOutcome { ok: boolean; output: string; reason?: ProcessFailureReason }

export { HEADLESS_PROVIDERS, TERMINAL_AGENTS, isHeadlessProvider } from '../../research/tauri-spike/contracts/plugins/providers'
export type { HeadlessProvider, TerminalAgent }
export type CodingCliPluginId = TerminalAgent

export interface GrokBuildModel {
  id: string
  displayName: string
  description?: string
}

export interface GrokBuildStatus {
  status: 'logged-out' | 'waiting' | 'logged-in' | 'expired' | 'failed'
  email?: string
  expiresAt?: number
  url?: string
  error?: string
  enabled?: boolean
}
export interface CodingCliProcess { agent: TerminalAgent; pid: number; taskSummary?: string }
export interface TerminalSpawnOptions { cwd: string; sessionPath?: string; shell?: string; cols?: number; rows?: number; agent?: TerminalAgent; fresh?: boolean; projectId?: string; ownerProjectId?: string; branch?: string; restoreId?: string; role?: 'bot' }
export interface TerminalRestoreEntry {
  id: string
  agent: TerminalAgent
  model?: string
  cwd: string
  /** Project grant that authorizes the isolated worktree. */
  projectId?: string
  /** Project whose sidebar owns this restored terminal. */
  ownerProjectId?: string
  branch?: string
  role?: 'bot'
  autoResume?: boolean
  selectionRequired?: boolean
}
export interface TerminalDataEvent { terminalId: string; data: string }
export interface TerminalExitEvent {
  terminalId: string
  exitCode: number
  signal?: number
  diagnostic?: 'codex-state-db-unavailable'
}
export interface TerminalCreatedEvent { terminalId: string; shell: string; agent: TerminalAgent; cwd: string; projectId?: string }
export interface TerminalReplay { data: string; exit?: TerminalExitEvent }
export interface TerminalSelectionContext { tabId: string; label: string; text: string; truncated: boolean }
export interface TerminalPromptContext extends TerminalSelectionContext { cwd?: string }
export interface TerminalActiveContext { label: string; content: string; truncated: boolean }

export type MessageEnterAction = 'queue' | 'steer'
export type PromptDeliveryIntent = 'queue' | 'steer'

export interface QueuedPrompt {
  id: string
  text: string
  intent: PromptDeliveryIntent
  /** Stable presentation data while a steer waits for the agent to pick it up. */
  timestamp?: number
  parts?: MessagePart[]
}

export interface SessionActionSnapshot {
  queuedCount: number
  steering: string[]
  followUps: string[]
  active?: {
    kind: 'turn' | 'session_command'
    phase: 'preparing' | 'committing' | 'running'
    label?: string
  }
}

/** Why a long-run task's loop stopped iterating. */
export const LONG_RUN_STOP_REASONS = [
  'completed', 'budget', 'cost-budget', 'no-progress', 'same-error', 'test-only-loop',
  'runtime-failure', 'user-stopped', 'interrupted',
] as const
export type LongRunStopReason = (typeof LONG_RUN_STOP_REASONS)[number]
export type LongRunBudgetKind = 'time' | 'iterations'

/** Main-process-owned progress snapshot for the single active long-run task, if any. */
export interface LongRunSessionSnapshot {
  runId: string
  iteration: number
  maxIterations: number
  startedAt: string
  budgetMs: number
  elapsedMs: number
  /** Absent when the run has no verification: nothing was detected, or what was detected could not execute. */
  verifyCommand?: string
  worktreePath: string
  branch: string
  commits: number
  lastVerifyPassed?: boolean
  /** Absent while still running; set once the loop stops. */
  stopReason?: LongRunStopReason
  /** Set when stopReason is `budget` so the card can say time vs. rounds. */
  budgetKind?: LongRunBudgetKind
  costUsd: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  unpricedRequests: number
  /** Absent when the user cleared the spend cap. */
  maxCostUsd?: number
  /** Linear projection of spend to the wall-clock budget; absent until something has been spent. */
  projectedCostUsd?: number
  planChecked?: number
  planTotal?: number
  planExists?: boolean
  /** Session file of the most recent iteration, so the card can jump to it. */
  currentSessionFile?: string
  executionModel?: string
  model?: string
}

export interface LongRunStartOptions {
  cwd: string
  prompt: string
  /** Omitted by the UI — the main process infers it from the project. Only set to pin an explicit command. */
  verifyCommand?: string
  budgetMs: number
  maxIterations: number
  /** Planner/first-iteration model; omitted or `auto` leaves OMP's default in charge. */
  model?: string
  /** Model for iteration 2+; omitted means the same as `model`. */
  executionModel?: string
  /**
   * Spend cap in USD. `null` means no cap; omitted by the UI is treated as the
   * default ($10). A model with no pricing (`unpricedRequests > 0`) cannot be
   * stopped on this cap.
   */
  maxCostUsd?: number | null
  harness?: HarnessId
}

export interface LongRunDiscardResult {
  worktreePath: string
}

/** How an unattended task decides whether to schedule another work cycle. */
export const NIGHT_TASK_MODES = ['goal', 'loop', 'interval-loop'] as const
export type NightTaskMode = (typeof NIGHT_TASK_MODES)[number]

/** The per-cycle playbook used by an unattended task. */
export const NIGHT_TASK_WORKFLOWS = ['general', 'skill-audit'] as const
export type NightTaskWorkflow = (typeof NIGHT_TASK_WORKFLOWS)[number]

/** Main-process-owned lifecycle state for a scheduled unattended task. */
export const NIGHT_TASK_STATUSES = [
  'scheduled', 'queued', 'running', 'waiting_interval', 'waiting_quota',
  'waiting_retry', 'paused', 'interrupted', 'needs_attention', 'completed',
  'budget_exhausted', 'cancelled',
] as const
export type NightTaskStatus = (typeof NIGHT_TASK_STATUSES)[number]

/**
 * Creates one durable, scheduled long-run task. `startAt` is an absolute ISO
 * timestamp so a task does not accidentally gain another delay after restart.
 */
export interface NightTaskCreateOptions {
  /** The project checkout the task works in; its fixes are committed to the branch checked out there. */
  cwd: string
  prompt: string
  mode: NightTaskMode
  workflow: NightTaskWorkflow
  startAt: string
  /** Required for `interval-loop`; ignored for the other modes. */
  repeatIntervalMs?: number
  /** Project-relative audit target used by the skill-audit workflow. */
  auditTargetPath?: string
  /** The task's only budget: counted model rounds. Quota waits and failed attempts never consume one. */
  maxIterations: number
  /** Push each round's commits to the branch's remote. */
  autoPush?: boolean
  /** Command that must pass before a round is committed. `null` disables it; omitted infers one from the project. */
  verifyCommand?: string | null
  model?: string
  executionModel?: string
  /** Legacy caps, kept for API compatibility; the UI no longer sets them. */
  budgetMs?: number
  maxCostUsd?: number | null
  harness?: HarnessId
}

/** Whether a task's commits have reached the remote. */
export type NightTaskPushState = 'off' | 'idle' | 'pending' | 'pushed' | 'failed'

/**
 * Durable task projection sent to every renderer. The task scheduler owns
 * these values; the renderer never derives or persists task state itself.
 */
export interface NightTaskSnapshot {
  taskId: string
  prompt: string
  mode: NightTaskMode
  workflow: NightTaskWorkflow
  status: NightTaskStatus
  cwd: string
  worktreePath: string
  branch: string
  createdAt: string
  startedAt?: string
  /** The next eligible execution time for scheduled and waiting tasks. */
  nextRunAt?: string
  repeatIntervalMs?: number
  /** Legacy execution-time cap; absent for tasks bounded only by rounds. */
  budgetMs?: number
  /** Time actually spent executing agent work; queued and wait time is excluded. */
  executionElapsedMs: number
  waitingQuotaMs: number
  waitingIntervalMs: number
  /** Counted rounds so far. */
  iteration: number
  maxIterations: number
  /** Commits the task has made on its branch. */
  commits: number
  autoPush: boolean
  pushState: NightTaskPushState
  pushError?: string
  /** Files that already had the user's uncommitted changes, which the task edited but did not commit. */
  skippedPaths: string[]
  verifyCommand?: string
  costUsd: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  unpricedRequests: number
  maxCostUsd?: number
  model?: string
  executionModel?: string
  currentSessionFile?: string
  /** Output directory of the running round, else of the last counted one; every round has its own. */
  roundDirectory?: string
  /** Independent method audit of the last round that finished its work; its changes are committed only on a pass. */
  methodAudit?: { round: number; verdict: 'pass' | 'fail' | 'unavailable' }
  /** The scheduler's current phase, such as the skill-audit verification step. */
  currentPhase?: string
  latestError?: string
  auditTargetPath?: string
  auditIssueCount?: number
  auditConfirmedCount?: number
  auditRejectedCount?: number
  auditInconclusiveCount?: number
  stopReason?: LongRunStopReason
}

export const INTERFACE_FONT_SCALES = [105, 110, 115] as const
export type InterfaceFontScale = typeof INTERFACE_FONT_SCALES[number]
export const LOCALE_PREFERENCES = ['system', 'en', 'zh-CN'] as const
export type LocalePreference = typeof LOCALE_PREFERENCES[number]

export interface AppSettings {
  theme: ThemeMode
  locale: LocalePreference
  /** Bounded interface text scale; 110 is the designed default. */
  interfaceFontScale: InterfaceFontScale
  sidebarOpen: boolean
  inspectorOpen: boolean
  showFileChangesPopup: boolean
  /** Keep the desktop process available for scheduled work after its window closes. */
  keepRunningInBackground: boolean
  /** Ask the operating system to launch AncoderWork when the user signs in. */
  launchAtLogin: boolean
  terminalOpen: boolean
  defaultInspectorTab: InspectorTab
  browserHome: string
  browserAskForDownloads: boolean
  terminalShell: string
  reduceMotion: boolean
  /** Show all headless workspace conversations in a project as a tiled overview. */
  headlessWorkspaceCards: boolean
  showReasoningSummaries: boolean
  showToolCalls: boolean
  messageEnterAction: MessageEnterAction
  /** Optional absolute executable overrides; blank keeps automatic discovery. */
  runtimePaths: Record<HarnessId, string>
  /** Legacy visibility preference retained for state compatibility; executable detection is authoritative. */
  enabledHarnesses: HarnessId[]
  /**
   * Legacy diagnostics preference retained for persisted-state compatibility.
   * The Privacy UI deliberately ignores this field; any reporting use needs separate review.
   */
  telemetry: boolean
  /** AncoderWork-managed ask_user tool, shared by every interactive harness. */
  askUserEnabled: boolean
  /** Expose AncoderWork's thread-scoped in-app browser controls to new sessions. */
  browserEnabled: boolean
  /** Providers hidden from AncoderWork's OMP model picker; OMP config is untouched. */
  ompDisabledProviders: string[]
  /** Models hidden from AncoderWork's OMP model picker; OMP config is untouched. */
  ompDisabledModels: string[]
  /** Harness whose workspace the renderer shows; new installs default to 'omp'. */
  activeHarness: HarnessId
  /** OMP tool-approval override; 'inherit' leaves OMP's own config in charge. */
  ompApprovalMode: OmpApprovalMode
  /** True once the first-run wizard has been completed or explicitly skipped. */
  onboardingCompleted: boolean
  /** Maximum Claude Code stdout accepted during one turn, in MiB. */
  claudeMaxTurnOutputMiB: number
  /** Maximum number of warm or active Claude Code processes. */
  claudeMaxConnections: number
  /** Maximum number of warm Codex runtimes retained by the workbench. */
  codexMaxRuntimes: number
  /** Fixed cap used for headless task admission when automatic concurrency is disabled. */
  headlessMaxActiveJobs: number
  /** Let AIO derive the effective headless concurrency limit from current machine resources. */
  headlessAutoConcurrency: boolean
  /** Diagnostic stderr retained per coding CLI process, in MiB. */
  cliDiagnosticRetentionMiB: number
  /** Number of recent coding sessions retained in the live history store. */
  codingHistoryRetentionSessions: number
}

/** One agent-controlled browser tab. The registry lives in the main process; the renderer hosts the webview guests and mirrors this state. */
export interface AgentBrowserTabRecord {
  tabId: string
  /** Canonical session file path of the thread this tab belongs to. */
  sessionFile: string
  url: string
  title: string
  /** Whether a live webview guest is currently bound to this tab. */
  attached: boolean
  /** Whether this is the session's currently targeted tab. */
  active: boolean
  canGoBack: boolean
  canGoForward: boolean
}

export interface AgentBrowserState {
  tabs: AgentBrowserTabRecord[]
}

/** Emitted for every agent browser action, so the UI can surface the Browser panel while the agent works. */
export interface AgentBrowserActivityEvent {
  sessionFile: string
  tabId: string
}

/** Emitted when the agent moves the pointer in a tab, so the UI can animate a synthetic cursor along the same path on the same clock. */
export interface AgentBrowserPointerEvent {
  tabId: string
  sessionFile: string
  /** Previous pointer position, or null when the cursor first appears in a tab. */
  from: { x: number; y: number } | null
  to: { x: number; y: number }
  action: 'move' | 'click' | 'scroll'
  /** How long the glide takes; 0 means the cursor appears in place. */
  durationMs: number
}

export type DiagnosticsLogLevel = 'debug' | 'info' | 'warn' | 'error'

/** One log file on disk (the live file or a rotated one), oldest first. */
export interface DiagnosticsLogFile {
  name: string
  bytes: number
}

export interface DiagnosticsSummary {
  directory: string
  files: DiagnosticsLogFile[]
  totalBytes: number
}

export type DiagnosticsExportResult =
  | { ok: true; path: string }
  | { ok: false; canceled: true }
  | { ok: false; reason: string }

export type CodingCliPluginAction = 'install' | 'enable' | 'disable' | 'uninstall'
export interface CodingCliPluginStatus {
  id: CodingCliPluginId
  name: string
  version: string
  installed: boolean
  enabled: boolean
  compatible: boolean
  available: boolean
  ready: boolean
  executablePath?: string
  executableVersion?: string
  executableIssue?: 'not-found' | 'invalid-path' | 'cannot-run' | 'script-only' | 'override-invalid'
  executableSource?: 'configured' | 'environment' | 'path' | 'windows-path' | 'native' | 'winget' | 'npm'
}

export interface CodexHeadlessModel {
  model: string
  displayName: string
  description?: string
  isDefault: boolean
  defaultReasoningEffort?: string
  supportedReasoningEfforts?: { reasoningEffort: string; description?: string }[]
}

export interface BotDispatchAgent {
  id: HeadlessProvider
  label: string
  ready: boolean
  reason?: string
  defaultModel?: string
}

export interface BotDispatchModel {
  id: string
  label: string
  description?: string
  isDefault?: boolean
  route?: { candidates: number; strategy: 'order' | 'rotate' }
}

export interface BotDispatchTask {
  task: string
  agent: HeadlessProvider
  model?: string
  prompt: string
  reason?: string
  replaces?: string
}

export interface BotDispatchAssignment {
  continued?: boolean
  features?: string[]
  task: string
  agent: HeadlessProvider
  model?: string
}

export interface BotDispatchSummary {
  id: string
  assignments: Array<BotDispatchAssignment & {
    reason?: string
    previous?: BotDispatchAssignment
    phase?: 'development' | 'review'
  }>
}

export interface HeadlessStartOptions {
  /** Optional limits on this headless turn and its named descendants. Opaque CLIs reject strict mode. */
  budget?: { mode: 'strict' | 'observe'; steps: number; durationMs: number; tokens: number }
  worktreeMode?: 'optional' | 'managed'
  predictionId?: string
  pluginId: HeadlessProvider
  projectId: string
  cwd: string
  prompt: string
  images?: PromptImage[]
  /** Project Bot only. Raw base64 without a data URL prefix. */
  projectFiles?: Array<{ name: string; data: string }>
  model?: string
  codexReasoningEffort?: string
  resume?: string
  role?: 'bot'
  /** Worktree the restored tab already owns; lets the host recreate it under the same identity. */
  worktreeId?: string
  /** Stable owner for child tasks delegated by a Bot across headless turns. */
  botConversationId?: string
  botHandoffFrom?: HeadlessProvider
}

export interface HeadlessToolProgress {
  textOffset?: number
  id: string
  name: string
  status: 'running' | 'completed' | 'failed'
  filePaths?: string[]
  pattern?: string
}

export interface ProjectDependencyTask {
  id: string
  task: string
  dependsOn: readonly string[]
  status: 'pending' | 'running' | 'review' | 'accepted' | 'failed' | 'cancelled'
}

export interface BotRecoveryResult {
  id: string
  task: string
  agent: HeadlessProvider
  source?: 'bot' | 'agent'
  cwd?: string
  model?: string
  generation: number
  status: 'running' | 'idle' | 'completed' | 'interrupted' | 'failed'
  result?: string
  error?: string
  canContinue: boolean
  updatedAt: string
  dispatchId?: string
  replaces?: string
  unconfirmed?: true
  /** Native session that owns this work item and its approvals. */
  sessionId?: string
  /** Host-provided explanation for choosing this executor or route. */
  decisionReason?: string
  /** Explicit coordinator acceptance. Completion alone still requires review. */
  accepted?: true
  /** Native approval request when the executor exposes one. */
  approvalId?: string
  approval?: { projectId: string; action: string; resource: string; risk: string }
}

export interface FeishuState {
  appId: string
  status: string
  code?: string
  expiresAt?: number
  pending?: string
  pendingId?: string
  notice?: string
  bound?: string
  jobId?: string
}

export interface HeadlessJob {
  budgetWarning?: string
  /** Present on the notification that opens an ordinary Bot created by the coordinator. */
  projectBotCreated?: boolean
  projectBotName?: string
  worktreeId?: string
  worktreeRequest?: string
  recoveryWarning?: string
  prediction?: import('../lib/prediction-protocol').Prediction
  predictionId?: string
  inputPredictionAvailable?: boolean
  id: string
  pluginId: HeadlessProvider
  projectId?: string
  ownerProjectId?: string
  cwd?: string
  /** Bot turns settle to idle so the host does not infer that the Bot's overall task is complete. */
  status: 'running' | 'idle' | 'completed' | 'failed' | 'cancelled'
  text: string
  /** Number of leading characters omitted from the bounded live-text window. */
  textStartOffset?: number
  startedAt?: number
  completedAt?: number
  tools?: HeadlessToolProgress[]
  /** Reasoning and command activity for the assistant message currently streaming. */
  activities?: CodingActivity[]
  resume?: string
  role?: 'bot'
  /** Renderer-provided conversation identity when the host resolved a different canonical Bot identity. */
  requestedBotConversationId?: string
  botConversationId?: string
  handledInputIds?: string[]
  deferredInputIds?: string[]
  dispatchSummaries?: BotDispatchSummary[]
  error?: string
}

export interface HeadlessJobListener {
  (job: HeadlessJob): void
  onQueueChange?(queued: boolean, waitingForTask?: string): void
}

export interface HeadlessTask {
  id: string
  result: Promise<HeadlessJob>
  cancel(): Promise<boolean>
}

/**
 * What currently owns a session worktree. `starting` and `settling` cover the
 * host's pre-turn and post-turn work, where no job exists yet but a new turn
 * must still queue instead of failing.
 */
export interface HeadlessActiveTurn {
  waitingForTask?: string
  projectId: string
  state: 'starting' | 'settling' | 'running'
  jobId?: string
  pluginId?: HeadlessProvider
  role?: 'bot'
  cwd?: string
  startedAt?: number
  /** Snapshot of the running job so a renderer can adopt it after reload. */
  job?: HeadlessJob
}

export interface HeadlessDispatchStatus {
  automatic: boolean
  configuredLimit: number
  effectiveLimit: number
  activeCount: number
  pendingCount: number
  projectCount: number
  pressure: 'none' | 'cpu' | 'memory' | 'cpu-memory' | 'unknown'
  reason: 'fixed' | 'baseline' | 'adaptive' | 'resource-limited' | 'ramping' | 'cpu-pressure' | 'memory-pressure' | 'cpu-memory-pressure'
  cpuUtilization?: number
  parallelism?: number
  totalMemoryBytes?: number
  freeMemoryBytes?: number
}

/** Why a project cannot accept a new headless turn right now. */
export interface HeadlessProjectState {
  starting: boolean
  /** A small descriptor so the renderer can explain the wait without streaming the turn. */
  job?: Pick<HeadlessJob, 'id' | 'projectId' | 'pluginId' | 'status'>
}

export interface HeadlessSessionSummary {
  lastUserInput?: string
  id: string
  projectId: string
  cwd: string
  pluginId: HeadlessProvider
  role?: 'bot'
  botConversationId?: string
  title: string
  updatedAt: string
  resume?: string
}

export interface HeadlessSession extends HeadlessSessionSummary {
  messages: (CodingMessage & { headlessJobId?: string })[]
  /** Opaque cursor for loading the preceding bounded page. */
  olderCursor?: string
}

export interface LlmGatewayUpstream {
  id: string
  baseURL: string
  driver?: string
  label?: string
  /** Stored in the app config (0600) and passed to the gateway through a per-provider environment variable. */
  apiKey?: string
  /** Environment variable the gateway reads the API key from when no apiKey is stored. */
  apiKeyEnv?: string
  models?: string[]
}

export interface LlmGatewayCandidate {
  provider: string
  model: string
}

export type LlmGatewayStrategy = 'order' | 'rotate'

export type LlmGatewayAutoSwitchStrategy = 'health' | 'balanced' | 'rotate'

/**
 * AIO reorders a route's candidates from the gateway trace before the runtime
 * picks one, so the active LLM follows recent health without agent restarts.
 * Stored beside the routes; never sent to the runtime.
 */
export interface LlmGatewayAutoSwitch {
  enabled: boolean
  strategy: LlmGatewayAutoSwitchStrategy
  /** Recompute interval in seconds. */
  intervalSeconds?: number
  /** How far back trace outcomes count. */
  windowMinutes?: number
}

export type LlmGatewayGroupNameMode = 'off' | 'own' | 'on'

export interface LlmGatewayDefaults {
  /** Rate-limited members go to the back of the order instead of keeping their place. */
  sink?: boolean
  /** Seconds to wait for the first streamed event before trying the next member; 0 waits. */
  firstToken?: number
  /** Seconds to keep retrying after every member failed before returning the last error; -1 is off. */
  patience?: number
}

export interface LlmGatewayAutoGroups {
  /** Group models that two or more providers serve under the same id. */
  enabled?: boolean
  /** Provider ids left out of automatic groups. */
  exclude?: string[]
}

export interface LlmGatewayConfig {
  tokenEnv?: string
  /** Stable caller token saved locally so agent configs keep working across restarts. */
  token?: string
  /** Stable listen port; omitted or legacy 0 resolves to the fixed default. */
  port?: number
  strategy?: LlmGatewayStrategy
  /** Naming of automatically created groups in the model catalog. */
  groupNames?: LlmGatewayGroupNameMode
  autoGroups?: LlmGatewayAutoGroups
  autoSwitch?: LlmGatewayAutoSwitch
  defaults?: LlmGatewayDefaults
  upstreams: LlmGatewayUpstream[]
  routes: Record<string, LlmGatewayCandidate[]>
}

export interface LlmGatewayProbeRequest {
  baseURL: string
  driver?: string
  apiKey?: string
  apiKeyEnv?: string
}

export interface LlmGatewayProbeResult {
  models: string[]
  /** True when the provider answered but listed no models. */
  empty?: boolean
}

export type LlmGatewayPhase = 'stopped' | 'starting' | 'running' | 'failed'

export interface LlmGatewayStatus {
  phase: LlmGatewayPhase
  url?: string
  port?: number
  pid?: number
  startedAt?: number
  error?: string
  configPath: string
  tracePath: string
  tokenEnv: string
  tokenReady: boolean
  tokenSource: 'environment' | 'generated' | 'none'
  restartRequired: boolean
  /** Whether each upstream has a key stored or its apiKeyEnv is present in the gateway environment. */
  credentials: Record<string, boolean>
  /** Path of the generated gateway config written by AIO. */
  runtimeConfigPath: string
  /** Legacy bridge field names for the bundled desktop gateway and its path. */
  sdkAvailable: boolean
  sdkPath?: string
  /** Configured port that was busy on the last start; the gateway moved to `port`. */
  portFallbackFrom?: number
  /** Runtime state of the auto-switch loop while the gateway runs. */
  autoSwitch?: LlmGatewayAutoSwitchStatus
}

export interface LlmGatewayAutoSwitchStatus {
  enabled: boolean
  strategy: LlmGatewayAutoSwitchStrategy
  lastRunAt?: number
  lastChangeAt?: number
  /** Route names whose candidate order changed on the last run. */
  changed?: string[]
  error?: string
}

export interface LlmGatewayTraceEntry {
  seq: number
  routeId: number
  at: string
  model: string
  dialect: string
  provider: string
  candidateModel: string
  attempt: number
  outcome: string
  error?: string
  kind?: string
}

export interface LlmGatewayTraceEntries {
  entries: LlmGatewayTraceEntry[]
  cursor: number
  truncated?: boolean
}

export interface LlmGatewayToken {
  tokenEnv: string
  source: 'environment' | 'generated' | 'none'
  value?: string
}

export interface SubscriptionUsage {
  provider: string
  /** One-based position within this provider's returned accounts. */
  accountIndex?: number
  limits: {
    label: string
    remaining?: number
    total?: number
    /** Percentage on a 0–100 scale. */
    remainingPercent?: number
    unit?: string
    /** Unix epoch time in milliseconds. */
    resetsAt?: number
  }[]
}

export interface PrimeWorkApi {
  workflows?: import('./workflow').WorkflowsApi
  projectTools?: {
    request(projectId: string, cwd: string, tool: 'acp' | 'remote', action: string, payload: unknown): Promise<unknown>
  }
  scheduledTasks?: {
    /** Every registered Windows Task Scheduler entry. On-demand: slow full enumeration. */
    list(): Promise<ScheduledTaskRecord[]>
  }
  subscriptions?: { list(): Promise<SubscriptionUsage[]> }
  feishu?: {
    status(): Promise<FeishuState>
    configure(appId: string, appSecret: string): Promise<FeishuState>
    pair(jobId: string): Promise<FeishuState>
    confirm(pendingId: string): Promise<FeishuState>
    disable(): Promise<FeishuState>
  }
  grokBuild?: {
    status(): Promise<GrokBuildStatus>
    listModels?(): Promise<GrokBuildModel[]>
    login(): Promise<GrokBuildStatus>
    cancelLogin(): Promise<GrokBuildStatus>
    logout(): Promise<GrokBuildStatus>
    setEnabled(enabled: boolean): Promise<GrokBuildStatus>
  }
  codingPlugins?: {
    list(detectAgain?: boolean): Promise<CodingCliPluginStatus[]>
    set(id: CodingCliPluginId, action: CodingCliPluginAction): Promise<CodingCliPluginStatus[]>
    installCli?(id: TerminalAgent): Promise<CodingCliPluginStatus[]>
    setExecutable(id: TerminalAgent, path: string | null): Promise<CodingCliPluginStatus[]>
    chooseExecutable(): Promise<string | null>
  }
  headless?: {
    setPredictionEnabled?(enabled: boolean): Promise<void>
    setInputPredictionEnabled?(enabled: boolean): Promise<void>
    predictInput?(id: string, draft: string, cursor: number): Promise<string | undefined>
    run(options: HeadlessStartOptions, onUpdate?: HeadlessJobListener, signal?: AbortSignal): Promise<HeadlessTask>
    listCodexModels?(cwd: string): Promise<CodexHeadlessModel[]>
    start(options: HeadlessStartOptions): Promise<HeadlessJob>
    projectState?(projectId: string): Promise<HeadlessProjectState>
    get(id: string): Promise<HeadlessJob>
    /** Turns that currently own a worktree, including host-side start/settle work. */
    active?(projectId?: string): Promise<HeadlessActiveTurn[]>
    listRunningJobs?(scope?: 'sidebar'): Promise<HeadlessJob[]>
    dispatchStatus?(): Promise<HeadlessDispatchStatus>
    cancel(id: string): Promise<boolean>
    steer?(id: string, text: string, images?: readonly PromptImage[], inputId?: string): Promise<boolean>
    offerBotInput?(id: string, inputId: string, text: string): Promise<boolean>
    onEvent(callback: (job: HeadlessJob) => void): () => void
    listBotResults?(projectId: string, cwd: string, conversationId: string): Promise<BotRecoveryResult[]>
    projectDependencies?(projectId: string, cwd: string, conversationId: string): Promise<ProjectDependencyTask[]>
    decideProjectApproval?(projectId: string, id: string, decision: 'approve' | 'reject'): Promise<unknown>
    projectBotDefaults?(projectId: string): Promise<{ agent?: HeadlessProvider; model?: string; reasoningEffort?: string }>
    onBotResultsChanged?(listener: () => void): () => void
    listSessions?(projectId: string): Promise<HeadlessSessionSummary[]>
    listRecentSessions?(projectId: string): Promise<HeadlessSessionSummary[]>
    readSession?(projectId: string, id: string, before?: string): Promise<HeadlessSession | null>
  }
  app: { readPasteText?(): Promise<string>; getMeta(): Promise<AppMeta>; listCodingCliProcesses(): Promise<CodingCliProcess[]>; refreshHarnesses(): Promise<{ meta: AppMeta; settings: AppSettings }>; openExternal(url: string): Promise<boolean>; openDocument?(path: string): Promise<boolean>; readTranscriptFile?(path: string): Promise<string>; revealPath(path: string): Promise<boolean>; popupMenu(menu: ApplicationMenuName, x: number, y: number): Promise<boolean>; setTitleBarTheme(theme: Exclude<ThemeMode, 'system'>): Promise<boolean>; onOpenSettings(callback: () => void): () => void; installOmp(): Promise<InstalledOmp>; onInstallOmpProgress(callback: (phase: OmpInstallPhase) => void): () => void; takeOpenFolder?(): Promise<ProjectRecord | null>; onOpenFolder?(callback: () => void): () => void; listDesktopIdes?(): Promise<DesktopIde[]>; openDesktopIde?(id: DesktopIdeId, projectRoot?: string): Promise<void> }
  updates: {
    getState(): Promise<AppUpdateState>
    check(): Promise<AppUpdateState>
    downloadAndInstall(): Promise<boolean>
    onChanged(callback: (state: AppUpdateState) => void): () => void
  }
  projects: {
    memory?(projectId: string, data: Record<string, unknown>): Promise<unknown>
    previewHtml?(path: string): Promise<void>
    list(harness?: HarnessId): Promise<ProjectRecord[]>
    listInitial?(harness?: HarnessId, currentOnly?: boolean, recentLimit?: number): Promise<ProjectRecord[]>
    listFiles(root: string, harness?: HarnessId): Promise<ProjectFileListing>
    listDirectory(root: string, directory: string, harness?: HarnessId): Promise<ProjectFileListing>
    openCodeFile?(root: string, path: string, harness?: HarnessId): Promise<CodeFileHandle>
    readCodeLines?(id: string, start: number, count: number): Promise<CodeLinePage>
    readCodeText?(id: string): Promise<string>
    closeCodeFile?(id: string): Promise<void>
    searchProjectCode?(root: string, query: string, requestId: string): Promise<ProjectCodeSearchResult>
    searchProjectFiles?(root: string, query: string, requestId: string): Promise<ProjectFileSearchResult>
    cancelProjectSearch?(requestId: string): Promise<boolean>
    listWorktrees(cwd: string, harness?: HarnessId): Promise<GitWorktree[]>
    listAgentWorktrees?(cwd: string, refreshStatus?: boolean): Promise<AgentWorktreeRecord[]>
    trashAgentWorktree?(ownerCwd: string, id: string, tab: AgentWorktreeTrashTab): Promise<boolean>
    listTrashedAgentWorktrees?(): Promise<AgentWorktreeTrashEntry[]>
    restoreTrashedAgentWorktree?(id: string): Promise<AgentWorktreeTrashEntry>
    recoverSessionAgentWorktree?(ownerProjectId: string, cwd: string): Promise<AgentWorktreeRecord & { mergeHistory?: string }>
    clearAgentWorktreeTrash?(): Promise<AgentWorktreeTrashClearResult>
    onTrashProgress?(callback: (progress: { current: number; total: number; branch: string }) => void): () => void
    listUnassignedIntegrations?(): Promise<UnassignedIntegration[]>
    releaseUnassignedIntegration?(entry: UnassignedIntegration & { force?: boolean }): Promise<boolean | UnassignedIntegrationReleaseResult>
    createAgentWorktree?(cwd: string, options: AgentWorktreeCreateOptions): Promise<AgentWorktreeRecord>
    discardAgentWorktree?(ownerCwd: string, id: string): Promise<boolean>
    claimAgentWorktree?(ownerCwd: string, id: string): Promise<boolean>
    diffAgentWorktree?(cwd: string, id: string): Promise<GitDiff>
    openWorktree(cwd: string, path: string, harness?: HarnessId): Promise<ProjectRecord>
    openFolder?(projectId: string): Promise<void>
    listPairingOwners?(projectId: string): Promise<{ ownerId: string; tasks: string[] }[]>
    issuePairingCode?(projectId: string, ownerId?: string): Promise<{ code: string; expiresAt: string }>
    revokePairings?(projectId: string): Promise<boolean>
    createWorktree(cwd: string, branch: string, harness?: HarnessId): Promise<ProjectRecord | null>
    add(harness?: HarnessId): Promise<ProjectRecord | null>
    grantInferred(path: string, harness?: HarnessId): Promise<ProjectRecord>
    remove(id: string, harness?: HarnessId): Promise<boolean>
    touch(id: string, harness?: HarnessId): Promise<boolean>
  }
  sessions: {
    list(projectPath?: string, includeArchived?: boolean, harness?: HarnessId, force?: boolean): Promise<SessionRecord[]>
    read(filePath: string): Promise<TranscriptMessage[]>
    rename(filePath: string, title: string): Promise<boolean>
    archive(filePath: string, archived?: boolean): Promise<boolean>
    onChanged(callback: (event: SessionChangeEvent) => void): () => void
  }
  agent: {
    start(options: { cwd: string; sessionPath?: string; model?: string; thinking?: string; fast?: boolean; harness?: HarnessId }): Promise<RuntimeInfo>
    command(runtimeId: string, command: Record<string, unknown>): Promise<Record<string, unknown>>
    stop(runtimeId: string): Promise<boolean>
    list(): Promise<RuntimeInfo[]>
    onEvent(callback: (envelope: PrimeEventEnvelope) => void): () => void
  }
  longRun: {
    start(options: LongRunStartOptions): Promise<LongRunSessionSnapshot>
    stop(): Promise<boolean>
    get(): Promise<LongRunSessionSnapshot | undefined>
    /** What `start` would verify with for this folder, so the panel can show it before committing to a run. */
    detectVerify(cwd: string): Promise<string | undefined>
    continue(runId: string): Promise<LongRunSessionSnapshot>
    discard(runId: string): Promise<LongRunDiscardResult>
    onChanged(callback: (snapshot: LongRunSessionSnapshot) => void): () => void
    /** Queue a durable goal or loop task without displacing an active task. */
    createTask(options: NightTaskCreateOptions): Promise<NightTaskSnapshot>
    /** All durable scheduled tasks, including tasks from other projects. */
    listTasks(): Promise<NightTaskSnapshot[]>
    pauseTask(taskId: string): Promise<NightTaskSnapshot>
    resumeTask(taskId: string): Promise<NightTaskSnapshot>
    cancelTask(taskId: string): Promise<NightTaskSnapshot>
    /** Re-query OMP quota immediately for a task waiting on quota. */
    recheckTaskQuota(taskId: string): Promise<NightTaskSnapshot>
    /** Forget a finished task's record; its round outputs and commits stay in the checkout. */
    deleteTask(taskId: string): Promise<void>
    onTasksChanged(callback: (tasks: NightTaskSnapshot[]) => void): () => void
  }
  skillRuns: {
    start(options: SkillRunStartOptions): Promise<SkillRunSnapshot>
    get(): Promise<SkillRunSnapshot | undefined>
    stop(): Promise<boolean>
    continue(runId: string, extraBudgetMs?: number): Promise<SkillRunSnapshot>
    report(runId: string): Promise<SkillRunReport>
    install(runId: string, name?: string): Promise<SkillRecord>
    onChanged(callback: (snapshot: SkillRunSnapshot) => void): () => void
  }
  usage?: {
    onRecent?(callback: (rows: UsageRequest[]) => void): () => void
    onActivity?(callback: (at: number) => void): () => void
    activity?(): Promise<number | null>
    snapshot?(): Promise<UsageResult | null>
    query(query?: UsageQuery): Promise<UsageResult>
  }
  gateway?: {
    status(): Promise<LlmGatewayStatus>
    config(): Promise<LlmGatewayConfig>
    saveConfig(config: LlmGatewayConfig): Promise<LlmGatewayConfig>
    start(): Promise<LlmGatewayStatus>
    stop(): Promise<LlmGatewayStatus>
    token(): Promise<LlmGatewayToken>
    trace(afterSeq?: number): Promise<LlmGatewayTraceEntries>
    clearTrace(): Promise<boolean>
    probeModels(request: LlmGatewayProbeRequest): Promise<LlmGatewayProbeResult>
    agents(): Promise<GatewayAgentWiringState>
    applyAgent(agent: GatewayAgentId, model: string): Promise<GatewayAgentWiringState>
    restoreAgent(agent: GatewayAgentId): Promise<GatewayAgentWiringState>
    onChanged(callback: (status: LlmGatewayStatus) => void): () => void
    onAgentsChanged?(callback: (state: GatewayAgentWiringState) => void): () => void
  }
  providers: {
    catalog(force?: boolean, harness?: HarnessId): Promise<PrimeModelCatalog>
    setEnabled(providerId: string, enabled: boolean, harness?: HarnessId): Promise<PrimeModelCatalog>
    setDisabled(providerIds: string[], harness?: HarnessId): Promise<PrimeModelCatalog>
    setModelEnabled(modelKey: string, enabled: boolean, harness?: HarnessId): Promise<PrimeModelCatalog>
  }
  terminal: {
    listRestorable?(projectIds: string[]): Promise<Record<string, TerminalRestoreEntry[]>>
    /** Writes a pasted image to a temporary file and returns its absolute path. */
    attachImage?(image: PromptImage): Promise<string>
    create(options: TerminalSpawnOptions): Promise<{ terminalId: string; shell: string; gatewayRoute?: string }>
    bindSession(terminalId: string, sessionPath: string): Promise<boolean>
    input(terminalId: string, data: string, isTask?: boolean): void | Promise<void>
    submitTask?(terminalId: string, text: string, submissionId?: string): Promise<void>
    cancelTaskSubmission?(submissionId: string): Promise<boolean>
    switchModel?(terminalId: string, route: string): Promise<void>
    resize(terminalId: string, cols: number, rows: number): void
    setActiveContext(terminalId: string, context: TerminalActiveContext): void
    clearActiveContext(terminalId: string): void
    kill(terminalId: string): Promise<boolean>
    onData(callback: (event: TerminalDataEvent) => void): () => void
    onExit(callback: (event: TerminalExitEvent) => void): () => void
    onCreated?(callback: (event: TerminalCreatedEvent) => void): () => void
    adopt?(terminalId: string): Promise<TerminalReplay>
  }
  git: { status(cwd: string): Promise<GitStatus>; diff(cwd: string, path?: string, staged?: boolean): Promise<GitDiff>; history?(cwd: string, options?: { limit?: number; branch?: string; includeRemotes?: boolean }): Promise<GitHistory>; commitDetails?(cwd: string, hash: string): Promise<GitCommitDetails>; compareCommits?(cwd: string, baseHash: string, targetHash: string): Promise<GitCommitFile[]>; commitDiff?(cwd: string, targetHash: string, file: GitCommitFile, baseHash?: string): Promise<GitDiff>; stage(cwd: string, paths: string[]): Promise<boolean>; unstage(cwd: string, paths: string[]): Promise<boolean>; restore(cwd: string, paths: string[]): Promise<boolean>; commit(cwd: string, message: string): Promise<ProcessOutcome> }
  plugins: {
    projectGrants?<R extends ProjectGrantRequest>(input: R): Promise<ProjectReply<ProjectGrantResults[R['action']]>>
    staticPackages?<R extends StaticPackageRequest>(input: R): Promise<ProjectReply<StaticPackageResults[R['action']]>>
    projectArtifacts?<R extends ProjectArtifactRequest>(input: R): Promise<ProjectArtifactResponse<R['action']>>
    distributionV1?: DistributionApi
    onDistributionChanged?(callback: (event: DistributionChanged) => void): () => void
    onDistributionInvalidated?(callback: () => void): () => void
    onProjectGrantsInvalidated?(callback: (event: PluginProjectInvalidation) => void): () => void
    onStaticPackagesChanged?(callback: (event: StaticPackagesChanged) => void): () => void
    onStaticPackagesInvalidated?(callback: () => void): () => void
    onProjectArtifactsChanged?(callback: (event: PluginProjectInvalidation) => void): () => void
    onProjectArtifactsInvalidated?(callback: (event: PluginProjectInvalidation) => void): () => void
    cancelReview?(input: { projectId: string, projectPath: string, requestId: string }): Promise<boolean>
    review?(input: { projectId: string, projectPath: string, requestId?: string }): Promise<{
      truncated: boolean
      files: Array<{ path: string, additions: number, deletions: number, flags: number }>
    }>
    probe?(input: { projectId: string, projectPath: string }): Promise<{ ok: true }>
    bindExecution?(input: { projectId: string, projectPath: string, targetId: string, action: 'bind' | 'unbind' }): Promise<{ targetId: string, bound: boolean }>
    execute?(input: { projectId: string, projectPath: string, targetId: string, requestId?: string }): Promise<PluginExecutionResult>
    cancelExecution?(input: { projectId: string, projectPath: string, targetId: string, requestId: string }): Promise<boolean>
    artifacts?(input: PluginArtifactInput): Promise<PluginArtifactResult>
    workflows?(input: PluginWorkflowInput): Promise<PluginWorkflowRunStatus>
    resources?(input: {
      projectId: string; projectPath: string; action: 'list' | 'bind' | 'unbind'; id?: string
    }): Promise<ProjectResource[]>
    operation?(input: PluginOperationRequest): Promise<PluginReceipt[]>
    importSkills?(input: { files: Array<{ path: string; data: string }> }): Promise<{ installed: string[]; skipped: string[] }>
    setSkillEnabled?(path: string, enabled: boolean, scope?: string): Promise<string>
    list(projectPath?: string, harness?: HarnessId): Promise<PluginCatalog>
    install(source: string, harness?: HarnessId): Promise<ProcessOutcome>
    installExtension(input: ExtensionInstallInput, harness?: HarnessId): Promise<ProcessOutcome>
    connectMcp(input: McpConnectionInput, harness?: HarnessId): Promise<ProcessOutcome>
    setMcpEnabled(input: McpStateInput, harness?: HarnessId): Promise<ProcessOutcome>
    mutateCapability(input: CapabilityMutationInput, harness?: HarnessId): Promise<ProcessOutcome>
    refresh(harness?: HarnessId): Promise<PluginCatalog>
    readSkillDocument(path: string, harness?: HarnessId): Promise<SkillDocument>
  }
  settings: { get(): Promise<AppSettings>; update(patch: Partial<AppSettings>): Promise<AppSettings>; resetBrowserData(): Promise<boolean> }
  browser: {
    state(): Promise<AgentBrowserState>
    attachTab(tabId: string, webContentsId: number): Promise<boolean>
    selectTab(tabId: string): Promise<boolean>
    closeTab(tabId: string): Promise<boolean>
    setPreviewContext(webContentsId: number | null, sessionFile: string | null): Promise<boolean>
    navigateTab(tabId: string, action: 'back' | 'forward' | 'reload' | 'url', url?: string): Promise<boolean>
    onChanged(callback: (state: AgentBrowserState) => void): () => void
    onPointer(callback: (event: AgentBrowserPointerEvent) => void): () => void
    onActivity(callback: (event: AgentBrowserActivityEvent) => void): () => void
  }
  diagnostics: {
    summary(): Promise<DiagnosticsSummary>
    export(): Promise<DiagnosticsExportResult>
    reveal(): Promise<boolean>
    /** Fire-and-forget: forwards a renderer-originated record into the local diagnostics log. Never rejects. */
    log(level: DiagnosticsLogLevel, message: string, detail?: Record<string, unknown>): void
  }
}

declare global { interface Window { prime: PrimeWorkApi } }

export type GatewayAgentId = 'omp' | 'claude' | 'pi'

export interface GatewayAgentWiringStatus {
  agent: GatewayAgentId
  /** True while AIO owns the agent's config for the gateway. */
  applied: boolean
  /** Model/route written as the agent's default. */
  model?: string
  /** Config file AIO writes and restores. */
  configPath: string
}

export interface GatewayAgentWiringState {
  omp: GatewayAgentWiringStatus
  claude: GatewayAgentWiringStatus
  pi?: GatewayAgentWiringStatus
}
