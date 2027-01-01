import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import {
  canonicalJson,
  type ExternalConfigApplyInput,
  type ExternalConfigApplyResult,
  type ExternalConfigConflict,
  type ExternalConfigConflictType,
  type ExternalConfigMode,
  type ExternalConfigPlan,
  type ExternalConfigResource,
  parseExternalConfigApplyInput,
} from '../../contracts/plugins/platform-workflows'

type JsonObject = Record<string, unknown>
const MISSING = Symbol('missing')

function digestOf(value: unknown) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
}

function isPlainObject(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function requireObject(value: unknown, field: string): JsonObject {
  if (!isPlainObject(value)) throw TypeError('Invalid ' + field)
  return value
}

function flatten(value: unknown, prefix = '', out: Map<string, unknown> = new Map()): Map<string, unknown> {
  if (isPlainObject(value) && Object.keys(value).length) {
    for (const key of Object.keys(value).sort()) flatten(value[key], prefix ? prefix + '.' + key : key, out)
  } else if (prefix) {
    out.set(prefix, value)
  }
  return out
}

function same(a: unknown, b: unknown): boolean {
  if (a === MISSING || b === MISSING) return a === b
  try {
    return canonicalJson(a) === canonicalJson(b)
  } catch {
    return Object.is(a, b)
  }
}

function getPath(value: unknown, path: string): unknown {
  const parts = path.split('.')
  let current: unknown = value
  for (const part of parts) {
    if (!isPlainObject(current) || !Object.hasOwn(current, part)) return MISSING
    current = current[part]
  }
  return current
}

function setPath(target: JsonObject, path: string, value: unknown, action: 'set' | 'delete'): void {
  const parts = path.split('.')
  let current: Record<string, unknown> = target
  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index]
    const next = current[part]
    if (!isPlainObject(next)) {
      if (action === 'delete') return
      current[part] = {}
    }
    current = current[part] as Record<string, unknown>
  }
  const last = parts[parts.length - 1]
  if (action === 'delete') delete current[last]
  else current[last] = value
}

function conflictTypeFor(observed: unknown, installed: unknown): ExternalConfigConflictType {
  if (observed === MISSING) return 'user_removed'
  if (observed !== MISSING && installed !== MISSING) {
    const observedArray = Array.isArray(observed)
    const installedArray = Array.isArray(installed)
    if (observedArray !== installedArray) return 'type_mismatch'
    if (typeof observed !== typeof installed && !(observedArray && installedArray)) return 'type_mismatch'
    if (!observedArray && isPlainObject(observed) !== isPlainObject(installed)) return 'type_mismatch'
  }
  return 'user_modified'
}

export function planMerge(baseInput: unknown, installedInput: unknown, observedInput: unknown): ExternalConfigPlan {
  const base = requireObject(baseInput, 'base')
  const installed = requireObject(installedInput, 'installed')
  const observed = requireObject(observedInput, 'observed')
  const baseFlat = flatten(base)
  const installedFlat = flatten(installed)
  const observedFlat = flatten(observed)
  const paths = [...new Set([...baseFlat.keys(), ...installedFlat.keys(), ...observedFlat.keys()])].sort()
  const applicable: ExternalConfigPlan['applicable'] = []
  const conflicts: ExternalConfigConflict[] = []
  const merged = JSON.parse(canonicalJson(observed)) as JsonObject

  for (const path of paths) {
    const baseValue = baseFlat.has(path) ? baseFlat.get(path) : MISSING
    const installedValue = installedFlat.has(path) ? installedFlat.get(path) : MISSING
    const observedValue = observedFlat.has(path) ? observedFlat.get(path) : MISSING
    const packageOwned = baseFlat.has(path) || installedFlat.has(path)
    const packageChanged = !same(installedValue, baseValue)
    if (!packageOwned) {
      // Third-party fields in the observed file are never removed or overwritten.
      continue
    }
    if (!packageChanged) {
      if (!same(observedValue, installedValue)) {
        conflicts.push({
          path,
          type: conflictTypeFor(observedValue, installedValue),
          base: baseValue === MISSING ? null : baseValue,
          installed: installedValue === MISSING ? null : installedValue,
          observed: observedValue === MISSING ? null : observedValue,
          message: 'Observed user modification preserved: ' + path,
        })
      }
      continue
    }
    if (same(observedValue, installedValue)) continue
    if (same(observedValue, baseValue)) {
      if (installedValue === MISSING) applicable.push({ path, action: 'delete' })
      else applicable.push({ path, action: 'set', value: installedValue })
      continue
    }
    conflicts.push({
      path,
      type: conflictTypeFor(observedValue, installedValue),
      base: baseValue === MISSING ? null : baseValue,
      installed: installedValue === MISSING ? null : installedValue,
      observed: observedValue === MISSING ? null : observedValue,
      message: 'Conflict preserved observed value: ' + path,
    })
  }
  for (const change of applicable) {
    if (change.action === 'set') setPath(merged, change.path, change.value, 'set')
    else setPath(merged, change.path, undefined, 'delete')
  }
  return {
    applicable,
    conflicts,
    merged,
    baseDigest: digestOf(base),
    installedDigest: digestOf(installed),
    observedDigest: digestOf(observed),
  }
}

