import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { openPackages } from '../../../../research/tauri-spike/platform/plugins/packages'
import { packageDigest } from '../../../../research/tauri-spike/platform/plugins/packages'

// Offline reference logic for synthetic fixtures only. This is not runtime package code.
export const manifest = readFileSync(new URL('../../../../research/tauri-spike/domain-packs/engineering-quality/manifest.json', import.meta.url), 'utf8')
export const engineeringQualityDigest = packageDigest(manifest)

export interface Requirement {
  id: string
  revision: string
  title: string
  digest: string
}

export interface WorkProduct {
  id: string
  kind: 'design' | 'code' | 'test'
  revision: string
  digest: string
  requirementIds?: string[]
}

export interface TestCase {
  id: string
  workProductId: string
  requirementId: string
  origin: 'authored' | 'generated'
  status: 'passed' | 'failed' | 'not_run'
}

export interface Relation {
  from: string
  relation: 'satisfies' | 'verifiedBy' | 'derivesFrom' | 'supersedes'
  to: string
}

export interface SnapshotBaseline {
  id: string
  parentId: string
  revision: string
  frozenAt: string
  workProductDigests: Record<string, string>
}

export interface EngineeringQualitySnapshot {
  schema: 'aio.p7.engineering-quality.snapshot.v1'
  snapshotId: string
  author: string
  baseline: SnapshotBaseline
  requirements: Requirement[]
  workProducts: WorkProduct[]
  testCases: TestCase[]
  relations: Relation[]
  codeCoverage?: {
    status: 'measured' | 'missing'
    lineCoverage?: number | null
    measuredAt?: string
  }
}

export interface SignoffRecord {
  signoffId: string
  scope: string
  baselineId: string
  baselineDigest: string
  workProductDigests: Record<string, string>
  signer: string
  signerAttestationDigest: string
  author: string
  issuedAt: string
  expiresAt: string
  statement: string
  evidenceDigest: string
}

export interface Assessment {
  schema: 'aio.p7.engineering-quality.assessment.v1'
  now: string
  modelAvailable?: boolean
  evaluator?: {
    id: string
    role: string
    independent: boolean
    attestationDigest: string
    expiresAt?: string
  }
  signoffs: SignoffRecord[]
}

export interface EngineeringQualityInput {
  snapshot: EngineeringQualitySnapshot
  assessment: Assessment
}

export type RequirementCoverageStatus = 'covered' | 'uncovered' | 'unknown'
export type SignoffApplicabilityStatus =
  | 'current_valid'
  | 'invalidated_work_product_digest'
  | 'invalidated_baseline_digest'
  | 'rejected_expired'
  | 'rejected_self_sign'
  | 'rejected_forged_signer'
  | 'unknown'

export interface Gap {
  code: 'missing_satisfies' | 'missing_verified_by' | 'missing_test_original' | 'generated_only_tests' | 'no_authored_test_case' | 'baseline_mismatch' | 'missing_independent_evaluator'
  requirementId?: string
  workProductId?: string
  severity: 'gap' | 'unknown' | 'blocked'
  message: string
}

export interface BrokenLink {
  requirementId: string
  relation: 'satisfies' | 'verifiedBy'
  from: string | null
  to: string | null
  reason: 'missing_satisfies' | 'missing_verified_by'
}

export interface ImpactedItem {
  requirementId: string
  requirementStatus: RequirementCoverageStatus
  workProductIds: string[]
  affectedRelations: Relation[]
  impactScope: string
}

export interface RequirementCoverage {
  requirementId: string
  status: RequirementCoverageStatus
  testWorkProductIds: string[]
  authoredCaseIds: string[]
  generatedCaseIds: string[]
  reasons: string[]
}

export interface TestEvidence {
  authoredCount: number
  generatedCount: number
  actualPassedCount: number
  authoredPassedCount: number
  authoredFailedCount: number
  authoredNotRunCount: number
  generatedPassedCount: number
  generatedNotRunCount: number
  generatedFailedCount: number
}

export interface SignoffApplicability {
  signoffId: string
  status: SignoffApplicabilityStatus
  reasons: string[]
}

