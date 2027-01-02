import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { openPackages } from '../../../../research/tauri-spike/platform/plugins/packages'
import { packageDigest } from '../../../../research/tauri-spike/platform/plugins/packages'

// Offline reference logic for synthetic JSON snapshots only. This is not runtime package code.
export const manifest = readFileSync(new URL('../../../../research/tauri-spike/domain-packs/office/manifest.json', import.meta.url), 'utf8')
export const officeDigest = packageDigest(manifest)

export interface WordParagraph {
  objectId: string
  style: string
  text: string
}

export interface ExcelCell {
  objectId: string
  value: string
  formula: string | null
}

export interface ExcelSheet {
  sheetId: string
  name: string
  cells: ExcelCell[]
}

export interface PowerpointMaster {
  id: string
  name: string
}

export interface PowerpointElement {
  objectId: string
  kind: string
  text: string
}

export interface PowerpointSlide {
  objectId: string
  masterId: string
  title: string
  elements: PowerpointElement[]
}

export interface OfficeSnapshot {
  schema: 'aio.p7.office.snapshot.v1'
  projectId: string
  documentKind: 'word' | 'excel' | 'powerpoint'
  documentId: string
  sourceDocumentDigest: string
  baseDigest: string
  styles?: string[]
  paragraphs?: WordParagraph[]
  sheets?: ExcelSheet[]
  masters?: PowerpointMaster[]
  slides?: PowerpointSlide[]
  macroMarkers?: string[]
  externalLinks?: string[]
}

export interface OfficeOptions {
  modelAvailable?: boolean
  nativeParserAvailable?: boolean
}

export interface OfficeInput {
  base: OfficeSnapshot
  copy?: OfficeSnapshot
  options?: OfficeOptions
}

export interface OfficeDifference {
  objectId: string
  locator: string
  field: string
  baseValue: unknown
  copyValue: unknown
}

export interface OfficeConflict {
  objectId: string
  locator: string
  field: string
  baseValue: unknown
  copyValue: unknown
  resolution: 'manual_review_required'
}

export interface OfficeFinding {
  code: string
  severity: 'warning' | 'unknown' | 'blocked'
  objectId?: string
  locator?: string
  message: string
  details?: Record<string, unknown>
}

export interface OfficeCheck {
  status: 'ok' | 'warning' | 'blocked' | 'not_applicable'
  findings: OfficeFinding[]
}

export interface OfficeResult {
  schema: 'aio.p7.office.result.v1'
  package: 'aio/office'
  projectId: string
  snapshotProjectIds: {
    base: string
    copy: string | null
  }
  resultDigest: string
  documentKind: 'word' | 'excel' | 'powerpoint'
  documentId: string
  baseDigest: string
  copyDigest: string | null
  originalDocumentDigest: string
  objectLocators: string[]
  differences: OfficeDifference[]
  styleChecks: OfficeCheck
  formulaChecks: OfficeCheck
  masterChecks: OfficeCheck
  conflicts: OfficeConflict[]
  warnings: OfficeFinding[]
  limitations: ['json_comparison_only', 'native_round_trip_unproven']
  nativeRoundTripProof: 'not_proven'
  jsonComparisonOnly: true
  fidelityStatus: 'warning' | 'unknown' | 'blocked'
  writeBack: 'not_performed'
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

const HEX64 = /^[0-9a-f]{64}$/i

function snapshotContent(snapshot: OfficeSnapshot): Record<string, unknown> {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => key !== 'baseDigest'))
}

export function snapshotDigest(snapshot: OfficeSnapshot): string {
  return sha256(canonicalContent(snapshotContent(snapshot)))
}

export function officeResultDigest(result: Omit<OfficeResult, 'resultDigest'> | OfficeResult): string {
  const content = Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'resultDigest'))
  return sha256(canonicalContent(content))
}