export function validateTargetPath(targetPath: string, allowedRoots: readonly string[]): string {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0') || !isAbsolute(targetPath)) {
    throw Error('External config target path is not allowed')
  }
  if (!Array.isArray(allowedRoots) || !allowedRoots.length) throw Error('External config target path is not allowed')
  const resolved = resolve(targetPath)
  for (const rootInput of allowedRoots) {
    if (typeof rootInput !== 'string' || !rootInput.trim() || !isAbsolute(rootInput)) continue
    const root = resolve(rootInput)
    const rel = relative(root, resolved)
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return resolved
  }
  throw Error('External config target path is not allowed')
}

export function observedDigestOf(value: unknown): string {
  return digestOf(value)
}

export function readObservedJson(targetPath: string): unknown {
  const raw = readFileSync(targetPath, 'utf8')
  try {
    return JSON.parse(raw)
  } catch {
    throw Error('Observed external config is not valid JSON')
  }
}

function desiredForMode(mode: ExternalConfigMode, installed: JsonObject): JsonObject {
  return mode === 'uninstall' ? {} : installed
}

export function applyMerge(input: ExternalConfigApplyInput): ExternalConfigApplyResult {
  const value = parseExternalConfigApplyInput(input)
  const targetPath = validateTargetPath(value.targetPath, value.allowedRoots)
  const mode = value.mode ?? 'upgrade'
  const base = requireObject(value.base, 'base')
  const installed = requireObject(value.installed, 'installed')
  const desired = desiredForMode(mode, installed)
  const plan = planMerge(base, desired, value.observed)
  const recordBase = (resourceId: string, userTakeover: boolean, writtenDigest: string | null): ExternalConfigResource => ({
    resourceId,
    targetPath,
    format: 'json',
    baseDigest: plan.baseDigest,
    baseJson: canonicalJson(base),
    installedDigest: digestOf(desired),
    installedJson: canonicalJson(desired),
    lastWrittenDigest: writtenDigest,
    userTakeover,
  })
  const currentExists = existsSync(targetPath)
  let currentValue: unknown = {}
  let currentDigest: string | null = null
  if (currentExists) {
    try {
      currentValue = readObservedJson(targetPath)
      currentDigest = digestOf(currentValue)
    } catch {
      currentDigest = null
    }
  }
  const takeover = value.userTakeover === true
  if (takeover) {
    const conflict: ExternalConfigConflict = {
      path: '',
      type: 'user_takeover',
      base,
      installed: desired,
      observed: currentValue,
      message: 'User takeover is active; external config was not changed',
    }
    return {
      projectId: value.projectId,
      resourceId: value.resourceId,
      status: 'takeover',
      applied: false,
      plan: { ...plan, conflicts: [...plan.conflicts, conflict] },
      resource: recordBase(value.resourceId, true, currentDigest),
      conflicts: [...plan.conflicts, conflict],
    }
  }
  const readDigest = digestOf(value.observed)
  const liveDigest = currentExists ? currentDigest : readDigest
  if (liveDigest !== value.observedDigest || readDigest !== value.observedDigest) {
    const conflict: ExternalConfigConflict = {
      path: '',
      type: 'concurrent_modification',
      base,
      installed: desired,
      observed: currentValue,
      message: 'Observed external config changed since it was read',
    }
    return {
      projectId: value.projectId,
      resourceId: value.resourceId,
      status: 'conflict',
      applied: false,
      plan: { ...plan, conflicts: [...plan.conflicts, conflict] },
      resource: recordBase(value.resourceId, true, currentDigest),
      conflicts: [...plan.conflicts, conflict],
    }
  }
  if (!plan.applicable.length) {
    const conflicts = [...plan.conflicts]
    for (const path of flatten(currentValue).keys()) {
      if (!flatten(base).has(path) && !flatten(desired).has(path) && !conflicts.some((item) => item.path === path)) {
        conflicts.push({ path, type: 'third_party_preserved', base: null, installed: null, observed: getPath(currentValue, path) ?? null, message: 'Third-party field preserved: ' + path })
      }
    }
    return {
      projectId: value.projectId,
      resourceId: value.resourceId,
      status: plan.conflicts.some((item) => item.type !== 'user_modified') ? 'conflict' : 'unchanged',
      applied: false,
      plan: { ...plan, conflicts },
      resource: recordBase(
        value.resourceId,
        plan.conflicts.some((item) => item.type !== 'user_modified'),
        currentDigest,
      ),
      conflicts,
    }
  }
  const merged = plan.merged
  const mergedDigest = digestOf(merged)
  const tempPath = targetPath + '.' + process.pid + '.' + Date.now() + '.tmp'
  try {
    mkdirSync(dirname(targetPath), { recursive: true })
    writeFileSync(tempPath, canonicalJson(merged) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameSync(tempPath, targetPath)
  } catch {
    try {
      rmSync(tempPath, { force: true })
    } catch {
      /* temp cleanup best effort */
    }
    const conflict: ExternalConfigConflict = {
      path: '',
      type: 'concurrent_modification',
      base,
      installed: desired,
      observed: currentValue,
      message: 'Atomic external config write failed; original file preserved',
    }
    return {
      projectId: value.projectId,
      resourceId: value.resourceId,
      status: 'conflict',
      applied: false,
      plan: { ...plan, conflicts: [...plan.conflicts, conflict] },
      resource: recordBase(value.resourceId, true, currentDigest),
      conflicts: [...plan.conflicts, conflict],
    }
  }
  return {
    projectId: value.projectId,
    resourceId: value.resourceId,
    status: 'applied',
    applied: true,
    plan,
    resource: recordBase(value.resourceId, plan.conflicts.length > 0, mergedDigest),
    conflicts: plan.conflicts,
  }
}
