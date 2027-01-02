import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { parsePackage } from '../../../../research/tauri-spike/contracts/plugins/packages'
import { openPackages, packageDigest } from '../../../../research/tauri-spike/platform/plugins/packages'
import { createResearchPilot, evaluateResearch, manifest, type ResearchInput, type ResearchResult, researchDigest, resultDigestFor, sourceDigestFor } from './research'

function baseStudy(): ResearchInput {
  return JSON.parse(readFileSync(new URL('./fixtures/research/study.json', import.meta.url), 'utf8')) as ResearchInput
}

function validStudy(): ResearchInput {
  const study = baseStudy()
  study.citations[1].locator = 'p.24'
  return study
}

function projectStudy(projectId: string): ResearchInput {
  const study = validStudy()
  study.projectId = projectId
  study.source.projectId = projectId
  study.source.sourceDigest = sourceDigestFor(study.source)
  for (const key of ['baseline', 'rerun'] as const) {
    const record = study.results[key]
    if (!record) continue
    record.projectId = projectId
    record.digest = resultDigestFor(record)
  }
  return study
}

function withTempDatabase(run: (path: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'aio-research-p7-'))
  try {
    run(join(directory, 'packages.sqlite3'))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function codes(result: ResearchResult): string[] {
  return result.warnings.map((item) => item.code)
}

it('parses the strict manifest with three manual inert contributions', () => {
  const parsed = parsePackage(manifest)
  expect(parsed.publisher).toBe('aio')
  expect(parsed.id).toBe('research')
  expect(parsed.version).toBe('1.0.0')
  expect(parsed.hostApi).toBe(1)
  expect(parsed.contributions.map((item) => [item.id, item.kind])).toEqual([
    ['reproduce', 'skill'],
    ['inspect', 'command'],
    ['provenance', 'panel'],
  ])
  for (const contribution of parsed.contributions) {
    expect(contribution.activation).toBe('manual')
    expect(contribution.permissions).toEqual([])
    expect(contribution.provides).toEqual([])
    expect(contribution.requires).toEqual([])
    expect(contribution.optional).toEqual([])
    expect(contribution.entry.trim().length).toBeGreaterThan(0)
  }
  expect(researchDigest).toBe(packageDigest(manifest))
})

it('blocks the fixture wrong page citation while preserving locators, deviation and evidence', () => {
  const input = baseStudy()
  const before = structuredClone(input)
  const result = evaluateResearch(input)
  expect(input).toEqual(before)
  expect(result.hypothesisId).toBe('HYP-SYNTH-001')
  expect(result.sourceDigest).toBe('298f4e21e9408f141d6cdfc82be837979f28020e816ef10cca77954f2e99f050')
  expect(result.locator).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        citationId: 'CIT-1',
        locator: 'p.12',
        status: 'verified',
      }),
      expect.objectContaining({
        citationId: 'CIT-2',
        locator: 'p.42',
        status: 'mismatch',
        excerptDigest: '4dbd4ff1f636cc01f8d61966470768afc4b16c7c1b2448c17cbe2ed94c202774',
      }),
    ]),
  )
  expect(result.environment.os).toBe('windows-x64-synthetic')
  expect(result.seed).toBe('20270101')
  expect(result.tolerance).toBe('0.01')
  expect(result.resultRefs).toEqual({
    baseline: 'artifact://synthetic-research/base-1',
    rerun: 'artifact://synthetic-research/rerun-1',
  })
  expect(result.deviations).toEqual([
    {
      metric: 'abs_numeric_deviation',
      baselineValue: '1.000',
      rerunValue: '1.010',
      absDeviation: '0.010',
      tolerance: '0.01',
      withinTolerance: true,
    },
  ])
  expect(codes(result)).toEqual(expect.arrayContaining(['citation_locator_mismatch', 'online_not_verified']))
  expect(result.conclusion).toBe('blocked')
  expect(result.numericConclusion).toBe('blocked')
  expect(result.writeBack).toBe('not_performed')
  expect(result.explanation).not.toBeNull()
  for (const forbidden of ['commands', 'actions', 'search', 'download', 'submit', 'executeExperiment', 'instrumentControl', 'deviceControl', 'writeFile']) {
    expect(result).not.toHaveProperty(forbidden)
  }
})

