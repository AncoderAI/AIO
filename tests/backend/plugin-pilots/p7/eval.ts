import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { ProjectPackages } from '../../../../research/tauri-spike/contracts/plugins/packages'
import { packageDigest } from '../../../../research/tauri-spike/platform/plugins/packages'

// Offline reference evaluator for synthetic fixtures only. This is not runtime package code.
export const manifest = readFileSync(new URL('../../../../research/tauri-spike/domain-packs/eval/manifest.json', import.meta.url), 'utf8')
export const evalDigest = packageDigest(manifest)

export type EvalCaseStatus = 'passed' | 'failed' | 'unfinished' | 'unknown'
export type EvalRawStatus = 'ok' | 'interrupted' | 'missing' | 'error'

export interface EvalCase {
  id: string
  input: string
  expected: string
}

export interface EvalDataset {
  schema: 'aio.p7.eval.dataset.v1'
  name: string
  cases: EvalCase[]
}

export interface EvalScorer {
  schema: 'aio.p7.eval.scorer.v1'
  id: string
  version: string
  comparator: 'exact-trim'
}

export interface EvalConditions {
  model: string
  tools: string[]
  seed: number
  budget: number
}

export interface EvalRawResult {
  caseId: string
  status?: EvalRawStatus
  output?: string | null
  cost?: number | null
  reason?: string
}

export interface EvalRunInput {
  dataset: EvalDataset
  scorer: EvalScorer
  conditions: EvalConditions
  results: EvalRawResult[]
}

export interface EvalComparisonInput {
  baseline: EvalRunInput
  candidate: EvalRunInput
}

export interface EvalCaseOutcome {
  caseId: string
  status: EvalCaseStatus
  cost: number | null
  reason?: string
}

export interface EvalSideSummary {
  planned: number
  passed: number
  failed: number
  completed: number
  unfinished: number
  unknown: number
  missing: number
  knownCost: number | null
  unknownCosts: number
  cases: EvalCaseOutcome[]
}

export interface EvalDifference {
  caseId: string
  baseline: EvalCaseStatus
  candidate: EvalCaseStatus
}

export interface EvalComparison {
  datasetDigest: string
  scorerDigest: string
  conditions: EvalConditions
  baseline: EvalSideSummary
  candidate: EvalSideSummary
  differences: EvalDifference[]
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label}: expected object`)
  return value as Record<string, unknown>
}

function exact(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  const item = record(value, label)
  if (Object.keys(item).length !== keys.length || keys.some((key) => !Object.hasOwn(item, key))) {
    throw new TypeError(`${label}: invalid fields`)
  }
  return item
}

function allowed(value: unknown, keys: readonly string[], required: readonly string[], label: string): Record<string, unknown> {
  const item = record(value, label)
  if (!required.every((key) => Object.hasOwn(item, key))) throw new TypeError(`${label}: invalid fields`)
  if (Object.keys(item).some((key) => !keys.includes(key))) throw new TypeError(`${label}: invalid fields`)
  return item
}

function nonEmpty(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label}: expected non-empty string`)
}

function parseDataset(value: unknown): EvalDataset {
  const item = exact(value, ['schema', 'name', 'cases'], 'Invalid eval dataset')
  if (item.schema !== 'aio.p7.eval.dataset.v1') throw new TypeError('Invalid eval dataset: schema')
  nonEmpty(item.name, 'Invalid eval dataset name')
  if (!Array.isArray(item.cases) || item.cases.length === 0) throw new TypeError('Invalid eval dataset: cases')
  const seen = new Set<string>()
  const cases = item.cases.map((raw, index): EvalCase => {
    const part = exact(raw, ['id', 'input', 'expected'], `Invalid eval case ${index}`)
    nonEmpty(part.id, 'Invalid eval case id')
    if (part.id.length > 256) throw new RangeError('Eval case id exceeds length limit')
    if (typeof part.input !== 'string' || typeof part.expected !== 'string') throw new TypeError('Invalid eval case content')
    if (part.input.length > 262_144 || part.expected.length > 262_144) throw new RangeError('Eval case content exceeds length limit')
    if (seen.has(part.id)) throw Error(`Duplicate case ID: ${part.id}`)
    seen.add(part.id)
    return { id: part.id, input: part.input, expected: part.expected }
  })
  return { schema: item.schema, name: item.name, cases }
}

function parseScorer(value: unknown): EvalScorer {
  const item = exact(value, ['schema', 'id', 'version', 'comparator'], 'Invalid eval scorer')
  if (item.schema !== 'aio.p7.eval.scorer.v1') throw new TypeError('Invalid eval scorer: schema')
  nonEmpty(item.id, 'Invalid eval scorer id')
  nonEmpty(item.version, 'Invalid eval scorer version')
  if (item.comparator !== 'exact-trim') throw new TypeError('Unsupported eval scorer comparator')
  return { schema: item.schema, id: item.id, version: item.version, comparator: item.comparator }
}