function checkSnapshotIntegrity(label: 'base' | 'copy', snapshot: OfficeSnapshot, findings: OfficeFinding[]) {
  const computedDigest = snapshotDigest(snapshot)
  const declaredDigest = typeof snapshot.baseDigest === 'string' ? snapshot.baseDigest : null
  if (!declaredDigest || !HEX64.test(declaredDigest) || declaredDigest !== computedDigest) {
    findings.push({
      code: 'snapshot_integrity_mismatch',
      severity: 'blocked',
      locator: `${snapshot.documentKind}/${snapshot.documentId}/snapshot`,
      message: `${label} 快照声明的 baseDigest 与规范化 JSON 重算不一致或缺失，拒绝使用。`,
      details: { label, declaredBaseDigest: declaredDigest, computedDigest },
    })
  }
}

interface LocatedObject {
  objectId: string
  locator: string
  fields: Record<string, unknown>
}

function collectObjects(snapshot: OfficeSnapshot): Map<string, LocatedObject> {
  const map = new Map<string, LocatedObject>()
  if (snapshot.paragraphs) {
    for (const paragraph of snapshot.paragraphs) {
      const locator = `word/paragraph/${paragraph.objectId}`
      map.set(locator, {
        objectId: paragraph.objectId,
        locator,
        fields: { style: paragraph.style, text: paragraph.text },
      })
    }
  }
  if (snapshot.sheets) {
    for (const sheet of snapshot.sheets) {
      for (const cell of sheet.cells) {
        const locator = `excel/${sheet.sheetId}/${cell.objectId}`
        map.set(locator, {
          objectId: `${sheet.sheetId}!${cell.objectId}`,
          locator,
          fields: { value: cell.value, formula: cell.formula },
        })
      }
    }
  }
  if (snapshot.masters) {
    for (const master of snapshot.masters) {
      const locator = `powerpoint/master/${master.id}`
      map.set(locator, {
        objectId: master.id,
        locator,
        fields: { name: master.name },
      })
    }
  }
  if (snapshot.slides) {
    for (const slide of snapshot.slides) {
      const slideLocator = `powerpoint/slide/${slide.objectId}`
      map.set(slideLocator, {
        objectId: slide.objectId,
        locator: slideLocator,
        fields: { title: slide.title, masterId: slide.masterId },
      })
      for (const element of slide.elements) {
        const locator = `${slideLocator}/element/${element.objectId}`
        map.set(locator, {
          objectId: element.objectId,
          locator,
          fields: { kind: element.kind, text: element.text },
        })
      }
    }
  }
  return map
}

function valueText(value: unknown): string {
  if (value === undefined) return 'undefined'
  return canonicalContent(value)
}

function checkStyles(snapshot: OfficeSnapshot | undefined, findings: OfficeFinding[]) {
  if (snapshot?.documentKind !== 'word') return
  const defined = new Set(snapshot.styles ?? [])
  for (const paragraph of snapshot.paragraphs ?? []) {
    if (!defined.has(paragraph.style)) {
      findings.push({
        code: 'missing_style_definition',
        severity: 'warning',
        objectId: paragraph.objectId,
        locator: `word/paragraph/${paragraph.objectId}`,
        message: `段落 ${paragraph.objectId} 引用了未定义样式 ${paragraph.style}。`,
        details: { style: paragraph.style, definedStyles: [...defined] },
      })
    }
  }
}

function formulaMap(snapshot: OfficeSnapshot): Map<string, string | null> {
  const map = new Map<string, string | null>()
  for (const sheet of snapshot.sheets ?? []) {
    for (const cell of sheet.cells) {
      if (cell.formula !== null && cell.formula !== undefined) {
        map.set(`excel/${sheet.sheetId}/${cell.objectId}`, cell.formula)
      }
    }
  }
  return map
}