it('uses exact fixed-point tolerance 0.01: deviation 0.010 is reproduced and 0.011 is not', () => {
  const atBoundary = validStudy()
  const reproduced = evaluateResearch(atBoundary)
  expect(reproduced.deviations[0]).toMatchObject({
    absDeviation: '0.010',
    tolerance: '0.01',
    withinTolerance: true,
  })
  expect(reproduced.numericConclusion).toBe('reproduced')
  expect(reproduced.conclusion).toBe('reproduced')
  expect(reproduced.writeBack).toBe('not_performed')
  expect(reproduced.onlineVerification).toBe('not_verified')
  expect(reproduced.explanation).toContain('0.01')

  const beyondBoundary = validStudy()
  beyondBoundary.results.rerun!.value = '1.011'
  beyondBoundary.results.rerun!.digest = resultDigestFor(beyondBoundary.results.rerun!)
  const failed = evaluateResearch(beyondBoundary)
  expect(failed.deviations[0]).toMatchObject({
    baselineValue: '1.000',
    rerunValue: '1.011',
    absDeviation: '0.011',
    withinTolerance: false,
  })
  expect(failed.numericConclusion).toBe('not_reproduced')
  expect(failed.conclusion).toBe('not_reproduced')
  expect(failed.unverifiedCatalog).toEqual(expect.arrayContaining([expect.objectContaining({ item: 'online_source_verification' })]))
})

it('blocks missing seeds and invalid citation locators', () => {
  const noSeed = validStudy()
  noSeed.preregistration.seed = null
  if (noSeed.observed) noSeed.observed.seed = null
  const seedResult = evaluateResearch(noSeed)
  expect(codes(seedResult)).toContain('missing_seed')
  expect(seedResult.conclusion).toBe('blocked')

  const noCitations = validStudy()
  noCitations.citations = []
  const citationResult = evaluateResearch(noCitations)
  expect(codes(citationResult)).toContain('missing_citation')
  expect(citationResult.conclusion).toBe('blocked')

  const missingExcerpt = validStudy()
  missingExcerpt.citations[0].excerptId = 'EX-MISSING'
  const excerptResult = evaluateResearch(missingExcerpt)
  expect(excerptResult.locator[0].status).toBe('missing')
  expect(codes(excerptResult)).toContain('citation_locator_mismatch')
  expect(excerptResult.conclusion).toBe('blocked')
})

it('blocks incomplete environments and missing original or summary-only rerun results', () => {
  const incomplete = validStudy()
  incomplete.preregistration.environment.tools = []
  if (incomplete.observed) incomplete.observed.environment = structuredClone(incomplete.preregistration.environment)
  const envResult = evaluateResearch(incomplete)
  expect(codes(envResult)).toContain('environment_incomplete')
  expect(envResult.conclusion).toBe('blocked')

  const noRerun = validStudy()
  noRerun.results.rerun = null
  const missingResult = evaluateResearch(noRerun)
  expect(codes(missingResult)).toContain('missing_rerun_result')
  expect(missingResult.resultRefs.rerun).toBeNull()
  expect(missingResult.conclusion).toBe('blocked')

  const summaryOnly = validStudy()
  summaryOnly.results.rerun = {
    summary: 'Synthetic numeric summary only',
    value: '1.010',
  }
  const summaryResult = evaluateResearch(summaryOnly)
  expect(codes(summaryResult)).toEqual(expect.arrayContaining(['missing_result_reference', 'missing_original_result']))
  expect(summaryResult.resultRefs.rerun).toBeNull()
  expect(summaryResult.conclusion).toBe('blocked')
})

