import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { lstat, mkdir, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, parse, resolve } from 'node:path'
import { homedir } from 'node:os'

import type { AppSettings, HeadlessJob, ProjectRecord, TerminalAgent, TerminalRestoreEntry } from '../../src/types/api'
import { MAX_OPEN_PROJECTS } from '../../src/lib/workspace'
import { listCodingCliProcesses } from '../../electron/main/coding-cli-processes'
import type { AgentRpcManager } from '../../electron/main/agent-rpc/manager'
import { OMP_RPC_ADAPTER } from '../../electron/main/agent-rpc/harness-adapter'
import { HarnessDiscoveryService } from '../../electron/main/harness-discovery'
import { GitService, listGitWorktrees } from '../../electron/main/git'
import { OmpModelCatalogService } from '../../electron/main/providers-omp'
import { SessionService } from '../../electron/main/sessions'
import { createOmpSessionMetadataReader, ompSessionServiceOptions } from '../../electron/main/sessions/omp'
import { CURRENT_DESKTOP_STATE_FILENAME, LEGACY_DESKTOP_STATE_FILENAME, openDesktopStateStore, type FolderIdentity, type JsonStateStore, type PersistedProject, type SavedTerminalRestore } from '../../electron/main/store'
import type { TerminalOwner, TerminalProgram, TerminalService } from '../../electron/main/terminal'
import { isPathWithin, isRecord, requireId, requireInteger, requireString } from '../../electron/main/validation'
import { CodingCliService } from './coding/service'
import { CodingActivityHistoryService } from './coding/activity-history'
import { CodingCliLaunchLedger } from './coding/launch-ledger'
import type { CodingCliLaunchObserver } from './coding/types'
import { WindowsClaudeDiscovery } from './coding/windows-claude-discovery'
import { CodingCliPluginRegistry } from './cli-plugins/registry'
import { HeadlessService } from './headless-service'
import { createOmpMetadataCache } from './omp-metadata-cache'
import { createOmpMetadataPool } from './omp-metadata-pool'
import { reconcileTerminalRestores, terminalInteractiveArgs, terminalSessionArgs } from './terminal-restore'
import { TrackedAgentRpcManager } from './coding/tracked-agent-rpc'
import { BotControlService, botSystemPromptArgs } from './bot-control'

interface WireRequest { id: string | number; channel: string; args: unknown[] }
interface ServiceContext {
  store: JsonStateStore
  discovery: HarnessDiscoveryService
  initialDiscovery: Promise<void>
  sessions: SessionService
  catalog: OmpModelCatalogService
  agents: AgentRpcManager
  git: GitService
  coding: CodingCliService
  codingCliHistory: CodingActivityHistoryService
  launchLedger: CodingCliLaunchLedger
  codingPlugins: CodingCliPluginRegistry
  headless: HeadlessService
  terminals?: TerminalService
  terminalRestoreRoot: string
  terminalRestores: Map<string, SavedTerminalRestore>
  restoredTerminalIds: Set<string>
  startSessionChanges(): void
  flushOmpMetadata(): Promise<void>
  smoke: boolean
  liveCli: boolean
  botControl?: BotControlService
}

const MAX_WIRE_LINE_BYTES = 2 * 1024 * 1024
const diagnostic = (...values: unknown[]): void => {
  process.stderr.write(values.map((value) => typeof value === 'string' ? value : JSON.stringify(value)).join(' ') + '\n')
}
console.log = diagnostic
console.info = diagnostic
console.warn = diagnostic
console.error = diagnostic

function emit(value: unknown): void { process.stdout.write(JSON.stringify(value) + '\n') }
let activeBotControl: BotControlService | undefined
const internalBotWorkerOptions = new WeakSet<object>()
const terminalOwner: TerminalOwner = {
  id: 1,
  isDestroyed: () => false,
  send: (event, payload) => {
    emit({ event, payload })
    if (event === 'terminal:exit') activeBotControl?.onTerminalExit(payload as import('../../src/types/api').TerminalExitEvent)
  },
}
function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/[\r\n\t]+/g, ' ').slice(0, 500) || 'Unknown service error'
}
function unavailable(channel: string): never { throw new Error(channel + ' is not available in the Tauri workbench yet') }

async function terminalService(context: ServiceContext): Promise<TerminalService> {
  if (context.terminals) return context.terminals
  if (process.platform !== 'win32') throw new Error('The Tauri workbench terminal is currently packaged for Windows only')
  const { TerminalService } = await import('../../electron/main/terminal')
  context.terminals = new TerminalService(
    (cwd) => authorizedCwd(context, cwd),
    () => context.store.getSettings().terminalShell,
    (path) => context.sessions.requireSessionPath(path),
    resolve(__dirname, 'aio-terminal-host.exe'),
  )
  return context.terminals
}

const terminalAgentLabels: Record<TerminalAgent, string> = { omp: 'OMP', claude: 'Claude Code', codex: 'Codex' }
const terminalEditorState: Partial<Record<TerminalAgent, { ready: string[]; busy: string[] }>> = {
  claude: { ready: ['❯'], busy: ['esc to interrupt'] },
  codex: { ready: ['Ask Codex to do anything', 'esc to edit previous message'], busy: ['esc to interrupt'] },
}
declare const AIO_BOT_SKILL_TEXT: string
const BOT_SYSTEM_PROMPT = 'You are the AIO Bot for this workspace. Follow the bundled skill below.\n' + AIO_BOT_SKILL_TEXT
const BOT_WORKER_SYSTEM_PROMPT = 'You are a worker terminal owned by an AIO Bot. Complete the bounded task sent to this terminal. Report meaningful progress, blockers, and completion by running the controller named by AIO_BOT_NODE and AIO_BOT_CLI with the report command. Never print or disclose AIO_BOT_CAPABILITY.'

