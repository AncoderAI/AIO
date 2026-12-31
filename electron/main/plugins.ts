import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { HarnessId, PluginCatalog, ProcessOutcome, SkillDocument, SkillRecord } from '../../src/types/api'
import { HARNESSES } from './harness'
import { createAdmissionQueue, createSingleFlight } from './lib/async'
import { resolveExecutable, type ExecutableSource } from './process-utils'
import { requireString } from './validation'
import { discoverPlugins, readSkillDocument as readSkillDocumentFromDisk } from './plugins/catalog'
import { acquireSettingsLock, prepareProjectSettingsPath, removeMcpDefinition, settingsFingerprint, updateMcpSettings, updateMcpState, validateCapabilityMutation, validateMcpConnection, validateMcpStateInput } from './plugins/mcp'
import type { ProjectSettingsPath } from './plugins/mcp'
import { executeOmpPluginAction, executeOmpPluginInstall, validatePackageSource } from './plugins/package-execution'
import { installOmpExtension, validateExtensionInstallInput } from './plugins/extension-installation'

type PluginDiscovery = typeof discoverPlugins

interface PluginServiceOptions {
  harness?: HarnessId
  agentDir?: string
  discover?: PluginDiscovery
  builtInSkills?: SkillRecord[] | (() => SkillRecord[] | Promise<SkillRecord[]>)
}

const MAX_CONCURRENT_PLUGIN_DISCOVERIES = 2
const MAX_QUEUED_PLUGIN_DISCOVERIES = 32
const MAX_KNOWN_PATH_OWNERS = 64
const MAX_KNOWN_PATHS_PER_OWNER = 4_096

