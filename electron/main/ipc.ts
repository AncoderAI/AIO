import { ipcMain, shell, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron'
import type { ApplicationMenuName, AppMeta, HarnessId, InstalledOmp, LongRunSessionSnapshot, OmpInstallPhase, SessionChangeEvent, ThemeMode } from '../../src/types/api'
import type { AgentRpcManager } from './agent-rpc'
import { listCodingCliProcesses } from './coding-cli-processes'
import type { DiagnosticsService } from './diagnostics'
import type { GitService } from './git'
import type { LongRunService } from './long-run/service'
import { noopLogger, type Logger, type LogLevel } from './logging'
import type { NightTaskService } from './long-run/night-tasks'
import type { SkillRunService } from './skill-run/service'
import type { ModelCatalogProvider } from './model-catalog'
import type { PluginService } from './plugins'
import type { ProjectService } from './projects'
import type { SettingsService } from './settings-schedules'
import type { SessionService } from './sessions'
import type { TerminalService } from './terminal'
import type { UpdateService } from './updates'
import type { AgentBrowserService } from './browser/agent-service'
import { requireExistingPath, requireRecord, requireString, requireWebUrl } from './validation'

const RENDERER_LOG_WINDOW_MS = 10_000
const RENDERER_LOG_MAX_PER_WINDOW = 200

function requireLogLevel(value: unknown): LogLevel {
  if (value === 'debug' || value === 'info' || value === 'warn' || value === 'error') return value
  throw new TypeError('Invalid log level')
}

interface Services {
  meta: AppMeta
  refreshHarnesses(): Promise<{ meta: AppMeta; settings: ReturnType<SettingsService['get']> }>
  popupApplicationMenu(sender: WebContents, menu: ApplicationMenuName, x: number, y: number): boolean
  setTitleBarTheme(sender: WebContents, theme: Exclude<ThemeMode, 'system'>): boolean
  projects: ProjectService
  sessions: SessionService
  agents: AgentRpcManager
  terminals: TerminalService
  git: GitService
  plugins: PluginService
  catalog: ModelCatalogProvider
  settings: SettingsService
  updates: UpdateService
  browser: AgentBrowserService
  longRun: LongRunService
  /** Optional only for compatibility with focused IPC harnesses; the desktop always provides it. */
  nightTasks?: NightTaskService
  skillRuns: SkillRunService
  /** Applies the persisted interface scale to every live app renderer. */
  applyInterfaceZoom?(scale: number): void
  installOmp(onProgress: (phase: OmpInstallPhase) => void): Promise<InstalledOmp>
  /** Optional only for compatibility with focused IPC harnesses; the desktop always provides it once the local disk logger is up. */
  diagnostics?: DiagnosticsService
  /** Scoped logger for this module's own diagnostics (rejected IPC calls, registration churn). */
  logger?: Logger
  /** Forwards a renderer-originated log record (window.onerror, ErrorBoundary, explicit calls) into the local diagnostics log. */
  logRendererEvent?(level: LogLevel, message: string, detail?: Record<string, unknown>): void
}

/** Strict enum gate for the untrusted optional harness argument; absence means 'omp'. */
function requireHarness(value: unknown): HarnessId {
  if (value === undefined || value === 'omp') return 'omp'
  throw new TypeError('Invalid harness')
}

function requireApplicationMenu(value: unknown): ApplicationMenuName {
  if (value === 'file' || value === 'edit' || value === 'view' || value === 'window' || value === 'help') return value
  throw new TypeError('Invalid application menu')
}

function requireMenuCoordinate(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10_000) throw new TypeError('Invalid menu coordinate')
  return Math.round(value)
}

function requireResolvedTheme(value: unknown): Exclude<ThemeMode, 'system'> {
  if (value === 'light' || value === 'dark') return value
  throw new TypeError('Invalid resolved theme')
}

type IpcEvent = IpcMainInvokeEvent | IpcMainEvent

export function isTrustedRendererUrl(url: string, expectedRendererUrl: string): boolean {
  try {
    const actual = new URL(url)
    const expected = new URL(expectedRendererUrl)
    // Fragments never cross the document/security boundary; allow in-document anchors only.
    actual.hash = ''
    expected.hash = ''
    return actual.href === expected.href
  } catch { return false }
}

