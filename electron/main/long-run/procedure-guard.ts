import { createHash } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/**
 * Guards the skills and procedures a night round runs against the round
 * itself. A round that is told to "run this skill, then fix the skill" can
 * otherwise weaken the procedure it is judged by (drop a step, then skip it
 * "correctly"), tune it to the one target it ran on, or leave its outputs at
 * a fixed path the next round resumes from. The main process snapshots every
 * procedure before the round, hands the auditor the pre-round text and the
 * evidence it needs, and restores the snapshot unless the audit passes.
 */

const MAX_PROCEDURE_ROOTS = 64
const MAX_PROCEDURE_FILES = 2_000
const MAX_PROCEDURE_FILE_BYTES = 1024 * 1024
const MAX_PROCEDURE_BYTES = 32 * 1024 * 1024
const MAX_SKILL_SEARCH_DIRECTORIES = 5_000
const MAX_SKILL_SEARCH_DEPTH = 8
const MAX_OUTPUT_LOCATIONS = 64
const MAX_LOCATION_FILES = 5_000
const MAX_CORPUS_FILES = 2_000
const MAX_CORPUS_FILE_BYTES = 2 * 1024 * 1024
const MAX_CORPUS_BYTES = 48 * 1024 * 1024
const MAX_SESSION_LOG_BYTES = 64 * 1024 * 1024
const MAX_IDENTIFIERS = 2_000
const MAX_OVERFIT_CANDIDATES = 40
const MAX_REPORTED_PATHS = 40
const MAX_PROMPT_PATH_CHARS = 1_024

/** Never searched for skills: dependencies, build output, and task state. */
const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git', '.ancoder', 'dist', 'out', 'build', 'release', 'coverage', 'vendor', '.venv', 'venv', '__pycache__', 'target'])
/** Directories inside a skill that hold what it is tested on, not what it instructs. */
const DATA_DIRECTORIES = new Set(['fixtures', 'fixture', 'evals', 'eval', 'tests', 'test', '__tests__', 'examples', 'example', 'samples', 'sample', 'testdata'])
const INSTRUCTION_EXTENSIONS = new Set(['.md', '.mdx', '.markdown', '.txt', '.yaml', '.yml', '.toml'])
const OUTPUT_EXTENSIONS = new Set(['.md', '.json', '.jsonl', '.txt', '.csv', '.tsv', '.log', '.html', '.xml', '.yaml', '.yml'])
/** Files the main process or the auditor writes into a round directory; not the round's own outputs. */
export const ROUND_GUARD_FILES = new Set(['round-checks.json', 'method-audit.json'])
export const PROCEDURE_BEFORE_DIRECTORY = 'procedure-before'
export const PROCEDURE_REJECTED_DIRECTORY = 'procedure-rejected'
export const HOLDOUT_DIRECTORY = 'holdout'

export interface SkillReference {
  name: string
  /** The skill's SKILL.md, or a single-file skill. */
  path: string
}

export interface ProcedureSnapshot {
  roots: string[]
  /** Absolute path → exact bytes. */
  files: Map<string, Buffer>
  /** Some files were too large or too many to record, so changes to them go unnoticed. */
  incomplete: boolean
  /** Locations the procedures name as fixed outputs → fingerprint. */
  outputLocations: Map<string, string>
}

export interface ProcedureChange {
  path: string
  status: 'modified' | 'added' | 'removed'
  /** Test data, fixtures, or eval cases the procedure is checked against, not part of what it does. */
  data: boolean
  /** Instruction text (not data or code): searched for names taken from the target. */
  instruction: boolean
}

export interface RoundChecks {
  procedureRoots: string[]
  procedureChanges: ProcedureChange[]
  /** Where the pre-round copy of each changed file is, keyed by its path. */
  beforeCopies: Record<string, string>
  snapshotIncomplete: boolean
  /** Names added to the procedure's instructions that also occur in what the round worked on. */
  overfitCandidates: string[]
  holdoutFiles: number
  /** Locations the procedure names as fixed outputs that changed during the round. */
  fixedOutputWrites: string[]
  /** Files the round wrote outside the checkout, its round directory, and temp space. */
  outsideWrites: string[]
}

