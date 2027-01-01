import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { parsePackage } from '../../../../research/tauri-spike/contracts/plugins/packages'
import { openPackages, packageDigest } from '../../../../research/tauri-spike/platform/plugins/packages'
import { createOfficePilot, evaluateOffice, manifest, type OfficeInput, type OfficeSnapshot, officeDigest, snapshotDigest } from './office'

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/office/${name}`, import.meta.url), 'utf8')) as T
}

const word = fixture<OfficeSnapshot>('word.json')
const concurrentWord = fixture<OfficeSnapshot>('concurrent-word.json')
const excel = fixture<OfficeSnapshot>('excel.json')
const concurrentExcel = fixture<OfficeSnapshot>('concurrent-excel.json')
const powerpoint = fixture<OfficeSnapshot>('powerpoint.json')
const concurrentPowerpoint = fixture<OfficeSnapshot>('concurrent-powerpoint.json')

function clone<T>(value: T): T {
  return structuredClone(value)
}

function input(base: OfficeSnapshot, copy?: OfficeSnapshot, options?: OfficeInput['options']): OfficeInput {
  return { base: clone(base), ...(copy ? { copy: clone(copy) } : {}), ...(options ? { options } : {}) }
}

function fixtureBytes(name: string) {
  return readFileSync(new URL(`./fixtures/office/${name}`, import.meta.url))
}

function reseal(snapshot: OfficeSnapshot): OfficeSnapshot {
  snapshot.baseDigest = snapshotDigest(snapshot)
  return snapshot
}

function tagged(snapshot: OfficeSnapshot, projectId: string): OfficeSnapshot {
  const copy = clone(snapshot)
  copy.projectId = projectId
  return reseal(copy)
}

function taggedInput(projectId: string, base: OfficeSnapshot, copy?: OfficeSnapshot, options?: OfficeInput['options']): OfficeInput {
  return input(tagged(base, projectId), copy ? tagged(copy, projectId) : undefined, options)
}

function withTempDatabase(run: (path: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'aio-office-p7-'))
  try {
    run(join(directory, 'packages.sqlite3'))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

it('parses the strict manifest with six manual inert contributions', () => {
  const parsed = parsePackage(manifest)
  expect(parsed.publisher).toBe('aio')
  expect(parsed.id).toBe('office')
  expect(parsed.version).toBe('1.0.0')
  expect(parsed.hostApi).toBe(1)
  expect(parsed.contributions.map((item) => [item.id, item.kind])).toEqual([
    ['draft', 'skill'],
    ['inspect', 'command'],
    ['fidelity', 'panel'],
    ['word', 'skill'],
    ['excel', 'skill'],
    ['powerpoint', 'skill'],
  ])
  for (const contribution of parsed.contributions) {
    expect(contribution.activation).toBe('manual')
    expect(contribution.permissions).toEqual([])
    expect(contribution.provides).toEqual([])
    expect(contribution.requires).toEqual([])
    expect(contribution.optional).toEqual([])
    expect(contribution.entry.trim().length).toBeGreaterThan(0)
  }
  expect(officeDigest).toBe(packageDigest(manifest))
})

it('reports Word concurrent edit conflicts with both values preserved and no auto resolution', () => {
  const baseCopy = clone(word)
  const result = evaluateOffice(input(word, concurrentWord))
  expect(baseCopy).toEqual(word)
  expect(result.documentKind).toBe('word')
  expect(result.baseDigest).toBe(snapshotDigest(word))
  expect(result.copyDigest).toBe(snapshotDigest(concurrentWord))
  expect(result.copyDigest).not.toBe(result.baseDigest)
  expect(result.originalDocumentDigest).toBe(word.sourceDocumentDigest)
  expect(result.objectLocators).toEqual(expect.arrayContaining(['word/paragraph/p-1', 'word/paragraph/p-2']))
  expect(result.differences).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        objectId: 'p-2',
        locator: 'word/paragraph/p-2',
        field: 'text',
        baseValue: 'Synthetic controls apply to alpha only.',
        copyValue: 'Synthetic controls apply to concurrent copy.',
      }),
      expect.objectContaining({
        objectId: 'p-3',
        locator: 'word/paragraph/p-3',
        field: 'presence',
        baseValue: null,
      }),
    ]),
  )
  const conflict = result.conflicts.find((item) => item.locator === 'word/paragraph/p-2' && item.field === 'text')!
  expect(conflict).toMatchObject({
    baseValue: 'Synthetic controls apply to alpha only.',
    copyValue: 'Synthetic controls apply to concurrent copy.',
    resolution: 'manual_review_required',
  })
  expect(conflict).not.toHaveProperty('chosenValue')
  expect(conflict).not.toHaveProperty('winner')
  expect(result.conflicts.some((item) => item.locator === 'word/paragraph/p-3')).toBe(true)
  expect(result.styleChecks.status).toBe('ok')
  expect(result.warnings.some((item) => item.code === 'concurrent_edit_conflict')).toBe(true)
  expect(result.fidelityStatus).toBe('warning')
  expect(result.writeBack).toBe('not_performed')
  expect(result).not.toHaveProperty('commands')
  expect(result).not.toHaveProperty('executeMacro')
})

it('marks Excel formula changes as blocked findings while retaining both formulas', () => {
  const result = evaluateOffice(input(excel, concurrentExcel))
  expect(result.documentKind).toBe('excel')
  expect(result.objectLocators).toContain('excel/sheet-1/B2')
  expect(result.formulaChecks.status).toBe('blocked')
  expect(result.formulaChecks.findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: 'formula_changed',
        severity: 'blocked',
        locator: 'excel/sheet-1/B2',
        details: { baseFormula: '=SUM(B1:B1)', copyFormula: '=SUM(B1:B2)' },
      }),
    ]),
  )
  expect(result.conflicts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        locator: 'excel/sheet-1/B2',
        field: 'formula',
        baseValue: '=SUM(B1:B1)',
        copyValue: '=SUM(B1:B2)',
        resolution: 'manual_review_required',
      }),
    ]),
  )
  expect(result.fidelityStatus).toBe('blocked')
  expect(result.nativeRoundTripProof).toBe('not_proven')
})

it('checks PowerPoint objects and blocks missing masters', () => {
  const baseResult = evaluateOffice(input(powerpoint, concurrentPowerpoint))
  expect(baseResult.documentKind).toBe('powerpoint')
  expect(baseResult.objectLocators).toEqual(expect.arrayContaining(['powerpoint/master/master-1', 'powerpoint/slide/slide-1', 'powerpoint/slide/slide-1/element/shape-1']))
  expect(baseResult.masterChecks.status).toBe('ok')
  expect(baseResult.conflicts).toHaveLength(1)

  const copy = clone(concurrentPowerpoint)
  copy.masters = []
  reseal(copy)
  const missing = evaluateOffice(input(powerpoint, copy))
  expect(missing.masterChecks.status).toBe('blocked')
  expect(missing.masterChecks.findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: 'missing_master',
        severity: 'blocked',
        objectId: 'slide-1',
        details: expect.objectContaining({ masterId: 'master-1' }),
      }),
    ]),
  )
  expect(missing.fidelityStatus).toBe('blocked')
})

it('blocks macro markers and external links and warns on missing styles', () => {
  const macro = clone(concurrentWord)
  macro.macroMarkers = ['AUTOOPEN_SYNTHETIC_MACRO']
  reseal(macro)
  const macroResult = evaluateOffice(input(word, macro))
  expect(macroResult.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'macro_marker', severity: 'blocked' })]))
  expect(macroResult.fidelityStatus).toBe('blocked')

  const linked = clone(concurrentWord)
  linked.externalLinks = ['https://synthetic.invalid/reference']
  reseal(linked)
  const linkedResult = evaluateOffice(input(word, linked))
  expect(linkedResult.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'external_link', severity: 'blocked' })]))
  expect(linkedResult.fidelityStatus).toBe('blocked')

  const styleBase = clone(word)
  styleBase.paragraphs![1].style = 'UnknownSyntheticStyle'
  reseal(styleBase)
  const styleResult = evaluateOffice(input(styleBase))
  expect(styleResult.styleChecks.status).toBe('warning')
  expect(styleResult.styleChecks.findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: 'missing_style_definition',
        severity: 'warning',
        objectId: 'p-2',
        details: expect.objectContaining({ style: 'UnknownSyntheticStyle' }),
      }),
    ]),
  )
  expect(styleResult.fidelityStatus).toBe('warning')
})

it('never claims native Office round-trip fidelity and degrades when parser or model is missing', () => {
  const normal = evaluateOffice(input(word))
  expect(normal.fidelityStatus).toBe('unknown')
  expect(normal.nativeRoundTripProof).toBe('not_proven')
  expect(normal.jsonComparisonOnly).toBe(true)
  expect(normal.limitations).toEqual(['json_comparison_only', 'native_round_trip_unproven'])
  expect(normal.differences).toEqual([])
  expect(normal.conflicts).toEqual([])
  for (const forbidden of ['fidelityPassed', 'roundTripPassed', 'certified', 'approved', 'releaseAllowed', 'command', 'commands', 'writeFile']) {
    expect(normal).not.toHaveProperty(forbidden)
  }

  const noModel = evaluateOffice(input(word, undefined, { modelAvailable: false }))
  expect(noModel.fidelityStatus).toBe('unknown')
  expect(noModel.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'model_unavailable', severity: 'unknown' })]))
  expect(noModel.styleChecks.status).toBe('ok')
  expect(noModel.objectLocators).toEqual(normal.objectLocators)

  const noParser = evaluateOffice(input(word, undefined, { nativeParserAvailable: false }))
  expect(noParser.fidelityStatus).toBe('blocked')
  expect(noParser.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'native_parser_unavailable', severity: 'blocked' })]))
})

it('keeps all snapshot baselines, original document digests and fixture bytes unchanged after check/export/unbind simulation', () => {
  const files = ['word.json', 'concurrent-word.json', 'excel.json', 'concurrent-excel.json', 'powerpoint.json', 'concurrent-powerpoint.json']
  const beforeFiles = files.map((name) => createHash('sha256').update(fixtureBytes(name)).digest('hex'))
  const beforeBaselines = {
    word: snapshotDigest(word),
    concurrentWord: snapshotDigest(concurrentWord),
    excel: snapshotDigest(excel),
    concurrentExcel: snapshotDigest(concurrentExcel),
    powerpoint: snapshotDigest(powerpoint),
    concurrentPowerpoint: snapshotDigest(concurrentPowerpoint),
  }
  const originalDigests = [word.sourceDocumentDigest, excel.sourceDocumentDigest, powerpoint.sourceDocumentDigest]

  withTempDatabase((path) => {
    const project = 'synthetic-office-uninstall-alpha'
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, new Set([officeDigest]))
      store.apply(project, { bind: [manifest] })
      const pilot = createOfficePilot(store)
      const results = [
        pilot.draft(project, taggedInput(project, word, concurrentWord)),
        pilot.draft(project, taggedInput(project, excel, concurrentExcel)),
        pilot.draft(project, taggedInput(project, powerpoint, concurrentPowerpoint)),
      ]
      for (const result of results) {
        expect(result.writeBack).toBe('not_performed')
        const exported = pilot.exportResult(project, result)
        expect(exported.writeBack).toBe('not_performed')
        expect(exported.digest).toBe(createHash('sha256').update(exported.content, 'utf8').digest('hex'))
        expect(JSON.parse(exported.content)).toEqual(result)
        expect(pilot.inspect(project, result)).toEqual(result)
        const panel = pilot.fidelity(project, result)
        expect(panel.writeBack).toBe('not_performed')
        expect(panel.nativeRoundTripProof).toBe('not_proven')
      }

      store.apply(project, { unbind: [officeDigest] })
      expect(() => pilot.draft(project, taggedInput(project, word, concurrentWord))).toThrow(/not bound/i)
      expect(() => pilot.inspect(project, results[0])).toThrow(/not bound/i)
      expect(() => pilot.exportResult(project, results[0])).toThrow(/not bound/i)
    } finally {
      db.close()
    }
  })

  expect(files.map((name) => createHash('sha256').update(fixtureBytes(name)).digest('hex'))).toEqual(beforeFiles)
  expect({
    word: snapshotDigest(word),
    concurrentWord: snapshotDigest(concurrentWord),
    excel: snapshotDigest(excel),
    concurrentExcel: snapshotDigest(concurrentExcel),
    powerpoint: snapshotDigest(powerpoint),
    concurrentPowerpoint: snapshotDigest(concurrentPowerpoint),
  }).toEqual(beforeBaselines)
  expect([word.sourceDocumentDigest, excel.sourceDocumentDigest, powerpoint.sourceDocumentDigest]).toEqual(originalDigests)
})

it('reopen only re-reads existing snapshots/records and never rewrites original documents', () => {
  const before = fixtureBytes('word.json')
  const baseline = snapshotDigest(word)
  const project = 'synthetic-office-reopen-alpha'
  withTempDatabase((path) => {
    const result = evaluateOffice(taggedInput(project, word, concurrentWord))
    const initial = new DatabaseSync(path)
    try {
      const store = openPackages(initial, new Set([officeDigest]))
      store.apply(project, { bind: [manifest] })
      const pilot = createOfficePilot(store)
      pilot.draft(project, taggedInput(project, word, concurrentWord))
      pilot.exportResult(project, result)
    } finally {
      initial.close()
    }

    const reopened = new DatabaseSync(path)
    try {
      const store = openPackages(reopened, new Set([officeDigest]))
      const pilot = createOfficePilot(store)
      expect(pilot.inspect(project, result)).toEqual(result)
      expect(pilot.fidelity(project, result).writeBack).toBe('not_performed')
      expect(JSON.parse(pilot.exportResult(project, result).content)).toEqual(result)
      expect(snapshotDigest(word)).toBe(baseline)
      expect(word.sourceDocumentDigest).toBe(result.originalDocumentDigest)
      expect(() => pilot.draft('synthetic-office-other', taggedInput('synthetic-office-other', word))).toThrow(/not bound/i)
    } finally {
      reopened.close()
    }
  })
  expect(fixtureBytes('word.json')).toEqual(before)
})

it('gates draft, inspect, fidelity and exportResult through real A/B bindings and unbind isolation', () => {
  withTempDatabase((path) => {
    const alpha = 'synthetic-office-alpha'
    const beta = 'synthetic-office-beta'
    const sample = evaluateOffice(input(word, concurrentWord))
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, new Set([officeDigest]))
      const pilot = createOfficePilot(store)
      expect(pilot.digest).toBe(officeDigest)

      for (const method of ['draft', 'inspect', 'fidelity', 'exportResult'] as const) {
        expect(() => {
          if (method === 'draft') pilot.draft(alpha, input(word, concurrentWord))
          else if (method === 'inspect') pilot.inspect(alpha, sample)
          else if (method === 'fidelity') pilot.fidelity(alpha, sample)
          else pilot.exportResult(alpha, sample)
        }).toThrow(/not bound/i)
      }

      store.apply(alpha, { bind: [manifest] })
      expect(pilot.draft(alpha, input(word, concurrentWord)).conflicts.length).toBeGreaterThan(0)
      expect(pilot.inspect(alpha, sample)).toEqual(sample)
      expect(pilot.fidelity(alpha, sample).fidelityStatus).toBe('warning')
      expect(pilot.exportResult(alpha, sample).format).toBe('json')

      for (const method of ['draft', 'inspect', 'fidelity', 'exportResult'] as const) {
        expect(() => {
          if (method === 'draft') pilot.draft(beta, input(word, concurrentWord))
          else if (method === 'inspect') pilot.inspect(beta, sample)
          else if (method === 'fidelity') pilot.fidelity(beta, sample)
          else pilot.exportResult(beta, sample)
        }).toThrow(/not bound/i)
      }

      store.apply(beta, { bind: [manifest] })
      expect(pilot.draft(beta, taggedInput(beta, excel, concurrentExcel)).fidelityStatus).toBe('blocked')
      store.apply(alpha, { unbind: [officeDigest] })
      expect(() => pilot.draft(alpha, input(word))).toThrow(/not bound/i)
      expect(() => pilot.inspect(alpha, sample)).toThrow(/not bound/i)
      expect(() => pilot.fidelity(alpha, sample)).toThrow(/not bound/i)
      expect(() => pilot.exportResult(alpha, sample)).toThrow(/not bound/i)
      expect(pilot.draft(beta, taggedInput(beta, word)).fidelityStatus).toBe('unknown')
    } finally {
      db.close()
    }
  })
})

it('rejects cross-project snapshots and results with dual A/B bindings and blocks tampered baseDigest content', () => {
  const beforeWord = fixtureBytes('word.json')
  withTempDatabase((path) => {
    const alpha = 'synthetic-office-alpha'
    const beta = 'synthetic-office-beta'
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, new Set([officeDigest]))
      store.apply(alpha, { bind: [manifest] })
      store.apply(beta, { bind: [manifest] })
      const pilot = createOfficePilot(store)
      const alphaResult = pilot.draft(alpha, input(word, concurrentWord))
      expect(alphaResult.projectId).toBe(alpha)

      expect(() => pilot.draft(beta, input(word))).toThrow(/another project/i)
      expect(() => pilot.draft(beta, input(tagged(word, beta), concurrentWord))).toThrow(/another project/i)
      for (const method of ['inspect', 'fidelity', 'exportResult'] as const) {
        expect(() => {
          if (method === 'inspect') pilot.inspect(beta, alphaResult)
          else if (method === 'fidelity') pilot.fidelity(beta, alphaResult)
          else pilot.exportResult(beta, alphaResult)
        }).toThrow(/another project/i)
      }

      const forgedContent = clone(alphaResult)
      forgedContent.documentId = 'synthetic-forged-document'
      for (const method of ['inspect', 'fidelity', 'exportResult'] as const) {
        expect(() => {
          if (method === 'inspect') pilot.inspect(alpha, forgedContent)
          else if (method === 'fidelity') pilot.fidelity(alpha, forgedContent)
          else pilot.exportResult(alpha, forgedContent)
        }).toThrow(/integrity/i)
      }
      const forgedProject = clone(alphaResult)
      forgedProject.projectId = beta
      for (const method of ['inspect', 'fidelity', 'exportResult'] as const) {
        expect(() => {
          if (method === 'inspect') pilot.inspect(beta, forgedProject)
          else if (method === 'fidelity') pilot.fidelity(beta, forgedProject)
          else pilot.exportResult(beta, forgedProject)
        }).toThrow(/ownership/i)
      }
      const forgedSnapshotOwner = clone(alphaResult)
      forgedSnapshotOwner.snapshotProjectIds.base = beta
      for (const method of ['inspect', 'fidelity', 'exportResult'] as const) {
        expect(() => {
          if (method === 'inspect') pilot.inspect(alpha, forgedSnapshotOwner)
          else if (method === 'fidelity') pilot.fidelity(alpha, forgedSnapshotOwner)
          else pilot.exportResult(alpha, forgedSnapshotOwner)
        }).toThrow(/ownership/i)
      }

      const betaResult = pilot.draft(beta, taggedInput(beta, word, concurrentWord))
      expect(betaResult.projectId).toBe(beta)
      expect(pilot.inspect(beta, betaResult).projectId).toBe(beta)
      expect(pilot.fidelity(beta, betaResult).writeBack).toBe('not_performed')
      expect(JSON.parse(pilot.exportResult(beta, betaResult).content)).toEqual(betaResult)

      const tampered = clone(word)
      tampered.paragraphs![0].text = 'Synthetic tampered paragraph text'
      expect(snapshotDigest(tampered)).not.toBe(word.baseDigest)
      const tamperedResult = evaluateOffice(input(tampered))
      expect(tamperedResult.baseDigest).toBe(snapshotDigest(tampered))
      expect(tamperedResult.warnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'snapshot_integrity_mismatch',
            severity: 'blocked',
            details: expect.objectContaining({
              declaredBaseDigest: word.baseDigest,
              computedDigest: snapshotDigest(tampered),
            }),
          }),
        ]),
      )
      expect(tamperedResult.fidelityStatus).toBe('blocked')
      expect(tamperedResult.writeBack).toBe('not_performed')
    } finally {
      db.close()
    }
  })
  expect(fixtureBytes('word.json')).toEqual(beforeWord)
  expect(snapshotDigest(word)).toBe(word.baseDigest)
})

it('rejects untrusted digests and same-version different-digest manifests', () => {
  const alternate = manifest.replace('仅作只读草稿核对。', '仅作只读草稿核对（替换）。')
  expect(alternate).not.toBe(manifest)
  expect(() => parsePackage(alternate)).not.toThrow()
  const alternateDigest = packageDigest(alternate)
  expect(alternateDigest).not.toBe(officeDigest)

  withTempDatabase((path) => {
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, new Set([officeDigest]))
      expect(() => store.apply('synthetic-office-untrusted', { bind: [alternate] })).toThrow('Untrusted resource')
    } finally {
      db.close()
    }
  })

  withTempDatabase((path) => {
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, new Set([officeDigest, alternateDigest]))
      const project = 'synthetic-office-same-version'
      store.apply(project, { bind: [manifest] })
      expect(() => store.apply(project, { bind: [alternate] })).toThrow(/Conflicting digest|Version conflict/)
      expect(store.project(project).packages.map((item) => item.digest)).toEqual([officeDigest])
    } finally {
      db.close()
    }
  })
})