function checkFormulas(base: OfficeSnapshot | undefined, copy: OfficeSnapshot | undefined, findings: OfficeFinding[]) {
  if (!base && !copy) return false
  const left = base ? formulaMap(base) : new Map<string, string | null>()
  const right = copy ? formulaMap(copy) : left
  for (const locator of new Set([...left.keys(), ...right.keys()])) {
    const baseFormula = left.get(locator) ?? null
    const copyFormula = right.get(locator) ?? null
    if (baseFormula !== copyFormula) {
      findings.push({
        code: 'formula_changed',
        severity: 'blocked',
        locator,
        message: `单元格 ${locator} 公式发生变化，阻断并保留双方公式。`,
        details: { baseFormula, copyFormula },
      })
    }
  }
  return (base?.sheets?.length ?? 0) > 0 || (copy?.sheets?.length ?? 0) > 0
}

function checkMasters(snapshot: OfficeSnapshot | undefined, findings: OfficeFinding[]) {
  if (snapshot?.documentKind !== 'powerpoint') return
  const masterIds = new Set((snapshot.masters ?? []).map((master) => master.id))
  for (const slide of snapshot.slides ?? []) {
    if (!masterIds.has(slide.masterId)) {
      findings.push({
        code: 'missing_master',
        severity: 'blocked',
        objectId: slide.objectId,
        locator: `powerpoint/slide/${slide.objectId}`,
        message: `幻灯片 ${slide.objectId} 引用的母版 ${slide.masterId} 丢失。`,
        details: { masterId: slide.masterId, knownMasters: [...masterIds] },
      })
    }
  }
}