export interface EngineeringQualityResult {
  schema: 'aio.p7.engineering-quality.result.v1'
  package: 'aio/engineering-quality'
  baselineDigest: string
  workProductIds: string[]
  workProducts: Array<{ id: string; kind: string; revision: string; digest: string }>
  relationEdges: Relation[]
  gaps: Gap[]
  brokenLinks: BrokenLink[]
  impactedItems: ImpactedItem[]
  recommendations: string[]
  requirementCoverage: {
    status: 'complete' | 'unknown' | 'blocked'
    requirements: RequirementCoverage[]
    uncoveredRequirementIds: string[]
  }
  codeCoverage: {
    status: 'measured' | 'missing'
    lineCoverage: number | null
    separateFromRequirementCoverage: true
  }
  testEvidence: TestEvidence
  matrixStatus: 'complete' | 'unknown' | 'blocked'
  signoffApplicability: SignoffApplicability[]
  historicalSignoffs: Array<SignoffRecord & { applicability: SignoffApplicabilityStatus }>
  disclaimer: 'gap_review_only_not_certification_or_release'
}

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

export function currentWorkProductDigests(snapshot: EngineeringQualitySnapshot): Record<string, string> {
  const result: Record<string, string> = {}
  for (const product of [...snapshot.workProducts].sort((a, b) => a.id.localeCompare(b.id, 'en'))) {
    result[product.id] = product.digest
  }
  return result
}

function sameDigestMap(left: Record<string, string>, right: Record<string, string>): boolean {
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key])
}