function appendSystemPrompt(program: TerminalProgram, agent: TerminalAgent, prompt: string): void {
  program.args.push(...botSystemPromptArgs(agent, prompt))
}

async function resolveTerminalAgent(context: ServiceContext, agent: unknown, fresh: unknown, entry?: SavedTerminalRestore, restoring = false): Promise<TerminalProgram> {
  if (agent !== 'omp' && agent !== 'claude' && agent !== 'codex') throw new TypeError('Invalid terminal agent')
  if (fresh !== undefined && typeof fresh !== 'boolean') throw new TypeError('Invalid fresh terminal option')
  const label = terminalAgentLabels[agent]
  const executable = await context.codingPlugins.requireReady(agent)
  if (context.smoke && !context.liveCli) {
    const shell = process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe'
    return { executable: shell, args: ['/D', '/Q', '/K', `echo AIO-TERMINAL-${agent.toUpperCase()}`], label, agent, bracketedPasteExpected: false }
  }
  if (entry) {
    const directory = resolve(context.terminalRestoreRoot, entry.id)
    if (agent === 'omp') await mkdir(directory, { recursive: true })
    return { executable, args: terminalInteractiveArgs(agent, terminalSessionArgs(entry, directory, restoring)), label, agent, bracketedPasteExpected: true, editorReadyTexts: terminalEditorState[agent]?.ready, editorBusyTexts: terminalEditorState[agent]?.busy }
  }
  if (agent === 'claude' && !fresh) {
    return { executable, args: terminalInteractiveArgs(agent, ['--continue']), label, agent, bracketedPasteExpected: true, editorReadyTexts: terminalEditorState[agent]?.ready, editorBusyTexts: terminalEditorState[agent]?.busy, retryWithoutArgsOnExit: 'No conversation found to continue' }
  }
  return { executable, args: terminalInteractiveArgs(agent, []), label, agent, bracketedPasteExpected: true, editorReadyTexts: terminalEditorState[agent]?.ready, editorBusyTexts: terminalEditorState[agent]?.busy }
}

function requireRequest(value: unknown): WireRequest {
  if (!isRecord(value)) throw new TypeError('Request must be an object')
  if ((typeof value.id !== 'string' && typeof value.id !== 'number') || String(value.id).length > 128) throw new TypeError('Invalid request id')
  const channel = requireString(value.channel, 'channel', { min: 1, max: 128 })
  if (!Array.isArray(value.args) || value.args.length > 16) throw new TypeError('Request args must be a bounded array')
  return { id: value.id, channel, args: value.args }
}

async function captureFolder(pathValue: unknown): Promise<{ path: string; identity: FolderIdentity }> {
  const requested = resolve(requireString(pathValue, 'project folder', { min: 1, max: 4096 }))
  const requestedInfo = await lstat(requested, { bigint: true })
  if (!requestedInfo.isDirectory() || requestedInfo.isSymbolicLink()) throw new TypeError('Project folder must be a stable directory')
  const canonical = await realpath(requested)
  const info = await lstat(canonical, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink()) throw new TypeError('Project folder must be a stable directory')
  const home = await realpath(homedir()).catch(() => resolve(homedir()))
  if (canonical === parse(canonical).root || canonical === home) throw new TypeError('Broad filesystem roots cannot be added as projects')
  return {
    path: canonical,
    identity: {
      dev: info.dev.toString(),
      ino: info.ino.toString(),
      birthtimeNs: info.birthtimeNs > 0n ? info.birthtimeNs.toString() : undefined,
    },
  }
}

function projectRecord(project: PersistedProject, sessionCount = 0): ProjectRecord {
  return { ...project, sessionCount, gitBranch: undefined }
}

async function listProjects(context: ServiceContext, includeSessionCounts = true): Promise<ProjectRecord[]> {
  const sessions = !includeSessionCounts || context.smoke ? [] : await context.sessions.list(undefined, true)
  const counts = new Map<string, number>()
  for (const session of sessions) {
    const path = resolve(session.projectPath)
    counts.set(path, (counts.get(path) ?? 0) + 1)
  }
  const projects = context.store.getProjects()
    .filter((project) => project.harness === 'omp')
    .sort((left, right) => Date.parse(right.lastOpenedAt) - Date.parse(left.lastOpenedAt))
  return projects
    .map((project) => projectRecord(project, project.folders.reduce((total, folder) => total + (counts.get(resolve(folder)) ?? 0), 0)))
}

async function addSelectedProject(context: ServiceContext, pathValue: unknown): Promise<ProjectRecord> {
  const captured = await captureFolder(pathValue)
  const now = new Date().toISOString()
  const project = await context.store.update((state): PersistedProject => {
    const existing = state.projects.find((candidate) => candidate.harness === 'omp'
      && (resolve(candidate.path) === captured.path || candidate.folders.some((folder) => resolve(folder) === captured.path)))
    if (existing) {
      existing.lastOpenedAt = now
      existing.folderIdentities = { ...existing.folderIdentities, [captured.path]: captured.identity }
      return existing
    }
    const created: PersistedProject = {
      id: randomUUID(), harness: 'omp', name: basename(captured.path) || captured.path,
      path: captured.path, folders: [captured.path], primaryFolder: captured.path,
      pinned: false, createdAt: now, lastOpenedAt: now,
      folderIdentities: { [captured.path]: captured.identity },
    }
    state.projects.push(created)
    return created
  })
  return projectRecord(project)
}

