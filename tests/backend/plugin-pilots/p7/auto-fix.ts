import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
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
  patchDigest?: string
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
  project?: string
}

export interface AutoFixAttemptLedgerEntry {
  findingId: string
  used: number
  maxAttempts: number
  lastAttempt: number
  candidateVersion: string
}

export interface AutoFixVerificationLedgerEntry {
  findingId: string
  ref: string | null
  candidateVersion: string
  recordPatchDigest: string | null
  candidatePatchDigest: string | null
  status: string | null
  improved: boolean | null
  errorSignature: string | null
  logDigest: string | null
  logs: string[]
}

export interface AutoFixLedger {
  proposals: AutoFixProposal[]
  attempts: AutoFixAttemptLedgerEntry[]
  verifications: AutoFixVerificationLedgerEntry[]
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

interface PatchSection {
  oldHeader: boolean
  newHeader: boolean
  hasHunk: boolean
  invalid: boolean
  gitFrom: string | null
  gitTo: string | null
  oldPath: string | null
  newPath: string | null
  oldDevNull: boolean
  newDevNull: boolean
  renameFrom: string | null
  renameTo: string | null
  copyFrom: string | null
  copyTo: string | null
  oldMode: string | null
  newMode: string | null
  newFileMode: string | null
  deletedFileMode: string | null
}

function newPatchSection(): PatchSection {
  return {
    oldHeader: false,
    newHeader: false,
    hasHunk: false,
    invalid: false,
    gitFrom: null,
    gitTo: null,
    oldPath: null,
    newPath: null,
    oldDevNull: false,
    newDevNull: false,
    renameFrom: null,
    renameTo: null,
    copyFrom: null,
    copyTo: null,
    oldMode: null,
    newMode: null,
    newFileMode: null,
    deletedFileMode: null,
  }
}

function completePatchSection(section: PatchSection): boolean {
  return section.oldHeader && section.newHeader && section.hasHunk
}

function verifyPatchSection(section: PatchSection): boolean {
  if (!completePatchSection(section) || section.invalid) return false
  const hasRename = section.renameFrom !== null || section.renameTo !== null
  const hasCopy = section.copyFrom !== null || section.copyTo !== null
  if (hasRename && hasCopy) return false
  if (hasRename) {
    if (section.renameFrom === null || section.renameTo === null) return false
    if (section.gitFrom !== null && section.renameFrom !== section.gitFrom) return false
    if (section.gitTo !== null && section.renameTo !== section.gitTo) return false
    if (section.oldPath !== null && section.renameFrom !== section.oldPath) return false
    if (section.newPath !== null && section.renameTo !== section.newPath) return false
  }
  if (hasCopy) {
    if (section.copyFrom === null || section.copyTo === null) return false
    if (section.gitFrom !== null && section.copyFrom !== section.gitFrom) return false
    if (section.gitTo !== null && section.copyTo !== section.gitTo) return false
    if (section.oldPath !== null && section.copyFrom !== section.oldPath) return false
    if (section.newPath !== null && section.copyTo !== section.newPath) return false
  }
  if (section.gitFrom !== null && section.oldPath !== null && section.gitFrom !== section.oldPath) return false
  if (section.gitTo !== null && section.newPath !== null && section.gitTo !== section.newPath) return false

  const hasNewFile = section.newFileMode !== null
  const hasDeleted = section.deletedFileMode !== null
  const hasOldMode = section.oldMode !== null
  const hasNewMode = section.newMode !== null
  const hasRenameOrCopy = hasRename || hasCopy
  if (hasNewFile && hasDeleted) return false
  if ((hasNewFile || hasDeleted) && (hasOldMode || hasNewMode || hasRenameOrCopy)) return false
  if (hasOldMode !== hasNewMode) return false
  if (hasNewFile) return section.oldDevNull && !section.newDevNull
  if (hasDeleted) return !section.oldDevNull && section.newDevNull
  return !section.oldDevNull && !section.newDevNull
}

function parseGitHeader(line: string): string[] | null {
  const tokens = line.slice('diff --git '.length).trim().split(/\s+/)
  if (tokens.length !== 2) return null
  if (!tokens[0].startsWith('a/') || !tokens[1].startsWith('b/')) return null
  const from = tokens[0].slice(2)
  const to = tokens[1].slice(2)
  if (!from || !to) return null
  return [from, to]
}

function parseHeaderPath(line: string, prefix: 'a/' | 'b/'): { devNull: boolean; path: string | null } | null {
  if (!line.startsWith('--- ') && !line.startsWith('+++ ')) return null
  const content = line.slice(4)
  const tabIndex = content.indexOf('\t')
  const raw = (tabIndex >= 0 ? content.slice(0, tabIndex) : content).trim()
  if (!raw || raw.startsWith('"') || raw.endsWith('"')) return null
  if (raw === '/dev/null') return { devNull: true, path: null }
  const path = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw
  return { devNull: false, path }
}

type PatchMetadata = { kind: 'none' } | { kind: 'renameFrom' | 'renameTo' | 'copyFrom' | 'copyTo'; path: string } | { kind: 'oldMode' | 'newMode' | 'newFileMode' | 'deletedFileMode'; mode: string }

function parseMetadataLine(line: string): PatchMetadata | null | undefined {
  if (/^index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]{6})?$/.test(line)) return { kind: 'none' }
  const mode = /^(old|new) mode ([0-7]{6})$/.exec(line)
  if (mode) return { kind: mode[1] === 'old' ? 'oldMode' : 'newMode', mode: mode[2] }
  const fileMode = /^(new|deleted) file mode ([0-7]{6})$/.exec(line)
  if (fileMode) return { kind: fileMode[1] === 'new' ? 'newFileMode' : 'deletedFileMode', mode: fileMode[2] }
  if (/^(?:similarity|dissimilarity) index (?:100|[0-9]{1,2})%$/.test(line)) return { kind: 'none' }
  const metadata = /^(rename|copy) (from|to) (.+)$/.exec(line)
  if (metadata) {
    const path = metadata[3].trim()
    if (!path || path.startsWith('"') || path.endsWith('"')) return null
    const kind = `${metadata[1]}${metadata[2] === 'from' ? 'From' : 'To'}` as 'renameFrom' | 'renameTo' | 'copyFrom' | 'copyTo'
    return { kind, path }
  }
  return undefined
}

