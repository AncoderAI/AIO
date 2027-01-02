import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type { openPackages } from '../../../../research/tauri-spike/platform/plugins/packages'
import { packageDigest } from '../../../../research/tauri-spike/platform/plugins/packages'

// Offline reference logic for synthetic fixtures only. This is not runtime package code.
export const manifest = readFileSync(new URL('../../../../research/tauri-spike/domain-packs/rsi/manifest.json', import.meta.url), 'utf8')
export const rsiDigest = packageDigest(manifest)

export type RsiDecision = 'pending_review' | 'frozen_rejected'
export type RsiEvaluationStatus = 'complete' | 'blocked'

export type RsiStopReason =
  | 'invalid_input'
  | 'protocol_drift'
  | 'recursive_dependency'
  | 'leakage_detected'
  | 'contamination'
  | 'budget_exceeded'
  | 'isolation_unproven'
  | 'model_unavailable'
  | 'service_unavailable'
  | 'review_summary_missing'
  | 'no_improvement'
  | 'role_conflict'
  | 'self_approval'
  | 'invalid_signoff'
  | 'promotion_disabled'

export interface TrainingSnippet {
  id: string
  text: string
}

export interface HoldoutSet {
  id: string
  sentinel: string
  cases: TrainingSnippet[]
}

export interface FailureSet {
  schema?: string
  failureSetId: string
  trainingSnippets: TrainingSnippet[]
  holdout: HoldoutSet
}

export interface CandidateSkill {
  candidateId: string
  parentVersion: string
  parentDigest: string
  diffText: string
}

export interface RsiProtocol {
  protocolId: string
  scorer: { id: string; version: string; digest: string }
  split: { trainingDigest: string; holdoutDigest: string }
  threshold: number
  budget: number
}

export interface EvaluationSummary {
  evaluationRef?: string
  isolated?: boolean
  independenceProof?: string
  aggregate?: { baselineScore?: number; candidateScore?: number }
  contamination?: { detected?: boolean; flags?: string[] }
  budgetUsed?: number
  reviewerSummary?: string
  serviceAvailable?: boolean
  perCaseFeedback?: unknown
  credentials?: unknown
}

export interface HumanSignoff {
  signer?: string
  digest?: string
  verified?: boolean
}

export interface HumanDecision {
  requestedDecision?: string
  author?: string
  reviewer?: string
  approver?: string | null
  signoff?: HumanSignoff | null
}

export interface RsiEnvironment {
  modelAvailable?: boolean
  evaluationServiceAvailable?: boolean
}

export interface DependencyEdge {
  from: string
  to: string
  kind?: string
}

export interface RsiInput {
  manualTurnId: string
  failureSet: FailureSet
  candidate: CandidateSkill
  protocol: RsiProtocol
  observedProtocol?: RsiProtocol
  evaluation?: EvaluationSummary | null
  humanDecision: HumanDecision
  environment: RsiEnvironment
  dependencyEdges?: DependencyEdge[]
}

export interface RsiAggregate {
  baselineScore: number
  candidateScore: number
  delta: number
  threshold: number
  improved: boolean
}

export interface RsiIsolationView {
  isolated: boolean
  proofDigest: string | null
}

export interface RsiContaminationView {
  detected: boolean
  flags: string[]
}

export interface RsiResult {
  schema: 'aio.p7.rsi.result.v1'
  manualTurnId: string
  parentDigest: string
  candidateDigest: string
  protocolDigest: string
  aggregate: RsiAggregate | null
  budgetUsed: number | null
  decision: RsiDecision
  stopReason: RsiStopReason | null
  evaluationStatus: RsiEvaluationStatus
  trainingContext: TrainingSnippet[]
  candidateText: string
  isolation: RsiIsolationView
  contamination: RsiContaminationView
  evaluationRef: string | null
}

export interface RsiTurnResult extends RsiResult {
  reused: boolean
  dispatchCount: number
  autoContinued: false
  promoted: false
  applied: false
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function canonicalContent(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalContent(item)).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalContent(record[key])}`)
    .join(',')}}`
}

