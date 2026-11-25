import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, mkdir, readFile, realpath, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { CodingCliPluginStatus, TerminalAgent } from '../../../src/types/api'
import claudeManifest from './claude/manifest.json'
import codexManifest from './codex/manifest.json'
import ompManifest from './omp/manifest.json'

const HOST_API_VERSION = 1
const STATE_VERSION = 1
const MAX_STATE_BYTES = 64 * 1024
const IDS: readonly TerminalAgent[] = ['omp', 'claude', 'codex']
const ACTIONS = ['install', 'enable', 'disable', 'uninstall'] as const
type PluginAction = typeof ACTIONS[number]

interface PluginManifest {
  schemaVersion: 1
  id: TerminalAgent
  name: string
  version: string
  kind: 'coding-cli'
  adapter: TerminalAgent
  minHostApi: number
  maxHostApi?: number
}

interface PluginState {
  version: 1
  plugins: Partial<Record<TerminalAgent, { installed: boolean; enabled: boolean }>>
}

function manifest(value: unknown): PluginManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Coding CLI plugin manifest must be an object')
  const row = value as Record<string, unknown>
  const allowed = new Set(['schemaVersion', 'id', 'name', 'version', 'kind', 'adapter', 'minHostApi', 'maxHostApi'])
  if (Object.keys(row).some((key) => !allowed.has(key))
    || row.schemaVersion !== 1 || row.kind !== 'coding-cli' || !IDS.includes(row.id as TerminalAgent)
    || row.adapter !== row.id || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 80
    || typeof row.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(row.version)
    || !Number.isInteger(row.minHostApi) || (row.maxHostApi !== undefined && !Number.isInteger(row.maxHostApi))) {
    throw new Error('Coding CLI plugin manifest is invalid')
  }
  return row as unknown as PluginManifest
}

const MANIFESTS = new Map<TerminalAgent, PluginManifest>([
  manifest(ompManifest), manifest(claudeManifest), manifest(codexManifest),
].map((entry) => [entry.id, entry]))

function emptyState(): PluginState {
  return { version: STATE_VERSION, plugins: {} }
}

function parseState(value: unknown): PluginState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const row = value as Record<string, unknown>
  if (row.version !== STATE_VERSION || !row.plugins || typeof row.plugins !== 'object' || Array.isArray(row.plugins)) return
  const result = emptyState()
  for (const id of IDS) {
    const candidate = (row.plugins as Record<string, unknown>)[id]
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue
    const state = candidate as Record<string, unknown>
    if (typeof state.installed !== 'boolean' || typeof state.enabled !== 'boolean') continue
    result.plugins[id] = { installed: state.installed, enabled: state.installed && state.enabled }
  }
  return result
}

function pluginId(value: unknown): TerminalAgent {
  if (typeof value !== 'string' || !IDS.includes(value as TerminalAgent)) throw new TypeError('Unknown coding CLI plugin')
  return value as TerminalAgent
}

function pluginAction(value: unknown): PluginAction {
  if (typeof value !== 'string' || !ACTIONS.includes(value as PluginAction)) throw new TypeError('Unknown coding CLI plugin action')
  return value as PluginAction
}

async function validatedExecutable(path: string | null | undefined): Promise<string | undefined> {
  if (!path) return
  try {
    const canonical = await realpath(path)
    if (!(await stat(canonical)).isFile()) return
    await access(canonical, constants.X_OK)
    return canonical
  } catch { return }
}

export class CodingCliPluginRegistry {
  private readonly executablePaths = new Map<TerminalAgent, string>()
  private state = emptyState()
  private stateExists = false
  private loaded = false
  private queue = Promise.resolve()

  constructor(
    private readonly statePath: string,
    private readonly detect: (id: TerminalAgent) => Promise<string | null | undefined>,
  ) {}

  async initialize(existingIds: TerminalAgent[] | (() => Promise<TerminalAgent[]>)): Promise<CodingCliPluginStatus[]> {
    return this.serial(async () => {
      if (this.stateExists) return this.statuses()
      const detected = typeof existingIds === 'function' ? await existingIds() : existingIds
      const ids = [...new Set(detected.map(pluginId))]
      const draft = structuredClone(this.state)
      for (const id of ids) {
        await this.installPackage(id)
        draft.plugins[id] = { installed: true, enabled: true }
      }
      await this.persist(draft)
      this.state = draft
      this.stateExists = true
      return this.statuses()
    })
  }

  async list(): Promise<CodingCliPluginStatus[]> {
    return this.serial(() => this.statuses())
  }

  async set(idValue: unknown, actionValue: unknown): Promise<CodingCliPluginStatus[]> {
    const id = pluginId(idValue)
    const action = pluginAction(actionValue)
    return this.serial(async () => {
      const draft = structuredClone(this.state)
      const current = draft.plugins[id] ?? { installed: false, enabled: false }
      if (action === 'install') await this.installPackage(id)
      if (action === 'enable' && (!current.installed || !await this.installedManifest(id))) {
        throw new Error('Install the coding CLI plugin before enabling it')
      }
      draft.plugins[id] = action === 'install' ? { installed: true, enabled: true }
        : action === 'enable' ? { installed: true, enabled: true }
          : action === 'disable' ? { installed: current.installed, enabled: false }
            : { installed: false, enabled: false }
      await this.persist(draft)
      this.state = draft
      this.stateExists = true
      if (action === 'uninstall') await this.retirePackage(id)
      return this.statuses()
    })
  }

