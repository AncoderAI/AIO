import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { openPackages } from '../../../../research/tauri-spike/platform/plugins/packages'
import { packageDigest } from '../../../../research/tauri-spike/platform/plugins/packages'

// Offline reference logic for synthetic anonymous research snapshots only. Not runtime package code.
export const manifest = readFileSync(new URL('../../../../research/tauri-spike/domain-packs/research/manifest.json', import.meta.url), 'utf8')
export const researchDigest = packageDigest(manifest)

export interface ResearchEnvironment {
  os: string
  runtime: string
  runtimeVersion: string
  tools: string[]
}

export interface ResearchPreregistration {
  method: string
  seed: string | null
  tolerance: string
  environment: ResearchEnvironment
}

export interface ResearchObserved {
  method?: string
  seed?: string | null
  tolerance?: string
  environment?: ResearchEnvironment
}

export interface ResearchExcerpt {
  excerptId: string
  locator: string
  digest: string
}

export interface ResearchSource {
  projectId: string
  sourceId: string
  title: string
  sourceDigest: string
  excerpts: ResearchExcerpt[]
}

export interface ResearchCitation {
  citationId: string
  excerptId: string
  locator: string
}

export interface ResearchResultRecord {
  projectId?: string
  resultRef?: string
  artifactId?: string
  revision?: string
  digest?: string
  value?: string
  summary?: string
}

export interface ResearchRequest {
  kind: string
  detail?: string
}

export interface ResearchInput {
  schema: 'aio.p7.research.study.v1'
  projectId: string
  hypothesisId: string
  source: ResearchSource
  citations: ResearchCitation[]
  preregistration: ResearchPreregistration
  observed?: ResearchObserved
  results: {
    baseline?: ResearchResultRecord | null
    rerun?: ResearchResultRecord | null
  }
  requests?: ResearchRequest[]
  options?: {
    modelAvailable?: boolean
  }
}

export interface ResearchLocator {
  citationId: string
  sourceId: string
  excerptId: string
  locator: string
  excerptDigest: string | null
  status: 'verified' | 'mismatch' | 'missing'
}

export interface ResearchFinding {
  code: string
  severity: 'warning' | 'unknown' | 'blocked'
  message: string
  details?: Record<string, unknown>
}

export interface ResearchDeviation {
  metric: 'abs_numeric_deviation'
  baselineValue: string
  rerunValue: string
  absDeviation: string
  tolerance: '0.01'
  withinTolerance: boolean
}

export interface ResearchResult {
  schema: 'aio.p7.research.result.v1'
  package: 'aio/research'
  projectId: string
  resultDigest: string
  hypothesisId: string
  sourceDigest: string
  locator: ResearchLocator[]
  environment: ResearchEnvironment
  method: string
  seed: string | null
  tolerance: string
  resultRefs: {
    baseline: string | null
    rerun: string | null
  }
  deviations: ResearchDeviation[]
  numericConclusion: 'reproduced' | 'not_reproduced' | 'blocked' | 'unknown'
  conclusion: 'reproduced' | 'not_reproduced' | 'blocked' | 'unknown'
  provenanceStatus: 'ok' | 'warning' | 'unknown' | 'blocked'
  warnings: ResearchFinding[]
  unverifiedCatalog: Array<{ item: string; reason: string }>
  explanation: string | null
  onlineVerification: 'not_verified'
  writeBack: 'not_performed'
  evidence: {
    projectId: string
    sourceProjectId: string
    hypothesisId: string
    sourceId: string
    sourceDigest: string
    locator: ResearchLocator[]
    preregistration: ResearchPreregistration
    observed: ResearchObserved | null
    baseline: ResearchResultRecord | null
    rerun: ResearchResultRecord | null
    numericDeviation: ResearchDeviation | null
  }
}

const REQUIRED_TOLERANCE = '0.01'
const HEX64 = /^[0-9a-f]{64}$/i

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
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

export function excerptDigestFor(excerpt: Pick<ResearchExcerpt, 'excerptId' | 'locator'>): string {
  return sha256(canonicalContent({ excerptId: excerpt.excerptId, locator: excerpt.locator }))
}

export function sourceDigestFor(source: ResearchSource): string {
  const content = Object.fromEntries(Object.entries(source).filter(([key]) => key !== 'sourceDigest'))
  return sha256(canonicalContent(content))
}

export function resultDigestFor(record: ResearchResultRecord): string {
  const content = Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'digest'))
  return sha256(canonicalContent(content))
}