function parseConditions(value: unknown): EvalConditions {
  const item = exact(value, ['model', 'tools', 'seed', 'budget'], 'Invalid eval conditions')
  nonEmpty(item.model, 'Invalid eval model')
  if (!Array.isArray(item.tools) || item.tools.some((tool) => typeof tool !== 'string' || !tool.trim())) {
    throw new TypeError('Invalid eval tools')
  }
  if (item.tools.length > 64) throw new RangeError('Eval tools exceeds limit')
  if (typeof item.seed !== 'number' || !Number.isSafeInteger(item.seed)) throw new TypeError('Invalid eval seed')
  if (typeof item.budget !== 'number' || !Number.isFinite(item.budget) || item.budget < 0) throw new TypeError('Invalid eval budget')
  return { model: item.model, tools: [...item.tools], seed: item.seed, budget: item.budget }
}

function parseRawResult(value: unknown, index: number): EvalRawResult {
  const item = allowed(value, ['caseId', 'status', 'output', 'cost', 'reason'], ['caseId'], `Invalid eval result ${index}`)
  nonEmpty(item.caseId, 'Invalid eval result caseId')
  if (item.status !== undefined && item.status !== 'ok' && item.status !== 'interrupted' && item.status !== 'missing' && item.status !== 'error') {
    throw new TypeError('Invalid eval result status')
  }
  if (item.output !== undefined && item.output !== null && typeof item.output !== 'string') {
    throw new TypeError('Invalid eval result output')
  }
  if (item.cost !== undefined && item.cost !== null && (typeof item.cost !== 'number' || !Number.isFinite(item.cost) || item.cost < 0)) {
    throw new TypeError('Invalid eval result cost')
  }
  if (item.reason !== undefined && (typeof item.reason !== 'string' || !item.reason.trim())) {
    throw new TypeError('Invalid eval result reason')
  }
  return {
    caseId: item.caseId,
    ...(item.status === undefined ? {} : { status: item.status }),
    ...(item.output === undefined ? {} : { output: item.output }),
    ...(item.cost === undefined ? {} : { cost: item.cost }),
    ...(item.reason === undefined ? {} : { reason: item.reason }),
  }
}

