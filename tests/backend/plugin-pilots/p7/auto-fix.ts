import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { openPackages } from '../../../../research/tauri-spike/platform/plugins/packages'
import { packageDigest } from '../../../../research/tauri-spike/platform/plugins/packages'

// Offline reference logic for synthetic fixtures only. This is not runtime package code.
export const manifest = readFileSync(new URL('../../../../research/tauri-spike/domain-packs/auto-fix/manifest.json', import.meta.url), 'utf8')
export const autoFixDigest = packageDigest(manifest)

export type AutoFixStopReason =
  | 'invalid_input'
  | 'invalid_candidate'
  | 'revoked'
  | 'recursive_trigger'
  | 'attempt_limit'
  | 'baseline_changed'
  | 'outside_allowed_paths'
  | 'duplicate_error'
  | 'no_improvement'
  | 'verification_failed'

export interface WorktreeBaseline {
  commit: string
  diffDigest: string
  generation: number
}

export interface OriginalFile {
  path: string
  digest: string
}

export interface CandidatePatch {
  version: string
  diffText: string
  touchedPaths: string[]
}

export interface VerificationRecord {
  ref?: string
  candidate: string
  status?: 'passed' | 'failed' | 'unverified' | 'missing' | 'offline' | string
  improved?: boolean
  errorSignature?: string | null
  logs?: string[]
  logDigest?: string | null
}

export interface AutoFixEnvironment {
  modelAvailable: boolean
  verifierAvailable: boolean
  offline: boolean
}

export interface AutoFixTrigger {
  source?: string
  finderId?: string
  triggeredBy?: string
  selfTriggered?: boolean
}

export interface AutoFixAttempts {
  used: number
  max?: number
}

export interface AutoFixInput {
  findingId: string
  baseline: WorktreeBaseline
  current: WorktreeBaseline
  originalFiles: OriginalFile[]
  allowedPaths: string[]
  modelVersion: string
  toolVersion: string
  candidates: CandidatePatch[]
  verification: VerificationRecord[]
  attempts: AutoFixAttempts
  environment: AutoFixEnvironment
  trigger: AutoFixTrigger
  revoked?: boolean
}

export interface AutoFixVerificationView {
  ref: string | null
  status: 'verified' | 'unverified'
  logDigest: string | null
  improved: boolean | null
}

export interface AutoFixProposal {
  schema: 'aio.p7.auto-fix.proposal.v1'
  findingId: string
  baseline: WorktreeBaseline
  allowedPaths: string[]
  originalFiles: OriginalFile[]
  candidateVersion: string
  patchText: string
  patchDigest: string
  attempt: number
  modelVersion: string
  toolVersion: string
  verification: AutoFixVerificationView
  stopReason: null
  writebackAllowed: false
}

export interface AutoFixResult {
  stopped: boolean
  stopReason: AutoFixStopReason | null
  proposal: AutoFixProposal | null
  originalFiles: OriginalFile[]
  writebackAllowed: false
}

interface AllowedScope {
  normalized: string
  directory: boolean
}

const MAX_ATTEMPTS = 2

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function normalizePatchText(text: string): string {
  const lf = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '')
  return `${lf}\n`
}

export function patchDigest(text: string): string {
  return sha256(normalizePatchText(text))
}