async function authorizedCwd(context: Pick<ServiceContext, 'store'>, value: string, projectId?: string): Promise<string> {
  const wanted = await realpath(resolve(value))
  for (const project of context.store.getProjects().filter((candidate) => candidate.harness === 'omp' && (projectId === undefined || candidate.id === projectId))) {
    for (const folder of project.folders) {
      const configured = resolve(folder)
      const root = await realpath(configured).catch(() => '')
      if (!root || (!isPathWithin(root, wanted) && root !== wanted)) continue
      const info = await lstat(root, { bigint: true })
      const identity = project.folderIdentities?.[configured] ?? project.folderIdentities?.[root]
      if (!identity || identity.dev !== info.dev.toString() || identity.ino !== info.ino.toString()) {
        throw new TypeError('Project folder identity changed after it was granted')
      }
      if (identity.birthtimeNs !== undefined && identity.birthtimeNs !== info.birthtimeNs.toString()) {
        throw new TypeError('Project folder identity changed after it was granted')
      }
      return wanted
    }
  }
  throw new TypeError('Working directory is outside the authorized projects')
}

const enumSettings: Partial<Record<keyof AppSettings, readonly unknown[]>> = {
  theme: ['system', 'light', 'dark'], locale: ['system', 'en', 'zh-CN'],
  interfaceFontScale: [105, 110, 115], defaultInspectorTab: ['summary', 'changes', 'files', 'browser'],
  messageEnterAction: ['send', 'queue'], activeHarness: ['omp'],
  ompApprovalMode: ['inherit', 'always-ask', 'write', 'yolo'],
}

function validateSettingsPatch(current: AppSettings, raw: unknown): Partial<AppSettings> {
  if (!isRecord(raw)) throw new TypeError('settings patch must be an object')
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!(key in current)) throw new TypeError('Unknown setting: ' + key)
    const enumValues = enumSettings[key as keyof AppSettings]
    if (enumValues && !enumValues.includes(value)) throw new TypeError('Invalid setting: ' + key)
    const existing = current[key as keyof AppSettings]
    if (Array.isArray(existing)) {
      if (!Array.isArray(value) || value.length > 512 || value.some((item) => typeof item !== 'string')) throw new TypeError('Invalid setting: ' + key)
    } else if (isRecord(existing)) {
      if (!isRecord(value) || Object.values(value).some((item) => typeof item !== 'string')) throw new TypeError('Invalid setting: ' + key)
    } else if (typeof value !== typeof existing) throw new TypeError('Invalid setting: ' + key)
    next[key] = value
  }
  return next as Partial<AppSettings>
}

function rpcText(value: unknown): string {
  if (!isRecord(value)) return ''
  for (const key of ['text', 'message', 'content', 'result', 'data']) {
    const candidate = value[key]
    if (typeof candidate === 'string') return candidate
    const nested = rpcText(candidate)
    if (nested) return nested
  }
  return ''
}