export function evaluateOffice(input: OfficeInput): OfficeResult {
  const { base, copy, options = {} } = input
  const baseDigest = snapshotDigest(base)
  const copyDigest = copy ? snapshotDigest(copy) : null
  const baseObjects = collectObjects(base)
  const copyObjects = copy ? collectObjects(copy) : new Map<string, LocatedObject>()
  const differences: OfficeDifference[] = []
  const conflicts: OfficeConflict[] = []
  const warnings: OfficeFinding[] = []
  const integrityFindings: OfficeFinding[] = []

  checkSnapshotIntegrity('base', base, integrityFindings)
  if (copy) checkSnapshotIntegrity('copy', copy, integrityFindings)
  if (copy) {
    if (copy.projectId !== base.projectId) {
      warnings.push({
        code: 'project_mismatch',
        severity: 'blocked',
        message: '基线与副本文档的 projectId 归属不一致，保持阻断。',
        details: { baseProjectId: base.projectId ?? null, copyProjectId: copy.projectId ?? null },
      })
    }
  }

  if (copy && copy.documentKind !== base.documentKind) {
    warnings.push({
      code: 'document_kind_mismatch',
      severity: 'blocked',
      message: '基线与副本文档类型不一致，保持阻断。',
      details: { baseKind: base.documentKind, copyKind: copy.documentKind },
    })
  }

  if (copy) {
    for (const locator of new Set([...baseObjects.keys(), ...copyObjects.keys()])) {
      const left = baseObjects.get(locator)
      const right = copyObjects.get(locator)
      if (!left || !right) {
        const objectId = (left ?? right)!.objectId
        const baseValue = left ? left.fields : null
        const copyValue = right ? right.fields : null
        differences.push({
          objectId,
          locator,
          field: 'presence',
          baseValue,
          copyValue,
        })
        conflicts.push({
          objectId,
          locator,
          field: 'presence',
          baseValue,
          copyValue,
          resolution: 'manual_review_required',
        })
        warnings.push({
          code: 'concurrent_edit_conflict',
          severity: 'warning',
          objectId,
          locator,
          message: `并发编辑在 ${locator} 出现对象增删差异，保留双方值等待人工复核。`,
        })
        continue
      }
      const fields = new Set([...Object.keys(left.fields), ...Object.keys(right.fields)])
      for (const field of fields) {
        const baseValue = left.fields[field]
        const copyValue = right.fields[field]
        if (valueText(baseValue) !== valueText(copyValue)) {
          differences.push({
            objectId: left.objectId,
            locator,
            field,
            baseValue,
            copyValue,
          })
          conflicts.push({
            objectId: left.objectId,
            locator,
            field,
            baseValue,
            copyValue,
            resolution: 'manual_review_required',
          })
          warnings.push({
            code: 'concurrent_edit_conflict',
            severity: 'warning',
            objectId: left.objectId,
            locator,
            message: `并发编辑在 ${locator}.${field} 产生冲突，保留双方值且不自动覆盖。`,
            details: { field, baseValue, copyValue },
          })
        }
      }
    }
  }

  const styleFindings: OfficeFinding[] = []
  checkStyles(base, styleFindings)
  checkStyles(copy, styleFindings)

  const formulaFindings: OfficeFinding[] = []
  const formulaApplicable = checkFormulas(base, copy, formulaFindings)

  const masterFindings: OfficeFinding[] = []
  checkMasters(base, masterFindings)
  checkMasters(copy, masterFindings)

  const macroFindings: OfficeFinding[] = []
  for (const [label, snapshot] of [
    ['base', base],
    ['copy', copy],
  ] as const) {
    if (!snapshot) continue
    for (const marker of snapshot.macroMarkers ?? []) {
      macroFindings.push({
        code: 'macro_marker',
        severity: 'blocked',
        locator: `${snapshot.documentKind}/${snapshot.documentId}/macro`,
        message: `${label} 快照包含宏标记 ${marker}，阻断且不执行宏。`,
        details: { label, marker },
      })
    }
    for (const link of snapshot.externalLinks ?? []) {
      macroFindings.push({
        code: 'external_link',
        severity: 'blocked',
        locator: `${snapshot.documentKind}/${snapshot.documentId}/external-link`,
        message: `${label} 快照包含外部链接 ${link}，阻断且不刷新外链。`,
        details: { label, link },
      })
    }
  }

  const optionsFindings: OfficeFinding[] = []
  if (options.nativeParserAvailable === false) {
    optionsFindings.push({
      code: 'native_parser_unavailable',
      severity: 'blocked',
      message: '原生解析不可用，仅保留 JSON 差异并标阻断，不伪造原生往返保真。',
    })
  }
  if (options.modelAvailable === false) {
    optionsFindings.push({
      code: 'model_unavailable',
      severity: 'unknown',
      message: '模型不可用，保留 JSON 矩阵与已知警告并标未知。',
    })
  }

  warnings.push(...integrityFindings, ...styleFindings, ...formulaFindings, ...masterFindings, ...macroFindings, ...optionsFindings)

  const styleChecks: OfficeCheck =
    base.documentKind === 'word' || copy?.documentKind === 'word' ? { status: styleFindings.length ? 'warning' : 'ok', findings: styleFindings } : { status: 'not_applicable', findings: [] }
  const formulaChecks: OfficeCheck = formulaApplicable ? { status: formulaFindings.length ? 'blocked' : 'ok', findings: formulaFindings } : { status: 'not_applicable', findings: [] }
  const masterChecks: OfficeCheck =
    base.documentKind === 'powerpoint' || copy?.documentKind === 'powerpoint'
      ? { status: masterFindings.length ? 'blocked' : 'ok', findings: masterFindings }
      : { status: 'not_applicable', findings: [] }

  const blocked = warnings.some((item) => item.severity === 'blocked')
  const unknown = warnings.some((item) => item.severity === 'unknown')
  const fidelityStatus: OfficeResult['fidelityStatus'] = blocked ? 'blocked' : unknown ? 'unknown' : warnings.length > 0 ? 'warning' : 'unknown'

  const result: Omit<OfficeResult, 'resultDigest'> = {
    schema: 'aio.p7.office.result.v1',
    package: 'aio/office',
    projectId: base.projectId,
    snapshotProjectIds: {
      base: base.projectId,
      copy: copy?.projectId ?? null,
    },
    documentKind: base.documentKind,
    documentId: base.documentId,
    baseDigest,
    copyDigest,
    originalDocumentDigest: base.sourceDocumentDigest,
    objectLocators: [...baseObjects.keys()].sort(),
    differences,
    styleChecks,
    formulaChecks,
    masterChecks,
    conflicts,
    warnings,
    limitations: ['json_comparison_only', 'native_round_trip_unproven'],
    nativeRoundTripProof: 'not_proven',
    jsonComparisonOnly: true,
    fidelityStatus,
    writeBack: 'not_performed',
  }
  return { ...result, resultDigest: officeResultDigest(result) }
}