function normalizedCapabilityIdentity(value: string): string {
  return value.toLowerCase().replace(/^@[^/]+\//, '').replace(/[^a-z0-9]+/g, '')
}

function dedupeAssociatedMcpPackages(skills: SkillRecord[]): SkillRecord[] {
  const mcpByScope = new Map(skills
    .filter((skill) => skill.kind === 'mcp' && skill.location !== 'bundled' && skill.location !== 'system')
    .map((skill) => [`${skill.location}:${normalizedCapabilityIdentity(skill.name)}`, skill] as const))
  const hiddenPackages = new Set<string>()
  const packageByMcpId = new Map<string, SkillRecord>()
  for (const skill of skills) {
    if (skill.kind !== 'package') continue
    const identities = skill.associatedMcpServers?.map(normalizedCapabilityIdentity)
      ?? [normalizedCapabilityIdentity(skill.name)]
    for (const identity of identities) {
      const mcp = mcpByScope.get(`${skill.location}:${identity}`)
      if (!mcp) continue
      hiddenPackages.add(skill.id)
      packageByMcpId.set(mcp.id, skill)
      break
    }
  }
  return skills.filter((skill) => !hiddenPackages.has(skill.id)).map((skill) => {
    const associatedPackage = packageByMcpId.get(skill.id)
    return associatedPackage?.source ? { ...skill, associatedPackageSource: associatedPackage.source } : skill
  })
}

const createDiscoveryQueue = () => createAdmissionQueue({
  maxConcurrent: MAX_CONCURRENT_PLUGIN_DISCOVERIES,
  maxPending: MAX_QUEUED_PLUGIN_DISCOVERIES,
  pendingLimitError: () => new TypeError('Too many plugin discoveries are pending'),
  closedError: () => new TypeError('AncoderWork is shutting down'),
})
let discoveryQueue = createDiscoveryQueue()

export function beginPluginDiscoveryShutdown(): void {
  // Reject queued waiters; running discoveries finish normally. A fresh queue
  // keeps later callers working (only the quit path calls this in the app).
  discoveryQueue.close()
  discoveryQueue = createDiscoveryQueue()
}

export class PluginService {
  private lastProjectPath: string | undefined
  private readonly knownPathsByOwner = new Map<string, Set<string>>()
  private settingsMutation = Promise.resolve()
  private readonly discoveryInFlight = createSingleFlight<string, PluginCatalog>()
  private readonly agentDir: string
  private readonly discoverCatalog: PluginDiscovery
  private readonly builtInSkills: () => SkillRecord[] | Promise<SkillRecord[]>
  private readonly harness: HarnessId

  constructor(
    private readonly agentPath: ExecutableSource,
    private readonly authorizeProject: (path: string) => Promise<string>,
    options: PluginServiceOptions = {},
  ) {
    this.harness = options.harness ?? 'omp'
    this.agentDir = options.agentDir ?? HARNESSES[this.harness].agentDir(homedir())
    this.discoverCatalog = options.discover ?? discoverPlugins
    const builtInSkills = options.builtInSkills
    this.builtInSkills = typeof builtInSkills === 'function'
      ? builtInSkills
      : () => builtInSkills ?? []
  }

  list(projectPath?: unknown): Promise<PluginCatalog> {
    if (!projectPath) return this.listCanonical()
    const requested = requireString(projectPath, 'projectPath', { min: 1, max: 4096 })
    return this.authorizeProject(requested).then((safeProjectPath) => this.listCanonical(safeProjectPath))
  }

  private listCanonical(safeProjectPath?: string): Promise<PluginCatalog> {
    const key = safeProjectPath ? `project:${safeProjectPath}` : 'user'
    return this.discoveryInFlight.run(key, () => discoveryQueue.run(() => this.discover(safeProjectPath, key)))
  }

  private async discover(safeProjectPath: string | undefined, ownerKey: string): Promise<PluginCatalog> {
    if (safeProjectPath) this.lastProjectPath = safeProjectPath
    const result = await this.discoverCatalog(this.agentDir, safeProjectPath, this.harness)
    const builtInSkills = await this.builtInSkills()
    const combined = dedupeAssociatedMcpPackages([...builtInSkills, ...result.skills.filter((item) => !builtInSkills.some((builtIn) => builtIn.id === item.id))])
    const knownPaths = combined.flatMap((item) => item.path ? [item.path] : []).slice(0, MAX_KNOWN_PATHS_PER_OWNER)
    // Delete-then-set keeps insertion order as LRU order for owner eviction.
    this.knownPathsByOwner.delete(ownerKey)
    this.knownPathsByOwner.set(ownerKey, new Set(knownPaths))
    while (this.knownPathsByOwner.size > MAX_KNOWN_PATH_OWNERS) {
      const oldest = this.knownPathsByOwner.keys().next().value
      if (oldest === undefined) break
      this.knownPathsByOwner.delete(oldest)
    }
    return { skills: combined, warnings: result.warnings }
  }

  authorizeReveal(pathValue: unknown): string {
    const requested = requireString(pathValue, 'plugin path', { min: 1, max: 4096 })
    let path: string
    try { path = realpathSync(requested) } catch { throw new TypeError('plugin path does not exist') }
    if (![...this.knownPathsByOwner.values()].some((knownPaths) => knownPaths.has(path))) {
      throw new TypeError('plugin path was not discovered')
    }
    return path
  }

  async readSkillDocument(pathValue: unknown): Promise<SkillDocument> {
    return readSkillDocumentFromDisk(this.authorizeReveal(pathValue))
  }

  async install(sourceValue: unknown, beforeSpawn?: () => Promise<void>): Promise<ProcessOutcome> {
    const agentPath = resolveExecutable(this.agentPath)
    if (!agentPath) return { ok: false, reason: 'blocked', output: `${HARNESSES[this.harness].agentName} executable was not found` }
    const source = validatePackageSource(sourceValue, { allowOmpMarketplaceTarget: true })
    // OMP tracks installs through its plugin lock file.
    const settingsPath = join(this.agentDir, '..', 'plugins', 'omp-plugins.lock.json')
    const install = async (): Promise<ProcessOutcome> => {
      const release = await acquireSettingsLock(settingsPath)
      try {
        return await executeOmpPluginInstall(agentPath, source, beforeSpawn)
      } finally {
        await release()
      }
    }
    const operation: Promise<ProcessOutcome> = this.settingsMutation.then(() => install())
    this.settingsMutation = operation.then(() => undefined, () => undefined)
    return await operation
  }

  async installExtension(inputValue: unknown): Promise<ProcessOutcome> {
    const input = validateExtensionInstallInput(inputValue)
    const safeProjectPath = input.scope === 'project'
      ? await this.authorizeProject(input.projectPath!)
      : undefined
    if (safeProjectPath) this.lastProjectPath = safeProjectPath
    return await installOmpExtension(input, this.agentDir, safeProjectPath)
  }

  async connectMcp(inputValue: unknown): Promise<ProcessOutcome> {
    const input = validateMcpConnection(inputValue)
    const settingsTarget: string | ProjectSettingsPath = input.scope === 'project'
      ? await (async () => {
          const projectPath = await this.authorizeProject(requireString(input.projectPath, 'projectPath', { min: 1, max: 4096 }))
          this.lastProjectPath = projectPath
          return prepareProjectSettingsPath(projectPath, { segments: ['.omp'], filename: 'mcp.json' })
        })()
      : join(this.agentDir, 'mcp.json')

    const options = {
      agentName: 'OMP',
      harness: this.harness,
      schema: 'https://raw.githubusercontent.com/can1357/oh-my-pi/main/packages/coding-agent/src/config/mcp-schema.json',
    }
    const settingsPath = typeof settingsTarget === 'string' ? settingsTarget : settingsTarget.path
    const verify = typeof settingsTarget === 'string' ? undefined : settingsTarget.verify
    const mutation = this.settingsMutation.then(async () => {
      const releaseSettings = await acquireSettingsLock(`${settingsPath}.gooeypi`, verify)
      try {
        return await updateMcpSettings(
          settingsTarget,
          input,
          (path) => this.settingsFingerprint(path),
          options,
        )
      } finally {
        await releaseSettings()
      }
    })
    this.settingsMutation = mutation.then(() => undefined, () => undefined)
    return await mutation
  }

  async setMcpEnabled(inputValue: unknown): Promise<ProcessOutcome> {
    const input = validateMcpStateInput(inputValue)
    const settingsTarget: string | ProjectSettingsPath = input.scope === 'project'
      ? await (async () => {
          const projectPath = await this.authorizeProject(requireString(input.projectPath, 'projectPath', { min: 1, max: 4096 }))
          this.lastProjectPath = projectPath
          return prepareProjectSettingsPath(projectPath, { segments: ['.omp'], filename: 'mcp.json' })
        })()
      : join(this.agentDir, 'mcp.json')
    const agentName = HARNESSES[this.harness].agentName
    const settingsPath = typeof settingsTarget === 'string' ? settingsTarget : settingsTarget.path
    const verify = typeof settingsTarget === 'string' ? undefined : settingsTarget.verify
    const mutation = this.settingsMutation.then(async () => {
      const releaseSettings = await acquireSettingsLock(`${settingsPath}.gooeypi`, verify)
      try {
        return await updateMcpState(
          settingsTarget,
          input,
          (path) => this.settingsFingerprint(path),
          { agentName, harness: this.harness },
        )
      } finally {
        await releaseSettings()
      }
    })
    this.settingsMutation = mutation.then(() => undefined, () => undefined)
    return await mutation
  }

  async mutateCapability(inputValue: unknown, beforeSpawn?: () => Promise<void>): Promise<ProcessOutcome> {
    const input = validateCapabilityMutation(inputValue)
    const safeProjectPath = input.scope === 'project'
      ? await this.authorizeProject(requireString(input.projectPath, 'projectPath', { min: 1, max: 4096 }))
      : undefined
    if (safeProjectPath) this.lastProjectPath = safeProjectPath
    const projectSettings = safeProjectPath
      ? await prepareProjectSettingsPath(safeProjectPath, { segments: ['.omp'], filename: input.kind === 'mcp' ? 'mcp.json' : 'settings.json' })
      : undefined
    const settingsPath = projectSettings?.path ?? join(this.agentDir, input.kind === 'mcp' ? 'mcp.json' : 'settings.json')
    const agentName = HARNESSES[this.harness].agentName
    const mutate = async (): Promise<ProcessOutcome> => {
      const releaseSettings = await acquireSettingsLock(`${settingsPath}.gooeypi`, projectSettings?.verify)
      try {
        if (input.kind === 'mcp') {
          if (input.action !== 'remove') {
            return await updateMcpState(projectSettings ?? settingsPath, { ...input, enabled: input.action === 'enable' }, (path) => this.settingsFingerprint(path), { agentName, harness: this.harness })
          }
          return await removeMcpDefinition(projectSettings ?? settingsPath, input, (path) => this.settingsFingerprint(path), { agentName })
        }

        const agentPath = resolveExecutable(this.agentPath)
        if (!agentPath) return { ok: false, reason: 'blocked', output: `${agentName} executable was not found` }
        return await executeOmpPluginAction(agentPath, input.action === 'remove' ? 'uninstall' : input.action, input.source!, input.scope === 'project', beforeSpawn, beforeSpawn ? safeProjectPath : undefined)
      } finally {
        await releaseSettings()
      }
    }
    const operation: Promise<ProcessOutcome> = this.settingsMutation.then(() => mutate())
    this.settingsMutation = operation.then(() => undefined, () => undefined)
    return await operation
  }

  refresh(): Promise<PluginCatalog> {
    const projectPath = this.lastProjectPath
    if (!projectPath) return this.listCanonical()
    // Re-authorize on every refresh: the remembered project may have been
    // removed (or replaced) since the scope was last used.
    return this.authorizeProject(projectPath).then(
      (safeProjectPath) => this.listCanonical(safeProjectPath),
      (error) => {
        // Surface the failure once, then forget the stale scope so later
        // refreshes fall back to the user catalog.
        if (this.lastProjectPath === projectPath) this.lastProjectPath = undefined
        this.knownPathsByOwner.delete(`project:${projectPath}`)
        throw error
      },
    )
  }

  /** Revokes a removed project's revealable paths. */
  evictProjects(roots: readonly string[]): void {
    for (const root of roots) this.knownPathsByOwner.delete(`project:${root}`)
  }

  private settingsFingerprint(path: string): Promise<string> {
    return settingsFingerprint(path)
  }
}