async function dispatch(context: ServiceContext, request: WireRequest): Promise<unknown> {
  const [first, second, third, fourth] = request.args
  switch (request.channel) {
    case 'coding-plugins:list':
      if (first === true && !context.smoke) {
        await context.initialDiscovery
        await context.discovery.refresh().catch((error) => diagnostic('[workbench-service] OMP discovery: ' + errorMessage(error)))
      }
      return context.codingPlugins.list(first === true)
    case 'coding-plugins:set': {
      const plugins = await context.codingPlugins.set(first, second)
      if ((second === 'disable' || second === 'uninstall') && (first === 'omp' || first === 'claude' || first === 'codex')) {
        await context.store.update((state) => {
          state.terminalRestores = state.terminalRestores?.map((entry) => entry.agent === first
            ? { ...entry, dormant: true }
            : entry)
        })
      }
      return plugins
    }
    case 'coding-plugins:set-executable':
      return context.codingPlugins.setExecutable(first, second)
    case 'headless:start': return context.headless.start(first)
    case 'headless:get': return context.headless.get(first)
    case 'headless:cancel': return context.headless.cancel(first)
    case 'coding:status': {
      const plugins = await context.codingPlugins.list()
      const ready = new Map(plugins.map((plugin) => [plugin.id, plugin.ready]))
      return { codex: { available: ready.get('codex') === true }, claude: { available: ready.get('claude') === true } }
    }
    case 'coding:list':
      return context.coding.list(first)
    case 'coding:list-summaries': return context.coding.listSummaries(first, second)
    case 'coding:read': return context.coding.read(first, second)
    case 'coding:send':
      if (!isRecord(first) || (first.provider !== 'claude' && first.provider !== 'codex')) throw new TypeError('Invalid coding CLI provider')
      return context.coding.send(first, undefined, await context.codingPlugins.requireReady(first.provider))
    case 'coding:cancel': return context.coding.cancel(first)
    case 'app:list-coding-cli-processes': return listCodingCliProcesses(new Map([
      ...(context.terminals?.taskSummaries() ?? []), ...context.agents.taskSummaries(), ...context.coding.taskSummaries(),
    ]))
    case 'app:list-coding-cli-history': return context.codingCliHistory.list()
    case 'app:refresh-coding-cli-history': {
      const cwd = requireString(first, 'working directory', { min: 1, max: 4096 })
      const granted = await authorizedCwd(context, cwd).catch(() => null)
      return granted ? context.codingCliHistory.refresh(granted) : null
    }
    case 'app:get-meta':
      await context.initialDiscovery
      return { version: process.env.AIO_VERSION ?? 'development', platform: process.platform, homeDir: homedir(), harnesses: context.discovery.snapshot() }
    case 'app:refresh-harnesses':
      await context.initialDiscovery
      return { meta: { version: process.env.AIO_VERSION ?? 'development', platform: process.platform, homeDir: homedir(), harnesses: await context.discovery.refresh() }, settings: context.store.getSettings() }
    case 'settings:get': return context.store.getSettings()
    case 'settings:update': {
      const patch = validateSettingsPatch(context.store.getSettings(), first)
      if (patch.terminalShell !== undefined && process.platform === 'win32') {
        patch.terminalShell = (await terminalService(context)).validateShell(patch.terminalShell)
      }
      return context.store.update((state) => Object.assign(state.settings, patch))
    }
    case 'projects:list': return listProjects(context)
    case 'projects:list-initial': {
      if (second !== true) return listProjects(context, false)
      if (third !== undefined && third !== null) return context.store.getRecentProjects('omp', requireInteger(third, 'recent project limit', 1, MAX_OPEN_PROJECTS)).map((project) => projectRecord(project))
      const project = context.store.getLastOpenedProject('omp')
      return project ? [projectRecord(project)] : []
    }
    case 'projects:add-selected': return addSelectedProject(context, first)
    case 'projects:touch': {
      const id = requireString(first, 'project id', { min: 1, max: 128 })
      return context.store.update((state) => {
        const project = state.projects.find((candidate) => candidate.harness === 'omp' && candidate.id === id)
        if (!project) return false
        project.lastOpenedAt = new Date().toISOString()
        return true
      })
    }
    case 'projects:remove': {
      const id = requireString(first, 'project id', { min: 1, max: 128 })
      const project = context.store.getProjects().find((candidate) => candidate.harness === 'omp' && candidate.id === id)
      if (!project) return false
      await context.coding.stopForProject(project.folders)
      await context.agents.stopForProjectRoots(project.folders)
      await context.terminals?.killForProjectRoots(project.folders)
      return context.store.update((state) => {
        const previousLength = state.projects.length
        state.projects = state.projects.filter((candidate) => candidate.id !== id)
        return state.projects.length !== previousLength
      })
    }
    case 'projects:list-worktrees': {
      if (context.smoke) return []
      const cwd = await authorizedCwd(context, requireString(first, 'cwd', { min: 1, max: 4096 }))
      return listGitWorktrees(cwd)
    }
    case 'sessions:list':
      context.startSessionChanges()
      if (context.smoke) {
        // Hold session results long enough to inspect progressive rendering.
        await new Promise((resolve) => setTimeout(resolve, 750))
        return []
      }
      return context.sessions.list(first ?? undefined, second, fourth)
    case 'sessions:read':
      context.startSessionChanges()
      return context.sessions.read(first)
    case 'providers:catalog':
      if (context.smoke) return { primeVersion: 'unknown', refreshedAt: new Date().toISOString(), models: [], providers: [], warning: 'OMP discovery is disabled in UI smoke mode.' }
      await context.codingPlugins.requireReady('omp')
      await context.initialDiscovery
      return context.catalog.catalog(first === true, new Set(context.store.getSettings().ompDisabledProviders), new Set(context.store.getSettings().ompDisabledModels))
    case 'agent:start': {
      if (!isRecord(first) || first.harness !== 'omp') throw new TypeError('Invalid agent harness')
      await context.codingPlugins.requireReady('omp')
      if (context.smoke && !context.liveCli) {
        emit({ event: 'smoke:omp-rpc', payload: null })
        throw new Error('AIO smoke: OMP RPC reached')
      }
      await context.initialDiscovery
      const { harness: _harness, ...options } = first
      return context.agents.start(options)
    }
    case 'agent:command': return context.agents.command(first, second)
    case 'agent:stop': return context.agents.stop(first)
    case 'agent:list': return context.agents.list()
    case 'terminal:list-restorable': {
      if (!Array.isArray(first)) throw new TypeError('Project IDs must be an array')
      const ids = new Set(first.map((id) => requireId(id, 'project id')))
      const result: Record<string, TerminalRestoreEntry[]> = Object.create(null)
      for (const saved of context.store.getTerminalRestores()) {
        if (!ids.has(saved.projectId)) continue
        const { id, agent, cwd, projectId } = saved
        const rows = result[projectId] ?? []
        result[projectId] = rows
        rows.push({ id, agent, cwd, ...(agent === 'codex' && !saved.sessionId ? { selectionRequired: true } : {}) })
      }
      return result
    }
    case 'terminal:create': {
      const service = await terminalService(context)
      if (!isRecord(first) || first.agent === undefined) return service.create(terminalOwner, first)
      const { agent, fresh, projectId: inputProjectId, restoreId, role, environment, model, initialPrompt, ...options } = first
      if (role !== undefined && role !== 'bot') throw new TypeError('Invalid terminal role')
      if (environment !== undefined && !internalBotWorkerOptions.has(first)) throw new TypeError('Terminal environment is internal')
      if (model !== undefined && !internalBotWorkerOptions.has(first)) throw new TypeError('Terminal model is internal')
      if (initialPrompt !== undefined && !internalBotWorkerOptions.has(first)) throw new TypeError('Initial terminal prompt is internal')
      const projectId = inputProjectId === undefined ? undefined : requireId(inputProjectId, 'project id')
      if (agent !== 'omp' && agent !== 'claude' && agent !== 'codex') throw new TypeError('Invalid terminal agent')
      const previous = restoreId === undefined ? undefined : context.store.getTerminalRestores().find(
        (entry) => entry.id === restoreId && entry.projectId === projectId && entry.agent === agent,
      )
      if (restoreId !== undefined && !previous) throw new Error('Saved terminal session was not found')
      const running = service.runningTerminalIds()
      for (const id of context.terminalRestores.keys()) if (!running.has(id)) context.terminalRestores.delete(id)
      if (previous && [...context.terminalRestores.values()].some((entry) => entry.id === previous.id)) {
        throw new Error('This terminal session is already open')
      }
      const cwd = await authorizedCwd(context, previous?.cwd ?? requireString(options.cwd, 'working directory', { min: 1, max: 4096 }), projectId)
      const entry: SavedTerminalRestore | undefined = previous ?? (projectId && role !== 'bot' && environment === undefined ? {
        id: randomUUID(), projectId, cwd, agent,
        ...(agent === 'claude' ? { sessionId: randomUUID() } : {}),
      } : undefined)
      const launch = await resolveTerminalAgent(context, agent, fresh, entry, Boolean(previous))
      if (environment !== undefined) {
        launch.env = environment as Record<string, string>
        if (typeof model === 'string') launch.args.push('--model', model)
        if (!context.smoke || context.liveCli) appendSystemPrompt(launch, agent, BOT_WORKER_SYSTEM_PROMPT)
        if (initialPrompt !== undefined) {
          if (agent !== 'codex' || typeof initialPrompt !== 'string' || !initialPrompt.trim()) throw new TypeError('Initial prompt is supported only for Codex')
          launch.args.push('--', initialPrompt)
        }
      }
      const bot = role === 'bot' ? await context.botControl?.prepare(cwd, projectId) : undefined
      if (bot) {
        launch.label = `${agent}_Bot`
        launch.env = { ...launch.env, ...bot.env, AIO_BOT_CLI: resolve(__dirname, 'aio-bot-cli.cjs'), AIO_BOT_NODE: process.execPath }
        if (!context.smoke || context.liveCli) appendSystemPrompt(launch, agent, BOT_SYSTEM_PROMPT)
      }
      let receipt: { terminalId: string; shell: string }
      try {
        receipt = await service.create(terminalOwner, { ...options, cwd }, launch)
        if (bot) context.botControl?.attach(bot.id, receipt.terminalId)
      } catch (error) {
        if (bot) context.botControl?.discard(bot.id)
        throw error
      }
      try {
        await context.launchLedger.record({ agent, cwd })
      } catch (error) {
        await service.kill(terminalOwner, receipt.terminalId).catch(() => false)
        throw error
      }
      if (entry) {
        context.terminalRestores.set(receipt.terminalId, entry)
        if (previous) context.restoredTerminalIds.add(previous.id)
      }
      return receipt
    }
    case 'terminal:bind-session': return (await terminalService(context)).bindSession(terminalOwner, first, second)
    case 'terminal:submit-task': return (await terminalService(context)).submitTask(terminalOwner, first, second)
    case 'terminal:input': {
      (await terminalService(context)).input(terminalOwner, first, second, third)
      if (context.smoke && !context.liveCli && (second === '\x1b[Z' || second === '\x0b')) {
        emit({ event: 'smoke:terminal-key', payload: second })
      }
      return
    }
    case 'terminal:resize': return (await terminalService(context)).resize(terminalOwner, first, second, third)
    case 'terminal:set-active-context': return (await terminalService(context)).setActiveContext(terminalOwner, first, second)
    case 'terminal:clear-active-context': return (await terminalService(context)).clearActiveContext(terminalOwner, first)
    case 'terminal:kill': return (await terminalService(context)).kill(terminalOwner, first)
    case 'updates:get-state': return { phase: 'unsupported', message: 'Tauri updater integration is pending.' }
    case 'long-run:get':
    case 'skill-runs:get': return null
    case 'browser:state': return { tabs: [], selectedTabId: null }
    case 'plugins:list': return { skills: [], warnings: [{ scope: 'user', path: '', message: 'Plugin discovery is pending in the Tauri workbench.' }] }
    case 'git:status': return context.smoke ? { isRepo: false, files: [] } : context.git.status(first)
    case 'git:diff': return context.git.diff(first, second, third)
    case 'git:stage': return context.git.stage(first, second)
    case 'git:unstage': return context.git.unstage(first, second)
    case 'git:restore': return context.git.restore(first, second)
    case 'git:commit': return context.git.commit(first, second)
    default: return unavailable(request.channel)
  }
}