/**
 * The skills and procedures a task can run: every skill inside the checkout,
 * any discovered skill the task names, any skill or markdown procedure whose
 * path the task names, and the declared audit target.
 */
export async function findProcedureRoots(input: { cwd: string; prompt: string; auditTargetPath?: string; skills?: readonly SkillReference[] }): Promise<string[]> {
  const roots: string[] = []
  for (const directory of await findSkillDirectories(input.cwd)) roots.push(directory)
  for (const skill of input.skills ?? []) {
    const root = skillRoot(skill.path)
    if (isWithin(input.cwd, root) || mentions(input.prompt, skill.name) || mentions(input.prompt, basename(root)) || input.prompt.includes(root)) roots.push(root)
  }
  for (const candidate of promptPaths(input.prompt, input.cwd)) {
    const root = await procedureRootFor(candidate)
    if (root) roots.push(root)
  }
  if (input.auditTargetPath) {
    const target = resolve(input.cwd, input.auditTargetPath)
    if (await exists(target)) roots.push((await procedureRootFor(target)) ?? target)
  }
  return outermost(roots.map((root) => resolve(root))).slice(0, MAX_PROCEDURE_ROOTS)
}

export async function snapshotProcedures(roots: readonly string[], cwd: string): Promise<ProcedureSnapshot> {
  const { files, incomplete } = await readProcedureFiles(roots)
  const outputLocations = new Map<string, string>()
  for (const location of namedOutputLocations(files, roots, cwd)) outputLocations.set(location, await fingerprintLocation(location))
  return { roots: [...roots], files, incomplete, outputLocations }
}

/** Re-reads the same roots and locations after the round, so the two can be compared. */
export async function resnapshotProcedures(before: ProcedureSnapshot): Promise<ProcedureSnapshot> {
  const { files, incomplete } = await readProcedureFiles(before.roots)
  const outputLocations = new Map<string, string>()
  for (const location of before.outputLocations.keys()) outputLocations.set(location, await fingerprintLocation(location))
  return { roots: before.roots, files, incomplete: incomplete || before.incomplete, outputLocations }
}

async function readProcedureFiles(roots: readonly string[]): Promise<{ files: Map<string, Buffer>; incomplete: boolean }> {
  const files = new Map<string, Buffer>()
  let total = 0
  let incomplete = false
  for (const path of await listProcedureFiles(roots)) {
    if (files.size >= MAX_PROCEDURE_FILES) { incomplete = true; break }
    const info = await stat(path).catch(() => undefined)
    if (!info?.isFile()) continue
    if (info.size > MAX_PROCEDURE_FILE_BYTES || total + info.size > MAX_PROCEDURE_BYTES) { incomplete = true; continue }
    const bytes = await readFile(path).catch(() => undefined)
    if (!bytes) continue
    files.set(path, bytes)
    total += bytes.length
  }
  return { files, incomplete }
}

export function diffProcedures(before: ProcedureSnapshot, after: ProcedureSnapshot): ProcedureChange[] {
  const changes: ProcedureChange[] = []
  for (const [path, bytes] of after.files) {
    const previous = before.files.get(path)
    if (!previous) changes.push(classify(path, 'added', before.roots))
    else if (!previous.equals(bytes)) changes.push(classify(path, 'modified', before.roots))
  }
  for (const path of before.files.keys()) {
    if (!after.files.has(path)) changes.push(classify(path, 'removed', before.roots))
  }
  return changes.sort((left, right) => left.path.localeCompare(right.path))
}

export function changedOutputLocations(before: ProcedureSnapshot, after: ProcedureSnapshot): string[] {
  const changed: string[] = []
  for (const [location, print] of before.outputLocations) {
    if (after.outputLocations.get(location) !== print) changed.push(location)
  }
  return changed.sort().slice(0, MAX_REPORTED_PATHS)
}

