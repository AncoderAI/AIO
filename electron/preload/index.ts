import { contextBridge, ipcRenderer } from 'electron'
import type { AgentBrowserActivityEvent, AgentBrowserPointerEvent, AgentBrowserState, AppUpdateState, DiagnosticsExportResult, DiagnosticsLogLevel, DiagnosticsSummary, LongRunSessionSnapshot, NightTaskSnapshot, OmpInstallPhase, PrimeEventEnvelope, PrimeWorkApi, SessionChangeEvent, SkillRunSnapshot, TerminalDataEvent, TerminalExitEvent } from '../../src/types/api'

function subscribe<T>(channel: string, callback: (payload: T) => void): () => void {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function')
  const listener = (_event: Electron.IpcRendererEvent, payload: unknown): void => {
    if (typeof payload === 'object' && payload !== null) callback(payload as T)
  }
  ipcRenderer.on(channel, listener)
  return () => { ipcRenderer.removeListener(channel, listener) }
}

function subscribeSignal(channel: string, callback: () => void): () => void {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function')
  const listener = (): void => callback()
  ipcRenderer.on(channel, listener)
  return () => { ipcRenderer.removeListener(channel, listener) }
}

const api: PrimeWorkApi = {
  app: {
    getMeta: () => ipcRenderer.invoke('app:get-meta'),
    listCodingCliProcesses: () => ipcRenderer.invoke('app:list-coding-cli-processes'),
    refreshHarnesses: () => ipcRenderer.invoke('app:refresh-harnesses'),
    openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
    revealPath: (path) => ipcRenderer.invoke('app:reveal-path', path),
    popupMenu: (menu, x, y) => ipcRenderer.invoke('app:popup-menu', menu, x, y),
    setTitleBarTheme: (theme) => ipcRenderer.invoke('app:set-title-bar-theme', theme),
    onOpenSettings: (callback) => subscribeSignal('app:open-settings', callback),
    installOmp: () => ipcRenderer.invoke('app:install-omp'),
    onInstallOmpProgress: (callback) => subscribe<{ phase: OmpInstallPhase }>('app:install-omp-progress', (payload) => callback(payload.phase)),
  },
  updates: {
    getState: () => ipcRenderer.invoke('updates:get-state'),
    check: () => ipcRenderer.invoke('updates:check'),
    downloadAndInstall: () => ipcRenderer.invoke('updates:download-and-install'),
    onChanged: (callback) => subscribe<AppUpdateState>('updates:changed', callback),
  },
  projects: {
    list: (harness) => ipcRenderer.invoke('projects:list', harness),
    listInitial: (harness, currentOnly) => ipcRenderer.invoke('projects:list-initial', harness, currentOnly),
    listFiles: (root, harness) => ipcRenderer.invoke('projects:list-files', root, harness),
    listDirectory: (root, directory, harness) => ipcRenderer.invoke('projects:list-directory', root, directory, harness),
    listWorktrees: (cwd, harness) => ipcRenderer.invoke('projects:list-worktrees', cwd, harness),
    openWorktree: (cwd, path, harness) => ipcRenderer.invoke('projects:open-worktree', cwd, path, harness),
    createWorktree: (cwd, branch, harness) => ipcRenderer.invoke('projects:create-worktree', cwd, branch, harness),
    add: (harness) => ipcRenderer.invoke('projects:add', harness),
    grantInferred: (path, harness) => ipcRenderer.invoke('projects:grant-inferred', path, harness),
    remove: (id, harness) => ipcRenderer.invoke('projects:remove', id, harness),
    touch: (id, harness) => ipcRenderer.invoke('projects:touch', id, harness),
  },
  sessions: {
    list: (projectPath, includeArchived, harness, force) => ipcRenderer.invoke('sessions:list', projectPath, includeArchived, harness, force),
    read: (filePath) => ipcRenderer.invoke('sessions:read', filePath),
    rename: (filePath, title) => ipcRenderer.invoke('sessions:rename', filePath, title),
    archive: (filePath, archived) => ipcRenderer.invoke('sessions:archive', filePath, archived),
    onChanged: (callback) => subscribe<SessionChangeEvent>('sessions:changed', callback),
  },
  agent: {
    start: (options) => ipcRenderer.invoke('agent:start', options),
    command: (runtimeId, command) => ipcRenderer.invoke('agent:command', runtimeId, command),
    stop: (runtimeId) => ipcRenderer.invoke('agent:stop', runtimeId),
    list: () => ipcRenderer.invoke('agent:list'),
    onEvent: (callback) => subscribe<PrimeEventEnvelope>('agent:event', callback),
  },
  longRun: {
    start: (options) => ipcRenderer.invoke('long-run:start', options),
    stop: () => ipcRenderer.invoke('long-run:stop'),
    get: () => ipcRenderer.invoke('long-run:get'),
    detectVerify: (cwd) => ipcRenderer.invoke('long-run:detect-verify', cwd),
    continue: (runId) => ipcRenderer.invoke('long-run:continue', runId),
    discard: (runId) => ipcRenderer.invoke('long-run:discard', runId),
    onChanged: (callback) => subscribe<LongRunSessionSnapshot>('long-run:changed', callback),
    createTask: (options) => ipcRenderer.invoke('long-run:create-task', options),
    listTasks: () => ipcRenderer.invoke('long-run:list-tasks'),
    pauseTask: (taskId) => ipcRenderer.invoke('long-run:pause-task', taskId),
    resumeTask: (taskId) => ipcRenderer.invoke('long-run:resume-task', taskId),
    cancelTask: (taskId) => ipcRenderer.invoke('long-run:cancel-task', taskId),
    recheckTaskQuota: (taskId) => ipcRenderer.invoke('long-run:recheck-task-quota', taskId),
    deleteTask: (taskId) => ipcRenderer.invoke('long-run:delete-task', taskId),
    onTasksChanged: (callback) => subscribe<NightTaskSnapshot[]>('long-run:tasks-changed', callback),
  },
  skillRuns: {
    start: (options) => ipcRenderer.invoke('skill-runs:start', options),
    get: () => ipcRenderer.invoke('skill-runs:get'),
    stop: () => ipcRenderer.invoke('skill-runs:stop'),
    continue: (runId, extraBudgetMs) => ipcRenderer.invoke('skill-runs:continue', runId, extraBudgetMs),
    report: (runId) => ipcRenderer.invoke('skill-runs:report', runId),
    install: (runId, name) => ipcRenderer.invoke('skill-runs:install', runId, name),
    onChanged: (callback) => subscribe<SkillRunSnapshot>('skill-runs:changed', callback),
  },
  providers: {
    catalog: (force, harness) => ipcRenderer.invoke('providers:catalog', force, harness),
    setEnabled: (providerId, enabled, harness) => ipcRenderer.invoke('providers:set-enabled', providerId, enabled, harness),
    setDisabled: (providerIds, harness) => ipcRenderer.invoke('providers:set-disabled', providerIds, harness),
    setModelEnabled: (modelKey, enabled, harness) => ipcRenderer.invoke('providers:set-model-enabled', modelKey, enabled, harness),
  },
  terminal: {
    create: (options) => ipcRenderer.invoke('terminal:create', options),
    bindSession: (terminalId, sessionPath) => ipcRenderer.invoke('terminal:bind-session', terminalId, sessionPath),
    input: (terminalId, data, isTask) => { ipcRenderer.send('terminal:input', terminalId, data, isTask) },
    resize: (terminalId, cols, rows) => { ipcRenderer.send('terminal:resize', terminalId, cols, rows) },
    setActiveContext: (terminalId, context) => { ipcRenderer.send('terminal:set-active-context', terminalId, context) },
    clearActiveContext: (terminalId) => { ipcRenderer.send('terminal:clear-active-context', terminalId) },
    kill: (terminalId) => ipcRenderer.invoke('terminal:kill', terminalId),
    onData: (callback) => subscribe<TerminalDataEvent>('terminal:data', callback),
    onExit: (callback) => subscribe<TerminalExitEvent>('terminal:exit', callback),
  },
  git: {
    status: (cwd) => ipcRenderer.invoke('git:status', cwd),
    diff: (cwd, path, staged) => ipcRenderer.invoke('git:diff', cwd, path, staged),
    stage: (cwd, paths) => ipcRenderer.invoke('git:stage', cwd, paths),
    unstage: (cwd, paths) => ipcRenderer.invoke('git:unstage', cwd, paths),
    restore: (cwd, paths) => ipcRenderer.invoke('git:restore', cwd, paths),
    commit: (cwd, message) => ipcRenderer.invoke('git:commit', cwd, message),
  },
  plugins: {
    list: (projectPath, harness) => ipcRenderer.invoke('plugins:list', projectPath, harness),
    install: (source, harness) => ipcRenderer.invoke('plugins:install', source, harness),
    installExtension: (input, harness) => ipcRenderer.invoke('plugins:install-extension', input, harness),
    connectMcp: (input, harness) => ipcRenderer.invoke('plugins:connect-mcp', input, harness),
    setMcpEnabled: (input, harness) => ipcRenderer.invoke('plugins:set-mcp-enabled', input, harness),
    mutateCapability: (input, harness) => ipcRenderer.invoke('plugins:mutate-capability', input, harness),
    refresh: (harness) => ipcRenderer.invoke('plugins:refresh', harness),
    readSkillDocument: (path, harness) => ipcRenderer.invoke('plugins:read-skill-document', path, harness),
    artifacts: (input) => ipcRenderer.invoke('plugins:artifacts', input),
    workflows: (input) => ipcRenderer.invoke('plugins:workflows', input),
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    update: (patch) => ipcRenderer.invoke('settings:update', patch),
    resetBrowserData: () => ipcRenderer.invoke('settings:reset-browser-data'),
  },
  browser: {
    state: () => ipcRenderer.invoke('browser:state'),
    attachTab: (tabId, webContentsId) => ipcRenderer.invoke('browser:attach-tab', tabId, webContentsId),
    selectTab: (tabId) => ipcRenderer.invoke('browser:select-tab', tabId),
    closeTab: (tabId) => ipcRenderer.invoke('browser:close-tab', tabId),
    setPreviewContext: (webContentsId, sessionFile) => ipcRenderer.invoke('browser:set-preview-context', webContentsId, sessionFile),
    navigateTab: (tabId, action, url) => ipcRenderer.invoke('browser:navigate-tab', tabId, action, url),
    onChanged: (callback) => subscribe<AgentBrowserState>('browser:changed', callback),
    onPointer: (callback) => subscribe<AgentBrowserPointerEvent>('browser:pointer', callback),
    onActivity: (callback) => subscribe<AgentBrowserActivityEvent>('browser:activity', callback),
  },
  diagnostics: {
    summary: (): Promise<DiagnosticsSummary> => ipcRenderer.invoke('diagnostics:summary'),
    export: (): Promise<DiagnosticsExportResult> => ipcRenderer.invoke('diagnostics:export'),
    reveal: () => ipcRenderer.invoke('diagnostics:reveal'),
    log: (level: DiagnosticsLogLevel, message: string, detail?: Record<string, unknown>) => {
      // Logging must never throw for the caller (e.g. a window.onerror handler).
      try { ipcRenderer.send('diagnostics:log', level, message, detail) } catch { /* best effort */ }
    },
  },
}

for (const domain of Object.values(api)) Object.freeze(domain)
contextBridge.exposeInMainWorld('prime', Object.freeze(api))