export type OfficeStore = Pick<ReturnType<typeof openPackages>, 'project'>

export function createOfficePilot(store: OfficeStore) {
  function gate(project: string) {
    const binding = store.project(project).packages.find((item) => {
      if (item.digest !== officeDigest) return false
      const { manifest: parsed } = item
      return (
        parsed.publisher === 'aio' &&
        parsed.id === 'office' &&
        parsed.version === '1.0.0' &&
        parsed.hostApi === 1 &&
        parsed.contributions.some((part) => part.id === 'draft' && part.kind === 'skill') &&
        parsed.contributions.some((part) => part.id === 'inspect' && part.kind === 'command') &&
        parsed.contributions.some((part) => part.id === 'fidelity' && part.kind === 'panel') &&
        parsed.contributions.some((part) => part.id === 'word' && part.kind === 'skill') &&
        parsed.contributions.some((part) => part.id === 'excel' && part.kind === 'skill') &&
        parsed.contributions.some((part) => part.id === 'powerpoint' && part.kind === 'skill')
      )
    })
    if (!binding) throw Error('Office package is not bound to project')
  }

  function assertSnapshotOwner(project: string, label: 'base' | 'copy', snapshot: OfficeSnapshot | undefined) {
    if (!snapshot) return
    if (snapshot.projectId !== project) throw Error(`Office ${label} snapshot belongs to another project`)
  }

  function assertResultIntegrity(project: string, result: OfficeResult) {
    if (result.projectId !== project) throw Error('Office result belongs to another project')
    const ownership = result.snapshotProjectIds
    if (!ownership) throw Error('Office result snapshot ownership mismatch')
    if (ownership.base !== project) throw Error('Office result snapshot ownership mismatch')
    if (ownership.copy !== null && ownership.copy !== project) throw Error('Office result snapshot ownership mismatch')
    if ((result.copyDigest === null) !== (ownership.copy === null)) throw Error('Office result snapshot ownership mismatch')
    const declaredDigest = typeof result.resultDigest === 'string' ? result.resultDigest : null
    const computedDigest = officeResultDigest(result)
    if (!declaredDigest || !HEX64.test(declaredDigest) || declaredDigest !== computedDigest) {
      throw Error('Office result integrity mismatch')
    }
  }

  function draft(project: string, input: OfficeInput): OfficeResult {
    gate(project)
    assertSnapshotOwner(project, 'base', input.base)
    assertSnapshotOwner(project, 'copy', input.copy)
    return evaluateOffice(input)
  }

  function inspect(project: string, result: OfficeResult): OfficeResult {
    gate(project)
    assertResultIntegrity(project, result)
    return structuredClone(result)
  }

  function fidelity(project: string, result: OfficeResult) {
    gate(project)
    assertResultIntegrity(project, result)
    return {
      schema: 'aio.p7.office.fidelity.v1' as const,
      documentKind: result.documentKind,
      documentId: result.documentId,
      baseDigest: result.baseDigest,
      copyDigest: result.copyDigest,
      originalDocumentDigest: result.originalDocumentDigest,
      styleChecks: structuredClone(result.styleChecks),
      formulaChecks: structuredClone(result.formulaChecks),
      masterChecks: structuredClone(result.masterChecks),
      conflicts: structuredClone(result.conflicts),
      warnings: structuredClone(result.warnings),
      limitations: [...result.limitations],
      nativeRoundTripProof: result.nativeRoundTripProof,
      jsonComparisonOnly: result.jsonComparisonOnly,
      fidelityStatus: result.fidelityStatus,
      writeBack: result.writeBack,
    }
  }

  function exportResult(project: string, result: OfficeResult) {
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
    digest: officeDigest,
    manifest,
    draft,
    inspect,
    fidelity,
    exportResult,
  }
}
