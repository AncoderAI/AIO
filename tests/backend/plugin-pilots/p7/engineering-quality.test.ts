import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { parsePackage } from '../../../../research/tauri-spike/contracts/plugins/packages'
import { openPackages, packageDigest } from '../../../../research/tauri-spike/platform/plugins/packages'
import {
  type Assessment,
  baselineDigest,
  createEngineeringQualityPilot,
  type EngineeringQualityInput,
  type EngineeringQualityResult,
  type EngineeringQualitySnapshot,
  engineeringQualityDigest,
  evaluateEngineeringQuality,
  manifest,
} from './engineering-quality'

const OLD_DESIGN_DIGEST = '9438056609673dd378adcd70c43781ca633e520594baddb2efad409f19f3549c'

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/engineering-quality/${name}`, import.meta.url), 'utf8')) as T
}

const snapshot = fixture<EngineeringQualitySnapshot>('snapshot.json')
const assessment = fixture<Assessment>('assessment.json')

function makeInput(): EngineeringQualityInput {
  return {
    snapshot: structuredClone(snapshot),
    assessment: structuredClone(assessment),
  }
}

function requirement(result: EngineeringQualityResult, id: string) {
  return result.requirementCoverage.requirements.find((item) => item.requirementId === id)!
}

function withTempDatabase(run: (path: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'aio-eq-p7-'))
  try {
    run(join(directory, 'packages.sqlite3'))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

it('parses the strict manifest and keeps contributions manual/inert with empty permissions', () => {
  const parsed = parsePackage(manifest)
  expect(parsed.publisher).toBe('aio')
  expect(parsed.id).toBe('engineering-quality')
  expect(parsed.version).toBe('1.0.0')
  expect(parsed.hostApi).toBe(1)
  expect(parsed.contributions.map((item) => [item.id, item.kind])).toEqual([
    ['traceability', 'skill'],
    ['inspect', 'command'],
    ['gap-matrix', 'panel'],
  ])
  for (const contribution of parsed.contributions) {
    expect(contribution.activation).toBe('manual')
    expect(contribution.permissions).toEqual([])
    expect(contribution.provides).toEqual([])
    expect(contribution.requires).toEqual([])
    expect(contribution.optional).toEqual([])
    expect(contribution.entry.trim().length).toBeGreaterThan(0)
  }
  expect(engineeringQualityDigest).toBe(packageDigest(manifest))
  expect(engineeringQualityDigest).toMatch(/^[0-9a-f]{64}$/)
})

it('produces a read-only traceability matrix with gaps, impact, coverage separation and historical signoff evidence', () => {
  const input = makeInput()
  const expectedBaseline = baselineDigest(input.snapshot)
  expect(expectedBaseline).toMatch(/^[0-9a-f]{64}$/)

  const result = evaluateEngineeringQuality(input)
  expect(result.schema).toBe('aio.p7.engineering-quality.result.v1')
  expect(result.package).toBe('aio/engineering-quality')
  expect(result.baselineDigest).toBe(expectedBaseline)
  expect(result.workProductIds).toEqual(['DES-001', 'TST-001'])
  expect(result.relationEdges).toEqual(input.snapshot.relations)
  expect(result.gaps).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'missing_verified_by', requirementId: 'REQ-002' })]))
  expect(result.brokenLinks).toContainEqual({
    requirementId: 'REQ-002',
    relation: 'verifiedBy',
    from: 'REQ-002',
    to: null,
    reason: 'missing_verified_by',
  })
  expect(result.impactedItems).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        requirementId: 'REQ-002',
        requirementStatus: 'unknown',
        workProductIds: expect.arrayContaining(['DES-001']),
      }),
    ]),
  )
  expect(result.recommendations.length).toBeGreaterThan(0)
  expect(result.recommendations.every((item) => typeof item === 'string')).toBe(true)

  expect(requirement(result, 'REQ-001')).toMatchObject({
    status: 'covered',
    testWorkProductIds: ['TST-001'],
    authoredCaseIds: ['TC-AUTH-001'],
    generatedCaseIds: ['TC-GEN-001'],
  })
  expect(requirement(result, 'REQ-002').status).not.toBe('covered')
  expect(result.requirementCoverage.uncoveredRequirementIds).toContain('REQ-002')
  expect(result.codeCoverage).toEqual({
    status: 'measured',
    lineCoverage: 0.72,
    separateFromRequirementCoverage: true,
  })
  expect(result.testEvidence).toMatchObject({
    authoredCount: 1,
    generatedCount: 1,
    actualPassedCount: 1,
    generatedPassedCount: 0,
  })
  expect(result.matrixStatus).toBe('unknown')

  expect(result.signoffApplicability).toHaveLength(1)
  expect(result.signoffApplicability[0]).toEqual({
    signoffId: 'eq-signoff-old-1',
    status: 'invalidated_baseline_digest',
    reasons: ['baseline_changed'],
  })
  expect(result.historicalSignoffs[0]).toMatchObject({
    signoffId: 'eq-signoff-old-1',
    signer: 'synthetic-evaluator-1',
    statement: 'Synthetic historical review signoff for baseline eq-baseline-1.',
    baselineId: 'eq-baseline-1',
    applicability: 'invalidated_baseline_digest',
  })
  expect(result.disclaimer).toBe('gap_review_only_not_certification_or_release')
  for (const forbidden of ['certification', 'certified', 'approved', 'released', 'releaseAllowed', 'command', 'commands', 'operations', 'writes']) {
    expect(result).not.toHaveProperty(forbidden)
  }
})

it('distinguishes generated test cases from actual authored passes and never counts generated as passed', () => {
  const input = makeInput()
  input.snapshot.testCases = input.snapshot.testCases.map((item) => ({
    ...item,
    origin: 'generated',
    status: 'passed',
  }))
  const result = evaluateEngineeringQuality(input)
  expect(result.testEvidence.authoredCount).toBe(0)
  expect(result.testEvidence.generatedCount).toBe(2)
  expect(result.testEvidence.generatedPassedCount).toBe(2)
  expect(result.testEvidence.actualPassedCount).toBe(0)
  expect(requirement(result, 'REQ-001').status).toBe('uncovered')
  expect(requirement(result, 'REQ-001').reasons).toContain('generated_only_tests')
  expect(result.gaps).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'generated_only_tests', requirementId: 'REQ-001' })]))
})

it('keeps requirement coverage separate from code coverage and does not infer coverage from a high line percentage', () => {
  const input = makeInput()
  input.snapshot.codeCoverage = { status: 'measured', lineCoverage: 0.99, measuredAt: '2026-01-31T00:00:00.000Z' }
  const measured = evaluateEngineeringQuality(input)
  expect(measured.codeCoverage).toMatchObject({ status: 'measured', lineCoverage: 0.99 })
  expect(requirement(measured, 'REQ-002').status).not.toBe('covered')

  input.snapshot.codeCoverage = { status: 'missing' }
  const missing = evaluateEngineeringQuality(input)
  expect(missing.codeCoverage).toMatchObject({ status: 'missing', lineCoverage: null })
  expect(requirement(missing, 'REQ-001').status).toBe('covered')
  expect(missing).not.toHaveProperty('coveragePassed')
  expect(missing).not.toHaveProperty('gatePassed')
})

it('does not count coverage or actual passes when the original test work product is missing', () => {
  const input = makeInput()
  input.snapshot.workProducts = input.snapshot.workProducts.filter((item) => item.id !== 'TST-001')
  delete input.snapshot.baseline.workProductDigests['TST-001']
  const result = evaluateEngineeringQuality(input)
  expect(requirement(result, 'REQ-001').status).toBe('unknown')
  expect(requirement(result, 'REQ-001').reasons).toContain('missing_test_original')
  expect(result.testEvidence.actualPassedCount).toBe(0)
  expect(result.testEvidence.authoredCount).toBe(0)
  expect(result.gaps).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'missing_test_original', requirementId: 'REQ-001', workProductId: 'TST-001' })]))
  expect(result.matrixStatus).not.toBe('complete')
})

it('marks missing relations and baseline inconsistency as unknown or blocked', () => {
  const missingRelation = makeInput()
  missingRelation.snapshot.relations = []
  const relationResult = evaluateEngineeringQuality(missingRelation)
  expect(relationResult.matrixStatus).toBe('unknown')
  expect(relationResult.brokenLinks.filter((item) => item.reason === 'missing_satisfies')).toHaveLength(2)
  expect(relationResult.impactedItems.map((item) => item.requirementId)).toEqual(['REQ-001', 'REQ-002'])

  const mismatch = makeInput()
  mismatch.snapshot.baseline.workProductDigests['DES-001'] = OLD_DESIGN_DIGEST
  const mismatchResult = evaluateEngineeringQuality(mismatch)
  expect(mismatchResult.matrixStatus).toBe('blocked')
  expect(mismatchResult.gaps).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'baseline_mismatch', severity: 'blocked' })]))
})

it('marks missing or invalid independent evaluator as blocked/unknown', () => {
  const noEvaluator = makeInput()
  noEvaluator.assessment.evaluator = undefined
  const missing = evaluateEngineeringQuality(noEvaluator)
  expect(missing.matrixStatus).toBe('blocked')
  expect(missing.gaps).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'missing_independent_evaluator', severity: 'blocked' })]))
  expect(missing.signoffApplicability[0].status).toBe('unknown')
  expect(missing.signoffApplicability[0].reasons).toContain('missing_independent_evaluator')

  const nonIndependent = makeInput()
  nonIndependent.assessment.evaluator!.independent = false
  const blocked = evaluateEngineeringQuality(nonIndependent)
  expect(blocked.matrixStatus).toBe('blocked')
  expect(blocked.gaps.some((item) => item.code === 'missing_independent_evaluator')).toBe(true)
})

it('rejects self-sign, author-reviewer overlap, expired and forged signoffs while retaining history', () => {
  const selfSign = makeInput()
  selfSign.assessment.signoffs[0].signer = 'synthetic-author-1'
  const selfResult = evaluateEngineeringQuality(selfSign)
  expect(selfResult.signoffApplicability[0].status).toBe('rejected_self_sign')
  expect(selfResult.historicalSignoffs[0].statement).toContain('Synthetic historical review signoff')

  const overlap = makeInput()
  overlap.assessment.signoffs[0].author = 'synthetic-evaluator-1'
  const overlapResult = evaluateEngineeringQuality(overlap)
  expect(overlapResult.signoffApplicability[0].status).toBe('rejected_self_sign')

  const expired = makeInput()
  expired.assessment.signoffs[0].expiresAt = '2026-02-01T00:00:00.000Z'
  const expiredResult = evaluateEngineeringQuality(expired)
  expect(expiredResult.signoffApplicability[0].status).toBe('rejected_expired')
  expect(expiredResult.historicalSignoffs[0].expiresAt).toBe('2026-02-01T00:00:00.000Z')

  const forgedSigner = makeInput()
  forgedSigner.assessment.signoffs[0].signer = 'synthetic-forged-signer'
  const forgedResult = evaluateEngineeringQuality(forgedSigner)
  expect(forgedResult.signoffApplicability[0].status).toBe('rejected_forged_signer')

  const forgedAttestation = makeInput()
  forgedAttestation.assessment.signoffs[0].signerAttestationDigest = 'synthetic-forged-attestation'
  const forgedAttestationResult = evaluateEngineeringQuality(forgedAttestation)
  expect(forgedAttestationResult.signoffApplicability[0].status).toBe('rejected_forged_signer')
})

it('invalidates old signoffs on work-product or baseline digest changes without deleting historical evidence', () => {
  const current = makeInput()
  current.assessment.signoffs[0].baselineId = current.snapshot.baseline.id
  current.assessment.signoffs[0].baselineDigest = baselineDigest(current.snapshot)
  const validResult = evaluateEngineeringQuality(current)
  expect(validResult.signoffApplicability[0].status).toBe('current_valid')
  expect(validResult.matrixStatus).toBe('unknown')
  expect(validResult).not.toHaveProperty('releaseAllowed')

  const workProductChanged = makeInput()
  workProductChanged.assessment.signoffs[0].baselineId = workProductChanged.snapshot.baseline.id
  workProductChanged.assessment.signoffs[0].baselineDigest = baselineDigest(workProductChanged.snapshot)
  workProductChanged.assessment.signoffs[0].workProductDigests['DES-001'] = OLD_DESIGN_DIGEST
  const workProductResult = evaluateEngineeringQuality(workProductChanged)
  expect(workProductResult.signoffApplicability[0].status).toBe('invalidated_work_product_digest')
  expect(workProductResult.historicalSignoffs[0].signer).toBe('synthetic-evaluator-1')
  expect(workProductResult.historicalSignoffs[0].workProductDigests['DES-001']).toBe(OLD_DESIGN_DIGEST)

  const baselineChanged = makeInput()
  const before = baselineDigest(baselineChanged.snapshot)
  baselineChanged.assessment.signoffs[0].baselineId = baselineChanged.snapshot.baseline.id
  baselineChanged.assessment.signoffs[0].baselineDigest = before
  baselineChanged.snapshot.baseline.revision = '3'
  baselineChanged.snapshot.baseline.frozenAt = '2026-03-01T00:00:00.000Z'
  const after = baselineDigest(baselineChanged.snapshot)
  expect(after).not.toBe(before)
  const changedResult = evaluateEngineeringQuality(baselineChanged)
  expect(changedResult.baselineDigest).toBe(after)
  expect(changedResult.signoffApplicability[0].status).toBe('invalidated_baseline_digest')
  expect(changedResult.historicalSignoffs[0].baselineDigest).toBe(before)
})

it('preserves the matrix when the model is unavailable and emits evidence only with no host write', () => {
  const normal = evaluateEngineeringQuality(makeInput())
  const noModel = makeInput()
  noModel.assessment.modelAvailable = false
  const result = evaluateEngineeringQuality(noModel)
  expect(result.baselineDigest).toBe(normal.baselineDigest)
  expect(result.workProductIds).toEqual(normal.workProductIds)
  expect(result.relationEdges).toEqual(normal.relationEdges)
  expect(result.gaps).toEqual(normal.gaps)
  expect(result.requirementCoverage).toEqual(normal.requirementCoverage)
  expect(result.matrixStatus).toBe(normal.matrixStatus)
  for (const forbidden of ['hostRules', 'ruleUpdates', 'mutations', 'world', 'dispatch']) {
    expect(result).not.toHaveProperty(forbidden)
  }
})

it('gates traceability, inspect and gapMatrix through real A/B project bindings and reopen persistence', () => {
  withTempDatabase((path) => {
    const alpha = 'synthetic-eq-alpha'
    const beta = 'synthetic-eq-beta'
    const input = makeInput()
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, new Set([engineeringQualityDigest]))
      const pilot = createEngineeringQualityPilot(store)
      expect(pilot.digest).toBe(engineeringQualityDigest)
      expect(() => pilot.traceability(alpha, input)).toThrow(/not bound/i)

      store.apply(alpha, { bind: [manifest] })
      const result = pilot.traceability(alpha, input)
      expect(result.matrixStatus).toBe('unknown')
      expect(pilot.inspect(alpha, result)).toEqual(result)
      const matrix = pilot.gapMatrix(alpha, result)
      expect(matrix.schema).toBe('aio.p7.engineering-quality.gap-matrix.v1')
      expect(matrix.baselineDigest).toBe(result.baselineDigest)
      expect(matrix.requirementCoverage.uncoveredRequirementIds).toContain('REQ-002')
      expect(matrix).not.toHaveProperty('commands')

      expect(() => pilot.traceability(beta, input)).toThrow(/not bound/i)
      expect(() => pilot.inspect(beta, result)).toThrow(/not bound/i)
      expect(() => pilot.gapMatrix(beta, result)).toThrow(/not bound/i)

      store.apply(beta, { bind: [manifest] })
      expect(pilot.traceability(beta, input).matrixStatus).toBe('unknown')
      store.apply(alpha, { unbind: [engineeringQualityDigest] })
      expect(() => pilot.traceability(alpha, input)).toThrow(/not bound/i)
      expect(() => pilot.inspect(alpha, result)).toThrow(/not bound/i)
      expect(() => pilot.gapMatrix(alpha, result)).toThrow(/not bound/i)
      expect(pilot.gapMatrix(beta, pilot.traceability(beta, input)).matrixStatus).toBe('unknown')
      expect(result.matrixStatus).toBe('unknown')
    } finally {
      db.close()
    }
  })

  withTempDatabase((path) => {
    const alpha = 'synthetic-eq-reopen-alpha'
    const initial = new DatabaseSync(path)
    try {
      const store = openPackages(initial, new Set([engineeringQualityDigest]))
      store.apply(alpha, { bind: [manifest] })
    } finally {
      initial.close()
    }
    const reopened = new DatabaseSync(path)
    try {
      const store = openPackages(reopened, new Set([engineeringQualityDigest]))
      const pilot = createEngineeringQualityPilot(store)
      expect(pilot.traceability(alpha, makeInput()).matrixStatus).toBe('unknown')
      expect(() => pilot.traceability('synthetic-eq-other', makeInput())).toThrow(/not bound/i)
    } finally {
      reopened.close()
    }
  })
})

it('rejects untrusted digests and same-version different-digest manifests', () => {
  const alternate = manifest.replace('仅供人工复核差距。', '仅供人工复核差距（替换）。')
  expect(alternate).not.toBe(manifest)
  expect(() => parsePackage(alternate)).not.toThrow()
  const alternateDigest = packageDigest(alternate)
  expect(alternateDigest).not.toBe(engineeringQualityDigest)

  withTempDatabase((path) => {
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, new Set([engineeringQualityDigest]))
      expect(() => store.apply('synthetic-eq-untrusted', { bind: [alternate] })).toThrow('Untrusted resource')
    } finally {
      db.close()
    }
  })

  withTempDatabase((path) => {
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, new Set([engineeringQualityDigest, alternateDigest]))
      const project = 'synthetic-eq-same-version'
      store.apply(project, { bind: [manifest] })
      expect(() => store.apply(project, { bind: [alternate] })).toThrow(/Conflicting digest|Version conflict/)
      expect(store.project(project).packages.map((item) => item.digest)).toEqual([engineeringQualityDigest])
    } finally {
      db.close()
    }
  })
})