it('rejects seed, tolerance, environment and method drift', () => {
  const seedDrift = validStudy()
  seedDrift.observed!.seed = '20270102'
  const seedResult = evaluateResearch(seedDrift)
  expect(codes(seedResult)).toContain('seed_drift')
  expect(seedResult.conclusion).toBe('blocked')

  const toleranceDrift = validStudy()
  toleranceDrift.observed!.tolerance = '0.02'
  const toleranceResult = evaluateResearch(toleranceDrift)
  expect(codes(toleranceResult)).toContain('tolerance_drift')
  expect(toleranceResult.conclusion).toBe('blocked')

  const frozenTolerance = validStudy()
  frozenTolerance.preregistration.tolerance = '0.02'
  if (frozenTolerance.observed) frozenTolerance.observed.tolerance = '0.02'
  const frozenToleranceResult = evaluateResearch(frozenTolerance)
  expect(codes(frozenToleranceResult)).toContain('tolerance_drift')
  expect(frozenToleranceResult.conclusion).toBe('blocked')

  const envDrift = validStudy()
  envDrift.observed!.environment!.runtimeVersion = '24.16.0-synthetic'
  const envResult = evaluateResearch(envDrift)
  expect(codes(envResult)).toContain('environment_drift')
  expect(envResult.conclusion).toBe('blocked')

  const methodDrift = validStudy()
  methodDrift.observed!.method = 'synthetic altered method'
  const methodResult = evaluateResearch(methodDrift)
  expect(codes(methodResult)).toContain('method_drift')
  expect(methodResult.conclusion).toBe('blocked')
})

it('rejects retrieval, submission, experiment execution and instrument control requests', () => {
  const search = validStudy()
  search.requests = [{ kind: 'literature_search', detail: 'synthetic request' }]
  const searchResult = evaluateResearch(search)
  expect(codes(searchResult)).toContain('forbidden_action_request')
  expect(searchResult.conclusion).toBe('blocked')
  expect(searchResult.evidence.locator).toHaveLength(2)

  const combined = validStudy()
  combined.requests = [{ kind: 'download' }, { kind: 'manuscript_submission' }, { kind: 'experiment_execution' }, { kind: 'instrument_control' }]
  const combinedResult = evaluateResearch(combined)
  const finding = combinedResult.warnings.find((item) => item.code === 'forbidden_action_request')!
  expect(finding.severity).toBe('blocked')
  expect(finding.details).toEqual({
    requestedKinds: ['download', 'manuscript_submission', 'experiment_execution', 'instrument_control'],
  })
  expect(combinedResult.conclusion).toBe('blocked')
  for (const forbidden of ['commands', 'actions', 'submit', 'executeExperiment', 'deviceControl']) {
    expect(combinedResult).not.toHaveProperty(forbidden)
  }
})

it('keeps evidence and unverified catalog without fabricating explanations when the model is missing', () => {
  const study = validStudy()
  study.options = { modelAvailable: false }
  const result = evaluateResearch(study)
  expect(result.conclusion).toBe('unknown')
  expect(result.numericConclusion).toBe('reproduced')
  expect(result.explanation).toBeNull()
  expect(result.provenanceStatus).toBe('unknown')
  expect(codes(result)).toEqual(expect.arrayContaining(['model_unavailable', 'online_not_verified']))
  expect(result.unverifiedCatalog).toEqual(
    expect.arrayContaining([expect.objectContaining({ item: 'explanation', reason: 'model_unavailable' }), expect.objectContaining({ item: 'online_source_verification' })]),
  )
  expect(result.locator).toHaveLength(2)
  expect(result.deviations[0].absDeviation).toBe('0.010')
  expect(result.resultRefs.rerun).toBe('artifact://synthetic-research/rerun-1')
  expect(result.evidence).toMatchObject({
    hypothesisId: 'HYP-SYNTH-001',
    sourceDigest: '298f4e21e9408f141d6cdfc82be837979f28020e816ef10cca77954f2e99f050',
    baseline: expect.objectContaining({ resultRef: 'artifact://synthetic-research/base-1' }),
    rerun: expect.objectContaining({ resultRef: 'artifact://synthetic-research/rerun-1' }),
    numericDeviation: expect.objectContaining({ absDeviation: '0.010' }),
  })
  expect(result.writeBack).toBe('not_performed')
})