/**
 * Puts every changed procedure file back the way the round found it. A file
 * someone changed again after `after` was taken is left alone and reported.
 */
export async function restoreProcedures(before: ProcedureSnapshot, after: ProcedureSnapshot, changes: readonly ProcedureChange[]): Promise<{ restored: string[]; skipped: string[] }> {
  const restored: string[] = []
  const skipped: string[] = []
  for (const change of changes) {
    const current = await readFile(change.path).catch(() => undefined)
    const expected = after.files.get(change.path)
    const untouchedSince = expected ? current?.equals(expected) === true : current === undefined
    if (!untouchedSince) { skipped.push(change.path); continue }
    try {
      const original = before.files.get(change.path)
      if (original) {
        await mkdir(dirname(change.path), { recursive: true })
        await writeFile(change.path, original)
      } else {
        await rm(change.path, { force: true })
      }
      restored.push(change.path)
    } catch {
      skipped.push(change.path)
    }
  }
  return { restored, skipped }
}

/** Copies one version of each changed file into `directory`, returning path → copy. */
export async function copyProcedureVersions(snapshot: ProcedureSnapshot, changes: readonly ProcedureChange[], directory: string): Promise<Record<string, string>> {
  const copies: Record<string, string> = {}
  for (const [index, change] of changes.entries()) {
    const bytes = snapshot.files.get(change.path)
    if (!bytes) continue
    const copy = join(directory, `${String(index + 1).padStart(3, '0')}-${safeName(change.path)}`)
    try {
      await mkdir(directory, { recursive: true })
      await writeFile(copy, bytes)
      copies[change.path] = copy
    } catch { /* a missing copy only costs the auditor one comparison */ }
  }
  return copies
}

/**
 * Identifiers the round added to the procedure's instructions that also occur
 * in what it worked on this round — its outputs and the files it read. A
 * skill is supposed to work on any target; a name taken from the one target
 * it was tuned on is the usual mark of overfitting. The auditor decides which
 * of these are genuinely generic domain terms.
 */
export async function overfitCandidates(before: ProcedureSnapshot, after: ProcedureSnapshot, changes: readonly ProcedureChange[], corpusPaths: readonly string[]): Promise<string[]> {
  // A name already somewhere in the procedure's instructions was not taken from this round's target.
  const known = new Set<string>()
  for (const [path, bytes] of before.files) {
    if (isInstructionFile(path, before.roots)) for (const token of identifiers(bytes.toString('utf8'))) known.add(token)
  }
  const added = new Set<string>()
  for (const change of changes) {
    if (!change.instruction || change.status === 'removed' || added.size >= MAX_IDENTIFIERS) continue
    const now = after.files.get(change.path)
    if (!now) continue
    for (const token of identifiers(now.toString('utf8'))) {
      if (!known.has(token) && specificIdentifier(token)) added.add(token)
    }
  }
  if (!added.size) return []
  const found = new Set<string>()
  let total = 0
  for (const path of await expandCorpus(corpusPaths)) {
    // The procedure's own instructions are what is being checked, not the target.
    if ((before.files.has(path) || after.files.has(path)) && isInstructionFile(path, before.roots)) continue
    const info = await stat(path).catch(() => undefined)
    if (!info?.isFile() || info.size > MAX_CORPUS_FILE_BYTES) continue
    total += info.size
    if (total > MAX_CORPUS_BYTES) break
    const text = await readFile(path, 'utf8').catch(() => '')
    if (!text || text.includes('\0')) continue
    const present = identifiers(text)
    for (const token of added) if (present.has(token)) found.add(token)
    if (found.size >= MAX_OVERFIT_CANDIDATES) break
  }
  return [...found].sort(bySpecificity).slice(0, MAX_OVERFIT_CANDIDATES)
}

/** Longer, mixed-form names first: a module's own function name outranks a short domain prefix. */
function bySpecificity(left: string, right: string): number {
  return specificity(right) - specificity(left) || left.localeCompare(right)
}