export function baselineDigest(snapshot: EngineeringQualitySnapshot): string {
  return sha256(
    canonicalContent({
      baseline: {
        id: snapshot.baseline.id,
        parentId: snapshot.baseline.parentId,
        revision: snapshot.baseline.revision,
        frozenAt: snapshot.baseline.frozenAt,
      },
      requirementDigests: [...snapshot.requirements].sort((a, b) => a.id.localeCompare(b.id, 'en')).map((item) => ({ id: item.id, revision: item.revision, digest: item.digest })),
      workProductDigests: currentWorkProductDigests(snapshot),
      relations: [...snapshot.relations].map((item) => `${item.from}|${item.relation}|${item.to}`).sort(),
    }),
  )
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function validEvaluator(assessment: Assessment): boolean {
  const evaluator = assessment.evaluator
  if (!evaluator) return false
  if (!evaluator.id || evaluator.role !== 'independent-evaluator' || evaluator.independent !== true) return false
  if (!evaluator.attestationDigest) return false
  if (evaluator.expiresAt !== undefined) {
    if (!validTimestamp(evaluator.expiresAt) || Date.parse(evaluator.expiresAt) <= Date.parse(assessment.now)) return false
  }
  return true
}

function evaluateSignoff(
  signoff: SignoffRecord,
  snapshot: EngineeringQualitySnapshot,
  assessment: Assessment,
  currentBaselineDigest: string,
  currentProducts: Record<string, string>,
  hasValidEvaluator: boolean,
): SignoffApplicability {
  if (!hasValidEvaluator) {
    return { signoffId: signoff.signoffId, status: 'unknown', reasons: ['missing_independent_evaluator'] }
  }
  if (!validTimestamp(signoff.expiresAt) || Date.parse(signoff.expiresAt) <= Date.parse(assessment.now)) {
    return { signoffId: signoff.signoffId, status: 'rejected_expired', reasons: ['expired_signoff'] }
  }
  if (signoff.signer === signoff.author || signoff.signer === snapshot.author) {
    return { signoffId: signoff.signoffId, status: 'rejected_self_sign', reasons: ['author_cannot_sign'] }
  }
  if (signoff.signer !== assessment.evaluator?.id || signoff.signerAttestationDigest !== assessment.evaluator?.attestationDigest) {
    return { signoffId: signoff.signoffId, status: 'rejected_forged_signer', reasons: ['signer_not_matched'] }
  }
  if (!sameDigestMap(signoff.workProductDigests, currentProducts)) {
    return {
      signoffId: signoff.signoffId,
      status: 'invalidated_work_product_digest',
      reasons: ['work_product_digest_changed'],
    }
  }
  if (signoff.baselineId !== snapshot.baseline.id || signoff.baselineDigest !== currentBaselineDigest) {
    return {
      signoffId: signoff.signoffId,
      status: 'invalidated_baseline_digest',
      reasons: ['baseline_changed'],
    }
  }
  return { signoffId: signoff.signoffId, status: 'current_valid', reasons: [] }
}

/**
 * Offline reference gap review. Returns evidence and suggestions only; never
 * certifies, approves, releases, mutates host rules or emits executable commands.
 * Project-bound callers must use createEngineeringQualityPilot().
 */
export function evaluateEngineeringQuality(input: EngineeringQualityInput): EngineeringQualityResult {
  const { snapshot, assessment } = input
  const currentBaselineDigest = baselineDigest(snapshot)
  const currentProducts = currentWorkProductDigests(snapshot)
  const workProducts = snapshot.workProducts.map((item) => ({
    id: item.id,
    kind: item.kind,
    revision: item.revision,
    digest: item.digest,
  }))
  const workProductsById = new Map(snapshot.workProducts.map((item) => [item.id, item]))
  const testProductsById = new Map(snapshot.workProducts.filter((item) => item.kind === 'test' && typeof item.digest === 'string' && item.digest.length > 0).map((item) => [item.id, item]))
  const gaps: Gap[] = []
  const brokenLinks: BrokenLink[] = []
  const relationEdges: Relation[] = snapshot.relations.map((item) => ({
    from: item.from,
    relation: item.relation,
    to: item.to,
  }))

  const baselineConsistent = sameDigestMap(snapshot.baseline.workProductDigests, currentProducts)
  if (!baselineConsistent) {
    gaps.push({
      code: 'baseline_mismatch',
      severity: 'blocked',
      message: '基线摘要与当前工作产品不一致，保持阻断。',
    })
  }

  const hasValidEvaluator = validEvaluator(assessment)
  if (!hasValidEvaluator) {
    gaps.push({
      code: 'missing_independent_evaluator',
      severity: 'blocked',
      message: '缺少有效独立评估员，保持未知或阻断，不得自签或放行。',
    })
  }

  const requirementCoverage: RequirementCoverage[] = []
  const impactedItems: ImpactedItem[] = []

  for (const requirement of snapshot.requirements) {
    const satisfyRelations = relationEdges.filter((edge) => {
      if (edge.relation !== 'satisfies' || edge.to !== requirement.id) return false
      const source = workProductsById.get(edge.from)
      return source?.kind === 'design' || source?.kind === 'code'
    })
    const satisfyingIds = [...new Set(satisfyRelations.map((edge) => edge.from))]
    const verifyRelations = relationEdges.filter((edge) => {
      if (edge.relation !== 'verifiedBy') return false
      return edge.from === requirement.id || satisfyingIds.includes(edge.from)
    })
    const testIds = [...new Set(verifyRelations.map((edge) => edge.to))]

    const reasons: string[] = []
    const authoredCaseIds: string[] = []
    const generatedCaseIds: string[] = []
    const validTestIds: string[] = []
    let missingOriginal = false

    if (satisfyingIds.length === 0) {
      reasons.push('missing_satisfies')
      gaps.push({
        code: 'missing_satisfies',
        requirementId: requirement.id,
        severity: 'unknown',
        message: `需求 ${requirement.id} 缺少 satisfies 关系。`,
      })
      brokenLinks.push({
        requirementId: requirement.id,
        relation: 'satisfies',
        from: null,
        to: requirement.id,
        reason: 'missing_satisfies',
      })
    } else if (testIds.length === 0) {
      reasons.push('missing_verified_by')
      gaps.push({
        code: 'missing_verified_by',
        requirementId: requirement.id,
        workProductId: satisfyingIds[0],
        severity: 'unknown',
        message: `需求 ${requirement.id} 缺少 verifiedBy 关系，无法判定测试覆盖。`,
      })
      brokenLinks.push({
        requirementId: requirement.id,
        relation: 'verifiedBy',
        from: requirement.id,
        to: null,
        reason: 'missing_verified_by',
      })
    }

    for (const testId of testIds) {
      if (!testProductsById.has(testId)) {
        missingOriginal = true
        reasons.push('missing_test_original')
        gaps.push({
          code: 'missing_test_original',
          requirementId: requirement.id,
          workProductId: testId,
          severity: 'unknown',
          message: `需求 ${requirement.id} 缺少测试原件 ${testId}，不得计为覆盖或通过。`,
        })
        continue
      }
      validTestIds.push(testId)
      for (const testCase of snapshot.testCases) {
        if (testCase.workProductId !== testId || testCase.requirementId !== requirement.id) continue
        if (testCase.origin === 'authored') authoredCaseIds.push(testCase.id)
        if (testCase.origin === 'generated') generatedCaseIds.push(testCase.id)
      }
    }

    let status: RequirementCoverageStatus
    if (satisfyingIds.length === 0) {
      status = 'unknown'
    } else if (testIds.length === 0) {
      status = 'unknown'
    } else if (missingOriginal && authoredCaseIds.length === 0) {
      status = 'unknown'
    } else if (authoredCaseIds.length > 0) {
      status = 'covered'
    } else {
      status = 'uncovered'
      if (generatedCaseIds.length > 0) {
        reasons.push('generated_only_tests')
        gaps.push({
          code: 'generated_only_tests',
          requirementId: requirement.id,
          severity: 'unknown',
          message: `需求 ${requirement.id} 仅有生成用例，不得算覆盖或实际通过。`,
        })
      } else {
        reasons.push('no_authored_test_case')
        gaps.push({
          code: 'no_authored_test_case',
          requirementId: requirement.id,
          severity: 'unknown',
          message: `需求 ${requirement.id} 缺少原始测试用例证据。`,
        })
      }
    }

    const coverage: RequirementCoverage = {
      requirementId: requirement.id,
      status,
      testWorkProductIds: [...new Set(validTestIds)],
      authoredCaseIds: [...new Set(authoredCaseIds)],
      generatedCaseIds: [...new Set(generatedCaseIds)],
      reasons: [...new Set(reasons)],
    }
    requirementCoverage.push(coverage)

    if (status !== 'covered') {
      impactedItems.push({
        requirementId: requirement.id,
        requirementStatus: status,
        workProductIds: [...new Set([...satisfyingIds, ...testIds])],
        affectedRelations: [...satisfyRelations, ...verifyRelations],
        impactScope: status === 'unknown' ? 'traceability_or_evidence_unknown' : 'requirement_coverage_gap',
      })
    }
  }

  const validTestIdsAll = new Set(testProductsById.keys())
  const validTestCases = snapshot.testCases.filter((item) => validTestIdsAll.has(item.workProductId))
  const authored = validTestCases.filter((item) => item.origin === 'authored')
  const generated = validTestCases.filter((item) => item.origin === 'generated')
  const testEvidence: TestEvidence = {
    authoredCount: authored.length,
    generatedCount: generated.length,
    actualPassedCount: authored.filter((item) => item.status === 'passed').length,
    authoredPassedCount: authored.filter((item) => item.status === 'passed').length,
    authoredFailedCount: authored.filter((item) => item.status === 'failed').length,
    authoredNotRunCount: authored.filter((item) => item.status === 'not_run').length,
    generatedPassedCount: generated.filter((item) => item.status === 'passed').length,
    generatedNotRunCount: generated.filter((item) => item.status === 'not_run').length,
    generatedFailedCount: generated.filter((item) => item.status === 'failed').length,
  }

  const coverageMeasured =
    snapshot.codeCoverage?.status === 'measured' &&
    typeof snapshot.codeCoverage.lineCoverage === 'number' &&
    Number.isFinite(snapshot.codeCoverage.lineCoverage) &&
    snapshot.codeCoverage.lineCoverage >= 0 &&
    snapshot.codeCoverage.lineCoverage <= 1
  const codeCoverage = {
    status: coverageMeasured ? ('measured' as const) : ('missing' as const),
    lineCoverage: coverageMeasured ? (snapshot.codeCoverage?.lineCoverage as number) : null,
    separateFromRequirementCoverage: true as const,
  }

  const signoffApplicability = assessment.signoffs.map((signoff) => evaluateSignoff(signoff, snapshot, assessment, currentBaselineDigest, currentProducts, hasValidEvaluator))
  const historicalSignoffs = assessment.signoffs.map((signoff, index) => ({
    ...structuredClone(signoff),
    applicability: signoffApplicability[index].status,
  }))

  const recommendations: string[] = []
  const gapCodes = new Set(gaps.map((gap) => gap.code))
  if (gapCodes.has('missing_satisfies') || gapCodes.has('missing_verified_by')) {
    recommendations.push('人工复核缺失的 satisfies/verifiedBy 关系边，保持未知，不得推断已覆盖。')
  }
  if (gapCodes.has('missing_test_original')) {
    recommendations.push('缺少测试原件时保持未知，不得以关系记录或生成用例替代覆盖与通过证据。')
  }
  if (gapCodes.has('generated_only_tests') || gapCodes.has('no_authored_test_case')) {
    recommendations.push('将生成用例与实际执行通过分开列示，补充原始测试证据后再人工复核。')
  }
  if (gapCodes.has('baseline_mismatch')) {
    recommendations.push('基线摘要与工作产品不一致，重新冻结基线并复核受影响项。')
  }
  if (gapCodes.has('missing_independent_evaluator')) {
    recommendations.push('补充有效独立评估员，保持阻断，不得自签或放行。')
  }
  if (
    signoffApplicability.some((item) => ['invalidated_work_product_digest', 'invalidated_baseline_digest', 'rejected_expired', 'rejected_self_sign', 'rejected_forged_signer'].includes(item.status))
  ) {
    recommendations.push('当前签核不适用于当前基线，保留历史证据并由独立评估员重新复核。')
  }
  if (recommendations.length === 0) {
    recommendations.push('人工复核关系与证据摘要后记录差距结论；本包不生成正式认证或放行。')
  }

  const blocked = gaps.some((gap) => gap.severity === 'blocked') || !hasValidEvaluator || !baselineConsistent
  const matrixStatus: 'complete' | 'unknown' | 'blocked' = blocked ? 'blocked' : gaps.length > 0 ? 'unknown' : 'complete'

  return {
    schema: 'aio.p7.engineering-quality.result.v1',
    package: 'aio/engineering-quality',
    baselineDigest: currentBaselineDigest,
    workProductIds: workProducts.map((item) => item.id),
    workProducts,
    relationEdges,
    gaps,
    brokenLinks,
    impactedItems,
    recommendations,
    requirementCoverage: {
      status: matrixStatus,
      requirements: requirementCoverage,
      uncoveredRequirementIds: requirementCoverage.filter((item) => item.status !== 'covered').map((item) => item.requirementId),
    },
    codeCoverage,
    testEvidence,
    matrixStatus,
    signoffApplicability,
    historicalSignoffs,
    disclaimer: 'gap_review_only_not_certification_or_release',
  }
}

export type EngineeringQualityStore = Pick<ReturnType<typeof openPackages>, 'project'>

export function createEngineeringQualityPilot(store: EngineeringQualityStore) {
  function gate(project: string) {
    const binding = store.project(project).packages.find((item) => {
      if (item.digest !== engineeringQualityDigest) return false
      const { manifest: parsed } = item
      return (
        parsed.publisher === 'aio' &&
        parsed.id === 'engineering-quality' &&
        parsed.version === '1.0.0' &&
        parsed.hostApi === 1 &&
        parsed.contributions.some((part) => part.id === 'traceability' && part.kind === 'skill') &&
        parsed.contributions.some((part) => part.id === 'inspect' && part.kind === 'command') &&
        parsed.contributions.some((part) => part.id === 'gap-matrix' && part.kind === 'panel')
      )
    })
    if (!binding) throw Error('Engineering quality package is not bound to project')
  }

  function traceability(project: string, input: EngineeringQualityInput): EngineeringQualityResult {
    gate(project)
    return evaluateEngineeringQuality(input)
  }

  function inspect(project: string, result: EngineeringQualityResult): EngineeringQualityResult {
    gate(project)
    return structuredClone(result)
  }

  function gapMatrix(project: string, result: EngineeringQualityResult) {
    gate(project)
    return {
      schema: 'aio.p7.engineering-quality.gap-matrix.v1' as const,
      baselineDigest: result.baselineDigest,
      matrixStatus: result.matrixStatus,
      workProductIds: [...result.workProductIds],
      relationEdges: structuredClone(result.relationEdges),
      gaps: structuredClone(result.gaps),
      brokenLinks: structuredClone(result.brokenLinks),
      impactedItems: structuredClone(result.impactedItems),
      recommendations: [...result.recommendations],
      requirementCoverage: structuredClone(result.requirementCoverage),
      codeCoverage: structuredClone(result.codeCoverage),
      testEvidence: structuredClone(result.testEvidence),
      signoffApplicability: structuredClone(result.signoffApplicability),
      disclaimer: result.disclaimer,
    }
  }

  return {
    digest: engineeringQualityDigest,
    manifest,
    traceability,
    inspect,
    gapMatrix,
  }
}