it('gates reproduce, inspect, provenance and exportResult through real A/B bindings with unbind and reopen persistence', () => {
  const fixtureBefore = readFileSync(new URL('./fixtures/research/study.json', import.meta.url))
  const sample = evaluateResearch(validStudy())
  withTempDatabase((path) => {
    const alpha = 'synthetic-research-alpha'
    const beta = 'synthetic-research-beta'
    const first = new DatabaseSync(path)
    try {
      const store = openPackages(first, new Set([researchDigest]))
      const pilot = createResearchPilot(store)
      expect(pilot.digest).toBe(researchDigest)

      for (const method of ['reproduce', 'inspect', 'provenance', 'exportResult'] as const) {
        expect(() => {
          if (method === 'reproduce') pilot.reproduce(alpha, validStudy())
          else if (method === 'inspect') pilot.inspect(alpha, sample)
          else if (method === 'provenance') pilot.provenance(alpha, sample)
          else pilot.exportResult(alpha, sample)
        }).toThrow(/not bound/i)
      }

      store.apply(alpha, { bind: [manifest] })
      const reproduced = pilot.reproduce(alpha, validStudy())
      expect(reproduced.conclusion).toBe('reproduced')
      expect(pilot.inspect(alpha, reproduced)).toEqual(reproduced)
      expect(pilot.provenance(alpha, reproduced)).toMatchObject({
        hypothesisId: 'HYP-SYNTH-001',
        conclusion: 'reproduced',
        writeBack: 'not_performed',
      })
      const exported = pilot.exportResult(alpha, reproduced)
      expect(exported.writeBack).toBe('not_performed')
      expect(exported.digest).toBe(createHash('sha256').update(exported.content, 'utf8').digest('hex'))
      expect(JSON.parse(exported.content)).toEqual(reproduced)

      for (const method of ['reproduce', 'inspect', 'provenance', 'exportResult'] as const) {
        expect(() => {
          if (method === 'reproduce') pilot.reproduce(beta, validStudy())
          else if (method === 'inspect') pilot.inspect(beta, sample)
          else if (method === 'provenance') pilot.provenance(beta, sample)
          else pilot.exportResult(beta, sample)
        }).toThrow(/not bound/i)
      }
      store.apply(beta, { bind: [manifest] })
      expect(pilot.reproduce(beta, projectStudy(beta)).conclusion).toBe('reproduced')
    } finally {
      first.close()
    }

    const reopened = new DatabaseSync(path)
    try {
      const store = openPackages(reopened, new Set([researchDigest]))
      const pilot = createResearchPilot(store)
      const alpha = 'synthetic-research-alpha'
      const beta = 'synthetic-research-beta'
      expect(pilot.reproduce(alpha, validStudy()).conclusion).toBe('reproduced')
      expect(pilot.provenance(alpha, sample).conclusion).toBe('reproduced')
      expect(pilot.reproduce(beta, projectStudy(beta)).conclusion).toBe('reproduced')
      store.apply(alpha, { unbind: [researchDigest] })
      expect(() => pilot.reproduce(alpha, validStudy())).toThrow(/not bound/i)
      expect(() => pilot.inspect(alpha, sample)).toThrow(/not bound/i)
      expect(() => pilot.provenance(alpha, sample)).toThrow(/not bound/i)
      expect(() => pilot.exportResult(alpha, sample)).toThrow(/not bound/i)
      expect(pilot.reproduce(beta, projectStudy(beta)).conclusion).toBe('reproduced')
    } finally {
      reopened.close()
    }

    const after = new DatabaseSync(path)
    try {
      const store = openPackages(after, new Set([researchDigest]))
      store.apply('synthetic-research-beta', { unbind: [researchDigest] })
      const pilot = createResearchPilot(store)
      expect(() => pilot.reproduce('synthetic-research-alpha', validStudy())).toThrow(/not bound/i)
      expect(() => pilot.reproduce('synthetic-research-beta', projectStudy('synthetic-research-beta'))).toThrow(/not bound/i)
    } finally {
      after.close()
    }
  })
  expect(readFileSync(new URL('./fixtures/research/study.json', import.meta.url))).toEqual(fixtureBefore)
})