async function createContext(appDataPath: string, resourceRoot: string, smoke: boolean, liveCli: boolean): Promise<ServiceContext> {
  if (!isAbsolute(appDataPath) || !isAbsolute(resourceRoot)) throw new TypeError('Workbench paths must be absolute')
  await mkdir(appDataPath, { recursive: true })
  const resourceInfo = await lstat(resourceRoot)
  if (!resourceInfo.isDirectory() || resourceInfo.isSymbolicLink()) throw new TypeError('Workbench resource root must be a stable directory')
  const legacyProfile = await Promise.all([
    stat(resolve(appDataPath, CURRENT_DESKTOP_STATE_FILENAME)),
    stat(resolve(appDataPath, LEGACY_DESKTOP_STATE_FILENAME)),
    stat(resolve(appDataPath, 'coding-sessions.json')),
  ].map((request) => request.then(() => true, () => false))).then((results) => results.some(Boolean))
  const store = await openDesktopStateStore(appDataPath)
  if (smoke && !store.getSettings().onboardingCompleted) {
    await store.update((state) => { state.settings.onboardingCompleted = true })
  }
  const discovery = new HarnessDiscoveryService(() => ({ omp: smoke ? '' : store.getSettings().runtimePaths.omp }))
  const initialDiscovery = smoke ? Promise.resolve() : discovery.refresh().then(
    () => undefined,
    (error) => diagnostic('[workbench-service] OMP discovery: ' + errorMessage(error)),
  )
  const executable = () => discovery.executable('omp')
  const metadataPool = createOmpMetadataPool(createOmpSessionMetadataReader())
  const ompMetadata = createOmpMetadataCache(resolve(appDataPath, 'omp-metadata-v1.json'), metadataPool.read)
  const sessions = new SessionService(store, null, undefined, { ...ompSessionServiceOptions(), metadataReader: ompMetadata.read })
  const catalog = new OmpModelCatalogService(executable)
  const launchLedger = new CodingCliLaunchLedger(resolve(appDataPath, 'coding-cli-launches.sqlite3'))
  const recordCodingLaunch: CodingCliLaunchObserver = async ({ agent, cwd }) => {
    await launchLedger.record({ agent, cwd })
  }
  let context!: ServiceContext
  const agents = new TrackedAgentRpcManager(
    launchLedger,
    executable, (cwd) => authorizedCwd(context, cwd), (path) => sessions.requireSessionPath(path),
    catalog, () => new Set(store.getSettings().ompDisabledProviders), OMP_RPC_ADAPTER,
    () => store.getSettings().ompApprovalMode === 'inherit' ? undefined : store.getSettings().ompApprovalMode,
  )
  const git = new GitService((cwd) => authorizedCwd(context, cwd))
  const smokeRunner = async ({ prompt, nativeId, signal, onDelta }: {
    prompt: string
    nativeId?: string
    signal: AbortSignal
    onDelta(text: string): void
  }) => {
    if (prompt === 'AIO smoke login error') throw new Error('Claude Code: Not logged in')
    if (prompt === 'AIO smoke wait for cancel') {
      await new Promise<never>((_resolve, reject) => {
        const abort = () => reject(new Error('AIO smoke cancelled'))
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
      })
    }
    if (prompt === 'AIO smoke stream') {
      await new Promise((resolveWait) => setTimeout(resolveWait, 10))
      onDelta('AIO smoke ')
      await new Promise((resolveWait) => setTimeout(resolveWait, 20))
      onDelta('streamed reply')
      return { nativeId: nativeId ?? randomUUID(), text: 'AIO smoke streamed reply' }
    }
    return { nativeId: nativeId ?? randomUUID(), text: 'AIO smoke reply: ' + prompt }
  }
  let headless!: HeadlessService
  const coding = new CodingCliService(resolve(appDataPath, 'coding-sessions.json'),
    (cwd) => authorizedCwd(context, cwd),
    (payload) => {
      headless?.onCodingSession(payload)
      emit({ event: 'coding:changed', payload })
    },
    smoke && !liveCli ? async () => process.execPath : undefined,
    smoke && !liveCli ? { codex: smokeRunner, claude: smokeRunner } : undefined,
    (delta) => {
      headless?.onCodingDelta(delta)
      emit({ event: 'coding:delta', payload: delta })
    },
    recordCodingLaunch)
  const terminalSessionsRoot = resolve(appDataPath, 'terminal-sessions')
  const codingCliHistory = new CodingActivityHistoryService({
    projects: () => listProjects(context, false),
    launchPaths: () => launchLedger.listPaths(),
    updateCwdDiskBytes: (cwd, bytes) => launchLedger.updateCwdDiskBytes(cwd, bytes),
    terminalRestores: () => store.getTerminalRestores(),
    codingSessionsPath: resolve(appDataPath, 'coding-sessions.json'),
  })
  const windowsClaudeDiscovery = new WindowsClaudeDiscovery()
  const codingPlugins = new CodingCliPluginRegistry(
    resolve(appDataPath, 'coding-cli-plugins.json'),
    async (id, options) => {
      if (smoke && !liveCli) return process.execPath
      if (id === 'omp') {
        await initialDiscovery
        return discovery.executable('omp')
      }
      if (id === 'claude' && process.platform === 'win32') return windowsClaudeDiscovery.detect(options)
      return coding.resolveExecutable(id)
    },
  )
  const smokeOmpCancels = new Map<string, AbortController>()
  const ompSummaryReader = ompSessionServiceOptions().summaryReader
  headless = new HeadlessService({
    authorize: (projectId, cwd) => authorizedCwd(context, cwd, projectId),
    requireReady: (id) => codingPlugins.requireReady(id),
    startCoding: async (pluginId, cwd, prompt, resume, onAdmitted) => coding.send(
      { provider: pluginId, cwd, prompt, sessionId: resume },
      onAdmitted,
      await codingPlugins.requireReady(pluginId),
    ),
    cancelCoding: (id) => coding.cancel(id),
    startOmp: async (cwd, prompt, resume) => {
      if (smoke && !liveCli) {
        const smokeSessionFile = resolve(cwd, '.aio-smoke-omp.jsonl')
        if (resume && resolve(resume) !== smokeSessionFile) throw new Error('OMP session belongs to a different project')
        const runtimeId = randomUUID()
        const controller = new AbortController()
        smokeOmpCancels.set(runtimeId, controller)
        const sessionFile = resume ?? smokeSessionFile
        const runtime = { runtimeId, harness: 'omp' as const, cwd, sessionFile, isStreaming: true }
        const done = prompt === 'AIO smoke wait for cancel'
          ? new Promise<{ outcome: Awaited<ReturnType<AgentRpcManager['runPromptWithOutcome']>>; text: string }>((complete) => {
              controller.signal.addEventListener('abort', () => complete({
                outcome: { kind: 'cancelled', message: 'AIO smoke cancelled', runtime: { ...runtime, isStreaming: false }, subagentTraces: [] },
                text: '',
              }), { once: true })
            })
          : prompt === 'AIO smoke stream'
            ? new Promise<{ outcome: Awaited<ReturnType<AgentRpcManager['runPromptWithOutcome']>>; text: string }>((complete) => {
                setTimeout(() => {
                  headless.onOmpEvent({ runtimeId, event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'AIO smoke ' } } })
                  setTimeout(() => {
                    headless.onOmpEvent({ runtimeId, event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'streamed reply' } } })
                    complete({
                      outcome: { kind: 'success', runtime: { ...runtime, isStreaming: false }, subagentTraces: [] },
                      text: 'AIO smoke streamed reply',
                    })
                  }, 20)
                }, 0)
              })
          : Promise.resolve({
              outcome: { kind: 'success' as const, runtime: { ...runtime, isStreaming: false }, subagentTraces: [] },
              text: 'AIO smoke reply: ' + prompt,
            })
        void done.finally(() => smokeOmpCancels.delete(runtimeId))
        return { runtime, done }
      }
      if (resume) {
        const safePath = await sessions.requireSessionPath(resume)
        const reader = ompSummaryReader
        if (!reader) throw new Error('OMP session metadata reader is unavailable')
        const metadata = await reader(safePath, await stat(safePath))
        const sessionCwd = await realpath(resolve(metadata.projectPath)).catch(() => '')
        if (sessionCwd !== cwd) throw new Error('OMP session belongs to a different project')
      }
      const runtime = await agents.startUnattended({ cwd, sessionPath: resume }, undefined, { evictIdle: false })
      const done = (async () => {
        try {
          const outcome = await agents.runPromptWithOutcome(runtime.runtimeId, prompt)
          const response = outcome.kind === 'success'
            ? await agents.command(runtime.runtimeId, { type: 'get_last_assistant_text' }).catch(() => ({}))
            : {}
          return { outcome, text: rpcText(response) }
        } finally { await agents.stop(runtime.runtimeId).catch(() => false) }
      })()
      return { runtime, done }
    },
    cancelOmp: async (runtimeId) => {
      const smokeController = smokeOmpCancels.get(runtimeId)
      if (smokeController) { smokeController.abort(); return true }
      if (!agents.has(runtimeId)) return false
      await agents.command(runtimeId, { type: 'abort' })
      return true
    },
    publish: (job: HeadlessJob) => emit({ event: 'headless:event', payload: job }),
  })
  let sessionChangesStarted = false
  context = { store, discovery, initialDiscovery, sessions, catalog, agents, git, coding, codingCliHistory, launchLedger, codingPlugins, headless, smoke, liveCli,
    startSessionChanges: () => {
      if (smoke || sessionChangesStarted) return
      sessionChangesStarted = true
      sessions.onDidChange((payload) => emit({ event: 'sessions:changed', payload }))
    },
    terminalRestoreRoot: terminalSessionsRoot, terminalRestores: new Map(), restoredTerminalIds: new Set(), flushOmpMetadata: async () => {
    await ompMetadata.flush()
    await metadataPool.close()
  } }
  if (smoke) {
    const project = resolve(appDataPath, 'smoke-project')
    await mkdir(project, { recursive: true })
    await addSelectedProject(context, project)
  }
  void codingPlugins.initialize(async () => {
    if (smoke && !liveCli) return ['omp', 'claude', 'codex']
    if (!legacyProfile) return []
    const statuses = await Promise.all((['omp', 'claude', 'codex'] as const).map(async (id) => ({
      id,
      available: Boolean(await (id === 'omp'
        ? initialDiscovery.then(() => discovery.executable('omp'))
        : id === 'claude' && process.platform === 'win32'
          ? windowsClaudeDiscovery.detect({ refresh: true }).then((result) => result.path)
          : coding.resolveExecutable(id))),
    })))
    return statuses.filter(({ available }) => available).map(({ id }) => id)
  }).catch((error) => diagnostic(`[workbench-service] coding plugin migration: ${errorMessage(error)}`))
  agents.setDisabledModelsProvider(() => new Set(store.getSettings().ompDisabledModels))
  agents.setEventSink((payload) => {
    headless.onOmpEvent(payload)
    emit({ event: 'agent:event', payload })
  })
  sessions.bindRuntimeHooks({
    get: (path) => agents.getForSession(path), all: () => agents.list(),
    stop: (path) => agents.stopForSession(path), rename: (path, title) => agents.renameForSession(path, title),
  })
  return context
}

