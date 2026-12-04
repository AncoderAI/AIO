import type { Stats } from 'node:fs'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { isAbsolute, join, resolve, toNamespacedPath } from 'node:path'
import { isRecord } from '../../../electron/main/validation'
import type { CodingCliLaunchPathSummary } from './launch-ledger'
import type { CodingCliActivityAgent, CodingCliActivityEntry, ProjectCodingCliActivity } from './activity-types'

const MAX_CODING_HISTORY_READ_BYTES = 256 * 1024 * 1024
const MAX_DIRECTORY_BYTES = BigInt(Number.MAX_SAFE_INTEGER)
const DIRECTORY_SCAN_CACHE_MS = 5_000

export interface ActivityProject {
  id: string
  name: string
  folders: string[]
  primaryFolder: string
}

export interface ActivityTerminalRestore {
  id: string
  agent: CodingCliActivityAgent
  cwd: string
}

interface ActivityHistoryEntry extends CodingCliActivityEntry {}

export interface CodingActivityHistorySources {
  projects(): Promise<readonly ActivityProject[]>
  launchPaths(): Promise<readonly CodingCliLaunchPathSummary[]>
  updateCwdDiskBytes(cwd: string, bytes: number | null): Promise<unknown>
  terminalRestores(): readonly ActivityTerminalRestore[]
  codingSessionsPath: string
}

function readablePath(path: string): string {
  if (process.platform !== 'win32') return resolve(path)
  const withoutNamespace = path.startsWith('\\\\?\\UNC\\')
    ? `\\\\${path.slice(8)}`
    : path.startsWith('\\\\?\\') ? path.slice(4) : path
  return resolve(withoutNamespace)
}

function pathKey(path: string): string {
  const normalized = readablePath(path)
  return process.platform === 'win32' ? toNamespacedPath(normalized).toLowerCase() : normalized
}

function entryKey(agent: CodingCliActivityAgent, cwd: string): string {
  return `${agent}\0${pathKey(cwd)}`
}

async function readStoredCodingHistory(file: string, info: Stats): Promise<Array<{ agent: 'codex' | 'claude'; cwd: string }>> {
  try {
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_CODING_HISTORY_READ_BYTES) return []
    const value: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (!Array.isArray(value)) return []
    return value.flatMap((session) => {
      if (!isRecord(session)
        || (session.provider !== 'codex' && session.provider !== 'claude')
        || typeof session.nativeId !== 'string' || session.nativeId.length === 0
        || typeof session.cwd !== 'string' || !isAbsolute(session.cwd)) return []
      return [{ agent: session.provider, cwd: readablePath(session.cwd) }]
    })
  } catch {
    return []
  }
}

async function directoryByteSizes(cwd: string, workspaces: Set<string>): Promise<Map<string, number> | null> {
  try {
    const rootInfo = await lstat(cwd)
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return null
    const sizes = new Map<string, number>()
    const visit = async (directory: string): Promise<bigint> => {
      let bytes = 0n
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        const info = await lstat(path)
        if (info.isSymbolicLink()) continue
        if (info.isDirectory()) bytes += await visit(path)
        else if (info.isFile()) {
          bytes += BigInt(info.size)
        }
        if (bytes > MAX_DIRECTORY_BYTES) throw new RangeError('Activity workspace exceeds the supported size')
      }
      const key = pathKey(directory)
      if (workspaces.has(key)) sizes.set(key, Number(bytes))
      return bytes
    }
    await visit(cwd)
    return sizes
  } catch {
    return null
  }
}

function projectForCwd(projects: readonly ActivityProject[], cwd: string): ActivityProject | undefined {
  let match: { project: ActivityProject; rootLength: number } | undefined
  const cwdKey = pathKey(cwd)
  for (const project of projects) {
    for (const folder of project.folders) {
      const root = pathKey(folder)
      const separator = process.platform === 'win32' ? '\\' : '/'
      if (cwdKey !== root && !cwdKey.startsWith(root.endsWith(separator) ? root : `${root}${separator}`)) continue
      if (!match || root.length > match.rootLength) match = { project, rootLength: root.length }
    }
  }
  return match?.project
}

function aggregateEntries(projects: readonly ActivityProject[], sourceEntries: readonly ActivityHistoryEntry[]): ProjectCodingCliActivity[] {
  const result = projects.map((project) => ({ projectId: project.id, projectName: project.name, projectPath: project.primaryFolder, entries: [] as CodingCliActivityEntry[] }))
  const resultByProject = new Map(result.map((project) => [project.projectId, project]))
  const entries = new Map<string, CodingCliActivityEntry>()
  for (const source of sourceEntries) {
    if (!isAbsolute(source.cwd)) continue
    const cwd = readablePath(source.cwd)
    const project = projectForCwd(projects, cwd)
    if (!project) continue
    const key = `${project.id}\0${entryKey(source.agent, cwd)}`
    const existing = entries.get(key)
    if (!existing) {
      const entry = { agent: source.agent, cwd, bytes: source.bytes, launchCount: source.launchCount }
      entries.set(key, entry)
      resultByProject.get(project.id)?.entries.push(entry)
    } else if (source.launchCount !== null) {
      existing.launchCount = (existing.launchCount ?? 0) + source.launchCount
    }
  }
  for (const project of result) project.entries.sort((left, right) => left.agent.localeCompare(right.agent) || left.cwd.localeCompare(right.cwd))
  return result
}