interface ParsedPatch {
  paths: string[]
  valid: boolean
}

/**
 * Strict unified diff parser for candidate patches. Requires paired ---/+++ headers,
 * an exact non-empty @@ hunk per file, paired rename/copy metadata consistent with the
 * diff and file headers, and extracts every mentioned path for scope checks.
 */
function parseUnifiedPatch(diffText: string): ParsedPatch | null {
  const text = diffText.replace(/\r\n?/g, '\n')
  if (text.includes('\0')) return null
  const lines = text.split('\n')
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  if (lines.length === 0) return null

  const paths: string[] = []
  let valid = true
  let section: PatchSection | null = null
  let index = 0

  function closeSection() {
    if (!section) return false
    if (!completePatchSection(section)) return false
    if (!verifyPatchSection(section)) valid = false
    return true
  }

  while (index < lines.length) {
    const line = lines[index]

    if (line.startsWith('diff --git ')) {
      if (section && !closeSection()) return null
      const headerPaths = parseGitHeader(line)
      if (!headerPaths) return null
      paths.push(...headerPaths)
      section = newPatchSection()
      section.gitFrom = headerPaths[0]
      section.gitTo = headerPaths[1]
      index += 1
      continue
    }

    if (line.startsWith('--- ')) {
      if (section && (section.oldHeader || section.hasHunk)) {
        if (!closeSection()) return null
        section = newPatchSection()
      }
      if (!section) section = newPatchSection()
      if (section.oldHeader || section.hasHunk) return null
      const oldHeader = parseHeaderPath(line, 'a/')
      const plusLine = lines[index + 1]
      if (!oldHeader || !plusLine?.startsWith('+++ ')) return null
      const newHeader = parseHeaderPath(plusLine, 'b/')
      if (!newHeader) return null
      if (!oldHeader.devNull && oldHeader.path !== null) {
        paths.push(oldHeader.path)
        section.oldPath = oldHeader.path
      }
      if (!newHeader.devNull && newHeader.path !== null) {
        paths.push(newHeader.path)
        section.newPath = newHeader.path
      }
      section.oldDevNull = oldHeader.devNull
      section.newDevNull = newHeader.devNull
      section.oldHeader = true
      section.newHeader = true
      index += 2
      continue
    }

    if (!section) return null

    if (!section.oldHeader) {
      const metadata = parseMetadataLine(line)
      if (metadata === undefined || metadata === null) return null
      switch (metadata.kind) {
        case 'none':
          break
        case 'renameFrom':
        case 'renameTo':
        case 'copyFrom':
        case 'copyTo':
          paths.push(metadata.path)
          if (section[metadata.kind] !== null) section.invalid = true
          section[metadata.kind] = metadata.path
          break
        case 'oldMode':
        case 'newMode':
        case 'newFileMode':
        case 'deletedFileMode':
          if (section[metadata.kind] !== null) section.invalid = true
          section[metadata.kind] = metadata.mode
          break
      }
      index += 1
      continue
    }

    if (!line.startsWith('@@ ')) return null
    if (!section.oldHeader || !section.newHeader) return null
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(line)
    if (!hunk) return null
    let oldRemaining = hunk[2] === undefined ? 1 : Number(hunk[2])
    let newRemaining = hunk[4] === undefined ? 1 : Number(hunk[4])
    if (oldRemaining === 0 && newRemaining === 0) return null
    index += 1
    while (oldRemaining > 0 || newRemaining > 0) {
      const body = lines[index]
      if (body === undefined) return null
      if (body.startsWith('\\ No newline at end of file')) {
        index += 1
        continue
      }
      const prefix = body[0]
      if (prefix === ' ') {
        if (oldRemaining <= 0 || newRemaining <= 0) return null
        oldRemaining -= 1
        newRemaining -= 1
      } else if (prefix === '-') {
        if (oldRemaining <= 0) return null
        oldRemaining -= 1
      } else if (prefix === '+') {
        if (newRemaining <= 0) return null
        newRemaining -= 1
      } else {
        return null
      }
      index += 1
    }
    while (index < lines.length && lines[index].startsWith('\\ No newline at end of file')) index += 1
    section.hasHunk = true
  }

  if (!section || !closeSection()) return null
  return { paths, valid }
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
    const parsedPatch = parseUnifiedPatch(candidate.diffText)
    if (!parsedPatch) return stop(input, 'invalid_candidate')
    if (!Array.isArray(candidate.touchedPaths)) return stop(input, 'outside_allowed_paths')
    const declared = candidate.touchedPaths.map((item) => safeRelativePath(item))
    if (declared.some((item) => item === null)) return stop(input, 'outside_allowed_paths')
    const paths = [...new Set([...declared, ...parsedPatch.paths])]
    if (paths.length === 0) return stop(input, 'invalid_candidate')
    for (const path of paths) {
      const normalized = safeRelativePath(path)
      if (!normalized || !isAllowedPath(normalized, scopes)) return stop(input, 'outside_allowed_paths')
    }
    if (!parsedPatch.valid) return stop(input, 'invalid_candidate')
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
  const selectedPatchDigest = patchDigest(selected.diffText)
  if (record && (!isNonEmptyText(record.patchDigest) || record.patchDigest !== selectedPatchDigest)) {
    return stop(input, 'verification_failed')
  }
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

  const verified = environmentOk && isNonEmptyText(record?.ref) && record?.status === 'passed' && record?.improved === true && record.patchDigest === selectedPatchDigest && logsOk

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

const ledgerSchema = `
  CREATE TABLE IF NOT EXISTS auto_fix_proposals(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT NOT NULL,
    finding_id TEXT NOT NULL,
    candidate_version TEXT NOT NULL,
    patch_digest TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    verification_status TEXT NOT NULL,
    proposal_json TEXT NOT NULL,
    content_digest TEXT NOT NULL,
    UNIQUE(project, finding_id, candidate_version, patch_digest)
  );
  CREATE TABLE IF NOT EXISTS auto_fix_attempts(
    project TEXT NOT NULL,
    finding_id TEXT NOT NULL,
    used INTEGER NOT NULL,
    max_attempts INTEGER NOT NULL,
    last_attempt INTEGER NOT NULL,
    candidate_version TEXT NOT NULL,
    content_digest TEXT NOT NULL,
    PRIMARY KEY(project, finding_id)
  );
  CREATE TABLE IF NOT EXISTS auto_fix_verifications(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT NOT NULL,
    finding_id TEXT NOT NULL,
    ref TEXT,
    candidate_version TEXT NOT NULL,
    record_patch_digest TEXT,
    candidate_patch_digest TEXT,
    status TEXT,
    improved INTEGER,
    error_signature TEXT,
    log_digest TEXT,
    logs_json TEXT NOT NULL,
    content_digest TEXT NOT NULL
  );
`

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function ledgerDigest(kind: string, fields: readonly (string | number | null)[]): string {
  return sha256(JSON.stringify([kind, ...fields]))
}

function assertLedgerDigest(kind: string, fields: readonly (string | number | null)[], stored: unknown): void {
  if (nullableString(stored) !== ledgerDigest(kind, fields)) throw Error('Tampered auto-fix ledger')
}

export function createAutoFixPilot(store: AutoFixStore, db: DatabaseSync) {
  db.exec(ledgerSchema)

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

  function persistRows(project: string, input: AutoFixInput, result: AutoFixResult) {
    if (!result.proposal) return
    const proposal = result.proposal
    const maxAttempts = Math.min(MAX_ATTEMPTS, typeof input.attempts.max === 'number' && Number.isFinite(input.attempts.max) ? Math.max(0, Math.floor(input.attempts.max)) : MAX_ATTEMPTS)
    const proposalJson = JSON.stringify(proposal)
    const proposalDigest = ledgerDigest('proposals', [project, proposal.findingId, proposal.candidateVersion, proposal.patchDigest, proposal.attempt, proposal.verification.status, proposalJson])
    db.prepare(`
      INSERT INTO auto_fix_proposals(
        project, finding_id, candidate_version, patch_digest, attempt, verification_status, proposal_json, content_digest
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project, finding_id, candidate_version, patch_digest) DO UPDATE SET
        attempt = excluded.attempt,
        verification_status = excluded.verification_status,
        proposal_json = excluded.proposal_json,
        content_digest = excluded.content_digest
    `).run(project, proposal.findingId, proposal.candidateVersion, proposal.patchDigest, proposal.attempt, proposal.verification.status, proposalJson, proposalDigest)
    const attemptDigest = ledgerDigest('attempts', [project, proposal.findingId, proposal.attempt, maxAttempts, proposal.attempt, proposal.candidateVersion])
    db.prepare(`
      INSERT INTO auto_fix_attempts(project, finding_id, used, max_attempts, last_attempt, candidate_version, content_digest)
      VALUES(?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project, finding_id) DO UPDATE SET
        used = MAX(auto_fix_attempts.used, excluded.used),
        max_attempts = excluded.max_attempts,
        last_attempt = excluded.last_attempt,
        candidate_version = excluded.candidate_version,
        content_digest = excluded.content_digest
    `).run(project, proposal.findingId, proposal.attempt, maxAttempts, proposal.attempt, proposal.candidateVersion, attemptDigest)

    const exists = db.prepare(`
      SELECT 1 FROM auto_fix_verifications
      WHERE project=? AND finding_id=? AND IFNULL(ref, '')=? AND candidate_version=?
        AND IFNULL(record_patch_digest, '')=? AND IFNULL(candidate_patch_digest, '')=?
        AND IFNULL(status, '')=? AND IFNULL(improved, '')=?
        AND IFNULL(error_signature, '')=? AND IFNULL(log_digest, '')=? AND logs_json=?
      LIMIT 1
    `)
    const insert = db.prepare(`
      INSERT INTO auto_fix_verifications(
        project, finding_id, ref, candidate_version, record_patch_digest, candidate_patch_digest,
        status, improved, error_signature, log_digest, logs_json, content_digest
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const record of input.verification) {
      if (!record || typeof record !== 'object') continue
      const ref = isNonEmptyText(record.ref) ? record.ref : null
      const candidateVersion = typeof record.candidate === 'string' ? record.candidate : ''
      const recordPatchDigest = isNonEmptyText(record.patchDigest) ? record.patchDigest : null
      const candidate = input.candidates.find((item) => item?.version === record.candidate)
      const candidatePatchDigest = candidate && isNonEmptyText(candidate.diffText) ? patchDigest(candidate.diffText) : null
      const status = typeof record.status === 'string' ? record.status : null
      const improved = typeof record.improved === 'boolean' ? (record.improved ? 1 : 0) : null
      const errorSignature = isNonEmptyText(record.errorSignature) ? record.errorSignature : null
      const logDigest = isNonEmptyText(record.logDigest) ? record.logDigest : null
      const logs = Array.isArray(record.logs) ? record.logs.filter((line): line is string => typeof line === 'string') : []
      const logsJson = JSON.stringify(logs)
      const duplicate = exists.get(
        project,
        proposal.findingId,
        ref ?? '',
        candidateVersion,
        recordPatchDigest ?? '',
        candidatePatchDigest ?? '',
        status ?? '',
        improved ?? '',
        errorSignature ?? '',
        logDigest ?? '',
        logsJson,
      )
      if (duplicate) continue
      const verificationDigest = ledgerDigest('verifications', [
        project,
        proposal.findingId,
        ref,
        candidateVersion,
        recordPatchDigest,
        candidatePatchDigest,
        status,
        improved,
        errorSignature,
        logDigest,
        logsJson,
      ])
      insert.run(project, proposal.findingId, ref, candidateVersion, recordPatchDigest, candidatePatchDigest, status, improved, errorSignature, logDigest, logsJson, verificationDigest)
    }
  }

  function readProposals(project: string): AutoFixProposal[] {
    return db
      .prepare(`
      SELECT project, finding_id, candidate_version, patch_digest, attempt,
             verification_status, proposal_json, content_digest
      FROM auto_fix_proposals WHERE project=? ORDER BY seq
    `)
      .all(project)
      .map((row) => {
        const rowProject = String(row.project)
        const findingId = String(row.finding_id)
        const candidateVersion = String(row.candidate_version)
        const patchDigestValue = String(row.patch_digest)
        const attempt = Number(row.attempt)
        const verificationStatus = String(row.verification_status)
        const proposalJson = String(row.proposal_json)
        assertLedgerDigest('proposals', [rowProject, findingId, candidateVersion, patchDigestValue, attempt, verificationStatus, proposalJson], row.content_digest)
        let parsed: AutoFixProposal
        try {
          parsed = JSON.parse(proposalJson) as AutoFixProposal
        } catch {
          throw Error('Tampered auto-fix ledger')
        }
        if (
          !parsed ||
          parsed.findingId !== findingId ||
          parsed.candidateVersion !== candidateVersion ||
          parsed.patchDigest !== patchDigestValue ||
          parsed.attempt !== attempt ||
          parsed.verification?.status !== verificationStatus
        ) {
          throw Error('Tampered auto-fix ledger')
        }
        return parsed
      })
  }

  function readAttempts(project: string): AutoFixAttemptLedgerEntry[] {
    return db
      .prepare(`
      SELECT project, finding_id, used, max_attempts, last_attempt, candidate_version, content_digest
      FROM auto_fix_attempts WHERE project=? ORDER BY finding_id
    `)
      .all(project)
      .map((row) => {
        const rowProject = String(row.project)
        const findingId = String(row.finding_id)
        const used = Number(row.used)
        const maxAttempts = Number(row.max_attempts)
        const lastAttempt = Number(row.last_attempt)
        const candidateVersion = String(row.candidate_version)
        assertLedgerDigest('attempts', [rowProject, findingId, used, maxAttempts, lastAttempt, candidateVersion], row.content_digest)
        return { findingId, used, maxAttempts, lastAttempt, candidateVersion }
      })
  }

  function readVerifications(project: string): AutoFixVerificationLedgerEntry[] {
    return db
      .prepare(`
      SELECT project, finding_id, ref, candidate_version, record_patch_digest, candidate_patch_digest,
             status, improved, error_signature, log_digest, logs_json, content_digest
      FROM auto_fix_verifications WHERE project=? ORDER BY seq
    `)
      .all(project)
      .map((row) => {
        const rowProject = String(row.project)
        const findingId = String(row.finding_id)
        const ref = nullableString(row.ref)
        const candidateVersion = String(row.candidate_version)
        const recordPatchDigest = nullableString(row.record_patch_digest)
        const candidatePatchDigest = nullableString(row.candidate_patch_digest)
        const status = nullableString(row.status)
        const improvedValue = row.improved === null ? null : Number(row.improved)
        const errorSignature = nullableString(row.error_signature)
        const logDigest = nullableString(row.log_digest)
        const logsJson = String(row.logs_json)
        assertLedgerDigest(
          'verifications',
          [rowProject, findingId, ref, candidateVersion, recordPatchDigest, candidatePatchDigest, status, improvedValue, errorSignature, logDigest, logsJson],
          row.content_digest,
        )
        let logs: string[]
        try {
          logs = JSON.parse(logsJson) as string[]
        } catch {
          throw Error('Tampered auto-fix ledger')
        }
        return {
          findingId,
          ref,
          candidateVersion,
          recordPatchDigest,
          candidatePatchDigest,
          status,
          improved: improvedValue === null ? null : Boolean(improvedValue),
          errorSignature,
          logDigest,
          logs,
        }
      })
  }

  function loadLedger(project: string): AutoFixLedger {
    return {
      proposals: readProposals(project),
      attempts: readAttempts(project),
      verifications: readVerifications(project),
    }
  }

  function propose(project: string, input: AutoFixInput): AutoFixResult {
    gate(project)
    db.exec('BEGIN IMMEDIATE')
    try {
      const ledger = loadLedger(project)
      const findingId = input && typeof input === 'object' && typeof input.findingId === 'string' ? input.findingId : ''
      const persistedUsed = ledger.attempts.find((item) => item.findingId === findingId)?.used ?? 0
      const inputUsed = input && typeof input === 'object' && input.attempts && isFiniteInteger(input.attempts.used) ? input.attempts.used : 0
      const effectiveUsed = Math.max(persistedUsed, inputUsed)
      const effectiveInput = input && typeof input === 'object' && input.attempts && typeof input.attempts === 'object' ? { ...input, attempts: { ...input.attempts, used: effectiveUsed } } : input
      const result = evaluateAutoFix(effectiveInput)
      persistRows(project, effectiveInput, result)
      db.exec('COMMIT')
      return { ...result, project }
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  function inspect(project: string): AutoFixProposal[] {
    gate(project)
    return loadLedger(project).proposals.map((record) => structuredClone(record))
  }

  function patchPreview(project: string, result: AutoFixResult) {
    gate(project)
    if (!result || result.project !== project) throw Error('Auto-fix result is not bound to project')
    let persisted: AutoFixProposal | null = null
    if (result.proposal) {
      const ledger = loadLedger(project)
      persisted =
        ledger.proposals.find(
          (record) => record.findingId === result.proposal?.findingId && record.candidateVersion === result.proposal?.candidateVersion && record.patchDigest === result.proposal?.patchDigest,
        ) ?? null
      if (!persisted) throw Error('Auto-fix result is not persisted for project')
    }
    return {
      findingId: persisted?.findingId ?? null,
      patchDigest: persisted?.patchDigest ?? null,
      patchText: persisted?.patchText ?? null,
      verification: persisted ? structuredClone(persisted.verification) : null,
      stopReason: persisted ? persisted.stopReason : result.stopReason,
      writebackAllowed: false as const,
    }
  }

  function resume(project: string) {
    gate(project)
    const persisted = loadLedger(project).proposals
    return {
      records: persisted.map((record) => structuredClone(record)),
      applied: false as const,
      writebackAllowed: false as const,
    }
  }

  function ledger(project: string): AutoFixLedger {
    gate(project)
    const loaded = loadLedger(project)
    return {
      proposals: loaded.proposals.map((record) => structuredClone(record)),
      attempts: loaded.attempts,
      verifications: loaded.verifications,
    }
  }

  return {
    digest: autoFixDigest,
    manifest,
    propose,
    inspect,
    patchPreview,
    resume,
    ledger,
  }
}