function parseRun(value: unknown): EvalRunInput {
  const item = exact(value, ['dataset', 'scorer', 'conditions', 'results'], 'Invalid eval run')
  if (!Array.isArray(item.results)) throw new TypeError('Invalid eval results')
  return {
    dataset: parseDataset(item.dataset),
    scorer: parseScorer(item.scorer),
    conditions: parseConditions(item.conditions),
    results: item.results.map(parseRawResult),
  }
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('Non-finite canonical JSON number')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const item = value as Record<string, unknown>
    return `{${Object.keys(item)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(item[key])}`)
      .join(',')}}`
  }
  throw new TypeError('Unsupported canonical JSON value')
}

export function canonicalContent(value: unknown): string {
  return canonical(value)
}

export function contentDigest(value: unknown): string {
  return createHash('sha256').update(canonicalContent(value), 'utf8').digest('hex')
}

function sameValue(left: unknown, right: unknown) {
  return canonical(left) === canonical(right)
}

function assertComparable(baseline: EvalRunInput, candidate: EvalRunInput, datasetDigest: [string, string], scorerDigest: [string, string]) {
  if (datasetDigest[0] !== datasetDigest[1]) throw Error('Evaluation condition drift: dataset')
  if (scorerDigest[0] !== scorerDigest[1]) throw Error('Evaluation condition drift: scorer')
  if (baseline.conditions.model !== candidate.conditions.model) throw Error('Evaluation condition drift: model')
  if (!sameValue(baseline.conditions.tools, candidate.conditions.tools)) throw Error('Evaluation condition drift: tools')
  if (!Object.is(baseline.conditions.seed, candidate.conditions.seed)) throw Error('Evaluation condition drift: seed')
  if (!Object.is(baseline.conditions.budget, candidate.conditions.budget)) throw Error('Evaluation condition drift: budget')
}

function evaluateRun(run: EvalRunInput): EvalSideSummary {
  const byCase = new Map<string, EvalRawResult>()
  const knownIds = new Set(run.dataset.cases.map((item) => item.id))
  for (const result of run.results) {
    if (byCase.has(result.caseId)) throw Error(`Duplicate result caseId: ${result.caseId}`)
    if (!knownIds.has(result.caseId)) throw Error(`Result references unknown case ID: ${result.caseId}`)
    byCase.set(result.caseId, result)
  }

  const cases: EvalCaseOutcome[] = []
  let passed = 0
  let failed = 0
  let unfinished = 0
  let unknown = 0
  let knownCost = 0
  let hasKnownCost = false
  let unknownCosts = 0
  let spent = 0
  let budgetExhausted = false

  for (const item of run.dataset.cases) {
    if (budgetExhausted || spent >= run.conditions.budget) {
      budgetExhausted = true
      unfinished++
      unknownCosts++
      cases.push({ caseId: item.id, status: 'unfinished', cost: null, reason: 'budget_exhausted' })
      continue
    }
    const result = byCase.get(item.id)
    if (!result) {
      unknown++
      unknownCosts++
      cases.push({ caseId: item.id, status: 'unknown', cost: null, reason: 'missing' })
      continue
    }
    const cost = result.cost ?? null
    if (cost !== null && spent + cost > run.conditions.budget) {
      budgetExhausted = true
      unfinished++
      unknownCosts++
      cases.push({ caseId: item.id, status: 'unfinished', cost: null, reason: 'budget_exhausted' })
      continue
    }
    if (cost !== null) {
      spent += cost
      knownCost += cost
      hasKnownCost = true
    } else {
      unknownCosts++
    }

    if (result.status === 'interrupted' || result.status === 'error') {
      unfinished++
      cases.push({
        caseId: item.id,
        status: 'unfinished',
        cost,
        reason: result.reason ?? result.status,
      })
      continue
    }
    if (result.status === 'missing') {
      unknown++
      cases.push({ caseId: item.id, status: 'unknown', cost, reason: result.reason ?? 'missing' })
      continue
    }
    if (typeof result.output !== 'string') {
      unknown++
      cases.push({ caseId: item.id, status: 'unknown', cost, reason: result.reason ?? 'missing_output' })
      continue
    }
    if (result.output.trim() === item.expected.trim()) {
      passed++
      cases.push({ caseId: item.id, status: 'passed', cost })
    } else {
      failed++
      cases.push({ caseId: item.id, status: 'failed', cost })
    }
  }

  const planned = run.dataset.cases.length
  const completed = passed + failed
  return {
    planned,
    passed,
    failed,
    completed,
    unfinished,
    unknown,
    missing: planned - completed,
    knownCost: hasKnownCost ? knownCost : null,
    unknownCosts,
    cases,
  }
}

export function evaluateComparison(input: EvalComparisonInput): EvalComparison {
  const raw = exact(input, ['baseline', 'candidate'], 'Invalid eval comparison')
  const baseline = parseRun(raw.baseline)
  const candidate = parseRun(raw.candidate)
  const datasetDigest: [string, string] = [contentDigest(baseline.dataset), contentDigest(candidate.dataset)]
  const scorerDigest: [string, string] = [contentDigest(baseline.scorer), contentDigest(candidate.scorer)]
  assertComparable(baseline, candidate, datasetDigest, scorerDigest)

  const baselineSummary = evaluateRun(baseline)
  const candidateSummary = evaluateRun(candidate)
  const baselineStatus = new Map(baselineSummary.cases.map((item) => [item.caseId, item.status]))
  const candidateStatus = new Map(candidateSummary.cases.map((item) => [item.caseId, item.status]))
  const differences = baseline.dataset.cases.map((item) => ({
    caseId: item.id,
    baseline: baselineStatus.get(item.id) as EvalCaseStatus,
    candidate: candidateStatus.get(item.id) as EvalCaseStatus,
  }))

  return {
    datasetDigest: datasetDigest[0],
    scorerDigest: scorerDigest[0],
    conditions: baseline.conditions,
    baseline: baselineSummary,
    candidate: candidateSummary,
    differences,
  }
}

export interface EvalStore {
  project(id: string): ProjectPackages
}

export function createEvalPilot(store: EvalStore) {
  function gate(project: string) {
    const binding = store.project(project).packages.find((item) => {
      if (item.digest !== evalDigest) return false
      const { manifest: parsed } = item
      return (
        parsed.publisher === 'aio' &&
        parsed.id === 'eval' &&
        parsed.version === '1.0.0' &&
        parsed.hostApi === 1 &&
        parsed.contributions.some((part) => part.id === 'compare' && part.kind === 'skill') &&
        parsed.contributions.some((part) => part.id === 'review' && part.kind === 'command') &&
        parsed.contributions.some((part) => part.id === 'scorecard' && part.kind === 'panel')
      )
    })
    if (!binding) throw Error('Eval package is not bound to project')
  }

  function compare(project: string, input: EvalComparisonInput): EvalComparison {
    gate(project)
    return evaluateComparison(input)
  }

  return {
    digest: evalDigest,
    manifest,
    compare,
    evaluate: compare,
  }
}