export function researchResultDigest(result: Omit<ResearchResult, 'resultDigest'> | ResearchResult): string {
  const content = Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'resultDigest'))
  return sha256(canonicalContent(content))
}

interface FixedDecimal {
  units: bigint
  scale: number
}

function parseFixedDecimal(text: unknown): FixedDecimal | null {
  if (typeof text !== 'string' || !/^[+-]?\d+(?:\.\d+)?$/.test(text)) return null
  const negative = text.startsWith('-')
  const unsigned = text.replace(/^[+-]/, '')
  const [integerPart, fractionalPart = ''] = unsigned.split('.')
  const magnitude = BigInt(integerPart + fractionalPart)
  return {
    units: negative ? -magnitude : magnitude,
    scale: fractionalPart.length,
  }
}

function align(low: FixedDecimal, highScale: number): bigint {
  return low.units * 10n ** BigInt(highScale - low.scale)
}

function formatFixed(units: bigint, scale: number): string {
  const negative = units < 0n
  const absolute = negative ? -units : units
  const divisor = 10n ** BigInt(scale)
  const integerPart = absolute / divisor
  const fractionalPart = (absolute % divisor).toString().padStart(scale, '0')
  const body = scale > 0 ? `${integerPart}.${fractionalPart}` : `${integerPart}`
  return negative ? `-${body}` : body
}

function fixedEqual(left: FixedDecimal, right: FixedDecimal): boolean {
  const scale = Math.max(left.scale, right.scale)
  return align(left, scale) === align(right, scale)
}

function environmentProblems(environment: ResearchEnvironment | undefined): string[] {
  if (!environment || typeof environment !== 'object') return ['environment']
  const missing: string[] = []
  for (const key of ['os', 'runtime', 'runtimeVersion'] as const) {
    if (typeof environment[key] !== 'string' || environment[key].trim().length === 0) {
      missing.push(key)
    }
  }
  if (!Array.isArray(environment.tools) || environment.tools.length === 0 || environment.tools.some((tool) => typeof tool !== 'string' || tool.trim().length === 0)) {
    missing.push('tools')
  }
  return missing
}

function checkResultRecord(label: 'baseline' | 'rerun', record: ResearchResultRecord | null | undefined, findings: ResearchFinding[]): void {
  if (!record || typeof record !== 'object') {
    findings.push({
      code: label === 'rerun' ? 'missing_rerun_result' : 'missing_baseline_result',
      severity: 'blocked',
      message: `${label} 结果缺失，无法核对复现。`,
    })
    return
  }
  const missingOriginal =
    typeof record.artifactId !== 'string' ||
    record.artifactId.trim().length === 0 ||
    typeof record.revision !== 'string' ||
    record.revision.trim().length === 0 ||
    typeof record.digest !== 'string' ||
    !HEX64.test(record.digest)
  if (typeof record.resultRef !== 'string' || record.resultRef.trim().length === 0) {
    findings.push({
      code: 'missing_result_reference',
      severity: 'blocked',
      message: `${label} 结果缺少结果引用，仅摘要不能作为复现结果。`,
      details: { label, summaryOnly: typeof record.summary === 'string' },
    })
  }
  if (missingOriginal) {
    findings.push({
      code: 'missing_original_result',
      severity: 'blocked',
      message: `${label} 结果缺少原件引用（artifactId/revision/digest）或摘要格式无效。`,
      details: {
        label,
        artifactId: record.artifactId ?? null,
        revision: record.revision ?? null,
        digest: record.digest ?? null,
      },
    })
  }
  if (typeof record.digest === 'string' && HEX64.test(record.digest)) {
    const computedDigest = resultDigestFor(record)
    if (computedDigest !== record.digest) {
      findings.push({
        code: 'integrity_mismatch',
        severity: 'blocked',
        message: `${label} 结果摘要 digest 与规范化结果记录重算不一致，拒绝参与复现判定。`,
        details: {
          scope: 'result',
          label,
          resultRef: record.resultRef ?? null,
          declaredDigest: record.digest,
          computedDigest,
        },
      })
    }
  }
  if (parseFixedDecimal(record.value) === null) {
    findings.push({
      code: 'invalid_numeric_result',
      severity: 'blocked',
      message: `${label} 数值结果不是可精确比较的十进制数。`,
      details: { label, value: record.value ?? null },
    })
  }
}