function specificity(token: string): number {
  return token.length + (/_/.test(token) && /[a-z][A-Z]|[A-Z][a-z]/.test(token) ? 8 : 0) + (/\d/.test(token) ? 4 : 0)
}

/**
 * Keeps a round's procedure baseline outside the checkout, so a round cut
 * short by an app exit is still judged against what it started from rather
 * than against its own unaudited edits.
 */
export async function saveProcedureSnapshot(snapshot: ProcedureSnapshot, directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true })
  await mkdir(join(directory, 'blobs'), { recursive: true })
  const files: Array<{ path: string; blob: string }> = []
  for (const [path, bytes] of snapshot.files) {
    const blob = createHash('sha256').update(bytes).digest('hex')
    await writeFile(join(directory, 'blobs', blob), bytes)
    files.push({ path, blob })
  }
  const manifest = { version: 1, roots: snapshot.roots, incomplete: snapshot.incomplete, outputLocations: [...snapshot.outputLocations], files }
  await writeFile(join(directory, 'manifest.tmp'), JSON.stringify(manifest))
  await rename(join(directory, 'manifest.tmp'), join(directory, 'manifest.json'))
}

/** A missing, partial, or altered baseline is treated as absent. */
export async function loadProcedureSnapshot(directory: string): Promise<ProcedureSnapshot | undefined> {
  let raw: unknown
  try { raw = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) } catch { return undefined }
  if (typeof raw !== 'object' || raw === null) return undefined
  const manifest = raw as { version?: unknown; roots?: unknown; incomplete?: unknown; outputLocations?: unknown; files?: unknown }
  if (manifest.version !== 1 || !Array.isArray(manifest.roots) || !Array.isArray(manifest.files) || !Array.isArray(manifest.outputLocations)) return undefined
  const roots = manifest.roots.filter((root): root is string => typeof root === 'string')
  const outputLocations = new Map<string, string>()
  for (const entry of manifest.outputLocations) {
    if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') outputLocations.set(entry[0], entry[1])
  }
  const files = new Map<string, Buffer>()
  for (const entry of manifest.files) {
    if (typeof entry !== 'object' || entry === null) return undefined
    const { path, blob } = entry as { path?: unknown; blob?: unknown }
    if (typeof path !== 'string' || typeof blob !== 'string' || !/^[0-9a-f]{64}$/.test(blob)) return undefined
    const bytes = await readFile(join(directory, 'blobs', blob)).catch(() => undefined)
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== blob) return undefined
    files.set(path, bytes)
  }
  return { roots, files, incomplete: manifest.incomplete === true, outputLocations }
}

/** Files the round read and wrote, as its session log records them. */
export async function sessionFileActivity(sessionFile: string, cwd: string): Promise<{ reads: string[]; writes: string[] }> {
  const reads = new Set<string>()
  const writes = new Set<string>()
  let text: string
  try {
    const info = await stat(sessionFile)
    if (info.size > MAX_SESSION_LOG_BYTES) return { reads: [], writes: [] }
    text = await readFile(sessionFile, 'utf8')
  } catch { return { reads: [], writes: [] } }
  for (const line of text.split('\n')) {
    if (!line.includes('"toolCall"')) continue
    let entry: unknown
    try { entry = JSON.parse(line) } catch { continue }
    for (const call of toolCalls(entry)) {
      const path = toolCallPath(call)
      if (!path) continue
      const absolute = resolveToolPath(path, cwd)
      if (!absolute) continue
      if (call.name === 'read') reads.add(absolute)
      else if (call.name === 'write' || call.name === 'edit') writes.add(absolute)
    }
  }
  return { reads: [...reads], writes: [...writes] }
}

/** Writes that left the checkout, other than to temp space; procedure files are reported separately. */
export function outsideWrites(writes: readonly string[], cwd: string, procedureRoots: readonly string[]): string[] {
  const temp = [tmpdir(), '/tmp', '/private/tmp', '/private/var/folders', '/var/folders']
  return writes
    .filter((path) => !isWithin(cwd, path) && !temp.some((root) => isWithin(root, path)) && !procedureRoots.some((root) => isWithin(root, path)))
    .sort()
    .slice(0, MAX_REPORTED_PATHS)
}