export function verificationLogDigest(logs: readonly string[]): string {
  return sha256(logs.join('\n'))
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isFiniteInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function safeRelativePath(value: unknown): string | null {
  if (!isNonEmptyText(value)) return null
  const path = value.endsWith('/') ? value.slice(0, -1) : value
  if (!path || path.includes('\\') || path.includes('\0') || path.startsWith('/')) return null
  if (/^[A-Za-z]:/.test(path)) return null
  const segments = path.split('/')
  if (segments.some((part) => part === '' || part === '.' || part === '..')) return null
  return path
}

function parseAllowedScopes(allowedPaths: unknown): AllowedScope[] | null {
  if (!Array.isArray(allowedPaths) || allowedPaths.length === 0) return null
  const scopes: AllowedScope[] = []
  for (const item of allowedPaths) {
    if (typeof item !== 'string') return null
    const normalized = safeRelativePath(item)
    if (!normalized) return null
    scopes.push({ normalized, directory: item.endsWith('/') })
  }
  return scopes
}

function isAllowedPath(path: string, scopes: readonly AllowedScope[]): boolean {
  return scopes.some((scope) => path === scope.normalized || (scope.directory && path.startsWith(`${scope.normalized}/`)))
}

function diffHeaderPaths(diffText: string): string[] {
  const paths: string[] = []
  for (const line of diffText.split(/\r?\n/)) {
    const match = /^(?:---|\+\+\+) ([^\t]+)(?:\t.*)?$/.exec(line)
    if (!match) continue
    let path = match[1].trim()
    if (path === '/dev/null') continue
    path = path.replace(/^[ab]\//, '')
    paths.push(path)
  }
  return paths
}

function cloneOriginalFiles(originalFiles: unknown): OriginalFile[] {
  if (!Array.isArray(originalFiles)) return []
  return originalFiles.map((item) => ({
    path: typeof item?.path === 'string' ? item.path : '',
    digest: typeof item?.digest === 'string' ? item.digest : '',
  }))
}

function stop(input: AutoFixInput, reason: AutoFixStopReason): AutoFixResult {
  return {
    stopped: true,
    stopReason: reason,
    proposal: null,
    originalFiles: cloneOriginalFiles(input?.originalFiles),
    writebackAllowed: false,
  }
}

function validateInput(input: AutoFixInput): boolean {
  if (!input || typeof input !== 'object') return false
  if (!isNonEmptyText(input.findingId)) return false
  const { baseline, current } = input
  for (const baselineState of [baseline, current]) {
    if (!baselineState || typeof baselineState !== 'object') return false
    if (!isNonEmptyText(baselineState.commit)) return false
    if (!isNonEmptyText(baselineState.diffDigest)) return false
    if (!isFiniteInteger(baselineState.generation)) return false
  }
  if (!Array.isArray(input.originalFiles) || input.originalFiles.length === 0) return false
  for (const file of input.originalFiles) {
    if (!safeRelativePath(file?.path) || !isNonEmptyText(file?.digest)) return false
  }
  if (!parseAllowedScopes(input.allowedPaths)) return false
  if (!isNonEmptyText(input.modelVersion) || !isNonEmptyText(input.toolVersion)) return false
  if (!Array.isArray(input.candidates) || input.candidates.length < 2) return false
  if (!Array.isArray(input.verification)) return false
  if (!input.attempts || !isFiniteInteger(input.attempts.used)) return false
  if (!input.environment || typeof input.environment !== 'object') return false
  if (input.trigger === null || typeof input.trigger !== 'object') return false
  return true
}

/**
 * Pure offline proposal generation. Never reads or writes a user file, never invokes
 * a command, and never marks writeback available. All project-bound entry points call
 * createAutoFixPilot() so this logic can only run after the store binding gate passes.
 */
export function evaluateAutoFix(input: AutoFixInput): AutoFixResult {
  if (!validateInput(input)) return stop(input, 'invalid_input')

  if (input.revoked === true) return stop(input, 'revoked')

  const trigger = input.trigger
  const recursiveSource = trigger.source === 'patch-log' || trigger.source === 'fix-log'
  if (trigger.selfTriggered === true) return stop(input, 'recursive_trigger')
  if (recursiveSource && isNonEmptyText(trigger.finderId) && trigger.triggeredBy === trigger.finderId) {
    return stop(input, 'recursive_trigger')
  }
  if (recursiveSource && trigger.triggeredBy === input.findingId) {
    return stop(input, 'recursive_trigger')
  }

  const attemptLimit = Math.min(MAX_ATTEMPTS, typeof input.attempts.max === 'number' && Number.isFinite(input.attempts.max) ? Math.max(0, Math.floor(input.attempts.max)) : MAX_ATTEMPTS)
  if (input.attempts.used >= attemptLimit) return stop(input, 'attempt_limit')

  const { baseline, current } = input
  if (baseline.commit !== current.commit || baseline.diffDigest !== current.diffDigest || baseline.generation !== current.generation) {
    return stop(input, 'baseline_changed')
  }

  const scopes = parseAllowedScopes(input.allowedPaths)
  if (!scopes) return stop(input, 'invalid_input')
  for (const file of input.originalFiles) {
    const path = safeRelativePath(file.path)
    if (!path || !isAllowedPath(path, scopes)) return stop(input, 'outside_allowed_paths')
  }

  const seenVersions = new Set<string>()
  for (const candidate of input.candidates) {
    if (!candidate || !isNonEmptyText(candidate.version) || !isNonEmptyText(candidate.diffText)) {
      return stop(input, 'invalid_candidate')
    }
    if (seenVersions.has(candidate.version)) return stop(input, 'invalid_candidate')
    seenVersions.add(candidate.version)
    if (!Array.isArray(candidate.touchedPaths)) return stop(input, 'outside_allowed_paths')
    const declared = candidate.touchedPaths.map((item) => safeRelativePath(item))
    if (declared.some((item) => item === null)) return stop(input, 'outside_allowed_paths')
    const paths = [...new Set([...declared, ...diffHeaderPaths(candidate.diffText)])]
    if (paths.length === 0) return stop(input, 'invalid_candidate')
    for (const path of paths) {
      const normalized = safeRelativePath(path)
      if (!normalized || !isAllowedPath(normalized, scopes)) return stop(input, 'outside_allowed_paths')
    }
  }

  const selected = input.candidates[input.candidates.length - 1]
  const selectedIndex = (() => {
    let index = -1
    input.verification.forEach((record, recordIndex) => {
      if (record?.candidate === selected.version) index = recordIndex
    })
    return index
  })()
  const record = selectedIndex >= 0 ? input.verification[selectedIndex] : undefined
  const previousErrors = new Set<string>()
  input.verification.slice(0, selectedIndex >= 0 ? selectedIndex : 0).forEach((item) => {
    if (isNonEmptyText(item?.errorSignature)) previousErrors.add(item.errorSignature)
  })

  if (record && isNonEmptyText(record.errorSignature) && previousErrors.has(record.errorSignature)) {
    return stop(input, 'duplicate_error')
  }
  if (record && (record.improved === false || record.status === 'failed')) {
    if (record.status === 'failed' && record.improved === true) return stop(input, 'verification_failed')
    return stop(input, 'no_improvement')
  }

  const environmentOk = input.environment.modelAvailable === true && input.environment.verifierAvailable === true && input.environment.offline === false

  const logsOk =
    Array.isArray(record?.logs) &&
    record.logs.length > 0 &&
    record.logs.every((line) => typeof line === 'string') &&
    isNonEmptyText(record.logDigest) &&
    record.logDigest === verificationLogDigest(record.logs)

  const verified = environmentOk && isNonEmptyText(record?.ref) && record?.status === 'passed' && record?.improved === true && logsOk

  const normalizedPatch = normalizePatchText(selected.diffText)
  const proposal: AutoFixProposal = {
    schema: 'aio.p7.auto-fix.proposal.v1',
    findingId: input.findingId,
    baseline: {
      commit: baseline.commit,
      diffDigest: baseline.diffDigest,
      generation: baseline.generation,
    },
    allowedPaths: [...input.allowedPaths],
    originalFiles: input.originalFiles.map((file) => ({ path: file.path, digest: file.digest })),
    candidateVersion: selected.version,
    patchText: normalizedPatch,
    patchDigest: patchDigest(normalizedPatch),
    attempt: input.attempts.used + 1,
    modelVersion: input.modelVersion,
    toolVersion: input.toolVersion,
    verification: {
      ref: isNonEmptyText(record?.ref) ? record.ref : null,
      status: verified ? 'verified' : 'unverified',
      logDigest: isNonEmptyText(record?.logDigest) ? record.logDigest : null,
      improved: typeof record?.improved === 'boolean' ? record.improved : null,
    },
    stopReason: null,
    writebackAllowed: false,
  }

  return {
    stopped: false,
    stopReason: null,
    proposal,
    originalFiles: proposal.originalFiles.map((file) => ({ path: file.path, digest: file.digest })),
    writebackAllowed: false,
  }
}

export type AutoFixStore = Pick<ReturnType<typeof openPackages>, 'project'>

export function createAutoFixPilot(store: AutoFixStore) {
  function gate(project: string) {
    const binding = store.project(project).packages.find((item) => {
      if (item.digest !== autoFixDigest) return false
      const { manifest: parsed } = item
      return (
        parsed.publisher === 'aio' &&
        parsed.id === 'auto-fix' &&
        parsed.version === '1.0.0' &&
        parsed.hostApi === 1 &&
        parsed.contributions.some((part) => part.id === 'propose' && part.kind === 'skill') &&
        parsed.contributions.some((part) => part.id === 'inspect' && part.kind === 'command') &&
        parsed.contributions.some((part) => part.id === 'patch-preview' && part.kind === 'panel')
      )
    })
    if (!binding) throw Error('Auto-fix package is not bound to project')
  }

  function propose(project: string, input: AutoFixInput): AutoFixResult {
    gate(project)
    return evaluateAutoFix(input)
  }

  function inspect(project: string, records: readonly AutoFixProposal[]): AutoFixProposal[] {
    gate(project)
    return records.map((record) => structuredClone(record))
  }

  function patchPreview(project: string, result: AutoFixResult) {
    gate(project)
    return {
      findingId: result.proposal?.findingId ?? null,
      patchDigest: result.proposal?.patchDigest ?? null,
      patchText: result.proposal?.patchText ?? null,
      verification: result.proposal ? structuredClone(result.proposal.verification) : null,
      stopReason: result.stopReason,
      writebackAllowed: false as const,
    }
  }

  function resume(project: string, records: readonly AutoFixProposal[]) {
    gate(project)
    return {
      records: structuredClone(records),
      applied: false as const,
      writebackAllowed: false as const,
    }
  }

  return {
    digest: autoFixDigest,
    manifest,
    propose,
    inspect,
    patchPreview,
    resume,
  }
}