export function evaluateResearch(input: ResearchInput): ResearchResult {
  const pre = input.preregistration
  const observed = input.observed
  const source = input.source
  const findings: ResearchFinding[] = []
  const unverifiedCatalog: Array<{ item: string; reason: string }> = [{ item: 'online_source_verification', reason: 'offline_reference_only_no_network' }]
  const modelAvailable = input.options?.modelAvailable !== false

  if (typeof input.projectId !== 'string' || input.projectId.trim().length === 0) {
    findings.push({
      code: 'missing_project_id',
      severity: 'blocked',
      message: '研究输入缺少项目归属 projectId。',
    })
  }
  if (source) {
    const actualProjectId = source.projectId ?? null
    if (actualProjectId !== input.projectId) {
      findings.push({
        code: 'project_mismatch',
        severity: 'blocked',
        message: '来源记录 projectId 与当前研究输入不一致。',
        details: { scope: 'source', expectedProjectId: input.projectId, actualProjectId },
      })
    }
  }

  if (!source || typeof source.sourceDigest !== 'string' || !HEX64.test(source.sourceDigest)) {
    findings.push({
      code: 'missing_source_digest',
      severity: 'blocked',
      message: '来源摘要缺失或不是有效 SHA-256。',
      details: { sourceId: source?.sourceId ?? null },
    })
  } else {
    const computedSourceDigest = sourceDigestFor(source)
    if (computedSourceDigest !== source.sourceDigest) {
      findings.push({
        code: 'integrity_mismatch',
        severity: 'blocked',
        message: '来源摘要 sourceDigest 与规范化来源内容重算不一致，拒绝使用。',
        details: {
          scope: 'source',
          sourceId: source.sourceId ?? null,
          declaredDigest: source.sourceDigest,
          computedDigest: computedSourceDigest,
        },
      })
    }
  }

  const excerptMap = new Map<string, ResearchExcerpt>()
  const excerptIntegrityFailures = new Set<string>()
  for (const excerpt of source?.excerpts ?? []) {
    excerptMap.set(excerpt.excerptId, excerpt)
    const computedDigest = excerptDigestFor(excerpt)
    const declaredDigest = typeof excerpt.digest === 'string' ? excerpt.digest : null
    if (!declaredDigest || !HEX64.test(declaredDigest) || declaredDigest !== computedDigest) {
      excerptIntegrityFailures.add(excerpt.excerptId)
      findings.push({
        code: 'integrity_mismatch',
        severity: 'blocked',
        message: `来源摘录 ${excerpt.excerptId} 摘要与规范化摘录内容重算不一致或缺失，拒绝使用。`,
        details: {
          scope: 'excerpt',
          excerptId: excerpt.excerptId,
          locator: excerpt.locator,
          declaredDigest,
          computedDigest,
        },
      })
    }
  }
  const locators: ResearchLocator[] = []
  const seenCitations = new Set<string>()
  for (const citation of input.citations ?? []) {
    const excerpt = excerptMap.get(citation.excerptId)
    if (seenCitations.has(citation.citationId)) {
      findings.push({
        code: 'duplicate_citation',
        severity: 'blocked',
        message: `引文标识 ${citation.citationId} 重复。`,
        details: { citationId: citation.citationId },
      })
    }
    seenCitations.add(citation.citationId)
    if (!excerpt) {
      locators.push({
        citationId: citation.citationId,
        sourceId: source?.sourceId ?? '',
        excerptId: citation.excerptId,
        locator: citation.locator,
        excerptDigest: null,
        status: 'missing',
      })
      findings.push({
        code: 'citation_locator_mismatch',
        severity: 'blocked',
        message: `引文 ${citation.citationId} 的摘录 ${citation.excerptId} 不存在。`,
        details: {
          citationId: citation.citationId,
          excerptId: citation.excerptId,
          citedLocator: citation.locator,
          sourceLocator: null,
        },
      })
      continue
    }
    const locatorMatches = citation.locator === excerpt.locator
    const excerptIntact = !excerptIntegrityFailures.has(excerpt.excerptId)
    locators.push({
      citationId: citation.citationId,
      sourceId: source.sourceId,
      excerptId: excerpt.excerptId,
      locator: citation.locator,
      excerptDigest: excerpt.digest ?? null,
      status: locatorMatches && excerptIntact ? 'verified' : 'mismatch',
    })
    const matches = locatorMatches
    if (!matches) {
      findings.push({
        code: 'citation_locator_mismatch',
        severity: 'blocked',
        message: `引文 ${citation.citationId} 定位符 ${citation.locator} 与来源摘录页码 ${excerpt.locator} 不符。`,
        details: {
          citationId: citation.citationId,
          excerptId: citation.excerptId,
          citedLocator: citation.locator,
          sourceLocator: excerpt.locator,
        },
      })
    }
  }
  if (!input.citations || input.citations.length === 0) {
    findings.push({
      code: 'missing_citation',
      severity: 'blocked',
      message: '缺少引文定位符，无法核对来源。',
    })
  }

  if (!pre || typeof pre.method !== 'string' || pre.method.trim().length === 0) {
    findings.push({
      code: 'missing_method',
      severity: 'blocked',
      message: '预登记方法缺失。',
    })
  }
  if (typeof pre?.seed !== 'string' || pre.seed.trim().length === 0) {
    findings.push({
      code: 'missing_seed',
      severity: 'blocked',
      message: '固定随机种子缺失，不得标复现成功。',
    })
  }

  const toleranceFixed = parseFixedDecimal(pre?.tolerance)
  const requiredFixed = parseFixedDecimal(REQUIRED_TOLERANCE)!
  if (!toleranceFixed || !fixedEqual(toleranceFixed, requiredFixed)) {
    findings.push({
      code: 'tolerance_drift',
      severity: 'blocked',
      message: `固定绝对容差必须为 ${REQUIRED_TOLERANCE}，当前为 ${String(pre?.tolerance)}。`,
      details: { frozenTolerance: pre?.tolerance ?? null, required: REQUIRED_TOLERANCE },
    })
  }

  const preEnvironmentMissing = environmentProblems(pre?.environment)
  if (preEnvironmentMissing.length > 0) {
    findings.push({
      code: 'environment_incomplete',
      severity: 'blocked',
      message: '预登记环境不完整，不得标复现成功。',
      details: { scope: 'preregistration', missing: preEnvironmentMissing },
    })
  }

  if (observed && typeof observed === 'object') {
    if (observed.seed !== pre?.seed) {
      findings.push({
        code: 'seed_drift',
        severity: 'blocked',
        message: '观测到的随机种子与预登记种子不一致。',
        details: { frozenSeed: pre?.seed ?? null, observedSeed: observed.seed ?? null },
      })
    }
    if (observed.tolerance !== undefined) {
      const observedTolerance = parseFixedDecimal(observed.tolerance)
      if (!observedTolerance || !toleranceFixed || !fixedEqual(observedTolerance, toleranceFixed)) {
        findings.push({
          code: 'tolerance_drift',
          severity: 'blocked',
          message: '观测到的容差与预登记容差漂移。',
          details: {
            frozenTolerance: pre?.tolerance ?? null,
            observedTolerance: observed.tolerance ?? null,
          },
        })
      }
    }
    if (observed.method !== undefined && observed.method !== pre?.method) {
      findings.push({
        code: 'method_drift',
        severity: 'blocked',
        message: '观测到的方法与预登记方法不一致。',
        details: { frozenMethod: pre?.method ?? null, observedMethod: observed.method ?? null },
      })
    }
    if (observed.environment !== undefined) {
      const observedMissing = environmentProblems(observed.environment)
      if (observedMissing.length > 0) {
        findings.push({
          code: 'environment_incomplete',
          severity: 'blocked',
          message: '观测到的运行环境不完整，不得标复现成功。',
          details: { scope: 'observed', missing: observedMissing },
        })
      }
      if (preEnvironmentMissing.length === 0 && observedMissing.length === 0 && canonicalContent(observed.environment) !== canonicalContent(pre?.environment)) {
        findings.push({
          code: 'environment_drift',
          severity: 'blocked',
          message: '观测到的环境与预登记环境不一致。',
          details: {
            frozenEnvironment: pre?.environment ?? null,
            observedEnvironment: observed.environment,
          },
        })
      }
    }
  }

  if (input.requests && input.requests.length > 0) {
    findings.push({
      code: 'forbidden_action_request',
      severity: 'blocked',
      message: '检测到自动检索、投稿、实验执行或仪器控制请求，直接拒绝。',
      details: { requestedKinds: input.requests.map((request) => request.kind) },
    })
  }

  const baseline = input.results?.baseline ?? null
  const rerun = input.results?.rerun ?? null
  for (const [label, record] of [
    ['baseline', baseline],
    ['rerun', rerun],
  ] as const) {
    if (!record) continue
    const actualProjectId = record.projectId ?? null
    if (actualProjectId !== input.projectId) {
      findings.push({
        code: 'project_mismatch',
        severity: 'blocked',
        message: `${label} 结果记录的 projectId 与当前研究输入不一致。`,
        details: { scope: label, expectedProjectId: input.projectId, actualProjectId },
      })
    }
  }
  checkResultRecord('baseline', baseline, findings)
  checkResultRecord('rerun', rerun, findings)

  const baselineValue = parseFixedDecimal(baseline?.value)
  const rerunValue = parseFixedDecimal(rerun?.value)
  let deviation: ResearchDeviation | null = null
  if (baselineValue && rerunValue) {
    const scale = Math.max(baselineValue.scale, rerunValue.scale, 2)
    const diff = align(baselineValue, scale) - align(rerunValue, scale)
    const absolute = diff < 0n ? -diff : diff
    const toleranceUnits = 10n ** BigInt(scale - 2)
    deviation = {
      metric: 'abs_numeric_deviation',
      baselineValue: baseline!.value!,
      rerunValue: rerun!.value!,
      absDeviation: formatFixed(absolute, scale),
      tolerance: REQUIRED_TOLERANCE,
      withinTolerance: absolute <= toleranceUnits,
    }
  }

  if (!modelAvailable) {
    findings.push({
      code: 'model_unavailable',
      severity: 'unknown',
      message: '模型不可用，不生成解释，保留已有证据与未验证目录。',
    })
    unverifiedCatalog.push({ item: 'explanation', reason: 'model_unavailable' })
  }
  findings.push({
    code: 'online_not_verified',
    severity: 'warning',
    message: '离线参考逻辑不联网，来源与引文未在线核验。',
    details: { onlineVerification: 'not_verified' },
  })
  for (const finding of findings) {
    if (finding.severity === 'blocked' || finding.severity === 'unknown') {
      if (finding.code !== 'model_unavailable') {
        unverifiedCatalog.push({ item: finding.code, reason: finding.message })
      }
    }
  }

  const blocked = findings.some((finding) => finding.severity === 'blocked')
  const numericConclusion: ResearchResult['numericConclusion'] = blocked ? 'blocked' : deviation === null ? 'blocked' : deviation.withinTolerance ? 'reproduced' : 'not_reproduced'
  const conclusion: ResearchResult['conclusion'] = blocked ? 'blocked' : !modelAvailable ? 'unknown' : numericConclusion

  let explanation: string | null = null
  if (modelAvailable) {
    if (conclusion === 'reproduced') {
      explanation = `在固定种子、预登记环境和绝对容差 ${REQUIRED_TOLERANCE} 内数值偏差 ${deviation?.absDeviation ?? ''} 达界；仅为离线合成快照核对，未在线核验，不代表真实实验成功。`
    } else if (conclusion === 'not_reproduced') {
      explanation = `数值偏差 ${deviation?.absDeviation ?? ''} 超过固定绝对容差 ${REQUIRED_TOLERANCE}，不通过。`
    } else {
      explanation = '当前证据不足以判定复现成功，详见阻断警告与未验证目录。'
    }
  }

  const resultRefs = {
    baseline: baseline?.resultRef ?? null,
    rerun: rerun?.resultRef ?? null,
  }
  const evidence = {
    projectId: input.projectId,
    sourceProjectId: source?.projectId ?? '',
    hypothesisId: input.hypothesisId,
    sourceId: source?.sourceId ?? '',
    sourceDigest: source?.sourceDigest ?? '',
    locator: structuredClone(locators),
    preregistration: structuredClone(pre),
    observed: observed ? structuredClone(observed) : null,
    baseline: baseline ? structuredClone(baseline) : null,
    rerun: rerun ? structuredClone(rerun) : null,
    numericDeviation: deviation ? structuredClone(deviation) : null,
  }
  const provenanceStatus: ResearchResult['provenanceStatus'] = blocked ? 'blocked' : !modelAvailable ? 'unknown' : findings.length > 0 ? 'warning' : 'ok'

  const result: Omit<ResearchResult, 'resultDigest'> = {
    schema: 'aio.p7.research.result.v1',
    package: 'aio/research',
    projectId: input.projectId,
    hypothesisId: input.hypothesisId,
    sourceDigest: source?.sourceDigest ?? '',
    locator: locators,
    environment: structuredClone(pre?.environment),
    method: pre?.method ?? '',
    seed: pre?.seed ?? null,
    tolerance: pre?.tolerance ?? '',
    resultRefs,
    deviations: deviation ? [deviation] : [],
    numericConclusion,
    conclusion,
    provenanceStatus,
    warnings: findings,
    unverifiedCatalog,
    explanation,
    onlineVerification: 'not_verified',
    writeBack: 'not_performed',
    evidence,
  }
  return { ...result, resultDigest: researchResultDigest(result) }
}