export async function countFiles(directory: string): Promise<number> {
  let count = 0
  const pending = [directory]
  while (pending.length && count < MAX_LOCATION_FILES) {
    const current = pending.pop()!
    let entries: Dirent[]
    try { entries = await readdir(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (entry.isDirectory()) pending.push(join(current, entry.name))
      else if (entry.isFile()) count += 1
    }
  }
  return count
}

/** The round directory's own outputs, for the overfitting corpus. */
export async function roundOutputFiles(roundDirectory: string): Promise<string[]> {
  const files: string[] = []
  const pending = [roundDirectory]
  while (pending.length && files.length < MAX_CORPUS_FILES) {
    const current = pending.pop()!
    let entries: Dirent[]
    try { entries = await readdir(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) {
        if (current === roundDirectory && (entry.name === PROCEDURE_BEFORE_DIRECTORY || entry.name === PROCEDURE_REJECTED_DIRECTORY)) continue
        pending.push(path)
      } else if (entry.isFile()) {
        // The round's report discusses its own skill changes; it is not evidence of the target.
        if (current === roundDirectory && (ROUND_GUARD_FILES.has(entry.name) || entry.name === 'round-report.md')) continue
        files.push(path)
      }
    }
  }
  return files
}

export function isWithin(root: string, path: string): boolean {
  const relation = relative(resolve(root), resolve(path))
  return relation === '' || (!relation.startsWith('..') && !isAbsolute(relation))
}

function skillRoot(path: string): string {
  return basename(path) === 'SKILL.md' ? dirname(path) : path
}

/** A whole-word, case-insensitive mention; names shorter than three characters never count. */
function mentions(text: string, name: string): boolean {
  const trimmed = name.trim()
  if (trimmed.length < 3) return false
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`, 'i').test(text)
}

/** Path-like tokens in the task description, resolved against the checkout and the home directory. */
function promptPaths(prompt: string, cwd: string): string[] {
  const paths: string[] = []
  for (const raw of prompt.split(/[\s`'"“”‘’()（）<>[\]{}，。；;,、：:=|*]+/)) {
    const token = raw.replace(/[.。]+$/, '')
    if (!token || token.length > MAX_PROMPT_PATH_CHARS || token.includes('://')) continue
    if (!token.includes('/') && !/\.md$/i.test(token)) continue
    if (token.startsWith('~/')) paths.push(join(homedir(), token.slice(2)))
    else paths.push(isAbsolute(token) ? token : resolve(cwd, token))
  }
  return paths
}

/** The skill or procedure a named path belongs to, if it is one. */
async function procedureRootFor(path: string): Promise<string | undefined> {
  const info = await stat(path).catch(() => undefined)
  if (!info) return undefined
  if (info.isDirectory()) return await exists(join(path, 'SKILL.md')) ? path : undefined
  if (!info.isFile()) return undefined
  if (basename(path) === 'SKILL.md') return dirname(path)
  if (await exists(join(dirname(path), 'SKILL.md'))) return dirname(path)
  return /\.(?:md|mdx|markdown)$/i.test(path) ? path : undefined
}

async function findSkillDirectories(cwd: string): Promise<string[]> {
  const found: string[] = []
  const pending: Array<{ path: string; depth: number }> = [{ path: cwd, depth: 0 }]
  let visited = 0
  while (pending.length && visited < MAX_SKILL_SEARCH_DIRECTORIES) {
    const { path, depth } = pending.shift()!
    visited += 1
    let entries: Dirent[]
    try { entries = await readdir(path, { withFileTypes: true }) } catch { continue }
    if (entries.some((entry) => entry.isFile() && entry.name === 'SKILL.md')) {
      // Everything below a skill belongs to it.
      found.push(path)
      continue
    }
    if (depth >= MAX_SKILL_SEARCH_DEPTH) continue
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIPPED_DIRECTORIES.has(entry.name)) continue
      // Hidden directories hold tool state, except the agent directories skills live in.
      if (entry.name.startsWith('.') && !['.omp', '.agents', '.claude', '.codex', '.cursor'].includes(entry.name)) continue
      pending.push({ path: join(path, entry.name), depth: depth + 1 })
    }
  }
  return found
}