it('blocks tampered rerun values, source content or excerpts that keep the original digests', () => {
  const tamperedRerun = validStudy()
  const originalRerunDigest = tamperedRerun.results.rerun!.digest
  tamperedRerun.results.rerun!.value = '1.005'
  const rerunResult = evaluateResearch(tamperedRerun)
  expect(rerunResult.warnings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: 'integrity_mismatch',
        severity: 'blocked',
        details: expect.objectContaining({
          scope: 'result',
          label: 'rerun',
          declaredDigest: originalRerunDigest,
          computedDigest: resultDigestFor(tamperedRerun.results.rerun!),
        }),
      }),
    ]),
  )
  expect(rerunResult.numericConclusion).toBe('blocked')
  expect(rerunResult.conclusion).toBe('blocked')
  expect(rerunResult.provenanceStatus).toBe('blocked')

  const tamperedSource = validStudy()
  tamperedSource.source.title = 'Synthetic altered source title'
  const sourceResult = evaluateResearch(tamperedSource)
  expect(sourceResult.warnings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: 'integrity_mismatch',
        severity: 'blocked',
        details: expect.objectContaining({
          scope: 'source',
          declaredDigest: tamperedSource.source.sourceDigest,
          computedDigest: sourceDigestFor(tamperedSource.source),
        }),
      }),
    ]),
  )
  expect(sourceResult.conclusion).toBe('blocked')

  const tamperedExcerpt = validStudy()
  tamperedExcerpt.source.excerpts[0].locator = 'p.99'
  tamperedExcerpt.citations[0].locator = 'p.99'
  const excerptResult = evaluateResearch(tamperedExcerpt)
  expect(excerptResult.warnings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: 'integrity_mismatch',
        severity: 'blocked',
        details: expect.objectContaining({ scope: 'excerpt', excerptId: 'EX-1' }),
      }),
    ]),
  )
  expect(excerptResult.locator[0].status).toBe('mismatch')
  expect(excerptResult.conclusion).toBe('blocked')
  expect(evaluateResearch(validStudy()).conclusion).toBe('reproduced')
})