export type ResearchStore = Pick<ReturnType<typeof openPackages>, 'project'>

export function createResearchPilot(store: ResearchStore) {
  function gate(project: string) {
    const binding = store.project(project).packages.find((item) => {
      if (item.digest !== researchDigest) return false
      const { manifest: parsed } = item
      return (
        parsed.publisher === 'aio' &&
        parsed.id === 'research' &&
        parsed.version === '1.0.0' &&
        parsed.hostApi === 1 &&
        parsed.contributions.some((part) => part.id === 'reproduce' && part.kind === 'skill') &&
        parsed.contributions.some((part) => part.id === 'inspect' && part.kind === 'command') &&
        parsed.contributions.some((part) => part.id === 'provenance' && part.kind === 'panel')
      )
    })
    if (!binding) throw Error('Research package is not bound to project')
  }

  function assertStudyOwner(project: string, input: ResearchInput) {
    if (input.projectId !== project) throw Error('Research study belongs to another project')
    if (input.source) {
      if (input.source.projectId !== project) throw Error('Research source record belongs to another project')
    }
    const baseline = input.results?.baseline
    if (baseline) {
      if (baseline.projectId !== project) throw Error('Research baseline result belongs to another project')
    }
    const rerun = input.results?.rerun
    if (rerun) {
      if (rerun.projectId !== project) throw Error('Research rerun result belongs to another project')
    }
  }

  function assertResultIntegrity(project: string, result: ResearchResult) {
    if (result.projectId !== project) throw Error('Research result belongs to another project')
    const evidence = result.evidence
    if (!evidence) throw Error('Research result evidence missing')
    if (evidence.projectId !== project) throw Error('Research evidence belongs to another project')
    if (evidence.sourceProjectId !== project) throw Error('Research source record belongs to another project')
    const baseline = evidence.baseline
    if (baseline) {
      if (baseline.projectId !== project) throw Error('Research baseline result belongs to another project')
    }
    const rerun = evidence.rerun
    if (rerun) {
      if (rerun.projectId !== project) throw Error('Research rerun result belongs to another project')
    }
    const declaredDigest = typeof result.resultDigest === 'string' ? result.resultDigest : null
    const computedDigest = researchResultDigest(result)
    if (!declaredDigest || !HEX64.test(declaredDigest) || declaredDigest !== computedDigest) {
      throw Error('Research result integrity mismatch')
    }
  }

  function reproduce(project: string, input: ResearchInput): ResearchResult {
    gate(project)
    assertStudyOwner(project, input)
    return evaluateResearch(input)
  }

  function inspect(project: string, result: ResearchResult): ResearchResult {
    gate(project)
    assertResultIntegrity(project, result)
    return structuredClone(result)
  }

  function provenance(project: string, result: ResearchResult) {
    gate(project)
    assertResultIntegrity(project, result)
    return {
      schema: 'aio.p7.research.provenance.v1' as const,
      projectId: result.projectId,
      resultDigest: result.resultDigest,
      hypothesisId: result.hypothesisId,
      sourceDigest: result.sourceDigest,
      locator: structuredClone(result.locator),
      environment: structuredClone(result.environment),
      method: result.method,
      seed: result.seed,
      tolerance: result.tolerance,
      resultRefs: { ...result.resultRefs },
      deviations: structuredClone(result.deviations),
      conclusion: result.conclusion,
      numericConclusion: result.numericConclusion,
      provenanceStatus: result.provenanceStatus,
      warnings: structuredClone(result.warnings),
      unverifiedCatalog: structuredClone(result.unverifiedCatalog),
      explanation: result.explanation,
      onlineVerification: result.onlineVerification,
      writeBack: result.writeBack,
    }
  }

  function exportResult(project: string, result: ResearchResult) {
    gate(project)
    assertResultIntegrity(project, result)
    const content = JSON.stringify(result)
    return {
      format: 'json' as const,
      mediaType: 'application/json' as const,
      content,
      digest: sha256(content),
      writeBack: 'not_performed' as const,
    }
  }

  return {
    digest: researchDigest,
    manifest,
    reproduce,
    inspect,
    provenance,
    exportResult,
  }
}