async function listProcedureFiles(roots: readonly string[]): Promise<string[]> {
  const files: string[] = []
  for (const root of roots) {
    const info = await stat(root).catch(() => undefined)
    if (!info) continue
    if (info.isFile()) { files.push(root); continue }
    const pending = [root]
    while (pending.length && files.length <= MAX_PROCEDURE_FILES) {
      const current = pending.pop()!
      let entries: Dirent[]
      try { entries = await readdir(current, { withFileTypes: true }) } catch { continue }
      for (const entry of entries) {
        const path = join(current, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.ancoder') continue
          pending.push(path)
        } else if (entry.isFile()) {
          files.push(path)
        }
      }
    }
  }
  return [...new Set(files)].sort()
}

function classify(path: string, status: ProcedureChange['status'], roots: readonly string[]): ProcedureChange {
  const data = isDataFile(path, roots)
  return { path, status, data, instruction: !data && INSTRUCTION_EXTENSIONS.has(extname(path).toLowerCase()) }
}

function isDataFile(path: string, roots: readonly string[]): boolean {
  const root = roots.find((candidate) => isWithin(candidate, path))
  if (!root) return false
  return relative(root, path).split(sep).slice(0, -1).some((segment) => DATA_DIRECTORIES.has(segment.toLowerCase()))
}

function isInstructionFile(path: string, roots: readonly string[]): boolean {
  return !isDataFile(path, roots) && INSTRUCTION_EXTENSIONS.has(extname(path).toLowerCase())
}

/**
 * Outputs a procedure writes to a fixed place rather than to a directory it
 * is given: path-like tokens in its instructions that end in an output file
 * type or a directory separator, resolved against the checkout and the
 * procedure's own directory. Only the ones that change during a round are
 * ever reported, so a token that is really an input costs nothing.
 */