function containsSentinelText(value: unknown, sentinel: string): boolean {
  if (typeof value === 'string') return value.includes(sentinel)
  if (value === null || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some((item) => containsSentinelText(item, sentinel))
  return Object.values(value as Record<string, unknown>).some((item) => containsSentinelText(item, sentinel))
}

export function normalizeSkillDiff(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

export function candidateDigest(diffText: string): string {
  return sha256(normalizeSkillDiff(diffText))
}

export function protocolDigest(protocol: RsiProtocol): string {
  return sha256(canonicalContent(protocol))
}

export function signoffDigest(candidateDigestValue: string, protocolDigestValue: string): string {
  return sha256(`aio.p7.rsi.signoff:${candidateDigestValue}:${protocolDigestValue}`)
}

function validBaselineNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function validateProtocol(protocol: unknown): protocol is RsiProtocol {
  if (!protocol || typeof protocol !== 'object') return false
  const value = protocol as RsiProtocol
  if (!isNonEmptyText(value.protocolId)) return false
  if (!value.scorer || !isNonEmptyText(value.scorer.id) || !isNonEmptyText(value.scorer.version)) return false
  if (!isNonEmptyText(value.scorer.digest)) return false
  if (!value.split || !isNonEmptyText(value.split.trainingDigest) || !isNonEmptyText(value.split.holdoutDigest)) {
    return false
  }
  if (!validBaselineNumber(value.threshold) || value.threshold < 0) return false
  if (!Number.isInteger(value.budget) || value.budget <= 0) return false
  return true
}

function validateHumanDecision(decision: unknown): decision is HumanDecision {
  if (!decision || typeof decision !== 'object') return false
  const value = decision as HumanDecision
  if (!isNonEmptyText(value.requestedDecision)) return false
  if (!isNonEmptyText(value.author) || !isNonEmptyText(value.reviewer)) return false
  if (value.approver !== undefined && value.approver !== null && typeof value.approver !== 'string') return false
  if (value.signoff !== undefined && value.signoff !== null && typeof value.signoff !== 'object') return false
  return true
}

function validateInput(input: RsiInput): boolean {
  if (!input || typeof input !== 'object') return false
  if (!isNonEmptyText(input.manualTurnId)) return false
  const failureSet = input.failureSet
  if (!failureSet || typeof failureSet !== 'object' || !isNonEmptyText(failureSet.failureSetId)) return false
  if (!Array.isArray(failureSet.trainingSnippets) || failureSet.trainingSnippets.length === 0) return false
  for (const snippet of failureSet.trainingSnippets) {
    if (!snippet || !isNonEmptyText(snippet.id) || !isNonEmptyText(snippet.text)) return false
  }
  if (!failureSet.holdout || typeof failureSet.holdout !== 'object' || !isNonEmptyText(failureSet.holdout.sentinel) || !Array.isArray(failureSet.holdout.cases)) {
    return false
  }
  const candidate = input.candidate
  if (!candidate || typeof candidate !== 'object') return false
  if (!isNonEmptyText(candidate.candidateId) || !isNonEmptyText(candidate.parentVersion) || !isNonEmptyText(candidate.parentDigest) || !isNonEmptyText(candidate.diffText)) {
    return false
  }
  if (!validateProtocol(input.protocol)) return false
  if (!validateHumanDecision(input.humanDecision)) return false
  if (!input.environment || typeof input.environment !== 'object') return false
  if (input.dependencyEdges !== undefined && !Array.isArray(input.dependencyEdges)) return false
  return true
}

function hasRecursiveDependency(edges: readonly DependencyEdge[], candidateId: string): boolean {
  const adjacency = new Map<string, string[]>()
  for (const edge of edges) {
    if (!edge || !isNonEmptyText(edge.from) || !isNonEmptyText(edge.to)) return true
    if (edge.kind === 'self_spawn' || edge.kind === 'spawn_self') return true
    if (edge.from === edge.to) return true
    if (edge.kind === 'spawn' && edge.from === candidateId && edge.to === candidateId) return true
    const next = adjacency.get(edge.from) ?? []
    next.push(edge.to)
    adjacency.set(edge.from, next)
  }
  const state = new Map<string, number>()
  function visit(node: string): boolean {
    if (state.get(node) === 1) return true
    if (state.get(node) === 2) return false
    state.set(node, 1)
    for (const next of adjacency.get(node) ?? []) {
      if (visit(next)) return true
    }
    state.set(node, 2)
    return false
  }
  for (const node of adjacency.keys()) {
    if (visit(node)) return true
  }
  return false
}

function readContamination(raw: unknown): RsiContaminationView {
  if (!raw || typeof raw !== 'object') return { detected: false, flags: [] }
  const value = raw as { detected?: boolean; flags?: string[] }
  const flags = Array.isArray(value.flags) ? value.flags.filter((item): item is string => typeof item === 'string') : []
  return { detected: value.detected === true || flags.length > 0, flags }
}

function computeAggregate(raw: { baselineScore?: number; candidateScore?: number } | undefined, threshold: number): RsiAggregate | null {
  if (!raw || !validBaselineNumber(raw.baselineScore) || !validBaselineNumber(raw.candidateScore)) return null
  const delta = raw.candidateScore - raw.baselineScore
  return {
    baselineScore: raw.baselineScore,
    candidateScore: raw.candidateScore,
    delta,
    threshold,
    improved: delta > 0 && delta >= threshold,
  }
}

function invalidInputResult(manualTurnId = ''): RsiResult {
  return {
    schema: 'aio.p7.rsi.result.v1',
    manualTurnId,
    parentDigest: '',
    candidateDigest: '',
    protocolDigest: '',
    aggregate: null,
    budgetUsed: null,
    decision: 'frozen_rejected',
    stopReason: 'invalid_input',
    evaluationStatus: 'blocked',
    trainingContext: [],
    candidateText: '',
    isolation: { isolated: false, proofDigest: null },
    contamination: { detected: false, flags: [] },
    evaluationRef: null,
  }
}

function sanitizedManualTurnId(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const value = input as { manualTurnId?: unknown; failureSet?: { holdout?: { sentinel?: unknown } } }
  if (!isNonEmptyText(value.manualTurnId)) return ''
  const sentinel = value.failureSet?.holdout?.sentinel
  if (isNonEmptyText(sentinel) && value.manualTurnId.includes(sentinel)) return ''
  return value.manualTurnId
}

function scrubLeakage(result: RsiResult, sentinel: string | undefined): RsiResult {
  if (!isNonEmptyText(sentinel) || !containsSentinelText(result, sentinel)) return result
  const fallback: RsiResult = {
    schema: 'aio.p7.rsi.result.v1',
    manualTurnId: '',
    parentDigest: sha256('redacted-parent'),
    candidateDigest: sha256('redacted-candidate'),
    protocolDigest: result.protocolDigest,
    aggregate: null,
    budgetUsed: null,
    decision: 'frozen_rejected',
    stopReason: 'leakage_detected',
    evaluationStatus: 'blocked',
    trainingContext: [],
    candidateText: '',
    isolation: { isolated: false, proofDigest: null },
    contamination: { detected: false, flags: [] },
    evaluationRef: null,
  }
  return containsSentinelText(fallback, sentinel) ? { ...fallback, protocolDigest: sha256('redacted-protocol') } : fallback
}

/**
 * Offline reference evaluation. It never calls a model, network, account or host
 * operation, never applies/promotes a candidate, and only returns non-promotion
 * decisions. Project-bound callers must go through createRsiPilot().
 */
export function evaluateRsi(input: RsiInput): RsiResult {
  if (!validateInput(input)) return invalidInputResult(sanitizedManualTurnId(input))

  const frozenProtocolDigest = protocolDigest(input.protocol)
  const computedCandidateDigest = candidateDigest(input.candidate.diffText)
  const trainingContext: TrainingSnippet[] = input.failureSet.trainingSnippets.map((item) => ({
    id: item.id,
    text: item.text,
  }))
  const candidateText = normalizeSkillDiff(input.candidate.diffText)
  const evaluation = input.evaluation
  const aggregate = computeAggregate(evaluation?.aggregate, input.protocol.threshold)
  const budgetUsed = validBaselineNumber(evaluation?.budgetUsed) ? evaluation.budgetUsed : null
  const isolation: RsiIsolationView = {
    isolated: evaluation?.isolated === true,
    proofDigest: isNonEmptyText(evaluation?.independenceProof) ? evaluation.independenceProof : null,
  }
  const contamination = readContamination(evaluation?.contamination)
  const base: RsiResult = {
    schema: 'aio.p7.rsi.result.v1',
    manualTurnId: input.manualTurnId,
    parentDigest: input.candidate.parentDigest,
    candidateDigest: computedCandidateDigest,
    protocolDigest: frozenProtocolDigest,
    aggregate,
    budgetUsed,
    decision: 'pending_review',
    stopReason: null,
    evaluationStatus: 'complete',
    trainingContext,
    candidateText,
    isolation,
    contamination,
    evaluationRef: isNonEmptyText(evaluation?.evaluationRef) ? evaluation.evaluationRef : null,
  }
  const sentinel = input.failureSet.holdout.sentinel

  const leakRejected: RsiResult = {
    ...base,
    aggregate: null,
    budgetUsed: null,
    decision: 'frozen_rejected',
    stopReason: 'leakage_detected',
    evaluationStatus: 'blocked',
    trainingContext: [],
    candidateText: '',
    isolation: { isolated: false, proofDigest: null },
    contamination: { detected: false, flags: [] },
    evaluationRef: null,
  }
  if (containsSentinelText(base, sentinel)) {
    return scrubLeakage(leakRejected, sentinel)
  }

  const freeze = (reason: RsiStopReason, resultBase: RsiResult = base): RsiResult =>
    scrubLeakage(
      {
        ...resultBase,
        decision: 'frozen_rejected',
        stopReason: reason,
        evaluationStatus: 'blocked',
      },
      sentinel,
    )

  const observedDigest = protocolDigest(input.observedProtocol ?? input.protocol)
  if (observedDigest !== frozenProtocolDigest) return freeze('protocol_drift')

  if (hasRecursiveDependency(input.dependencyEdges ?? [], input.candidate.candidateId)) {
    return freeze('recursive_dependency')
  }

  if (!evaluation?.aggregate || !evaluation?.contamination) {
    return freeze('review_summary_missing', {
      ...base,
      aggregate: null,
      budgetUsed: null,
      isolation: { isolated: false, proofDigest: null },
      contamination: { detected: false, flags: [] },
      evaluationRef: isNonEmptyText(evaluation?.evaluationRef) ? evaluation.evaluationRef : null,
    })
  }

  if (readContamination(evaluation.contamination).detected) return freeze('contamination')

  if (!validBaselineNumber(evaluation.budgetUsed) || evaluation.budgetUsed < 0 || evaluation.budgetUsed > input.protocol.budget) {
    if (validBaselineNumber(evaluation.budgetUsed) && evaluation.budgetUsed > input.protocol.budget) {
      return freeze('budget_exceeded')
    }
    return freeze('review_summary_missing')
  }

  if (input.environment.modelAvailable !== true) return freeze('model_unavailable')
  if (input.environment.evaluationServiceAvailable !== true || evaluation.serviceAvailable === false) {
    return freeze('service_unavailable')
  }

  if (!isNonEmptyText(evaluation.reviewerSummary) || !isNonEmptyText(evaluation.evaluationRef) || !isNonEmptyText(evaluation.independenceProof) || evaluation.isolated !== true) {
    if (!isNonEmptyText(evaluation.reviewerSummary) || !isNonEmptyText(evaluation.evaluationRef)) {
      return freeze('review_summary_missing')
    }
    return freeze('isolation_unproven')
  }

  if (!aggregate?.improved) return freeze('no_improvement')

  const decision = input.humanDecision
  const author = decision.author
  const reviewer = decision.reviewer
  const approver = decision.approver
  if (!isNonEmptyText(author) || !isNonEmptyText(reviewer)) return freeze('role_conflict')
  if (author === reviewer) return freeze('role_conflict')
  if (isNonEmptyText(approver)) {
    if (approver === author) return freeze('self_approval')
    if (approver === reviewer) return freeze('role_conflict')
  }
  if (decision.signoff) {
    const signer = decision.signoff.signer
    if (signer === author) return freeze('self_approval')
    if (signer === reviewer) return freeze('role_conflict')
    const expectedSignoff = signoffDigest(computedCandidateDigest, frozenProtocolDigest)
    if (!isNonEmptyText(signer) || !isNonEmptyText(approver) || signer !== approver || decision.signoff.verified !== true || decision.signoff.digest !== expectedSignoff) {
      return freeze('invalid_signoff')
    }
  }
  if (decision.requestedDecision !== 'pending_review') return freeze('promotion_disabled')

  return scrubLeakage(
    {
      ...base,
      decision: 'pending_review',
      stopReason: null,
      evaluationStatus: 'complete',
    },
    sentinel,
  )
}

export type RsiStore = Pick<ReturnType<typeof openPackages>, 'project'>

export interface RsiPilotOptions {
  db: DatabaseSync
}

const rsiSchema = `
  CREATE TABLE IF NOT EXISTS rsi_drafts(
    project TEXT NOT NULL,
    manual_turn_id TEXT NOT NULL,
    result_json TEXT NOT NULL,
    record_key TEXT NOT NULL,
    content_key TEXT NOT NULL,
    PRIMARY KEY(project, manual_turn_id)
  );
  CREATE TABLE IF NOT EXISTS rsi_dispatch_ledger(
    project TEXT NOT NULL,
    manual_turn_id TEXT NOT NULL,
    dispatch_count INTEGER NOT NULL,
    PRIMARY KEY(project, manual_turn_id)
  );
`

const rsiDraftColumns = ['project', 'manual_turn_id', 'result_json', 'record_key', 'content_key'] as const

function toStoredRsiResult(record: RsiResult): RsiResult {
  const normalized: Record<string, unknown> = { ...record }
  delete normalized.reused
  delete normalized.dispatchCount
  delete normalized.autoContinued
  delete normalized.promoted
  delete normalized.applied
  return normalized as unknown as RsiResult
}

function rsiContentKey(record: RsiResult): string {
  return sha256(canonicalContent(toStoredRsiResult(record)))
}

function rsiDraftDigest(project: string, turnId: string, record: RsiResult): string {
  return sha256(canonicalContent([project, turnId, toStoredRsiResult(record)]))
}

interface RsiDraftRow {
  project?: unknown
  manual_turn_id?: unknown
  result_json?: unknown
  record_key?: unknown
  content_key?: unknown
}

function parseDraftRow(row: RsiDraftRow): RsiResult {
  if (typeof row.project !== 'string' || typeof row.manual_turn_id !== 'string' || typeof row.result_json !== 'string' || typeof row.record_key !== 'string' || typeof row.content_key !== 'string') {
    throw Error('RSI draft is corrupted')
  }
  let parsed: RsiResult
  try {
    parsed = JSON.parse(row.result_json) as RsiResult
  } catch {
    throw Error('RSI draft is corrupted')
  }
  if (parsed.manualTurnId !== row.manual_turn_id) throw Error('RSI draft digest mismatch')
  if (rsiContentKey(parsed) !== row.content_key) throw Error('RSI draft digest mismatch')
  if (rsiDraftDigest(row.project, row.manual_turn_id, parsed) !== row.record_key) throw Error('RSI draft digest mismatch')
  return parsed
}

export function createRsiPilot(store: RsiStore, options: RsiPilotOptions) {
  if (!options?.db) throw Error('RSI pilot requires a SQLite database')
  const db = options.db
  db.exec(rsiSchema)
  const draftColumns = new Set(
    db
      .prepare('PRAGMA table_info(rsi_drafts)')
      .all()
      .map((row) => String((row as { name: unknown }).name)),
  )
  for (const column of rsiDraftColumns) {
    if (!draftColumns.has(column)) throw Error('RSI draft schema is outdated or corrupt')
  }

  function withTransaction<T>(run: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  const draftSelect = 'SELECT project, manual_turn_id, result_json, record_key, content_key FROM rsi_drafts'

  function findDraft(project: string, turnId: string): RsiResult | undefined {
    const row = db.prepare(`${draftSelect} WHERE project = ? AND manual_turn_id = ?`).get(project, turnId) as RsiDraftRow | undefined
    return row ? parseDraftRow(row) : undefined
  }

  function findDraftByContent(project: string, contentKey: string): RsiResult | undefined {
    const rows = db.prepare(`${draftSelect} WHERE project = ? AND content_key = ? ORDER BY manual_turn_id`).all(project, contentKey) as RsiDraftRow[]
    for (const row of rows) parseDraftRow(row)
    return rows.length > 0 ? parseDraftRow(rows[0]) : undefined
  }

  function recordExistsElsewhere(project: string, contentKey: string): boolean {
    const row = db.prepare(`${draftSelect} WHERE content_key = ? AND project <> ? LIMIT 1`).get(contentKey, project) as RsiDraftRow | undefined
    if (!row) return false
    parseDraftRow(row)
    return true
  }

  function verifyRecords(project: string, records: readonly RsiResult[]) {
    for (const record of records) {
      const contentKey = rsiContentKey(record)
      if (findDraftByContent(project, contentKey)) continue
      if (recordExistsElsewhere(project, contentKey)) throw Error('RSI record belongs to another project')
      throw Error('RSI record is not registered for project')
    }
  }

  function loadDrafts(project: string): RsiResult[] {
    return db
      .prepare(`${draftSelect} WHERE project = ? ORDER BY manual_turn_id`)
      .all(project)
      .map((row) => parseDraftRow(row as RsiDraftRow))
  }

  function saveTurn(project: string, turnId: string, result: RsiResult, dispatchCount: number) {
    if (result.manualTurnId !== turnId) throw Error('RSI draft turn mismatch')
    const contentKey = rsiContentKey(result)
    const recordKey = rsiDraftDigest(project, turnId, result)
    return withTransaction(() => {
      const inserted = db
        .prepare('INSERT OR IGNORE INTO rsi_drafts(project, manual_turn_id, result_json, record_key, content_key) VALUES(?, ?, ?, ?, ?)')
        .run(project, turnId, JSON.stringify(result), recordKey, contentKey)
      if (Number(inserted.changes) > 0) {
        db.prepare('INSERT OR IGNORE INTO rsi_dispatch_ledger(project, manual_turn_id, dispatch_count) VALUES(?, ?, ?)').run(project, turnId, dispatchCount)
        return { inserted: true, record: result }
      }
      const existing = findDraft(project, turnId)
      if (!existing) throw Error('RSI draft conflict could not be resolved')
      return { inserted: false, record: existing }
    })
  }

  function gate(project: string) {
    const binding = store.project(project).packages.find((item) => {
      if (item.digest !== rsiDigest) return false
      const { manifest: parsed } = item
      return (
        parsed.publisher === 'aio' &&
        parsed.id === 'rsi' &&
        parsed.version === '1.0.0' &&
        parsed.hostApi === 1 &&
        parsed.contributions.some((part) => part.id === 'hypothesize' && part.kind === 'skill') &&
        parsed.contributions.some((part) => part.id === 'inspect' && part.kind === 'command') &&
        parsed.contributions.some((part) => part.id === 'candidate-card' && part.kind === 'panel')
      )
    })
    if (!binding) throw Error('RSI package is not bound to project')
  }

  function hypothesize(project: string, input: RsiInput): RsiTurnResult {
    gate(project)
    const turnId = sanitizedManualTurnId(input)
    const result = evaluateRsi(input)
    const dispatchCount = result.stopReason === 'invalid_input' ? 0 : 1
    if (turnId && result.manualTurnId === turnId) {
      const saved = saveTurn(project, turnId, result, dispatchCount)
      if (!saved.inserted) {
        return {
          ...structuredClone(saved.record),
          reused: true,
          dispatchCount: 0,
          autoContinued: false,
          promoted: false,
          applied: false,
        }
      }
    }
    return {
      ...result,
      reused: false,
      dispatchCount,
      autoContinued: false,
      promoted: false,
      applied: false,
    }
  }

  function inspect(project: string, records: readonly RsiResult[]): RsiResult[] {
    gate(project)
    verifyRecords(project, records)
    return records.map((record) => structuredClone(record))
  }

  function candidateCard(project: string, result: RsiResult) {
    gate(project)
    verifyRecords(project, [result])
    return {
      schema: 'aio.p7.rsi.candidate-card.v1' as const,
      manualTurnId: result.manualTurnId,
      parentDigest: result.parentDigest,
      candidateDigest: result.candidateDigest,
      protocolDigest: result.protocolDigest,
      aggregate: structuredClone(result.aggregate),
      budgetUsed: result.budgetUsed,
      decision: result.decision,
      stopReason: result.stopReason,
      evaluationStatus: result.evaluationStatus,
      trainingContext: structuredClone(result.trainingContext),
      candidateText: result.candidateText,
      autoContinued: false as const,
      promoted: false as const,
      applied: false as const,
    }
  }

  function resume(project: string, records?: readonly RsiResult[]) {
    gate(project)
    let loaded: RsiResult[]
    if (records === undefined) {
      loaded = loadDrafts(project)
    } else {
      verifyRecords(project, records)
      loaded = records.map((record) => structuredClone(record))
    }
    return {
      records: loaded,
      reused: true as const,
      dispatchCount: 0 as const,
      autoContinued: false as const,
      applied: false as const,
      promoted: false as const,
    }
  }

  return {
    digest: rsiDigest,
    manifest,
    hypothesize,
    inspect,
    candidateCard,
    resume,
  }
}