async function main(): Promise<void> {
  const [appDataPath, resourceRoot, mode, ...extra] = process.argv.slice(2)
  if (!appDataPath || !resourceRoot || extra.length || (mode !== undefined && mode !== '--smoke' && mode !== '--live-cli-ui')) {
    throw new Error('Usage: workbench-service <absolute appDataPath> <absolute resourceRoot> [--smoke]')
  }
  const context = await createContext(appDataPath, resourceRoot, mode !== undefined, mode === '--live-cli-ui')
  context.botControl = new BotControlService({
    create: async (options) => {
      options.environment = { ...options.environment, AIO_BOT_CLI: resolve(__dirname, 'aio-bot-cli.cjs'), AIO_BOT_NODE: process.execPath }
      internalBotWorkerOptions.add(options)
      const result = await dispatch(context, { id: 'bot', channel: 'terminal:create', args: [options] })
      if (!isRecord(result) || typeof result.terminalId !== 'string' || typeof result.shell !== 'string') throw new Error('Terminal creation failed')
      const receipt = { terminalId: result.terminalId, shell: result.shell }
      emit({ event: 'bot:terminal-created', payload: { ...receipt, agent: options.agent, cwd: options.cwd, projectId: options.projectId } })
      return receipt
    },
    submit: async (terminalId, data) => (await terminalService(context)).submitTask(terminalOwner, terminalId, data),
    kill: async (terminalId) => Boolean(await dispatch(context, { id: 'bot', channel: 'terminal:kill', args: [terminalId] })),
  })
  activeBotControl = context.botControl
  emit({ event: 'workbench:ready', payload: { smoke: context.smoke, harnesses: context.discovery.snapshot() } })
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let queue = Promise.resolve()
  const backgroundReplies = new Set<Promise<void>>()
  const backgroundReads = new Set([
    'app:get-meta', 'app:list-coding-cli-processes', 'app:list-coding-cli-history', 'app:refresh-coding-cli-history', 'coding-plugins:list', 'coding:status', 'coding:list', 'coding:list-summaries', 'coding:read',
    'projects:list', 'providers:catalog', 'sessions:list', 'sessions:read', 'terminal:list-restorable',
  ])
  lines.on('line', (line) => {
    queue = queue.then(async () => {
      if (Buffer.byteLength(line) > MAX_WIRE_LINE_BYTES) throw new TypeError('Request exceeded the wire limit')
      const request = requireRequest(JSON.parse(line))
      const reply = dispatch(context, request).then(
        (result) => emit({ id: request.id, result }),
        (error) => emit({ id: request.id, error: errorMessage(error) }),
      )
      if (backgroundReads.has(request.channel)) {
        // Keep user actions moving while the sidecar reads the catalogs.
        backgroundReplies.add(reply)
        void reply.then(() => backgroundReplies.delete(reply), () => backgroundReplies.delete(reply))
      } else {
        await reply
      }
    }).catch((error) => diagnostic('[workbench-service] ' + errorMessage(error)))
  })
  await new Promise<void>((resolveEnd) => lines.once('close', resolveEnd))
  await queue
  const running = context.terminals?.runningTerminalIds()
  const runningEntries = [...context.terminalRestores].filter(([id]) => running?.has(id)).map(([, entry]) => entry)
  const unavailablePlugins = new Set<TerminalAgent>()
  let pluginStatusTimeout: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      pluginStatusTimeout = setTimeout(() => reject(new Error('Coding CLI plugin status timed out')), 2_000)
      pluginStatusTimeout.unref()
    })
    for (const plugin of await Promise.race([context.codingPlugins.list(), timeout])) {
      if (!plugin.ready) unavailablePlugins.add(plugin.id)
    }
  } catch { unavailablePlugins.add('omp').add('claude').add('codex') }
  finally { if (pluginStatusTimeout) clearTimeout(pluginStatusTimeout) }
  await context.store.update((state) => {
    const projects = new Set(state.projects.map(({ id }) => id))
    state.terminalRestores = reconcileTerminalRestores({
      saved: state.terminalRestores ?? [],
      running: runningEntries,
      unavailablePlugins,
      restored: context.restoredTerminalIds,
      projects,
    })
  }).catch((error) => diagnostic('[workbench-service] terminal restore: ' + errorMessage(error)))
  await Promise.all([context.agents.stopAll(), context.coding.stopAll(), context.terminals?.killAll(), context.initialDiscovery, ...backgroundReplies])
  await context.botControl?.stop()
  activeBotControl = undefined
  await context.launchLedger.close()
  await context.store.beginShutdown()
  await context.flushOmpMetadata()
}

void main().then(
  () => process.exit(0),
  (error) => { diagnostic('[workbench-service] ' + errorMessage(error)); process.exit(1) },
)