export interface IpcRegistration {
  authorize(webContents: WebContents): void
  revoke(webContentsId: number): void
  dispose(): void
}

let activeIpcRegistration: IpcRegistration | null = null

export function registerIpc(services: Services, expectedRendererUrl: string): IpcRegistration {
  const log = services.logger ?? noopLogger
  if (activeIpcRegistration) {
    log.warn('registerIpc called while a previous registration was still active; disposing the previous registration')
    activeIpcRegistration.dispose()
  }
  const authorized = new Map<number, WebContents>()
  const invokeChannels: string[] = []
  const eventChannels: string[] = []
  const rendererLogLimiter = new Map<number, { windowStart: number; count: number }>()
  let closed = false

  const verify = (event: IpcEvent): void => {
    const trustedFrame = event.senderFrame === event.sender.mainFrame
      && isTrustedRendererUrl(event.senderFrame.url, expectedRendererUrl)
      && isTrustedRendererUrl(event.sender.getURL(), expectedRendererUrl)
    if (closed || !authorized.has(event.sender.id) || event.sender.isDestroyed() || !trustedFrame) throw new Error('IPC sender is not authorized')
  }
  const handle = (channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown | Promise<unknown>): void => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (event, ...args) => { verify(event); return listener(event, ...args) })
    invokeChannels.push(channel)
  }
  const on = (channel: string, listener: (event: IpcMainEvent, ...args: unknown[]) => void): void => {
    const wrapped = (event: IpcMainEvent, ...args: unknown[]) => {
      try { verify(event); listener(event, ...args) } catch (error) { log.warn(`rejected ${channel}`, { reason: error instanceof Error ? error.message : String(error) }) }
    }
    // Symmetric with handle(): these are private fixed channels, so any prior listener is stale.
    ipcMain.removeAllListeners(channel)
    ipcMain.on(channel, wrapped)
    eventChannels.push(channel)
  }
  const nightTasks = (): NightTaskService => {
    if (!services.nightTasks) throw new Error('Night-task scheduling is unavailable in this application context')
    return services.nightTasks
  }
  const diagnostics = (): DiagnosticsService => {
    if (!services.diagnostics) throw new Error('Diagnostics logging is unavailable in this application context')
    return services.diagnostics
  }
  /** 10s/200-event budget per renderer, so a runaway forwarding loop cannot flood the disk log. */
  const allowRendererLog = (senderId: number): boolean => {
    const now = Date.now()
    const state = rendererLogLimiter.get(senderId)
    if (!state || now - state.windowStart >= RENDERER_LOG_WINDOW_MS) {
      rendererLogLimiter.set(senderId, { windowStart: now, count: 1 })
      return true
    }
    state.count += 1
    return state.count <= RENDERER_LOG_MAX_PER_WINDOW
  }

  handle('app:get-meta', () => services.meta)
  handle('app:list-coding-cli-processes', () => listCodingCliProcesses(new Map([
    ...services.terminals.taskSummaries(), ...services.agents.taskSummaries(),
  ])))
  handle('app:refresh-harnesses', () => services.refreshHarnesses())
  handle('app:popup-menu', (event, menu, x, y) => services.popupApplicationMenu(event.sender, requireApplicationMenu(menu), requireMenuCoordinate(x), requireMenuCoordinate(y)))
  handle('app:set-title-bar-theme', (event, theme) => services.setTitleBarTheme(event.sender, requireResolvedTheme(theme)))
  handle('app:open-external', async (_event, url) => {
    try { await shell.openExternal(requireWebUrl(url, { mailto: true }), { activate: true }); return true } catch (error) {
      log.warn('rejected app:open-external', { reason: error instanceof Error ? error.message : String(error) })
      return false
    }
  })
  handle('app:reveal-path', async (_event, path) => {
    let requested: string
    try { requested = await requireExistingPath(path) } catch (error) {
      log.warn('rejected app:reveal-path', { reason: error instanceof Error ? error.message : String(error) })
      return false
    }
    const authorizations: Array<() => Promise<string> | string> = [
      () => services.projects.authorizePath(requested),
      () => services.sessions.requireSessionPath(requested),
      () => services.plugins.authorizeReveal(requested),
    ]
    for (const authorize of authorizations) {
      let authorized: string
      try { authorized = await authorize() } catch { continue /* denial here defers to the next authorization domain */ }
      try {
        shell.showItemInFolder(authorized)
        return true
      } catch (error) {
        log.warn('rejected app:reveal-path', { reason: error instanceof Error ? error.message : String(error) })
        return false
      }
    }
    log.warn('rejected app:reveal-path: no authorization domain covers the path')
    return false
  })
  handle('app:install-omp', (event) => services.installOmp((phase) => {
    if (!event.sender.isDestroyed()) event.sender.send('app:install-omp-progress', { phase })
  }))
  handle('updates:get-state', () => services.updates.getState())
  handle('updates:check', () => services.updates.check())
  handle('updates:download-and-install', () => services.updates.downloadAndInstall())

  handle('projects:list', (_event, harness) => { requireHarness(harness); return services.projects.list() })
  handle('projects:list-initial', (_event, harness, currentOnly) => { requireHarness(harness); return services.projects.listInitial(currentOnly === true) })
  handle('projects:list-files', (_event, root, harness) => { requireHarness(harness); return services.projects.listFiles(root) })
  handle('projects:list-directory', (_event, root, directory, harness) => { requireHarness(harness); return services.projects.listDirectory(root, directory) })
  handle('projects:list-worktrees', (_event, cwd, harness) => { requireHarness(harness); return services.projects.listWorktrees(cwd) })
  handle('projects:open-worktree', (_event, cwd, path, harness) => { requireHarness(harness); return services.projects.openWorktree(cwd, path) })
  handle('projects:create-worktree', (_event, cwd, branch, harness) => { requireHarness(harness); return services.projects.createWorktree(cwd, branch) })
  handle('projects:add', (_event, harness) => { requireHarness(harness); return services.projects.add() })
  handle('projects:grant-inferred', (_event, path, harness) => { requireHarness(harness); return services.projects.grantInferred(path) })
  handle('projects:remove', (_event, id, harness) => { requireHarness(harness); return services.projects.remove(id) })
  handle('projects:touch', (_event, id, harness) => { requireHarness(harness); return services.projects.touch(id) })

  handle('sessions:list', (_event, projectPath, includeArchived, harness, force) => { requireHarness(harness); return services.sessions.list(projectPath, includeArchived, force) })
  handle('sessions:read', (_event, filePath) => services.sessions.read(filePath))
  handle('sessions:rename', (_event, filePath, title) => services.sessions.rename(filePath, title))
  handle('sessions:archive', async (_event, filePath, archived) => {
    const result = await services.sessions.archive(filePath, archived)
    if (archived === true) {
      services.browser.closeForSession(filePath)
    }
    return result
  })

  handle('agent:start', (_event, rawOptions) => {
    const options = requireRecord(rawOptions, 'options')
    requireHarness(options.harness)
    // The manager start schema rejects unknown keys; the routing field must
    // not reach it.
    const { harness: _harness, ...startOptions } = options
    return services.agents.start(startOptions)
  })
  handle('agent:command', (_event, runtimeId, command) => services.agents.command(runtimeId, command))
  handle('agent:stop', (_event, runtimeId) => services.agents.stop(runtimeId))
  handle('agent:list', () => services.agents.list())

  handle('long-run:start', (_event, options) => services.longRun.start(options))
  handle('long-run:stop', () => services.longRun.stop())
  handle('long-run:get', () => services.longRun.get())
  handle('long-run:detect-verify', (_event, cwd) => services.longRun.detectVerify(cwd))
  handle('long-run:continue', (_event, runId) => services.longRun.continue(runId))
  handle('long-run:discard', (_event, runId) => services.longRun.discard(runId))
  handle('long-run:create-task', (_event, rawOptions) => {
    const options = requireRecord(rawOptions, 'options')
    requireHarness(options.harness)
    const { harness: _harness, ...taskOptions } = options
    return nightTasks().create(taskOptions)
  })
  handle('long-run:list-tasks', () => nightTasks().list())
  handle('long-run:pause-task', (_event, taskId) => nightTasks().pause(taskId))
  handle('long-run:resume-task', (_event, taskId) => nightTasks().resume(taskId))
  handle('long-run:cancel-task', (_event, taskId) => nightTasks().cancel(taskId))
  handle('long-run:recheck-task-quota', (_event, taskId) => nightTasks().recheckQuota(taskId))
  handle('long-run:delete-task', (_event, taskId) => nightTasks().delete(taskId))

  handle('skill-runs:start', (_event, options) => services.skillRuns.start(options))
  handle('skill-runs:get', () => services.skillRuns.get())
  handle('skill-runs:stop', () => services.skillRuns.stop())
  handle('skill-runs:continue', (_event, runId, extraBudgetMs) => services.skillRuns.continue(runId, extraBudgetMs))
  handle('skill-runs:report', (_event, runId) => services.skillRuns.report(runId))
  handle('skill-runs:install', (_event, runId, name) => services.skillRuns.install(runId, name))

  const providerCatalog = (force = false) => services.catalog.catalog(force, new Set(services.settings.get().ompDisabledProviders), new Set(services.settings.get().ompDisabledModels))
  handle('providers:catalog', (_event, force, harness) => { requireHarness(harness); return providerCatalog(force === true) })
  handle('providers:set-enabled', async (_event, providerId, enabled, harness) => {
    requireHarness(harness)
    const id = requireString(providerId, 'providerId', { min: 1, max: 128, trim: true })
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
    const catalog = await providerCatalog()
    if (!catalog.providers.some((provider) => provider.id === id)) throw new Error('Provider was not found')
    const settings = services.settings.get()
    const disabledProviders = new Set(settings.ompDisabledProviders)
    const disabledModels = new Set(settings.ompDisabledModels)
    if (enabled) {
      disabledProviders.delete(id)
      for (const model of catalog.models) if (model.provider === id) disabledModels.delete(model.key)
    } else disabledProviders.add(id)
    await services.settings.update({
      ompDisabledProviders: [...disabledProviders].sort(),
      ompDisabledModels: [...disabledModels].sort(),
    })
    return providerCatalog()
  })
  handle('providers:set-disabled', async (_event, providerIds, harness) => {
    requireHarness(harness)
    if (!Array.isArray(providerIds) || providerIds.length > 256) throw new TypeError('providerIds must be a bounded array')
    const ids = [...new Set(providerIds.map((value, index) => requireString(value, `providerIds[${index}]`, { min: 1, max: 128, trim: true })))].sort()
    const catalog = await providerCatalog()
    const known = new Set(catalog.providers.map((provider) => provider.id))
    if (ids.some((id) => !known.has(id))) throw new Error('Provider was not found')
    const disabledModels = ids.length ? services.settings.get().ompDisabledModels : []
    await services.settings.update({ ompDisabledProviders: ids, ompDisabledModels: disabledModels })
    return providerCatalog()
  })
  handle('providers:set-model-enabled', async (_event, modelKey, enabled, harness) => {
    requireHarness(harness)
    const key = requireString(modelKey, 'modelKey', { min: 3, max: 385, trim: true })
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
    const catalog = await providerCatalog()
    const model = catalog.models.find((candidate) => candidate.key === key)
    if (!model) throw new Error('Model was not found')
    const provider = catalog.providers.find((candidate) => candidate.id === model.provider)
    if (!provider) throw new Error('Provider was not found')
    const settings = services.settings.get()
    const disabledProviders = new Set(settings.ompDisabledProviders)
    const disabledModels = new Set(settings.ompDisabledModels)
    const siblingKeys = catalog.models.filter((candidate) => candidate.provider === model.provider).map((candidate) => candidate.key)
    if (enabled) {
      if (!provider.enabled) {
        disabledProviders.delete(model.provider)
        for (const siblingKey of siblingKeys) if (siblingKey !== key) disabledModels.add(siblingKey)
      }
      disabledModels.delete(key)
    } else {
      disabledModels.add(key)
      if (!siblingKeys.some((siblingKey) => !disabledModels.has(siblingKey))) disabledProviders.add(model.provider)
    }
    await services.settings.update({
      ompDisabledProviders: [...disabledProviders].sort(),
      ompDisabledModels: [...disabledModels].sort(),
    })
    return providerCatalog()
  })

  handle('terminal:create', (event, options) => services.terminals.create(event.sender, options))
  handle('terminal:bind-session', (event, terminalId, sessionPath) => services.terminals.bindSession(event.sender, terminalId, sessionPath))
  on('terminal:input', (event, terminalId, data, isTask) => services.terminals.input(event.sender, terminalId, data, isTask))
  on('terminal:resize', (event, terminalId, cols, rows) => services.terminals.resize(event.sender, terminalId, cols, rows))
  on('terminal:set-active-context', (event, terminalId, context) => services.terminals.setActiveContext(event.sender, terminalId, context))
  on('terminal:clear-active-context', (event, terminalId) => services.terminals.clearActiveContext(event.sender, terminalId))
  handle('terminal:kill', (event, terminalId) => services.terminals.kill(event.sender, terminalId))

  handle('git:status', (_event, cwd) => services.git.status(cwd))
  handle('git:diff', (_event, cwd, path, staged) => services.git.diff(cwd, path, staged))
  handle('git:stage', (_event, cwd, paths) => services.git.stage(cwd, paths))
  handle('git:unstage', (_event, cwd, paths) => services.git.unstage(cwd, paths))
  handle('git:restore', (_event, cwd, paths) => services.git.restore(cwd, paths))
  handle('git:commit', (_event, cwd, message) => services.git.commit(cwd, message))

  handle('plugins:list', (_event, projectPath, harness) => { requireHarness(harness); return services.plugins.list(projectPath) })
  handle('plugins:install', (_event, source, harness) => { requireHarness(harness); return services.plugins.install(source) })
  handle('plugins:install-extension', (_event, input, harness) => { requireHarness(harness); return services.plugins.installExtension(input) })
  handle('plugins:connect-mcp', (_event, input, harness) => { requireHarness(harness); return services.plugins.connectMcp(input) })
  handle('plugins:set-mcp-enabled', (_event, input, harness) => { requireHarness(harness); return services.plugins.setMcpEnabled(input) })
  handle('plugins:mutate-capability', (_event, input, harness) => { requireHarness(harness); return services.plugins.mutateCapability(input) })
  handle('plugins:refresh', (_event, harness) => { requireHarness(harness); return services.plugins.refresh() })
  handle('plugins:read-skill-document', (_event, path, harness) => { requireHarness(harness); return services.plugins.readSkillDocument(path) })
  handle('plugins:artifacts', () => { throw new Error('Plugin platform session is not bound: platform channels are only available in the Tauri workbench host') })
  handle('plugins:workflows', () => { throw new Error('Plugin platform session is not bound: platform channels are only available in the Tauri workbench host') })

  handle('settings:get', () => services.settings.get())
  handle('settings:update', async (_event, patch) => {
    const previous = services.settings.get()
    const settings = await services.settings.update(patch)
    if (settings.interfaceFontScale !== previous.interfaceFontScale) services.applyInterfaceZoom?.(settings.interfaceFontScale)
    if (settings.askUserEnabled !== previous.askUserEnabled || settings.browserEnabled !== previous.browserEnabled) {
      await services.agents.requestRuntimeEnvironmentRefresh()
    }
    return settings
  })
  handle('settings:reset-browser-data', () => services.settings.resetBrowserData())

  handle('diagnostics:summary', () => diagnostics().summary())
  handle('diagnostics:export', () => diagnostics().export())
  handle('diagnostics:reveal', () => diagnostics().reveal())
  on('diagnostics:log', (event, rawLevel, rawMessage, rawDetail) => {
    const level = requireLogLevel(rawLevel)
    const message = requireString(rawMessage, 'message', { min: 1, max: 4_000 })
    const detail = rawDetail === undefined ? undefined : requireRecord(rawDetail, 'detail')
    if (!allowRendererLog(event.sender.id)) return
    services.logRendererEvent?.(level, message, detail)
  })

  handle('browser:state', () => services.browser.state())
  handle('browser:attach-tab', (_event, tabId, webContentsId) => services.browser.attachTab(tabId, webContentsId))
  handle('browser:select-tab', (_event, tabId) => services.browser.selectTab(tabId))
  handle('browser:close-tab', (_event, tabId) => services.browser.closeTab(tabId))
  handle('browser:set-preview-context', (_event, webContentsId, sessionFile) => services.browser.setPreviewContext(webContentsId, sessionFile))
  handle('browser:navigate-tab', (_event, tabId, action, url) => services.browser.navigateTab(tabId, action, url))

  const forwardSessionChange = (change: SessionChangeEvent): void => {
    for (const [id, contents] of authorized) {
      if (contents.isDestroyed()) { authorized.delete(id); continue }
      if (isTrustedRendererUrl(contents.getURL(), expectedRendererUrl)
        && isTrustedRendererUrl(contents.mainFrame.url, expectedRendererUrl)) contents.send('sessions:changed', change)
    }
  }
  const unsubscribeSessionChanges = services.sessions.onDidChange(forwardSessionChange)
  const forwardLongRunChange = (snapshot: LongRunSessionSnapshot): void => {
    for (const [id, contents] of authorized) {
      if (contents.isDestroyed()) { authorized.delete(id); continue }
      if (isTrustedRendererUrl(contents.getURL(), expectedRendererUrl)
        && isTrustedRendererUrl(contents.mainFrame.url, expectedRendererUrl)) contents.send('long-run:changed', snapshot)
    }
  }
  const unsubscribeLongRunChanges = services.longRun.onDidChange(forwardLongRunChange)
  const forwardNightTaskChange = (tasks: import('../../src/types/api').NightTaskSnapshot[]): void => {
    for (const [id, contents] of authorized) {
      if (contents.isDestroyed()) { authorized.delete(id); continue }
      if (isTrustedRendererUrl(contents.getURL(), expectedRendererUrl)
        && isTrustedRendererUrl(contents.mainFrame.url, expectedRendererUrl)) contents.send('long-run:tasks-changed', tasks)
    }
  }
  const unsubscribeNightTaskChanges = services.nightTasks?.onDidChange(forwardNightTaskChange) ?? (() => undefined)
  const browserSubscription = services.browser.onDidChange((state) => {
    for (const [id, contents] of authorized) {
      if (contents.isDestroyed()) { authorized.delete(id); continue }
      if (isTrustedRendererUrl(contents.getURL(), expectedRendererUrl)
        && isTrustedRendererUrl(contents.mainFrame.url, expectedRendererUrl)) contents.send('browser:changed', state)
    }
  })
  const unsubscribeBrowserChanges = typeof browserSubscription === 'function' ? browserSubscription : () => undefined
  const pointerSubscription = services.browser.onPointer((event) => {
    for (const [id, contents] of authorized) {
      if (contents.isDestroyed()) { authorized.delete(id); continue }
      if (isTrustedRendererUrl(contents.getURL(), expectedRendererUrl)
        && isTrustedRendererUrl(contents.mainFrame.url, expectedRendererUrl)) contents.send('browser:pointer', event)
    }
  })
  const unsubscribeBrowserPointer = typeof pointerSubscription === 'function' ? pointerSubscription : () => undefined
  const activitySubscription = services.browser.onActivity((event) => {
    for (const [id, contents] of authorized) {
      if (contents.isDestroyed()) { authorized.delete(id); continue }
      if (isTrustedRendererUrl(contents.getURL(), expectedRendererUrl)
        && isTrustedRendererUrl(contents.mainFrame.url, expectedRendererUrl)) contents.send('browser:activity', event)
    }
  })
  const unsubscribeBrowserActivity = typeof activitySubscription === 'function' ? activitySubscription : () => undefined

  const registration: IpcRegistration = {
    authorize(webContents) { if (!closed) authorized.set(webContents.id, webContents) },
    revoke(webContentsId) { authorized.delete(webContentsId); rendererLogLimiter.delete(webContentsId); void services.terminals.killOwner(webContentsId) },
    dispose() {
      if (closed) return
      closed = true
      if (activeIpcRegistration === registration) activeIpcRegistration = null
      authorized.clear()
      rendererLogLimiter.clear()
      unsubscribeSessionChanges()
      unsubscribeLongRunChanges()
      unsubscribeNightTaskChanges()
      if (typeof unsubscribeBrowserChanges === 'function') unsubscribeBrowserChanges()
      if (typeof unsubscribeBrowserPointer === 'function') unsubscribeBrowserPointer()
      if (typeof unsubscribeBrowserActivity === 'function') unsubscribeBrowserActivity()
      for (const channel of invokeChannels) ipcMain.removeHandler(channel)
      // Event listeners are removed wholesale only for our private fixed channels.
      for (const channel of eventChannels) ipcMain.removeAllListeners(channel)
    },
  }
  activeIpcRegistration = registration
  return registration
}