  async requireReady(idValue: unknown): Promise<string> {
    const id = pluginId(idValue)
    return this.serial(async () => {
      const plugin = this.state.plugins[id]
      const definition = MANIFESTS.get(id)!
      if (!plugin?.installed || !await this.installedManifest(id)) throw new Error(`${definition.name} plugin is not installed`)
      if (!plugin.enabled) throw new Error(`${definition.name} plugin is disabled`)
      if (!this.compatible(definition)) throw new Error(`${definition.name} plugin is incompatible with this AIO version`)
      const executable = await validatedExecutable(this.executablePaths.get(id)) ?? await this.detectExecutable(id)
      if (!executable) throw new Error(`${definition.name} CLI is not installed or configured`)
      return executable
    })
  }

  private async load(): Promise<void> {
    try {
      const info = await stat(this.statePath)
      this.stateExists = true
      if (!info.isFile() || info.size > MAX_STATE_BYTES) return
      const parsed = parseState(JSON.parse(await readFile(this.statePath, 'utf8')))
      if (parsed) this.state = parsed
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.stateExists = true
    } finally { this.loaded = true }
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const operation = this.queue.then(async () => {
      if (!this.loaded) await this.load()
      return task()
    })
    this.queue = operation.then(() => undefined, () => undefined)
    return operation
  }

  private compatible(definition: PluginManifest): boolean {
    return definition.minHostApi <= HOST_API_VERSION && (definition.maxHostApi === undefined || definition.maxHostApi >= HOST_API_VERSION)
  }

  private async detectExecutable(id: TerminalAgent): Promise<string | undefined> {
    const executable = await this.detect(id).then(validatedExecutable, () => undefined)
    if (executable) this.executablePaths.set(id, executable)
    else this.executablePaths.delete(id)
    return executable
  }

  private async statuses(): Promise<CodingCliPluginStatus[]> {
    return Promise.all(IDS.map(async (id) => {
      const definition = MANIFESTS.get(id)!
      const persisted = this.state.plugins[id]
      const installed = persisted?.installed === true && Boolean(await this.installedManifest(id))
      const enabled = installed && persisted?.enabled === true
      const compatible = this.compatible(definition)
      const available = Boolean(await this.detectExecutable(id))
      return {
        id, name: definition.name, version: definition.version,
        installed, enabled, compatible, available,
        ready: installed && enabled && compatible && available,
      }
    }))
  }

  private async persist(state: PluginState): Promise<void> {
    const directory = dirname(this.statePath)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const temporary = `${this.statePath}.${randomUUID()}.tmp`
    const data = JSON.stringify(state)
    try {
      await writeFile(temporary, data, { flag: 'wx', mode: 0o600, flush: true })
      await rename(temporary, this.statePath)
    } finally { await unlink(temporary).catch(() => undefined) }
  }

  private packageDirectory(id: TerminalAgent): string {
    return join(dirname(this.statePath), 'coding-cli-plugins', id)
  }

  private packageManifestPath(id: TerminalAgent): string {
    return join(this.packageDirectory(id), 'manifest.json')
  }

  private async installedManifest(id: TerminalAgent): Promise<PluginManifest | undefined> {
    const path = this.packageManifestPath(id)
    try {
      if (!await this.safePackageDirectories(id)) return
      const info = await lstat(path)
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_STATE_BYTES) return
      const installed = manifest(JSON.parse(await readFile(path, 'utf8')))
      const official = MANIFESTS.get(id)!
      if (JSON.stringify(installed) !== JSON.stringify(official)) return
      return installed
    } catch { return }
  }

  private async installPackage(id: TerminalAgent): Promise<void> {
    const root = join(dirname(this.statePath), 'coding-cli-plugins')
    const directory = this.packageDirectory(id)
    const parentInfo = await lstat(dirname(root))
    if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) throw new Error('Coding CLI plugin parent directory is unsafe')
    await mkdir(root, { recursive: true, mode: 0o700 })
    const rootInfo = await lstat(root)
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('Coding CLI plugin directory is unsafe')
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    const directoryInfo = await lstat(directory)
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('Coding CLI plugin package directory is unsafe')
    const path = this.packageManifestPath(id)
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(MANIFESTS.get(id)), { flag: 'wx', mode: 0o600, flush: true })
      await rename(temporary, path)
    } finally { await unlink(temporary).catch(() => undefined) }
  }

  private async retirePackage(id: TerminalAgent): Promise<void> {
    if (!await this.safePackageDirectories(id)) return
    // The committed registry state is authoritative. A locked stale package is
    // ignored by readers and can be replaced by a later install.
    await unlink(this.packageManifestPath(id)).catch(() => undefined)
    await rmdir(this.packageDirectory(id)).catch(() => undefined)
  }

  private async safePackageDirectories(id: TerminalAgent): Promise<boolean> {
    const root = join(dirname(this.statePath), 'coding-cli-plugins')
    try {
      for (const directory of [dirname(root), root, this.packageDirectory(id)]) {
        const info = await lstat(directory)
        if (!info.isDirectory() || info.isSymbolicLink()) return false
      }
      return true
    } catch { return false }
  }
}