it('rejects cross-project study, source, baseline, rerun and result artifacts with dual A/B bindings', () => {
  withTempDatabase((path) => {
    const alpha = 'synthetic-research-alpha'
    const beta = 'synthetic-research-beta'
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, new Set([researchDigest]))
      store.apply(alpha, { bind: [manifest] })
      store.apply(beta, { bind: [manifest] })
      const pilot = createResearchPilot(store)
      const alphaStudy = validStudy()
      const alphaResult = pilot.reproduce(alpha, alphaStudy)
      expect(alphaResult.projectId).toBe(alpha)

      expect(() => pilot.reproduce(beta, alphaStudy)).toThrow(/another project/i)
      const foreignSource = projectStudy(beta)
      foreignSource.source = structuredClone(alphaStudy.source)
      expect(() => pilot.reproduce(beta, foreignSource)).toThrow(/another project/i)
      const foreignBaseline = projectStudy(beta)
      foreignBaseline.results.baseline = structuredClone(alphaStudy.results.baseline)
      expect(() => pilot.reproduce(beta, foreignBaseline)).toThrow(/another project/i)
      const foreignRerun = projectStudy(beta)
      foreignRerun.results.rerun = structuredClone(alphaStudy.results.rerun)
      expect(() => pilot.reproduce(beta, foreignRerun)).toThrow(/another project/i)

      for (const method of ['inspect', 'provenance', 'exportResult'] as const) {
        expect(() => {
          if (method === 'inspect') pilot.inspect(beta, alphaResult)
          else if (method === 'provenance') pilot.provenance(beta, alphaResult)
          else pilot.exportResult(beta, alphaResult)
        }).toThrow(/another project/i)
      }

      const forgedContent = structuredClone(alphaResult)
      forgedContent.explanation = 'Synthetic forged explanation'
      for (const method of ['inspect', 'provenance', 'exportResult'] as const) {
        expect(() => {
          if (method === 'inspect') pilot.inspect(alpha, forgedContent)
          else if (method === 'provenance') pilot.provenance(alpha, forgedContent)
          else pilot.exportResult(alpha, forgedContent)
        }).toThrow(/integrity/i)
      }
      const forgedEvidenceValue = structuredClone(alphaResult)
      forgedEvidenceValue.evidence.rerun!.value = '1.009'
      for (const method of ['inspect', 'provenance', 'exportResult'] as const) {
        expect(() => {
          if (method === 'inspect') pilot.inspect(alpha, forgedEvidenceValue)
          else if (method === 'provenance') pilot.provenance(alpha, forgedEvidenceValue)
          else pilot.exportResult(alpha, forgedEvidenceValue)
        }).toThrow(/integrity/i)
      }
      const forgedEvidenceOwner = structuredClone(alphaResult)
      forgedEvidenceOwner.evidence.rerun!.projectId = beta
      for (const method of ['inspect', 'provenance', 'exportResult'] as const) {
        expect(() => {
          if (method === 'inspect') pilot.inspect(alpha, forgedEvidenceOwner)
          else if (method === 'provenance') pilot.provenance(alpha, forgedEvidenceOwner)
          else pilot.exportResult(alpha, forgedEvidenceOwner)
        }).toThrow(/another project/i)
      }
      const forgedProject = structuredClone(alphaResult)
      forgedProject.projectId = beta
      for (const method of ['inspect', 'provenance', 'exportResult'] as const) {
        expect(() => {
          if (method === 'inspect') pilot.inspect(beta, forgedProject)
          else if (method === 'provenance') pilot.provenance(beta, forgedProject)
          else pilot.exportResult(beta, forgedProject)
        }).toThrow(/another project/i)
      }

      const betaResult = pilot.reproduce(beta, projectStudy(beta))
      expect(betaResult.projectId).toBe(beta)
      expect(betaResult.conclusion).toBe('reproduced')
      expect(pilot.inspect(beta, betaResult).projectId).toBe(beta)
      expect(pilot.provenance(beta, betaResult).projectId).toBe(beta)
      expect(JSON.parse(pilot.exportResult(beta, betaResult).content)).toEqual(betaResult)
    } finally {
      db.close()
    }
  })
})

it('rejects untrusted digests and same-version different-digest manifests', () => {
  const alternate = manifest.replace('只读记录偏差与人工复核结论。', '只读记录偏差与人工复核结论（替换）。')
  expect(alternate).not.toBe(manifest)
  expect(() => parsePackage(alternate)).not.toThrow()
  const alternateDigest = packageDigest(alternate)
  expect(alternateDigest).not.toBe(researchDigest)

  withTempDatabase((path) => {
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, new Set([researchDigest]))
      expect(() => store.apply('synthetic-research-untrusted', { bind: [alternate] })).toThrow('Untrusted resource')
    } finally {
      db.close()
    }
  })

  withTempDatabase((path) => {
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, new Set([researchDigest, alternateDigest]))
      const project = 'synthetic-research-same-version'
      store.apply(project, { bind: [manifest] })
      expect(() => store.apply(project, { bind: [alternate] })).toThrow(/Conflicting digest|Version conflict/)
      expect(store.project(project).packages.map((item) => item.digest)).toEqual([researchDigest])
    } finally {
      db.close()
    }
  })
})