export class CodingActivityHistoryService {
  private codingHistoryEntries: Array<{ agent: 'codex' | 'claude'; cwd: string }> = []
  private codingHistoryIdentity = ''
  private readonly workspaceBytes = new Map<string, number | null>()
  private readonly refreshRequests = new Map<string, Promise<number | null>>()
  private readonly directoryScanCache = new Map<string, { bytes: number | null; expiresAt: number }>()
  private readonly directoryScanRequests = new Map<string, Promise<void>>()

  constructor(private readonly sources: CodingActivityHistorySources) {}

  refresh(cwdValue: string): Promise<number | null> {
    if (!isAbsolute(cwdValue) || cwdValue.length > 4096) return Promise.reject(new TypeError('Invalid activity working path'))
    const target = pathKey(cwdValue)
    const existing = this.refreshRequests.get(target)
    if (existing) return existing
    const request = this.performRefresh(cwdValue).finally(() => this.refreshRequests.delete(target))
    this.refreshRequests.set(target, request)
    return request
  }

  private async performRefresh(cwdValue: string): Promise<number | null> {
    const targetKey = pathKey(cwdValue)
    const [projects, summaries, codingEntries] = await Promise.all([
      this.sources.projects(),
      this.sources.launchPaths(),
      this.readCodingHistory(),
    ])
    const restores = this.sources.terminalRestores()
    const knownCwd = summaries.find((summary) => pathKey(summary.cwd) === targetKey)?.cwd
      ?? codingEntries.find((entry) => pathKey(entry.cwd) === targetKey)?.cwd
      ?? restores.find((restore) => isAbsolute(restore.cwd) && pathKey(restore.cwd) === targetKey)?.cwd
    if (!knownCwd) throw new TypeError('Activity working path has no AIO launch history')
    const cwd = readablePath(knownCwd)
    if (!projectForCwd(projects, cwd)) throw new TypeError('Activity working path is outside current projects')
    const workspaceKeys = new Set([...summaries, ...codingEntries, ...restores].map((entry) => pathKey(entry.cwd)))
    const bytes = await this.workspaceSize(cwd, workspaceKeys)
    this.workspaceBytes.set(targetKey, bytes)
    if (summaries.some((summary) => pathKey(summary.cwd) === targetKey && summary.diskBytes !== bytes)) {
      await this.sources.updateCwdDiskBytes(cwd, bytes)
    }
    return bytes
  }

  private async workspaceSize(cwd: string, workspaces: Set<string>): Promise<number | null> {
    const key = pathKey(cwd)
    const cached = this.directoryScanCache.get(key)
    if (cached && cached.expiresAt > Date.now()) return cached.bytes
    const separator = process.platform === 'win32' ? '\\' : '/'
    const ancestorScan = [...this.directoryScanRequests].find(([ancestor]) =>
      key === ancestor || key.startsWith(ancestor.endsWith(separator) ? ancestor : `${ancestor}${separator}`))
    if (ancestorScan) {
      await ancestorScan[1]
      const inherited = this.directoryScanCache.get(key)
      if (inherited && inherited.expiresAt > Date.now()) return inherited.bytes
    }
    const request = (async () => {
      const sizes = await directoryByteSizes(cwd, workspaces)
      const expiresAt = Date.now() + DIRECTORY_SCAN_CACHE_MS
      if (!sizes) this.directoryScanCache.set(key, { bytes: null, expiresAt })
      else for (const [directory, bytes] of sizes) this.directoryScanCache.set(directory, { bytes, expiresAt })
    })().finally(() => this.directoryScanRequests.delete(key))
    this.directoryScanRequests.set(key, request)
    await request
    return this.directoryScanCache.get(key)?.bytes ?? null
  }

  private async readCodingHistory(): Promise<Array<{ agent: 'codex' | 'claude'; cwd: string }>> {
    try {
      const info = await lstat(this.sources.codingSessionsPath)
      const identity = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`
      if (identity !== this.codingHistoryIdentity) {
        this.codingHistoryEntries = await readStoredCodingHistory(this.sources.codingSessionsPath, info)
        this.codingHistoryIdentity = identity
      }
    } catch {
      this.codingHistoryEntries = []
      this.codingHistoryIdentity = ''
    }
    return this.codingHistoryEntries
  }

  async list(): Promise<ProjectCodingCliActivity[]> {
    const [projects, summaries, codingEntries] = await Promise.all([
      this.sources.projects(),
      this.sources.launchPaths(),
      this.readCodingHistory(),
    ])
    const entries: ActivityHistoryEntry[] = summaries.map((summary) => ({ agent: summary.agent, cwd: summary.cwd, bytes: summary.diskBytes, launchCount: summary.launchCount }))
    const ledgerKeys = new Set(summaries.map((summary) => entryKey(summary.agent, summary.cwd)))
    for (const entry of codingEntries) {
      const key = entryKey(entry.agent, entry.cwd)
      if (!ledgerKeys.has(key)) entries.push({ ...entry, bytes: this.workspaceBytes.get(pathKey(entry.cwd)) ?? null, launchCount: null })
    }
    for (const restore of this.sources.terminalRestores()) {
      const key = entryKey(restore.agent, restore.cwd)
      if (!ledgerKeys.has(key)) entries.push({ agent: restore.agent, cwd: restore.cwd, bytes: this.workspaceBytes.get(pathKey(restore.cwd)) ?? null, launchCount: null })
    }
    return aggregateEntries(projects, entries)
  }
}