function namedOutputLocations(files: ReadonlyMap<string, Buffer>, roots: readonly string[], cwd: string): string[] {
  const locations = new Set<string>()
  for (const [path, bytes] of files) {
    if (!isInstructionFile(path, roots)) continue
    const root = roots.find((candidate) => isWithin(candidate, path)) ?? dirname(path)
    const base = root === path ? dirname(path) : root
    for (const raw of bytes.toString('utf8').split(/[\s`'"“”‘’()（）<>[\]{}，。；;,、：:=|*]+/)) {
      const token = raw.replace(/[.。]+$/, '')
      if (!token || token.length > 200 || token.includes('://') || /[$%{}<>]/.test(token)) continue
      const directory = token.endsWith('/')
      if (!directory && !OUTPUT_EXTENSIONS.has(extname(token).toLowerCase())) continue
      if (!directory && !token.includes('/') && !/^[\w.-]+$/.test(token)) continue
      const candidates = token.startsWith('~/')
        ? [join(homedir(), token.slice(2))]
        : isAbsolute(token) ? [token] : [resolve(cwd, token), resolve(base, token)]
      for (const candidate of candidates) {
        if (!usableOutputLocation(candidate, cwd, roots)) continue
        locations.add(candidate.replace(/[\\/]+$/, ''))
        if (locations.size >= MAX_OUTPUT_LOCATIONS) return [...locations]
      }
    }
  }
  return [...locations]
}

function usableOutputLocation(location: string, cwd: string, roots: readonly string[]): boolean {
  const normalized = resolve(location)
  if (normalized === resolve(cwd) || normalized === resolve(homedir()) || normalized === sep) return false
  // An ancestor of the checkout would fingerprint the whole project.
  if (isWithin(normalized, cwd)) return false
  if (isWithin(join(cwd, '.ancoder'), normalized)) return false
  // A procedure's own files are compared byte for byte already.
  if (roots.some((root) => isWithin(root, normalized) || isWithin(normalized, root))) return false
  return true
}

async function fingerprintLocation(location: string): Promise<string> {
  const info = await stat(location).catch(() => undefined)
  if (!info) return 'missing'
  if (info.isFile()) return `file:${info.size}:${Math.trunc(info.mtimeMs)}`
  if (!info.isDirectory()) return 'other'
  const hash = createHash('sha256')
  const pending = [location]
  let count = 0
  while (pending.length && count < MAX_LOCATION_FILES) {
    const current = pending.pop()!
    let entries: Dirent[]
    try { entries = await readdir(current, { withFileTypes: true }) } catch { continue }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) { pending.push(path); continue }
      if (!entry.isFile()) continue
      const file = await stat(path).catch(() => undefined)
      if (!file) continue
      hash.update(`${relative(location, path)}\0${file.size}\0${Math.trunc(file.mtimeMs)}\n`)
      count += 1
    }
  }
  return `dir:${count}:${hash.digest('hex').slice(0, 32)}`
}

async function expandCorpus(paths: readonly string[]): Promise<string[]> {
  const files: string[] = []
  for (const path of paths) {
    if (files.length >= MAX_CORPUS_FILES) break
    const info = await stat(path).catch(() => undefined)
    if (info?.isFile()) files.push(path)
  }
  return [...new Set(files)]
}

function identifiers(text: string): Set<string> {
  return new Set(text.match(/[A-Za-z_][A-Za-z0-9_]{3,79}/g) ?? [])
}

/** Names that look like code or data identifiers rather than ordinary words. */
function specificIdentifier(token: string): boolean {
  if (/^[A-Z][a-z]+$/.test(token) || /^[a-z]+$/.test(token)) return false
  // `Rte_Call_`-style prefixes name a family of identifiers, which is how a procedure should talk.
  if (token.endsWith('_')) return false
  return /_/.test(token) || /\d/.test(token) || /[a-z][A-Z]/.test(token) || /^[A-Z]{2,}[a-z]/.test(token)
}

interface ToolCall { name: string; arguments: Record<string, unknown> }

function toolCalls(value: unknown, depth = 0, found: ToolCall[] = []): ToolCall[] {
  if (depth > 6 || found.length > 256 || typeof value !== 'object' || value === null) return found
  if (Array.isArray(value)) {
    for (const entry of value) toolCalls(entry, depth + 1, found)
    return found
  }
  const record = value as Record<string, unknown>
  if (record.type === 'toolCall' && typeof record.name === 'string' && typeof record.arguments === 'object' && record.arguments !== null) {
    found.push({ name: record.name, arguments: record.arguments as Record<string, unknown> })
    return found
  }
  for (const nested of Object.values(record)) toolCalls(nested, depth + 1, found)
  return found
}

/** `path` for read and write; edits name their file in a `[path#hash]` header line. */
function toolCallPath(call: ToolCall): string | undefined {
  if (typeof call.arguments.path === 'string') return call.arguments.path
  const input = typeof call.arguments.input === 'string' ? call.arguments.input : undefined
  return input ? /^\[([^\]#\n]+)(?:#[^\]\n]*)?\]/.exec(input)?.[1] : undefined
}

function resolveToolPath(path: string, cwd: string): string | undefined {
  if (!path || path.includes('://') || path.length > 4_096) return undefined
  // Reads may carry a line range: `file.c:10-20`.
  const bare = path.replace(/:\d+(?:-\d+)?$/, '')
  if (bare.startsWith('~/')) return join(homedir(), bare.slice(2))
  return isAbsolute(bare) ? resolve(bare) : resolve(cwd, bare)
}

function outermost(roots: readonly string[]): string[] {
  const unique = [...new Set(roots)].sort((left, right) => left.length - right.length)
  const kept: string[] = []
  for (const root of unique) if (!kept.some((outer) => isWithin(outer, root))) kept.push(root)
  return kept
}

function safeName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).slice(-3).join('__').replace(/[^\w.-]+/g, '_').slice(-120) || 'file'
}

async function exists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined)) !== undefined
}
