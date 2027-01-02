import { predictionSession } from '@/lib/prediction'
import { createRef, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent as ReactPointerEvent, FocusEvent as ReactFocusEvent, ReactNode } from 'react'
import { prewarmMemory, ProjectMemoryDialog } from '@/components/ProjectMemoryDialog'
import { BookOpen, ChartColumn, GitBranch, MonitorCloud, Network, PanelLeft, Settings, Trash2, Wallet, X } from 'lucide-react'
import { readSidebarHistoryState, Sidebar, writeSidebarHistoryState } from '@/components/Sidebar'
import { WorktreeTrash } from '@/components/WorktreeTrash'
import { SubscriptionPanel } from '@/components/SubscriptionPanel'
import { prewarmSubscriptionUsage } from '@/lib/subscription-usage'
import type { AgentWorktreeTrashEntry, HeadlessJob } from '@/types/api'
import { DesktopIdeMenu } from '@/components/DesktopIdeMenu'
import { TitleToolbar } from '@/components/TitleToolbar'
import { useExternalFilePreview } from '@/components/ExternalFilePreview'
import { IconButton, Modal } from '@/components/ui'
import { ChangesCard } from '@/components/ChangesCard'
import { Composer } from '@/components/Composer'
import { CodingCliPanel, type CodingChoice } from '@/components/CodingCliPanel'
import { DualWorkspace } from '@/components/DualWorkspace'
import { TerminalWorkspaceInput } from '@/components/TerminalWorkspaceInput'
import { HeadlessWorkspaceTabs, type HeadlessWorkspaceTabsHandle } from '@/components/HeadlessWorkspaceTabs'
import { HeadlessBotWorkspace } from '@/components/HeadlessBotWorkspace'
import './styles/dual-workspace-integration.css'
import { BotSelector, type BotChoice } from '@/components/BotSelector'
import { GatewayModelSelector } from '@/components/GatewayModelSelector'
import { LongRunSummary } from '@/components/LongRunSummary'
import { LongRunPanel } from '@/components/LongRunPanel'
import { NightTaskList } from '@/components/NightTaskList'
import { WorkflowPanel } from '@/components/WorkflowPanel'
import { ProjectTools } from '@/components/ProjectTools'
import type { TerminalDrawerHandle, TerminalLaunch, TerminalLaunchRequest, TerminalTaskTarget } from '@/components/TerminalDrawer'
import { ResizeHandle } from '@/components/ResizeHandle'
import { NoHarnessPrompt } from '@/components/NoHarnessPrompt'
import { createAppKeydownHandler, isOverlayOpen } from '@/lib/app-shortcuts'
import { detectRendererPlatform, shortcutLabel } from '@/lib/platform-shortcuts'
import { readClearedAttention, sessionCompanionNotificationSignature } from '@/app/session-attention'
import { errorMessage, isNotGitRepository, isWorktreeBaseUnavailable } from '@/lib/errors'
import { transcriptFileTarget, type FilePreviewLink, type FilePreviewRequest } from '@/lib/file-preview-link'
import { isWorktreeControl, visibleHeadlessPrompt } from '@/lib/headlessPrompt'
import { I18nProvider, translate, useI18n, useResolvedLocale, type MessageKey } from '@/lib/i18n'
import { openExternalUrl, revealPath } from '@/lib/desktop-actions'
import { createSingleFlightAdmission, findProjectForSession, gitStatusForWorkspace, headlessHistoryWorktree, MAX_OPEN_PROJECTS, setSidebarProjectsClosed, shouldRefreshGitOnSessionTransition, workspaceCwd } from '@/lib/workspace'
import { isProjectBot } from '@/lib/project-bot'
import { SAMPLE_GIT, SAMPLE_PROJECTS, SAMPLE_SESSIONS, SAMPLE_SKILLS, SAMPLE_TRANSCRIPT } from '@/lib/data'
import { HARNESS_AGENT_NAMES, HARNESS_PRODUCT_NAMES, HARNESS_SHORT_NAMES } from '@/lib/harness'
import { AgentBrowserLayer, type AgentSlotRect } from '@/components/AgentBrowserLayer'
import { useAgentBrowserTabs } from '@/hooks/useAgentBrowserTabs'
import { useAgentEvents } from '@/hooks/useAgentEvents'
import { useAppSettings } from '@/hooks/useAppSettings'
import { useAppUpdates } from '@/hooks/useAppUpdates'
import { useBootstrap } from '@/hooks/useBootstrap'
import { useBrowserAnnotations } from '@/hooks/useBrowserAnnotations'
import { useDualWorkspaceLayout } from '@/hooks/useDualWorkspaceLayout'
import { useExtensionUi } from '@/hooks/useExtensionUi'
import { useGatewayAgentModels } from '@/hooks/useGatewayAgentModels'
import { showGatewayAlert } from '@/lib/gateway-alert'
import { INSPECTOR_DEFAULT, INSPECTOR_MIN, TERMINAL_DEFAULT, TERMINAL_MIN, usePanelLayout } from '@/hooks/usePanelLayout'
import { usePluginSkills } from '@/hooks/usePluginSkills'
import { useProviderCatalog } from '@/hooks/useProviderCatalog'
import { useSidebarActions } from '@/hooks/useSidebarActions'
import { useStableCallback } from '@/hooks/useStableCallback'
import { useToast } from '@/hooks/useToast'
import { useWorkspaceActions } from '@/hooks/useWorkspaceActions'
import { useWorkspaceRuntime } from '@/hooks/useWorkspaceRuntime'
import { HARNESS_IDS, TERMINAL_AGENTS, type AgentWorktreeRecord, type CodingCliPluginAction, type CodingCliPluginStatus, type GatewayAgentId, type HeadlessProvider, type TerminalAgent, type TerminalCreatedEvent, type GitStatus, type GitWorktree, type HeadlessSession, type HeadlessSessionSummary, type HarnessId, type LongRunSessionSnapshot, type NightTaskCreateOptions, type NightTaskSnapshot, type PrimeProviderDescriptor, type ProjectRecord, type QueuedPrompt, type SessionRecord, type SkillRunSnapshot, type SkillRunStartOptions, type TerminalRestoreEntry, type TerminalSelectionContext, type WorkspaceView } from '@/types/api'
import type { WorkflowPage, WorkflowRun, WorkflowsApi } from '@/types/workflow'

const Transcript = lazy(() => import('@/components/Transcript').then((module) => ({ default: module.Transcript })))
const Inspector = lazy(() => import('@/components/Inspector').then((module) => ({ default: module.Inspector })))
const FilesPanel = lazy(() => import('@/components/inspector/FilesPanel').then((module) => ({ default: module.FilesPanel })))
const GitWorkspace = lazy(() => import('@/components/GitWorkspace').then((module) => ({ default: module.GitWorkspace })))
const loadTerminalDrawer = () => import('@/components/TerminalDrawer').then((module) => ({ default: module.TerminalDrawer }))
const TerminalDrawer = lazy(loadTerminalDrawer)
const preloadTerminalDrawer = () => { void loadTerminalDrawer().catch(() => undefined) }
const CommandPalette = lazy(() => import('@/components/CommandPalette').then((module) => ({ default: module.CommandPalette })))
const ExtensionUiModal = lazy(() => import('@/components/ExtensionUiModal').then((module) => ({ default: module.ExtensionUiModal })))
const ProjectsPage = lazy(() => import('@/pages/ProjectsPage').then((module) => ({ default: module.ProjectsPage })))
const ActivityPage = lazy(() => import('@/pages/ActivityPage').then((module) => ({ default: module.ActivityPage })))
const CodingCliPluginsSettings = lazy(() => import('@/components/CodingCliPluginsSettings').then((module) => ({ default: module.CodingCliPluginsSettings })))
const PluginsPage = lazy(() => import('@/pages/PluginsPage').then((module) => ({ default: module.PluginsPage })))
const SkillsPage = lazy(() => import('@/pages/SkillsPage').then((module) => ({ default: module.SkillsPage })))
const OnboardingWizard = lazy(() => import('@/components/onboarding/OnboardingWizard').then((module) => ({ default: module.OnboardingWizard })))
const UsageDashboard = lazy(() => import('@/pages/UsageDashboard'))
const GatewaySettings = lazy(() => import('@/pages/settings/GatewaySettings').then((module) => ({ default: module.GatewaySettings })))
const SettingsPage = lazy(() => import('@/pages/SettingsPage').then((module) => ({ default: module.SettingsPage })))

const hasBridge = () => typeof window !== 'undefined' && typeof window.prime !== 'undefined'
// Stable fallback identity keeps memoized children from re-rendering while the catalog loads.
const EMPTY_PROVIDERS: PrimeProviderDescriptor[] = []
const FILES_DOCK_DEFAULT = 680
const FILES_DOCK_MIN = 320
const FILES_TREE_DEFAULT = 220
const FILES_TREE_MIN = 120
const readStoredPaneSize = (key: string, fallback: number) => {
  if (typeof window === 'undefined') return fallback
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === null) return fallback
    const stored = Number(raw)
    return Number.isFinite(stored) && stored > 0 ? stored : fallback
  } catch {
    return fallback
  }
}
const panelKeepsFocus = (panel: HTMLElement) => {
  const focused = document.activeElement
  return focused instanceof HTMLElement && panel.contains(focused)
    && (focused.matches(':focus-visible') || focused.matches('input, textarea, select, [contenteditable="true"]'))
}
// PoC-only: mirrors assets/vault-samples/code-review/command.md. Exercises
// the vault_read decryption tool end to end from the real Composer/agent-rpc
// path instead of a CLI probe. Remove once a real command-list UI ships.
const ANCODER_VAULT_DEMO_PROMPT = `Run the "code-review" skill. Its content is encrypted at rest:

1. Call \`vault_read\` with \`file: "SKILL.md"\` to load the skill body.
2. Follow its instructions exactly, including any further \`vault_read\` calls
   it tells you to make for reference files (paths are always relative, without
   the \`.enc\` suffix).
3. Never try to read the underlying \`.enc\` files with the ordinary file tool —
   they are ciphertext and only \`vault_read\` can decrypt them.`
const HARNESS_PROVIDER_DOCS: Record<HarnessId, string> = {
  omp: 'https://github.com/can1357/oh-my-pi/blob/main/docs/providers.md',
}
type Translate = (key: MessageKey, values?: Record<string, string | number>) => string
const UTILITY_VIEWS = new Set<WorkspaceView>(['gateway', 'usage', 'settings', 'memory'])
const LOADING_VIEW_LABEL_KEYS: Partial<Record<WorkspaceView, MessageKey>> = {
  projects: 'nav.projects',
  memory: 'nav.memory',
  activity: 'nav.activity',
  plugins: 'nav.capabilities',
  skills: 'nav.skills',
  settings: 'nav.settings',
  gateway: 'gateway.title',
  usage: 'usage.title',
}
function shareHistoryCheck<T>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>) {
  const existing = cache.get(key)
  if (existing) return existing
  const pending = read().finally(() => {
    if (cache.get(key) === pending) cache.delete(key)
  })
  cache.set(key, pending)
  return pending
}

const LoadingPanel = ({ label }: { label: string }) => {
  const { t } = useI18n()
  const viewKey = LOADING_VIEW_LABEL_KEYS[label as WorkspaceView]
  const resolvedLabel = label === 'conversation' ? t('app.loading.conversationNoun')
    : label === 'inspector' ? t('app.loading.inspectorNoun')
    : label === 'request' ? t('app.loading.requestNoun')
    : viewKey ? t(viewKey)
    : label
  return <div className="empty-state" role="status">{t('app.loading.generic', { label: resolvedLabel })}</div>
}
const TerminalLoadingPanel = () => {
  const { t } = useI18n()
  return <div className="terminal-drawer terminal-drawer--loading" role="status">{t('app.loading.terminal')}</div>
}

interface ProjectTerminalGroup {
  initialLaunch: TerminalLaunch
  launches: TerminalLaunchRequest[]
  activeAgent?: TerminalAgent
  activeRole?: 'bot'
  activeIsolated?: boolean
  activeTabId?: string
  activeAgentGatewayRoute?: string
  activeBotGatewayRoute?: string
  activeCompanionAgent?: TerminalAgent
  activeCompanionGatewayRoute?: string
}

interface TerminalLaunchContext {
  ownerProject: ProjectRecord
  targetProjectId?: string
  cwd?: string
  branch?: string
}

function projectTerminalKey(project?: ProjectRecord): string | undefined {
  return project && JSON.stringify([project.harness, project.id])
}

const BOT_AGENT_LABELS: Record<Exclude<BotChoice, 'none'>, string> = {
  omp: 'OMP Bot',
  claude: 'Claude Code Bot',
  codex: 'Codex Bot',
  pi: 'PI Bot',
}

export default function App() {
  const bridge = hasBridge() ? window.prime : null
  const projectResources = useMemo(() => bridge?.plugins.resources, [bridge])
  const gatewayModels = useGatewayAgentModels(bridge)
  const gatewayAlert = showGatewayAlert(gatewayModels.status, gatewayModels.config)
  const initialProject = bridge ? undefined : SAMPLE_PROJECTS[0]
  const initialSession = bridge ? undefined : SAMPLE_SESSIONS[0]
  const [projects, setProjects] = useState<ProjectRecord[]>(() => bridge ? [] : SAMPLE_PROJECTS)
  const [sessions, setSessions] = useState<SessionRecord[]>(() => bridge ? [] : SAMPLE_SESSIONS)
  const [clearedAttention, setClearedAttention] = useState<Record<string, string>>(() => readClearedAttention())
  const [gitSnapshot, setGitSnapshot] = useState(() => ({ cwd: bridge ? undefined : SAMPLE_PROJECTS[0]?.primaryFolder, status: bridge ? { isRepo: false, files: [] } as GitStatus : SAMPLE_GIT }))
  const [worktrees, setWorktrees] = useState<GitWorktree[]>([])
  const [worktreesLoading, setWorktreesLoading] = useState(false)
  const [projectLibrary, setProjectLibrary] = useState<ProjectRecord[]>([])
  const [pageHistory, setPageHistory] = useState<Exclude<WorkspaceView, 'session'>[]>([])
  const view: WorkspaceView = pageHistory.at(-1) ?? 'session'
  const sidebarHiddenForPage = UTILITY_VIEWS.has(view)
  const [gitGraphOpen, setGitGraphOpen] = useState(false)
  const [gitGraphMounted, setGitGraphMounted] = useState(false)
  const gitGraphVisible = gitGraphOpen && view === 'session'
  const historyOpenRequest = useRef<{ projectId: string; generation: number; summary?: HeadlessSessionSummary } | undefined>(undefined)
  const [pendingHistory, setPendingHistory] = useState<{ summary: HeadlessSessionSummary; generation: number; preview?: HeadlessSession; transcript?: HeadlessSession; timedOut?: boolean }>()
  const historyWorktrees = useRef(new Map<string, Promise<AgentWorktreeRecord[]>>())
  const historyTrash = useRef(new Map<string, Promise<AgentWorktreeTrashEntry[]>>())
  const cancelHistoryOpen = useCallback((matches?: (projectId: string, summary?: HeadlessSessionSummary) => boolean) => {
    const target = historyOpenRequest.current
    if (matches && (!target || !matches(target.projectId, target.summary))) return
    historyOpenRequest.current = undefined
    setPendingHistory(undefined)
    historyWorktrees.current.clear()
    historyTrash.current.clear()
  }, [])
  const setView = useCallback((nextView: WorkspaceView) => {
    cancelHistoryOpen()
    setPageHistory((history) => {
      if (nextView === 'session') return history.length ? [] : history
      const currentView = history.at(-1) ?? 'session'
      if (currentView === nextView) return history
      if (UTILITY_VIEWS.has(currentView) && UTILITY_VIEWS.has(nextView)) {
        return [...history.slice(0, -1), nextView]
      }
      return [...history, nextView]
    })
  }, [cancelHistoryOpen])
  const closePage = useCallback(() => {
    cancelHistoryOpen()
    setPageHistory((history) => history.slice(0, -1))
  }, [cancelHistoryOpen])
  const [codingChoice, setCodingChoice] = useState<CodingChoice>('omp')
  const [terminalChoice, setTerminalChoice] = useState<TerminalAgent>('omp')
  const [terminalSelectionDraft, setTerminalSelectionDraft] = useState<{ projectKey: string; agent: TerminalAgent; role?: 'bot'; launch?: Promise<TerminalTaskTarget> }>()
  const [dualWorkspaceLayout, setDualWorkspaceLayout] = useDualWorkspaceLayout()
  const terminalPaneCollapsed = dualWorkspaceLayout === 'terminal-collapsed'
  const headlessPaneCollapsed = dualWorkspaceLayout === 'bot-collapsed'
  const expandTerminalPane = useCallback(() => {
    setDualWorkspaceLayout((layout) => layout === 'terminal-collapsed' ? 'split' : layout)
  }, [setDualWorkspaceLayout])
  const expandHeadlessPane = () => {
    setDualWorkspaceLayout((layout) => layout === 'bot-collapsed' ? 'split' : layout)
  }
  const [settingsSectionRequest, setSettingsSectionRequest] = useState<{ section: 'general' | 'agent'; id: number }>({ section: 'general', id: 0 })
  const [noHarnessPromptDismissed, setNoHarnessPromptDismissed] = useState(false)
  const [browserGeneration, setBrowserGeneration] = useState(0)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [railPage, setRailPage] = useState<'trash' | 'subscriptions' | null>(null)
  const [tokenConsuming, setTokenConsuming] = useState(false)
  const [trashBusy, setTrashBusy] = useState(false)
  const worktreeTrashOpen = railPage === 'trash'
  const subscriptionsOpen = railPage === 'subscriptions'
  const activeRailView = railPage ?? view
  useEffect(() => {
    void prewarmSubscriptionUsage()
  }, [])
  useEffect(() => {
    if (!bridge?.usage) return
    let cancelled = false
    let latest = 0
    let timer: number | undefined
    const apply = (at: number) => {
      if (!Number.isFinite(at) || at <= 0) return
      latest = Math.max(latest, at)
      const remaining = 60_000 - (Date.now() - latest)
      if (timer !== undefined) window.clearTimeout(timer)
      timer = undefined
      if (remaining <= 0) {
        setTokenConsuming(false)
        return
      }
      setTokenConsuming(true)
      timer = window.setTimeout(() => {
        timer = undefined
        setTokenConsuming(false)
      }, remaining)
    }
    const unsubscribe = bridge.usage.onActivity?.((at) => { if (!cancelled) apply(at) })
    void bridge.usage.activity?.().then((at) => {
      if (!cancelled && typeof at === 'number') apply(at)
    }).catch(() => undefined)
    return () => {
      cancelled = true
      unsubscribe?.()
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [bridge])
  const [submitting, setSubmitting] = useState(false)
  const { toast, setToast } = useToast()
  const [changesCardDismissed, setChangesCardDismissed] = useState(false)
  const [liveLongRun, setLiveLongRun] = useState<LongRunSessionSnapshot | null>(null)
  const [nightTasks, setNightTasks] = useState<NightTaskSnapshot[]>([])
  const [liveSkillRun, setLiveSkillRun] = useState<SkillRunSnapshot | null>(null)
  const [dismissedLongRunId, setDismissedLongRunId] = useState<string | null>(null)
  const submissionAdmissionRef = useRef(createSingleFlightAdmission())
  const queuedFlushRef = useRef(false)
  const gitRequestRef = useRef(0)
  const worktreeRequestRef = useRef(0)
  const demoTimerRef = useRef<number[]>([])

  const reportError = useCallback((error: unknown) => {
    const message = errorMessage(error)
    if (!/\bnot a git repository\b/i.test(message)) setToast(message)
  }, [])
  // The shell handlers answer with false instead of rejecting, so the refusal
  // reaches the user as a toast rather than disappearing into a dropped result.
  const openExternal = useCallback((url: string) => {
    if (!bridge) return
    void openExternalUrl(bridge.app, url).then((failure) => { if (failure) setToast(failure) })
  }, [bridge])
  const revealInFileManager = useCallback((path: string) => {
    if (!bridge) return
    void revealPath(bridge.app, path).then((failure) => { if (failure) setToast(failure) })
  }, [bridge])
  const appUpdates = useAppUpdates(bridge, reportError)
  useEffect(() => {
    if (!bridge) return
    let cancelled = false
    void bridge.longRun.get().then((snapshot) => { if (!cancelled) setLiveLongRun(snapshot ?? null) })
    const unsubscribe = bridge.longRun.onChanged((snapshot) => {
      setLiveLongRun(snapshot)
      setDismissedLongRunId((current) => current && current !== snapshot.runId ? null : current)
    })
    return () => { cancelled = true; unsubscribe() }
  }, [bridge])
  const replaceNightTask = useCallback((snapshot: NightTaskSnapshot) => {
    setNightTasks((current) => {
      const index = current.findIndex((task) => task.taskId === snapshot.taskId)
      if (index < 0) return [...current, snapshot].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      const next = [...current]
      next[index] = snapshot
      return next
    })
  }, [])
  useEffect(() => {
    if (!bridge) return
    let cancelled = false
    void bridge.longRun.listTasks().then((tasks) => { if (!cancelled) setNightTasks(tasks) }).catch(reportError)
    const unsubscribe = bridge.longRun.onTasksChanged((tasks) => setNightTasks(tasks))
    return () => { cancelled = true; unsubscribe() }
  }, [bridge, reportError])
  useEffect(() => {
    if (!bridge) return
    let cancelled = false
    void bridge.skillRuns.get().then((snapshot) => { if (!cancelled) setLiveSkillRun(snapshot ?? null) })
    const unsubscribe = bridge.skillRuns.onChanged((snapshot) => setLiveSkillRun(snapshot))
    return () => { cancelled = true; unsubscribe() }
  }, [bridge])
  useEffect(() => {
    window.localStorage.setItem('prime-work.cleared-session-attention', JSON.stringify(clearedAttention))
  }, [clearedAttention])
  const clearSessionAttention = useCallback((session: SessionRecord) => {
    const signature = sessionCompanionNotificationSignature(session)
    if (!signature) return
    setClearedAttention((current) => current[session.id] === signature ? current : { ...current, [session.id]: signature })
  }, [])
  const settingsState = useAppSettings({ bridge, reportError })
  // App itself renders I18nProvider rather than living beneath it, so its own
  // callbacks translate directly against the resolved locale instead of
  // reading useI18n() (which would otherwise see only the context default).
  const locale = useResolvedLocale(settingsState.settings.locale)
  const t = useCallback<Translate>((key, values) => translate(locale, key, values), [locale])
  const activeHarness = settingsState.settings.activeHarness
  const selectHarness = useCallback((harness: HarnessId) => {
    void settingsState.updateSettings({ activeHarness: harness })
  }, [settingsState.updateSettings])
  const browserAnnotations = useBrowserAnnotations()
  const workspace = useWorkspaceRuntime({
    bridge, harness: activeHarness, initialProject, initialSession, sessions,
    initialMessages: bridge ? [] : SAMPLE_TRANSCRIPT, reportError,
  })
  const syncProviderRuntime = useCallback(async (runtimeId: string) => {
    if (!bridge) return
    const generation = workspace.workspaceRef.current.generation
    const next = (await bridge.agent.list()).find((candidate) => candidate.runtimeId === runtimeId)
    if (next && workspace.workspaceRef.current.generation === generation) workspace.attachRuntime(next, generation)
  }, [bridge, workspace.attachRuntime, workspace.workspaceRef])
  const [cliPlugins, setCliPlugins] = useState<CodingCliPluginStatus[]>([])
  const registry = bridge?.codingPlugins
  const registryRevision = useRef(0)
  const cliInstallRef = useRef<Promise<CodingCliPluginStatus | undefined> | undefined>(undefined)
  const [installingCliId, setInstallingCliId] = useState<TerminalAgent>()
  const refreshCliPlugins = useCallback(async (detectAgain = false) => {
    if (!registry || cliInstallRef.current) return
    const revision = ++registryRevision.current
    const plugins = await registry.list(detectAgain)
    if (registryRevision.current === revision) setCliPlugins(plugins)
  }, [registry])
  const redetectCliPlugins = useCallback(() => refreshCliPlugins(true), [refreshCliPlugins])
  const installCli = useCallback((id: TerminalAgent) => {
    if (!registry?.installCli) return Promise.reject(new Error('Agent installation is unavailable on this platform.'))
    if (cliInstallRef.current) return cliInstallRef.current
    setInstallingCliId(id)
    const revision = ++registryRevision.current
    const operation = registry.installCli(id).then((plugins) => {
      if (registryRevision.current === revision) setCliPlugins(plugins)
      return plugins.find((plugin) => plugin.id === id)
    }).finally(() => {
      if (cliInstallRef.current === operation) cliInstallRef.current = undefined
      setInstallingCliId(undefined)
    })
    cliInstallRef.current = operation
    return operation
  }, [registry])
  const changeCliPlugin = useCallback(async (id: CodingCliPluginStatus['id'], action: CodingCliPluginAction) => {
    if (!registry) return
    const revision = ++registryRevision.current
    const plugins = await registry.set(id, action)
    if (registryRevision.current === revision) setCliPlugins(plugins)
  }, [registry])
  const setCliPluginExecutable = useCallback(async (id: TerminalAgent, path: string | null) => {
    if (!registry) return
    const revision = ++registryRevision.current
    const plugins = await registry.setExecutable(id, path)
    if (registryRevision.current === revision) setCliPlugins(plugins)
  }, [registry])
  useEffect(() => {
    void refreshCliPlugins().catch(reportError)
    return () => { registryRevision.current += 1 }
  }, [refreshCliPlugins, reportError])
  const ompReady = !registry || cliPlugins.some((plugin) => plugin.id === 'omp' && plugin.ready)
  const provider = useProviderCatalog({ bridge, ready: settingsState.initialized && ompReady, harness: activeHarness, runtime: workspace.runtime, syncRuntime: syncProviderRuntime, reportError, t })
  const activeSession = useMemo(() => sessions.find((session) => session.id === workspace.activeSessionId), [sessions, workspace.activeSessionId])
  const activeProject = useMemo(() => projects.find((project) => project.id === workspace.activeProjectId)
    ?? (!bridge ? findProjectForSession(projects, activeSession) ?? projects[0] : undefined), [bridge, projects, activeSession, workspace.activeProjectId])
  const activeProjectId = activeProject?.id
  const [expandedHistoryProjects, setExpandedHistoryProjects] = useState<ReadonlySet<string>>(() => new Set(readSidebarHistoryState().expandedProjectIds))
  useEffect(() => writeSidebarHistoryState({ expandedProjectIds: [...expandedHistoryProjects] }), [expandedHistoryProjects])
  const sessionHistoryExpanded = !bridge || Boolean(activeProjectId && expandedHistoryProjects.has(activeProjectId))
  const toggleSessionHistory = useCallback((projectId: string) => {
    setExpandedHistoryProjects((current) => {
      const next = new Set(current)
      if (!next.delete(projectId)) next.add(projectId)
      return next
    })
  }, [])
  const activeCwd = workspaceCwd(activeProject, activeSession)
  const workflowProjectKey = activeProjectId && activeCwd ? `${activeProjectId}\0${activeCwd}` : ''
  const workflowScope = useMemo(() => ({
    key: workflowProjectKey,
    pendingStart: createRef<Promise<WorkflowRun>>(),
  }), [workflowProjectKey])
  const projectToolsAvailable = view === 'session' && !!workflowProjectKey && !!(bridge?.projectTools || bridge?.workflows)
  const codingSelectorAvailable = typeof window !== 'undefined'
    && Boolean((window as typeof window & { __TAURI__?: unknown }).__TAURI__)
  const mentionableSessions = useMemo(() => sessions.filter((session) => !session.archived
    && session.depth === 0
    && session.id !== activeSession?.id
    && session.projectPath === activeCwd), [activeCwd, activeSession?.id, sessions])
  // sessions:list only refreshes on session-file writes, which pause between
  // a long-run task's turns; the live long-run push fills that gap while it
  // names the session currently being viewed.
  const activeLongRun = (() => {
    const candidate = liveLongRun ?? activeSession?.longRun
    if (!candidate || candidate.runId === dismissedLongRunId) return undefined
    return candidate
  })()
  const longRunActive = Boolean(liveLongRun && !liveLongRun.stopReason)
  const activeTerminalSessionPath = workspace.runtime?.sessionFile ?? activeSession?.filePath
  const terminalProjectKey = projectTerminalKey(activeProject)
  const [projectTerminals, setProjectTerminals] = useState<Record<string, ProjectTerminalGroup>>({})
  const [projectBots, setProjectBots] = useState<Record<string, BotChoice>>({})
  const headlessTabsRef = useRef<HeadlessWorkspaceTabsHandle>(null)
  const pendingProjectBotsRef = useRef(new Map<string, Exclude<BotChoice, 'none'>>())
  const adoptedTerminalIdsRef = useRef(new Set<string>())
  const [hiddenTerminalProject, setHiddenTerminalProject] = useState<string>()
  const activeTerminalGroup = terminalProjectKey ? projectTerminals[terminalProjectKey] : undefined
  const botChoice = terminalProjectKey ? projectBots[terminalProjectKey] ?? 'none' : 'none'
  const dualWorkspaceEnabled = codingSelectorAvailable && typeof bridge?.headless?.run === 'function'
  useEffect(() => {
    if (!bridge) return
    return bridge.terminal.onCreated?.((event: TerminalCreatedEvent) => {
      if (adoptedTerminalIdsRef.current.has(event.terminalId)) {
        void bridge.terminal.adopt?.(event.terminalId)
        return
      }
      const project = projects.find((candidate) => candidate.id === event.projectId)
      const key = projectTerminalKey(project)
      if (!key) {
        const release = bridge.terminal.adopt?.(event.terminalId) ?? Promise.resolve({ data: '' })
        void release.then(() => bridge.terminal.kill(event.terminalId)).catch(reportError)
        return
      }
      adoptedTerminalIdsRef.current.add(event.terminalId)
      const launch: TerminalLaunch = {
        cwd: event.cwd,
        agent: event.agent,
        projectId: event.projectId,
        workspaceGeneration: workspace.workspaceRef.current.project?.id === event.projectId ? workspace.workspaceRef.current.generation : -1,
        adoptedTerminalId: event.terminalId,
        adoptedShell: event.shell,
      }
      const request = { id: event.terminalId, launch }
      setProjectTerminals((current) => {
        const group = current[key]
        return {
          ...current,
          [key]: group ? { ...group, launches: [...group.launches, request] } : { initialLaunch: launch, launches: [] },
        }
      })
    })
  }, [bridge, projects, reportError, workspace.workspaceRef])
  const terminalOpen = Boolean(activeTerminalGroup && hiddenTerminalProject !== terminalProjectKey)
  const terminalVisible = terminalOpen && view === 'session' && !gitGraphVisible && (!dualWorkspaceEnabled || !terminalPaneCollapsed)
  const compactTerminalWorkspace = terminalOpen && !workspace.loadingSession && workspace.messages.length === 0
  const openingTerminalsRef = useRef(new Set<string>())
  const startingWorkspaceAgents = useRef(new Map<string, Promise<TerminalTaskTarget>>())
  useEffect(() => { setHiddenTerminalProject(undefined) }, [terminalProjectKey])
  const git = gitStatusForWorkspace(gitSnapshot, activeCwd)
  const nonGitProject = gitSnapshot.cwd === activeCwd && !git.isRepo && (!git.error || isNotGitRepository(git.error))
  const sessionWorktreeUnavailable = nonGitProject || git.unborn === true
  useEffect(() => { setChangesCardDismissed(false) }, [activeCwd])
  useEffect(() => {
    if (!git.files.length || !settingsState.settings.showFileChangesPopup) setChangesCardDismissed(false)
  }, [git.files.length, settingsState.settings.showFileChangesPopup])
  const closeSmallestPanels = useCallback((patch: { sidebarOpen?: false; inspectorOpen?: false }) => {
    if (patch.inspectorOpen === false) settingsState.setInspectorOpen(false)
    if (patch.sidebarOpen === false) void settingsState.updateSettings({ sidebarOpen: false })
  }, [settingsState.setInspectorOpen, settingsState.updateSettings])
  const autoHidePanels = codingSelectorAvailable
  const layout = usePanelLayout({
    sidebarOpen: autoHidePanels ? false : settingsState.sidebarOpen,
    inspectorOpen: autoHidePanels ? false : settingsState.inspectorOpen, setInspectorOpen: settingsState.setInspectorOpen,
    closeSmallestPanels,
    terminalOpen: terminalVisible, terminalCompact: compactTerminalWorkspace, composerRuntime: codingChoice, view,
  })
  const [sidebarVisibility, setSidebarVisibility] = useState<'hidden' | 'automatic' | 'manual'>(() => {
    try { if (window.localStorage.getItem('aio.sidebar-pinned.v1') === 'false') return 'hidden' } catch {}
    return 'manual'
  })
  const setSidebarPinnedPreference = useCallback((pinned: boolean) => {
    setSidebarVisibility(pinned ? 'manual' : 'hidden')
    try { window.localStorage.setItem('aio.sidebar-pinned.v1', String(pinned)) } catch {}
  }, [])
  const sidebarHideTimer = useRef<number | undefined>(undefined)
  const [filesOpen, setFilesOpen] = useState(false)
  const [filesPaneMounted, setFilesPaneMounted] = useState(false)
  const [filePreviewOpen, setFilePreviewOpen] = useState(false)
  const [filePreviewRequest, setFilePreviewRequest] = useState<FilePreviewRequest>()
  const { preview, showPreview } = useExternalFilePreview(bridge?.app.readTranscriptFile)
  const openTranscriptFile = useCallback((cwd: string, file: FilePreviewLink) => {
    const target = transcriptFileTarget(file, cwd, activeProject?.folders ?? [])
    if (target?.kind === 'external') return showPreview(target.path)
    if (target?.kind === 'html') {
      if (!bridge?.projects.previewHtml) return reportError(t('transcript.filePreviewUnavailable'))
      void bridge.projects.previewHtml(target.path).catch((error) => reportError(t('inspector.files.previewHtmlError', { error: errorMessage(error) })))
      return
    }
    if (!activeProject || !bridge?.projects.openCodeFile) return reportError(t('transcript.filePreviewUnavailable'))
    if (target?.kind === 'project') {
      const { root, relativePath } = target
      setGitGraphOpen(false)
      setFilesPaneMounted(true)
      setFilesOpen(true)
      setFilePreviewRequest({ projectId: activeProject.id, root, relativePath, line: file.line, column: file.column })
      return
    }
    reportError(t('transcript.filePreviewOutside'))
  }, [activeProject, bridge, reportError, showPreview, t])
  const [filesDockWidth, setFilesDockWidth] = useState(() => readStoredPaneSize('aio.files-dock-width.v1', FILES_DOCK_DEFAULT))
  const [projectToolsWidth, setProjectToolsWidth] = useState(320)
  const [filesTreeWidth, setFilesTreeWidth] = useState(() => readStoredPaneSize('aio.files-tree-width.v1', FILES_TREE_DEFAULT))
  const hideAutomaticSidebar = useCallback(() => {
    setSidebarVisibility((current) => current === 'automatic' ? 'hidden' : current)
  }, [])
  const cancelSidebarHide = useCallback(() => {
    window.clearTimeout(sidebarHideTimer.current)
    sidebarHideTimer.current = undefined
  }, [])
  useEffect(() => cancelSidebarHide, [cancelSidebarHide])
  const scheduleSidebarHide = useCallback(() => {
    cancelSidebarHide()
    sidebarHideTimer.current = window.setTimeout(() => {
      sidebarHideTimer.current = undefined
      if (!document.querySelector('.sidebar-rail:hover, .auto-hide-panel--sidebar:hover')) hideAutomaticSidebar()
    }, 120)
  }, [cancelSidebarHide, hideAutomaticSidebar])
  const revealAutomaticSidebar = () => {
    if (sidebarHiddenForPage) return
    cancelSidebarHide()
    setSidebarVisibility((current) => current === 'hidden' ? 'automatic' : current)
  }
  const [inspectorRevealed, setInspectorRevealed] = useState(false)
  const inspectorAutomaticRef = useRef(false)
  const inspectorManualRef = useRef(false)
  const inspectorHideTimerRef = useRef<number | undefined>(undefined)
  const sidebarPinned = autoHidePanels && view !== 'session'
  const sidebarLocked = sidebarPinned || sidebarHiddenForPage
  const sidebarVisible = !sidebarHiddenForPage && (autoHidePanels ? sidebarPinned || sidebarVisibility !== 'hidden' : settingsState.sidebarOpen && !layout.sidebarSuppressed)
  const inspectorVisible = view === 'session' && !gitGraphVisible && (autoHidePanels ? inspectorRevealed : settingsState.inspectorOpen && !layout.inspectorSuppressed)
  const handlePanelBlur = (event: ReactFocusEvent, panel: 'sidebar' | 'inspector') => {
    if (!autoHidePanels) return
    const regions = panel === 'sidebar'
      ? ['.sidebar-rail', '.auto-hide-panel--sidebar']
      : ['[data-testid="inspector-hover-trigger"]', '.auto-hide-panel--inspector', '.floating-inspector-resize', '.agent-browser-layer.is-visible']
    const next = event.relatedTarget
    if (next instanceof Element && next.closest(regions.join(', '))) return
    if (regions.some((region) => document.querySelector(`${region}:hover`))) return
    if (panel === 'sidebar') scheduleSidebarHide()
    else if (!inspectorManualRef.current) setInspectorRevealed(false)
  }
  const [sidebarPainted, setSidebarPainted] = useState(!codingSelectorAvailable)
  useEffect(() => {
    if (sidebarPainted) return
    let nextFrame = 0
    // The first callback runs before paint. The next lets the shell paint before scanning.
    const firstFrame = window.requestAnimationFrame(() => {
      nextFrame = window.requestAnimationFrame(() => setSidebarPainted(true))
    })
    return () => {
      window.cancelAnimationFrame(firstFrame)
      window.cancelAnimationFrame(nextFrame)
    }
  }, [sidebarPainted])
  const extension = useExtensionUi({
    bridge, activeRuntimeId: workspace.runtime?.runtimeId, runtimeSessionsRef: workspace.runtimeSessionsRef,
    setSessions, setRuntime: workspace.setRuntime, reportError,
  })
  // Stable identity: the harness-switch reset lives inside the bootstrap
  // effect, and an unstable callback would re-run the whole bootstrap.
  // Shared views stay in place while their harness-scoped data refreshes.
  const { meta, initialized, workspaceReady, refreshHarnesses } = useBootstrap({
    bridge, ready: settingsState.initialized && sidebarPainted, harness: activeHarness, setProjects, setSessions,
    loadSessionCatalog: sessionHistoryExpanded || sessions.some((session) => session.status === 'running'),
    recentProjectLimit: codingSelectorAvailable ? MAX_OPEN_PROJECTS : undefined,
    activeProject, workspaceRef: workspace.workspaceRef,
    activateWorkspace: workspace.activateWorkspace,
    sessionHasOpenExtensionUi: extension.hasOpenRequestForSession, reportError,
  })
  const platform = meta?.platform ?? detectRendererPlatform()
  const detectedHarnesses = useMemo(
    () => meta ? HARNESS_IDS.filter((harness) => Boolean(meta.harnesses[harness].path)) : [],
    [meta],
  )
  const refreshDetectedHarnesses = useCallback(async () => {
    const result = await settingsState.reconcileExternalSettings(refreshHarnesses)
    if (!result) return
    if (result.settings.activeHarness === activeHarness && result.meta.harnesses[activeHarness].path) {
      await provider.refresh(true)
    }
  }, [activeHarness, provider.refresh, refreshHarnesses, settingsState.reconcileExternalSettings])
  useEffect(() => {
    if (detectedHarnesses.length) setNoHarnessPromptDismissed(false)
  }, [detectedHarnesses.length])
  useEffect(() => {
    if (view !== 'settings') {
      setSettingsSectionRequest((current) => current.section === 'general' ? current : { section: 'general', id: current.id + 1 })
    }
  }, [view])

  const refreshGit = useCallback(async () => {
    const requestId = ++gitRequestRef.current
    const cwd = activeCwd
    if (!bridge || !cwd || activeProject?.inferred) { setGitSnapshot({ cwd, status: { isRepo: false, files: [] } }); return }
    try {
      const next = await bridge.git.status(cwd)
      if (gitRequestRef.current === requestId && workspace.workspaceRef.current.cwd === cwd) setGitSnapshot({ cwd, status: next })
    } catch (error) { if (gitRequestRef.current === requestId && workspace.workspaceRef.current.cwd === cwd) reportError(error) }
  }, [activeCwd, activeProject?.inferred, bridge, reportError, workspace.workspaceRef])

  useAgentEvents({
    bridge, runtimeIdRef: workspace.runtimeIdRef, runtimeSessionsRef: workspace.runtimeSessionsRef,
    runtimeOwnerRef: workspace.runtimeOwnerRef, workspaceRef: workspace.workspaceRef,
    setSessions, setRuntime: workspace.setRuntime, reconcileQueuedPrompts: workspace.reconcileQueuedPrompts,
    clearQueuedPrompts: workspace.clearQueuedPrompts, queueAgentEvent: workspace.queueAgentEvent,
    reconcileTranscriptForEvent: workspace.reconcileTranscriptForEvent,
    showExtensionUi: extension.showExtensionUi, clearExtensionUi: extension.clearExtensionUi,
    refreshGit, refreshGitOnTerminalEvent: Boolean(activeCwd),
    activeSessionVisible: view === 'session' && !gitGraphVisible,
  })

  useEffect(() => { void refreshGit(); return () => { gitRequestRef.current += 1 } }, [refreshGit])
  const refreshWorktrees = useCallback(async () => {
    const requestId = ++worktreeRequestRef.current
    const cwd = activeProject?.primaryFolder
    if (!bridge || !cwd || activeProject.inferred) { setWorktrees([]); setWorktreesLoading(false); return }
    setWorktreesLoading(true)
    try {
      const next = await bridge.projects.listWorktrees(cwd, activeProject.harness)
      if (worktreeRequestRef.current === requestId) setWorktrees(next)
    } catch (error) {
      if (worktreeRequestRef.current === requestId) { setWorktrees([]); reportError(error) }
    } finally {
      if (worktreeRequestRef.current === requestId) setWorktreesLoading(false)
    }
  }, [activeProject?.harness, activeProject?.inferred, activeProject?.primaryFolder, bridge, reportError])
  useEffect(() => { void refreshWorktrees(); return () => { worktreeRequestRef.current += 1 } }, [refreshWorktrees])
  const previousSessionStatusRef = useRef<SessionRecord['status'] | undefined>(undefined)
  const activeSessionStatus = activeSession?.status
  const locallyOwnedActiveSession = Boolean(activeSession && workspace.runtime?.sessionFile === activeSession.filePath)
  useEffect(() => {
    const previousStatus = previousSessionStatusRef.current
    previousSessionStatusRef.current = activeSessionStatus
    if (shouldRefreshGitOnSessionTransition(previousStatus, activeSessionStatus, locallyOwnedActiveSession)) void refreshGit()
  }, [activeSessionStatus, locallyOwnedActiveSession, refreshGit])
  const agentBrowser = useAgentBrowserTabs({ bridge, reportError })
  const terminalDrawerRef = useRef<TerminalDrawerHandle>(null)
  const gatewaySelections = useRef(new Map<GatewayAgentId, Promise<string>>())
  const [pendingTerminalModels, setPendingTerminalModels] = useState<Record<string, string>>({})
  const terminalModelRequests = useRef(new Map<string, Promise<void>>())
  const terminalOwnsKeyboard = useRef(false)
  useEffect(() => {
    if (!terminalVisible) terminalOwnsKeyboard.current = false
  }, [terminalVisible])
  const [projectTerminalSelection, setProjectTerminalSelection] = useState<{ key: string; value: TerminalSelectionContext }>()
  const terminalSelection = terminalOpen && projectTerminalSelection?.key === terminalProjectKey ? projectTerminalSelection?.value : undefined
  const terminalAgent = activeTerminalGroup?.activeAgent
  const selectedTerminalDraft = terminalSelectionDraft?.projectKey === terminalProjectKey ? terminalSelectionDraft : undefined
  const workspaceTerminalRole = selectedTerminalDraft ? selectedTerminalDraft.role : activeTerminalGroup?.activeRole
  const workspaceTerminalAgent = workspaceTerminalRole === 'bot'
    ? selectedTerminalDraft ? terminalChoice : activeTerminalGroup?.activeCompanionAgent ?? terminalChoice
    : selectedTerminalDraft?.agent ?? terminalAgent ?? terminalChoice
  const workspaceTerminalBot = workspaceTerminalRole === 'bot'
    ? selectedTerminalDraft?.agent ?? terminalAgent ?? 'none'
    : 'none'
  const [terminalWorktreeGeneration, setTerminalWorktreeGeneration] = useState<number>()
  const [selectedTerminalTab, setSelectedTerminalTab] = useState<{ projectKey: string; tabId: string }>()
  const terminalUseWorktree = !sessionWorktreeUnavailable && terminalWorktreeGeneration === workspace.workspaceGeneration
  const ompTerminalActive = terminalOpen && terminalAgent === 'omp'
  const sendComposerToTerminal = useCallback(async (prompt: string) => {
    if (!terminalDrawerRef.current || !terminalAgent) throw new Error(t('terminal.agentNotReady'))
    await terminalDrawerRef.current.submitToAgent(terminalAgent, prompt)
  }, [terminalAgent, t])
  const sendComposerToBot = useCallback(async (prompt: string) => {
    if (!terminalDrawerRef.current || botChoice === 'none') throw new Error(t('terminal.agentNotReady'))
    await terminalDrawerRef.current.submitToBot(botChoice, prompt)
  }, [botChoice, t])
  const [agentPreviewSelected, setAgentPreviewSelected] = useState(true)
  const [agentSlotRect, setAgentSlotRect] = useState<AgentSlotRect | null>(null)
  const activeRuntimeSessionFile = workspace.runtime?.sessionFile
  const activeSessionFilePath = activeSession?.filePath
  const activeAgentTabs = useMemo(() => {
    const keys = new Set<string>()
    if (activeRuntimeSessionFile) keys.add(activeRuntimeSessionFile)
    if (activeSessionFilePath) keys.add(activeSessionFilePath)
    return agentBrowser.tabs.filter((tab) => keys.has(tab.sessionFile))
  }, [agentBrowser.tabs, activeRuntimeSessionFile, activeSessionFilePath])
  const activeAgentTabId = activeAgentTabs.find((tab) => tab.active)?.tabId ?? activeAgentTabs[0]?.tabId ?? null
  // Every agent browser action in the active thread surfaces the Browser
  // panel: open the inspector, select the Browser tab, and show the tab being
  // driven (the user's Preview or an agent tab), whatever was showing before.
  useEffect(() => {
    const activity = agentBrowser.activityEvent
    if (!activity) return
    if (activity.sessionFile !== activeRuntimeSessionFile && activity.sessionFile !== activeSessionFilePath) return
    setAgentPreviewSelected(activity.tabId === 'preview')
    setInspectorRevealed(true)
    settingsState.setInspectorOpen(true)
    settingsState.selectInspectorTab('browser')
  }, [agentBrowser.activityEvent, activeRuntimeSessionFile, activeSessionFilePath, settingsState.setInspectorOpen, settingsState.selectInspectorTab])
  useEffect(() => { if (!activeAgentTabs.length) setAgentPreviewSelected(true) }, [activeAgentTabs.length])
  const agentTabVisible = inspectorVisible && !agentPreviewSelected && activeAgentTabId !== null
  const pluginScope = activeProject?.primaryFolder && !activeProject.inferred ? activeProject.primaryFolder : undefined
  const pluginSkills = usePluginSkills({ bridge, harness: activeHarness, scope: pluginScope, generation: workspace.workspaceGeneration, initialSkills: bridge ? [] : SAMPLE_SKILLS, reportError })
  const enableWorkspaceSkill = bridge?.plugins.setSkillEnabled ? async (path: string) => {
    try {
      const installed = await bridge.plugins.setSkillEnabled!(path, true, pluginScope)
      await pluginSkills.refresh()
      return installed
    } catch (error) {
      reportError(error)
      return undefined
    }
  } : undefined
  useEffect(() => () => { demoTimerRef.current.forEach(window.clearTimeout) }, [])

  const {
    toggleSidebar: persistToggleSidebar, toggleInspector: persistToggleInspector, grantProject,
    selectProject, selectSession, newSession, navigate, renameSession, setSessionArchived,
    addProject, removeProject: removeWorkspaceProject, sendPrompt, stopRuntime, pluginOperation, installSkill, installExtension, connectMcp, setMcpEnabled, mutateCapability,
    openBrowser: openBrowserAction,
  } = useWorkspaceActions({
    bridge, initialized: workspaceReady, projects, sessions, activeProject, keepOpenProjects: codingSelectorAvailable,
    workspace, settingsState, layout, provider, pluginSkills,
    submissionAdmissionRef, gitRequestRef, demoTimerRef,
    setProjects, setSessions, setGitSnapshot, setView, setPaletteOpen, setToast, setSubmitting,
    resetBrowserView: () => setBrowserGeneration((value) => value + 1),
    clearSessionAttention, reportError, t,
  })
  const toggleSidebar = useCallback(() => {
    if (sidebarLocked) return
    if (!autoHidePanels) { persistToggleSidebar(); return }
    setSidebarPinnedPreference(sidebarVisibility !== 'manual')
  }, [autoHidePanels, persistToggleSidebar, setSidebarPinnedPreference, sidebarLocked, sidebarVisibility])
  const closeSidebar = useCallback(() => {
    if (sidebarPinned) return
    if (!autoHidePanels) {
      if (settingsState.sidebarOpen) persistToggleSidebar()
      return
    }
    setSidebarPinnedPreference(false)
  }, [autoHidePanels, persistToggleSidebar, setSidebarPinnedPreference, settingsState.sidebarOpen, sidebarPinned])
  const toggleInspector = useCallback(() => {
    if (!autoHidePanels) { persistToggleInspector(); return }
    if (inspectorRevealed && inspectorManualRef.current) {
      inspectorManualRef.current = false
      inspectorAutomaticRef.current = false
      setInspectorRevealed(false)
      return
    }
    inspectorManualRef.current = true
    inspectorAutomaticRef.current = false
    setInspectorRevealed(true)
  }, [autoHidePanels, inspectorRevealed, persistToggleInspector])
  const closeInspector = useCallback(() => {
    inspectorManualRef.current = false
    inspectorAutomaticRef.current = false
    if (!autoHidePanels) settingsState.setInspectorOpen(false)
    else setInspectorRevealed(false)
  }, [autoHidePanels, settingsState.setInspectorOpen])
  const openBrowser = useCallback(() => {
    setInspectorRevealed(true)
    openBrowserAction()
  }, [openBrowserAction])
  const openChanges = useCallback(() => {
    setFilesOpen(false)
    setGitGraphMounted(true)
    setGitGraphOpen(true)
    setView('session')
    if (gitSnapshot.cwd === activeCwd) void refreshGit()
  }, [activeCwd, gitSnapshot.cwd, refreshGit, setView])
  useLayoutEffect(() => {
    const request = historyOpenRequest.current
    if (request && request.generation !== workspace.workspaceGeneration) cancelHistoryOpen()
  }, [workspace.workspaceGeneration, cancelHistoryOpen])
  const [activeHeadlessHistoryId, setActiveHeadlessHistoryId] = useState<string>()
  const hideSidebarOnExit = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (!autoHidePanels) return
    if (event.relatedTarget instanceof Element && event.relatedTarget.closest('.auto-hide-panel--sidebar, [data-testid="sidebar-hover-trigger"]')) return
    if (!panelKeepsFocus(event.currentTarget)) scheduleSidebarHide()
  }, [autoHidePanels, scheduleSidebarHide])
  const cancelInspectorHide = useCallback(() => {
    if (inspectorHideTimerRef.current !== undefined) window.clearTimeout(inspectorHideTimerRef.current)
    inspectorHideTimerRef.current = undefined
  }, [])
  const revealInspectorOnHover = useCallback(() => {
    if (!autoHidePanels) return
    cancelInspectorHide()
    if (inspectorManualRef.current) {
      setInspectorRevealed(true)
      return
    }
    inspectorAutomaticRef.current = true
    setInspectorRevealed(true)
  }, [autoHidePanels, cancelInspectorHide])
  const hideInspectorOnExit = useCallback((event?: ReactPointerEvent<HTMLElement>) => {
    if (!autoHidePanels || inspectorManualRef.current) return
    if (event?.relatedTarget instanceof Element && event.relatedTarget.closest('.auto-hide-panel--inspector, [data-testid="inspector-hover-trigger"], .floating-inspector-resize, .agent-browser-layer.is-visible')) return
    if (document.querySelector('.auto-hide-panel--inspector:hover, .agent-browser-layer.is-visible:hover, .floating-inspector-resize:hover')) return
    if (event && (panelKeepsFocus(event.currentTarget) || event.currentTarget.querySelector('[data-resizing="true"]'))) return
    cancelInspectorHide()
    inspectorHideTimerRef.current = window.setTimeout(() => {
      inspectorHideTimerRef.current = undefined
      if (!inspectorManualRef.current && inspectorAutomaticRef.current) setInspectorRevealed(false)
    }, 120)
  }, [autoHidePanels, cancelInspectorHide])
  useEffect(() => () => cancelInspectorHide(), [cancelInspectorHide])
  const closeProjectTerminals = useCallback((key: string) => {
    setProjectTerminals((current) => {
      if (!current[key]) return current
      const next = { ...current }
      delete next[key]
      return next
    })
    setProjectTerminalSelection((current) => current?.key === key ? undefined : current)
    pendingProjectBotsRef.current.delete(key)
    setProjectBots((current) => {
      if (!(key in current)) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }, [])
  const removeProject = useCallback(async (project: ProjectRecord) => {
    if (!await removeWorkspaceProject(project)) return false
    const key = projectTerminalKey(project)
    if (key) closeProjectTerminals(key)
    return true
  }, [closeProjectTerminals, removeWorkspaceProject])
  const closeSidebarProjects = useCallback((ids: string[]) => {
    const closed = new Set(ids)
    const remaining = projects.filter((project) => !closed.has(project.id))
    setSidebarProjectsClosed(closed, true)
    setProjects(remaining)
    const current = workspace.workspaceRef.current.project
    if (current && closed.has(current.id)) workspace.activateWorkspace(remaining[0])
  }, [projects, workspace.activateWorkspace, workspace.workspaceRef])

  useEffect(() => {
    const onOpenSettings = bridge?.app.onOpenSettings
    if (!onOpenSettings) return
    return onOpenSettings(() => {
      setSettingsSectionRequest((current) => ({ section: 'general', id: current.id + 1 }))
      navigate('settings')
    })
  }, [bridge, navigate])
  useEffect(() => {
    if (!workspaceReady || !bridge?.app.onOpenFolder || !bridge.app.takeOpenFolder) return
    const { onOpenFolder, takeOpenFolder } = bridge.app
    let disposed = false
    let running = false
    let pending = false
    const drain = async () => {
      pending = true
      if (running) return
      running = true
      try {
        while (!disposed && pending) {
          pending = false
          try {
            const project = await takeOpenFolder()
            if (!project) continue
            pending = true
            // Taking a native folder request also registers it. Apply the
            // registered project even if the event subscription was renewed.
            await selectProject(project, true)
          } catch (error) { if (!disposed) reportError(error) }
        }
      } finally { running = false }
    }
    const unsubscribe = onOpenFolder(() => { void drain() })
    return () => { disposed = true; unsubscribe() }
  }, [workspaceReady, bridge, selectProject, reportError])
  const openWorktree = useCallback(async (worktree: GitWorktree) => {
    if (!bridge || !activeProject?.primaryFolder) return
    try {
      const project = await bridge.projects.openWorktree(activeProject.primaryFolder, worktree.path, activeProject.harness)
      newSession(project)
    } catch (error) { reportError(error); throw error }
  }, [activeProject, bridge, newSession, reportError])
  const createWorktree = useCallback(async (branch: string) => {
    if (!bridge || !activeProject?.primaryFolder) return
    try {
      const project = await bridge.projects.createWorktree(activeProject.primaryFolder, branch, activeProject.harness)
      if (!project) return
      newSession(project)
    } catch (error) { reportError(error); throw error }
  }, [activeProject, bridge, newSession, reportError])
  // Unlike createWorktree above, this never switches the active project or
  // session: a long-run task runs in the background while the user keeps
  // working on whatever they already had open.
  const createNightTask = useCallback(async (input: NightTaskCreateOptions) => {
    if (!bridge) return
    const snapshot = await bridge.longRun.createTask(input)
    replaceNightTask(snapshot)
  }, [bridge, replaceNightTask])
  const pauseNightTask = useCallback(async (taskId: string) => {
    if (!bridge) return
    try { replaceNightTask(await bridge.longRun.pauseTask(taskId)) } catch (error) { reportError(error) }
  }, [bridge, replaceNightTask, reportError])
  const resumeNightTask = useCallback(async (taskId: string) => {
    if (!bridge) return
    try { replaceNightTask(await bridge.longRun.resumeTask(taskId)) } catch (error) { reportError(error) }
  }, [bridge, replaceNightTask, reportError])
  const cancelNightTask = useCallback(async (taskId: string) => {
    if (!bridge) return
    try { replaceNightTask(await bridge.longRun.cancelTask(taskId)) } catch (error) { reportError(error) }
  }, [bridge, replaceNightTask, reportError])
  const deleteNightTask = useCallback(async (taskId: string) => {
    if (!bridge) return
    try {
      await bridge.longRun.deleteTask(taskId)
      setNightTasks((current) => current.filter((task) => task.taskId !== taskId))
    } catch (error) { reportError(error) }
  }, [bridge, reportError])
  const recheckNightTaskQuota = useCallback(async (taskId: string) => {
    if (!bridge) return
    try { replaceNightTask(await bridge.longRun.recheckTaskQuota(taskId)) } catch (error) { reportError(error) }
  }, [bridge, replaceNightTask, reportError])
  const stopLongRun = useCallback(async () => {
    if (!bridge) return
    await bridge.longRun.stop()
  }, [bridge])
  const continueLongRun = useCallback(async (runId: string) => {
    if (!bridge) return
    try {
      const snapshot = await bridge.longRun.continue(runId)
      setDismissedLongRunId(null)
      setLiveLongRun(snapshot)
    } catch (error) { reportError(error) }
  }, [bridge, reportError])
  const discardLongRun = useCallback(async (runId: string, worktreeHint?: string) => {
    if (!bridge) return
    try {
      const result = await bridge.longRun.discard(runId)
      const project = projects.find((item) => item.primaryFolder === result.worktreePath || item.primaryFolder === worktreeHint)
      if (project) await removeProject(project)
      setLiveLongRun(null)
      setDismissedLongRunId(runId)
    } catch (error) { reportError(error) }
  }, [bridge, projects, removeProject, reportError])
  const openLongRunIteration = useCallback((filePath: string) => {
    const session = sessions.find((candidate) => candidate.filePath === filePath)
    if (session) void selectSession(session)
  }, [selectSession, sessions])
  const resolveTerminalLaunch = useCallback(async (ownerKey: string, agent?: TerminalAgent, fresh?: boolean, restore?: TerminalRestoreEntry, role?: 'bot', launchContext?: TerminalLaunchContext): Promise<TerminalLaunch | undefined> => {
    const current = workspace.workspaceRef.current
    const ownerProject = launchContext?.ownerProject ?? current.project ?? activeProject
    const cwd = restore?.cwd ?? launchContext?.cwd ?? current.cwd ?? activeCwd
    if (!ownerProject || !cwd || projectTerminalKey(ownerProject) !== ownerKey) return undefined
    if (ownerProject.inferred) {
      try { await grantProject(ownerProject) } catch (error) { reportError(error); return undefined }
      if (workspace.workspaceRef.current.generation !== current.generation) return undefined
    }
    const isolated = launchContext?.targetProjectId !== undefined
    return {
      cwd,
      branch: launchContext?.branch,
      ownerProjectId: launchContext?.targetProjectId ? ownerProject.id : undefined,
      shell: agent ? undefined : settingsState.settings.terminalShell,
      workspaceGeneration: isolated ? -1 : current.generation,
      sessionPath: isolated || fresh || restore ? undefined : current.sessionFile ?? (current.generation === workspace.workspaceGeneration ? activeTerminalSessionPath : undefined),
      projectId: codingSelectorAvailable ? launchContext?.targetProjectId ?? ownerProject.id : undefined,
      restoreId: restore?.id,
      agent,
      fresh,
      role,
    }
  }, [activeCwd, activeProject, activeTerminalSessionPath, codingSelectorAvailable, grantProject, reportError, settingsState.settings.terminalShell, workspace.workspaceGeneration, workspace.workspaceRef])
  const openTerminal = useCallback(async (agent?: TerminalAgent, fresh?: boolean, restore?: TerminalRestoreEntry, role?: 'bot', connection?: Pick<TerminalLaunch, 'onConnect' | 'connectedTarget'>, launchContext?: TerminalLaunchContext, companion?: Pick<TerminalLaunch, 'companionAgent' | 'companionGatewayRoute'>) => {
    if (agent && registry && !cliPlugins.some((plugin) => plugin.id === agent && plugin.ready)) {
      setView('plugins')
      return
    }
    const ownerProject = launchContext?.ownerProject ?? workspace.workspaceRef.current.project ?? activeProject
    const key = projectTerminalKey(ownerProject)
    if (!key) {
      if (agent || fresh) reportError(t('terminal.noProject'))
      return
    }
    const opening = openingTerminalsRef.current
    const openingKey = `${key}\0${agent ?? ''}\0${role ?? ''}\0${restore?.id ?? ''}`
    if (!connection && opening.has(openingKey)) return
    if (!connection) opening.add(openingKey)
    try {
      const launch = await resolveTerminalLaunch(key, agent, fresh, restore, role, launchContext)
      if (!launch) return
      const contextualLaunch = companion ? { ...launch, ...companion } : launch
      const request = { id: crypto.randomUUID(), launch: connection ? { ...contextualLaunch, ...connection } : contextualLaunch }
      setProjectTerminals((current) => {
        const group = current[key]
        if (group && !agent && !fresh) return current
        return {
          ...current,
          [key]: group
            ? { ...group, launches: [...group.launches, request] }
            : { initialLaunch: request.launch, launches: [] },
        }
      })
      setHiddenTerminalProject((hidden) => hidden === key ? undefined : hidden)
      return true
    } finally {
      if (!connection) opening.delete(openingKey)
    }
  }, [activeProject, cliPlugins, registry, reportError, resolveTerminalLaunch, setView, t, workspace.workspaceRef])
  const changeBot = useCallback(async (next: BotChoice) => {
    const key = terminalProjectKey
    if (!key || next === botChoice) return
    if (botChoice !== 'none') terminalDrawerRef.current?.closeBot()
    if (next === 'none') {
      pendingProjectBotsRef.current.delete(key)
      setProjectBots((current) => ({ ...current, [key]: 'none' }))
      return
    }
    pendingProjectBotsRef.current.set(key, next)
    setProjectBots((current) => ({ ...current, [key]: next }))
    const opened = await openTerminal(next, true, undefined, 'bot')
    if (!opened) {
      pendingProjectBotsRef.current.delete(key)
      setProjectBots((current) => ({ ...current, [key]: 'none' }))
    }
  }, [botChoice, openTerminal, terminalProjectKey])
  const createIsolatedTerminalContext = useCallback(async (agent: TerminalAgent, role?: 'bot'): Promise<TerminalLaunchContext> => {
    const selectedProject = workspace.workspaceRef.current.project ?? activeProject
    const createAgentWorktree = bridge?.projects.createAgentWorktree
    if (!selectedProject || !createAgentWorktree) throw new Error('Session worktree creation is unavailable')
    const cwd = workspace.workspaceRef.current.cwd ?? selectedProject.primaryFolder
    const ownerProject = selectedProject.inferred ? await grantProject(selectedProject) : selectedProject
    if (sessionWorktreeUnavailable) return { ownerProject, cwd }
    try {
      const worktree: AgentWorktreeRecord = await createAgentWorktree(cwd, { kind: 'terminal', agent, role })
      return { ownerProject, targetProjectId: worktree.projectId, cwd: worktree.cwd, branch: worktree.branch }
    } catch (error) {
      if (isWorktreeBaseUnavailable(error)) return { ownerProject, cwd }
      throw error
    }
  }, [activeProject, bridge, grantProject, sessionWorktreeUnavailable, workspace.workspaceRef])
  const ensureWorkspaceAgent = (agent: TerminalAgent, fresh = false, role?: 'bot') => {
    if (!terminalProjectKey || !activeCwd) return Promise.reject(new Error(t('terminal.noProject')))
    const projectKey = terminalProjectKey
    const launchKey = `${projectKey}\0${activeCwd}\0${agent}\0${role ?? ''}\0${terminalUseWorktree}`
    const pending = startingWorkspaceAgents.current
    if (!fresh) {
      const existingLaunch = pending.get(launchKey)
      if (existingLaunch) return existingLaunch
    }
    const pendingKey = fresh ? `${launchKey}\0${crypto.randomUUID()}` : launchKey
    let ready!: Promise<TerminalTaskTarget>
    const context = terminalUseWorktree ? createIsolatedTerminalContext(agent, role) : Promise.resolve(undefined)
    ready = context.then((launchContext) => new Promise<TerminalTaskTarget>((resolve, reject) => {
      const onConnect: NonNullable<TerminalLaunch['onConnect']> = (result) => {
        if (result instanceof Error) reject(result)
        else resolve(result)
      }
      const companion = role === 'bot' ? {
        companionAgent: workspaceTerminalAgent,
        companionGatewayRoute: activeTerminalGroup?.activeAgentGatewayRoute
          ?? ((workspaceTerminalAgent === 'omp' || workspaceTerminalAgent === 'claude') ? gatewayModels.wiring?.[workspaceTerminalAgent].model : undefined),
      } : undefined
      void openTerminal(agent, true, undefined, role, { onConnect, connectedTarget: ready }, launchContext, companion).then((opened) => {
        if (!opened) reject(new Error(t('terminal.agentNotReady')))
      }, reject)
    })).finally(() => {
      if (pending.get(pendingKey) === ready) pending.delete(pendingKey)
    })
    pending.set(pendingKey, ready)
    return ready
  }
  const selectWorkspaceTerminal = (agent: TerminalAgent, role?: 'bot') => {
    if (!terminalProjectKey) return
    setTerminalSelectionDraft({ projectKey: terminalProjectKey, agent, role })
  }
  const selectTerminalChoice = (agent: TerminalAgent) => {
    expandTerminalPane()
    if (!terminalProjectKey) return
    const launch = ensureWorkspaceAgent(agent)
    const selection = { projectKey: terminalProjectKey, agent, launch }
    setTerminalSelectionDraft(selection)
    setSelectedTerminalTab(undefined)
    void launch.catch(reportError).finally(() => {
      setTerminalSelectionDraft((current) => current === selection ? undefined : current)
    })
  }
  const selectTerminalBot = (choice: BotChoice) => {
    expandTerminalPane()
    if (!dualWorkspaceEnabled) {
      void changeBot(choice).catch(reportError)
    } else if (choice === 'none') {
      if (workspaceTerminalBot !== 'none') {
        const ordinary = terminalDrawerRef.current?.activateWorkspaceAgent(workspaceTerminalAgent, undefined, undefined)
        if (ordinary) setTerminalSelectionDraft(undefined)
        else selectWorkspaceTerminal(workspaceTerminalAgent)
      }
    } else {
      selectWorkspaceTerminal(choice, 'bot')
    }
  }
  const selectedActiveTerminal = !selectedTerminalDraft && Boolean(terminalAgent)
    && selectedTerminalTab?.projectKey === terminalProjectKey && selectedTerminalTab?.tabId === activeTerminalGroup?.activeTabId
  const useActiveTerminalTab = !selectedTerminalDraft
    && (selectedActiveTerminal || Boolean(activeTerminalGroup?.activeIsolated) === terminalUseWorktree)
  const terminalTargetAgent = workspaceTerminalRole === 'bot' && workspaceTerminalBot !== 'none' ? workspaceTerminalBot : workspaceTerminalAgent
  const terminalSubmissionTarget = (useActiveTerminalTab && terminalAgent ? activeTerminalGroup?.activeTabId : undefined)
    ?? `new:${terminalTargetAgent}:${workspaceTerminalRole ?? 'agent'}:${terminalUseWorktree}`
  const submitTerminalWorkspaceInput = async (prompt: string, bindTarget: (tabId: string) => void, signal: AbortSignal) => {
    const generation = workspace.workspaceRef.current.generation
    const existing = useActiveTerminalTab
      ? terminalDrawerRef.current?.getActiveWorkspaceAgent(terminalTargetAgent, workspaceTerminalRole) : undefined
    if (selectedActiveTerminal && !existing) throw new Error(t('terminal.agentNotReady'))
    const terminal = await (existing ?? selectedTerminalDraft?.launch
      ?? ensureWorkspaceAgent(terminalTargetAgent, Boolean(selectedTerminalDraft), workspaceTerminalRole))
    bindTarget(terminal.tabId)
    if (signal.aborted) throw new Error('Terminal submission cancelled')
    const tabId = existing ? activeTerminalGroup?.activeTabId : undefined
    if (terminalTargetAgent === 'claude') await resolveGatewayRoute('claude')
    let pending = tabId ? terminalModelRequests.current.get(tabId) : undefined
    while (tabId && pending) {
      try { await pending } catch (error) {
        const latest = terminalModelRequests.current.get(tabId)
        if (!latest || latest === pending) throw error
      }
      const latest = terminalModelRequests.current.get(tabId)
      if (latest === pending) break
      pending = latest
    }
    if (workspace.workspaceRef.current.generation !== generation) throw new Error(t('terminal.agentNotReady'))
    setTerminalSelectionDraft((current) => current === selectedTerminalDraft ? undefined : current)
    await terminal.submit(prompt, signal)
  }
  const startNewSession = useStableCallback(async (project?: ProjectRecord) => {
    if (!workspaceReady) return
    if (!newSession(project)) {
      if (!await addProject()) return
      setPaletteOpen(false)
    }
    const current = workspace.workspaceRef.current
    headlessTabsRef.current?.showConversation(current.project?.id, current.cwd)
    if (!dualWorkspaceEnabled && codingSelectorAvailable && (codingChoice !== 'omp' || ompTerminalActive)) {
      await openTerminal(codingChoice, true)
    }
  })
  const createTerminal = async () => {
    try {
      if (!await openTerminal(undefined, true)) return
      expandTerminalPane()
      setGitGraphOpen(false)
      setView('session')
    } catch (error) {
      reportError(error)
    }
  }
  const toggleTerminal = useCallback(async () => {
    if (dualWorkspaceEnabled && (terminalPaneCollapsed || !activeTerminalGroup)) {
      expandTerminalPane()
      setGitGraphOpen(false)
      if (view !== 'session') setView('session')
      return
    }
    if (gitGraphOpen) {
      setGitGraphOpen(false)
      if (terminalOpen && view === 'session') return
    }
    if (view !== 'session') {
      if (terminalOpen) {
        setView('session')
        return
      }
      if (activeTerminalGroup || await openTerminal(dualWorkspaceEnabled ? terminalChoice : undefined)) {
        setHiddenTerminalProject(undefined)
        setView('session')
      }
      return
    }
    if (activeTerminalGroup) {
      setHiddenTerminalProject(terminalOpen ? terminalProjectKey : undefined)
      return
    }
    await openTerminal(dualWorkspaceEnabled ? terminalChoice : undefined)
  }, [activeTerminalGroup, dualWorkspaceEnabled, expandTerminalPane, gitGraphOpen, openTerminal, setView, terminalChoice, terminalOpen, terminalPaneCollapsed, terminalProjectKey, view])
  useEffect(() => {
    settingsState.setTerminalOpen(terminalOpen)
  }, [settingsState.setTerminalOpen, terminalOpen])
  const selectWorkspaceSession = (session: SessionRecord) => {
    const selection = selectSession(session)
    const current = workspace.workspaceRef.current
    headlessTabsRef.current?.showConversation(current.project?.id, current.cwd)
    return selection
  }
  const sidebarActions = useSidebarActions({
    onSelectProject: selectProject,
    onSelectSession: selectWorkspaceSession,
    onNavigate: navigate,
    onNewSession: startNewSession,
    onAddProject: () => { void addProject() },
    onRemoveProject: (project) => { void removeProject(project) },
    onClose: closeSidebar,
    onOpenPalette: () => setPaletteOpen(true),
    onRenameSession: renameSession,
    onArchiveSession: (session) => setSessionArchived(session, true),
  })

  const onAppKeyDown = useStableCallback(createAppKeydownHandler({
    'open-palette': () => setPaletteOpen(true),
    'new-session': () => { void startNewSession() },
    'open-browser': () => openBrowser(),
    'toggle-sidebar': () => toggleSidebar(),
    'toggle-terminal': () => { void toggleTerminal() },
    'open-settings': () => navigate('settings'),
    'close-palette': () => setPaletteOpen(false),
  }))

  const onTerminalKeyDown = useStableCallback((event: KeyboardEvent) => {
    if (!terminalVisible || (dualWorkspaceEnabled && !terminalOwnsKeyboard.current) || event.defaultPrevented || event.isComposing || isOverlayOpen()) return
    if (event.target instanceof Element && event.target.closest(
      'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="menu"], [role="separator"], [aria-haspopup][aria-expanded="true"]',
    )) return
    if (terminalDrawerRef.current?.routeKey(event)) {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
  })

  useEffect(() => {
    window.addEventListener('keydown', onTerminalKeyDown, true)
    window.addEventListener('keydown', onAppKeyDown)
    return () => {
      window.removeEventListener('keydown', onTerminalKeyDown, true)
      window.removeEventListener('keydown', onAppKeyDown)
    }
  }, [onAppKeyDown, onTerminalKeyDown])

  const busy = Boolean(workspace.runtime?.isStreaming || workspace.runtime?.isCompacting || workspace.messages.some((message) => message.streaming))
  const externalSessionRunning = Boolean(activeSession?.status === 'running' && workspace.runtime?.sessionFile !== activeSession.filePath)
  const queuedMessages = useMemo<QueuedPrompt[]>(
    () => workspace.pendingQueuedPrompts.filter((pending) => pending.intent === 'queue'),
    [workspace.pendingQueuedPrompts],
  )
  useEffect(() => {
    if (!bridge || ompTerminalActive || busy || externalSessionRunning || submitting || queuedFlushRef.current || queuedMessages.length === 0) return
    const next = queuedMessages[0]
    queuedFlushRef.current = true
    void sendPrompt(next.text, [], 'queue')
      // Remove on failure too: sendPrompt already surfaced the error, and
      // leaving the prompt queued would retry in a hot loop.
      .finally(() => { workspace.removeQueuedPrompt(next.id); queuedFlushRef.current = false })
  }, [bridge, busy, externalSessionRunning, ompTerminalActive, queuedMessages, sendPrompt, submitting, workspace.removeQueuedPrompt])

  useEffect(() => {
    setProjectLibrary([])
    if (!bridge || !workspaceReady || view !== 'projects') return
    let cancelled = false
    const request = bridge.projects.listInitial?.(activeHarness) ?? bridge.projects.list(activeHarness)
    void request.then((records) => {
      if (!cancelled) setProjectLibrary(records)
    }).catch((error) => { if (!cancelled) reportError(error) })
    return () => { cancelled = true }
  }, [activeHarness, bridge, reportError, view, workspaceReady])

  const openSidebarProjectFolder = useStableCallback((project: ProjectRecord) => {
    void bridge?.projects.openFolder?.(project.id).catch(reportError)
  })
  const sidebarProjects = useMemo(() => codingSelectorAvailable ? projects : activeProject ? [activeProject] : [], [activeProject, codingSelectorAvailable, projects])
  const [terminalRestoreEntries, setTerminalRestoreEntries] = useState<Record<string, TerminalRestoreEntry[]>>({})
  const [restoredTerminals, setRestoredTerminals] = useState<ReadonlySet<string>>(() => new Set())
  const [pendingTerminalRestores, setPendingTerminalRestores] = useState<ReadonlySet<string>>(() => new Set())
  const pendingRestoreRef = useRef(new Set<string>())
  const autoRestoreAttempted = useRef(new Set<string>())
  const [headlessHistory, setHeadlessHistory] = useState<Record<string, HeadlessSessionSummary[]>>({})
  const [trashedWorktrees, setTrashedWorktrees] = useState<AgentWorktreeTrashEntry[]>([])
  const trashRequest = useRef(0)
  const refreshTrashedWorktrees = useStableCallback(() => {
    const request = ++trashRequest.current
    historyWorktrees.current.clear()
    historyTrash.current.clear()
    const projects = bridge?.projects
    if (!projects?.listTrashedAgentWorktrees) return
    void projects.listTrashedAgentWorktrees().then((entries) => {
      if (request === trashRequest.current) setTrashedWorktrees(entries)
    }).catch(reportError)
  })
  useEffect(() => {
    if (workspaceReady) refreshTrashedWorktrees()
  }, [bridge, workspaceReady, refreshTrashedWorktrees])
  const [busyHeadlessProjects, setBusyHeadlessProjects] = useState<ReadonlySet<string>>(new Set())
  const updateBusyProjects = useCallback((ids: ReadonlySet<string>) => {
    setBusyHeadlessProjects(previous => previous.size === ids.size && [...ids].every(id => previous.has(id)) ? previous : ids)
  }, [])
  const [runningHeadlessJobs, setRunningHeadlessJobs] = useState<HeadlessJob[]>([])
  const [backgroundSidebarSessions, setBackgroundSidebarSessions] = useState<Record<string, SessionRecord[]>>({})
  const shouldLoadSidebarProject = useStableCallback((id: string) => expandedHistoryProjects.has(id)
    || backgroundSidebarSessions[id]?.some((session) => session.status === 'running') === true)
  const [activeProjectBotOwnerId, setActiveProjectBotOwnerId] = useState<string>()
  const [projectToolsScope, setProjectToolsScope] = useState<string>()
  const switchingProject = !!pendingHistory && pendingHistory.summary.projectId !== activeProjectId
  const projectToolsOpen = projectToolsAvailable && !switchingProject && !railPage && !gitGraphVisible && projectToolsScope === workflowProjectKey
  useLayoutEffect(() => {
    if (!projectToolsOpen) setProjectToolsScope(undefined)
  }, [projectToolsOpen])
  const openProjectBot = useStableCallback(async (project: ProjectRecord) => {
    cancelHistoryOpen()
    const generation = workspace.workspaceRef.current.generation
    const request = { projectId: project.id, generation }
    historyOpenRequest.current = request
    try {
      const owner = project.inferred ? await grantProject(project) : project
      if (historyOpenRequest.current !== request || workspace.workspaceRef.current.generation !== generation) return
      if (workspace.workspaceRef.current.project?.id !== owner.id) void selectProject(owner)
      headlessTabsRef.current?.openProjectBot(owner.id, owner.primaryFolder)
      expandHeadlessPane()
      setGitGraphOpen(false)
      setView('session')
    } catch (error) {
      if (historyOpenRequest.current === request && workspace.workspaceRef.current.generation === generation) reportError(error)
    } finally {
      if (historyOpenRequest.current === request) cancelHistoryOpen()
    }
  })
  const historyRequests = useRef(new Map<string, Promise<HeadlessSessionSummary[]>>())
  const warmedHistoryProject = useRef<string | undefined>(undefined)
  const requestedHistory = useRef<ReadonlySet<string>>(new Set())
  const warmSummaryUntil = useRef(0)
  const refreshHeadlessHistory = useStableCallback((projectId: string) => {
    const headless = bridge?.headless
    if (!headless?.listSessions || !dualWorkspaceEnabled || !workspaceReady) return
    const existing = historyRequests.current.get(projectId)
    if (existing) return existing
    const pending = headless.listSessions(projectId).finally(() => { historyRequests.current.delete(projectId) })
    historyRequests.current.set(projectId, pending)
    void pending.then((entries) => {
      if (warmedHistoryProject.current !== projectId && !shouldLoadSidebarProject(projectId)) return
      if (warmedHistoryProject.current === projectId && !requestedHistory.current.has(projectId)) {
        warmSummaryUntil.current = Date.now() + 500
      }
      setHeadlessHistory((previous) => ({ ...previous, [projectId]: entries }))
    }).catch((error) => {
      setHeadlessHistory((previous) => previous[projectId] === undefined ? { ...previous, [projectId]: [] } : previous)
      reportError(error)
    })
    return pending
  })
  const warmProjectHistory = useStableCallback((projectId: string) => {
    if (!bridge?.headless?.listSessions || !dualWorkspaceEnabled || !workspaceReady) return
    const project = sidebarProjects.find((item) => item.id === projectId)
    if (!project) return
    const previousWarm = warmedHistoryProject.current
    if (previousWarm !== projectId) warmSummaryUntil.current = 0
    warmedHistoryProject.current = projectId
    if (previousWarm && previousWarm !== projectId && !expandedHistoryProjects.has(previousWarm)) setHeadlessHistory((previous) => {
      const next = { ...previous }
      delete next[previousWarm]
      return next
    })
    if (!headlessHistory[projectId]) refreshHeadlessHistory(projectId)
  })
  const pendingHistoryProjects = useMemo(() => new Set([...expandedHistoryProjects].filter((id) =>
    (dualWorkspaceEnabled && Boolean(bridge?.headless?.listSessions) && headlessHistory[id] === undefined)
    || (id !== activeProjectId && backgroundSidebarSessions[id] === undefined))),
  [activeProjectId, backgroundSidebarSessions, bridge, dualWorkspaceEnabled, expandedHistoryProjects, headlessHistory])
  useEffect(() => {
    if (!workspaceReady || !dualWorkspaceEnabled || !bridge?.headless?.listSessions) {
      requestedHistory.current = new Set()
      return
    }
    for (const id of expandedHistoryProjects) {
      if (requestedHistory.current.has(id)) continue
      // Consume a just-finished hover read once. Reopening still refreshes.
      if (id === warmedHistoryProject.current && Date.now() < warmSummaryUntil.current) {
        warmSummaryUntil.current = 0
        continue
      }
      const full = refreshHeadlessHistory(id)
      const recent = bridge.headless.listRecentSessions
      if (full && recent && !headlessHistory[id]) {
        // Show current sessions while a cold archive is read. Never overwrite a newer result.
        void recent(id).then(rows => {
          if (!rows.length || historyRequests.current.get(id) !== full || !requestedHistory.current.has(id)) return
          setHeadlessHistory(previous => previous[id] ? previous : { ...previous, [id]: rows })
        }).catch(() => { /* The full request owns error reporting. */ })
      }
    }
    requestedHistory.current = expandedHistoryProjects
  }, [bridge, dualWorkspaceEnabled, expandedHistoryProjects, headlessHistory, refreshHeadlessHistory, workspaceReady])
  const refreshJobHistory = useStableCallback((job: HeadlessJob) => {
    const id = job.ownerProjectId ?? job.projectId
    if (!id || !expandedHistoryProjects.has(id)) return
    const pending = historyRequests.current.get(id)
    const refresh = () => { refreshHeadlessHistory(id) }
    if (pending) void pending.then(refresh, refresh)
    else refresh()
  })
  useEffect(() => {
    const headless = bridge?.headless
    if (!headless || !dualWorkspaceEnabled || !workspaceReady) return
    const jobs = new Map<string, HeadlessJob>()
    let snapshotPending = false
    const sameIdentity = (a: HeadlessJob, b: HeadlessJob) => a.resume === b.resume && a.botConversationId === b.botConversationId
      && a.requestedBotConversationId === b.requestedBotConversationId && a.cwd === b.cwd && a.projectId === b.projectId
      && a.ownerProjectId === b.ownerProjectId && a.pluginId === b.pluginId && a.role === b.role
    const changed = new Set<string>()
    let disposed = false
    let frame: number | undefined
    const publish = () => {
      if (frame !== undefined) return
      frame = window.requestAnimationFrame(() => {
        frame = undefined
        if (!disposed) setRunningHeadlessJobs([...jobs.values()])
      })
    }
    const unsubscribe = headless.onEvent((job) => {
      if (snapshotPending) changed.add(job.id)
      const before = jobs.get(job.id)
      if (job.status === 'running') {
        if (before && sameIdentity(before, job)) return
        const { text: _text, tools: _tools, activities: _activities, dispatchSummaries: _summaries, ...summary } = job
        jobs.set(job.id, { ...summary, text: '' })
      } else if (!jobs.delete(job.id)) return
      publish()
      refreshJobHistory(job)
    })
    // Named tasks can outlive their parent turn. Reconcile missed events too, without
    // letting a slow snapshot overwrite a newer start or completion.
    const reconcile = async () => {
      if (disposed || snapshotPending) return
      snapshotPending = true
      try {
        const running = headless.listRunningJobs
          ? await headless.listRunningJobs('sidebar')
          : (await headless.active?.())?.flatMap(({ job }) => job ? [job] : [])
        if (disposed || !running) return
        const live = new Set<string>()
        for (const job of running) {
          if (job.status !== 'running' || changed.has(job.id)) continue
          live.add(job.id)
          const before = jobs.get(job.id)
          if (before && sameIdentity(before, job)) continue
          jobs.set(job.id, job)
          publish()
          if (headless.listRunningJobs) refreshJobHistory(job)
        }
        for (const [id, job] of jobs) {
          if (live.has(id) || changed.has(id)) continue
          jobs.delete(id)
          publish()
          refreshJobHistory(job)
        }
      } catch {
        // Preserve live events on transport failure and retry on the next tick.
      } finally {
        snapshotPending = false
        changed.clear()
      }
    }
    void reconcile()
    const timer = headless.listRunningJobs ? window.setInterval(reconcile, 5000) : undefined
    window.addEventListener('focus', reconcile)
    return () => {
      disposed = true
      window.clearInterval(timer)
      window.removeEventListener('focus', reconcile)
      if (frame !== undefined) window.cancelAnimationFrame(frame)
      unsubscribe()
    }
  }, [bridge, dualWorkspaceEnabled, refreshJobHistory, workspaceReady])
  const sidebarRequests = useRef(new Map<string, { key: string; expanded: boolean }>())
  const refreshSidebarSessions = useCallback((force: boolean) => {
    if (!bridge || !workspaceReady) return
    const requests = sidebarRequests.current
    const wanted = new Set<string>()
    for (const project of sidebarProjects) {
      const { id, harness } = project
      if (id === activeProjectId || !shouldLoadSidebarProject(id)) continue
      wanted.add(id)
      const folders = [...new Set([project.path, ...project.folders])]
      const key = JSON.stringify([harness, folders])
      const expanded = expandedHistoryProjects.has(id)
      const previous = requests.get(id)
      if (!force && previous?.key === key && (!expanded || previous.expanded)) {
        // Collapsed running projects still receive changes. Refresh again on reopen.
        previous.expanded = expanded
        continue
      }
      const request = { key, expanded }
      requests.set(id, request)
      void Promise.all(folders.map((folder) => bridge.sessions.list(folder, true, harness))).then((records) => {
        if (requests.get(id) !== request) return
        const rows = [...new Map(records.flat().map((row) => [row.id, row])).values()]
        setBackgroundSidebarSessions((current) => ({ ...current, [id]: rows }))
      }).catch((error) => {
        if (requests.get(id) !== request) return
        setBackgroundSidebarSessions((current) => current[id] ? current : { ...current, [id]: [] })
        reportError(error)
      })
    }
    for (const id of requests.keys()) if (!wanted.has(id)) requests.delete(id)
  }, [activeProjectId, bridge, expandedHistoryProjects, reportError, shouldLoadSidebarProject, sidebarProjects, workspaceReady])
  const refreshChangedSessions = useStableCallback(() => refreshSidebarSessions(true))
  useEffect(() => {
    if (!bridge || !workspaceReady) return
    const requests = sidebarRequests.current
    let timer: number | undefined
    const unsubscribe = bridge.sessions.onChanged(() => {
      window.clearTimeout(timer)
      timer = window.setTimeout(refreshChangedSessions, 80)
    })
    return () => { requests.clear(); unsubscribe(); window.clearTimeout(timer) }
  }, [bridge, refreshChangedSessions, workspaceReady])
  useEffect(() => {
    refreshSidebarSessions(false)
  }, [refreshSidebarSessions])
  const sidebarSessions = useMemo(() => [...new Map([
    ...Object.values(backgroundSidebarSessions).flat(), ...sessions,
  ].map((session) => [session.id, session])).values()], [backgroundSidebarSessions, sessions])
  const currentHistory = pendingHistory?.generation === workspace.workspaceGeneration ? pendingHistory : undefined
  const loadingHistory = currentHistory?.preview && !currentHistory.timedOut ? undefined : currentHistory?.summary
  const openHeadlessHistory = useStableCallback(async (summary: HeadlessSessionSummary) => {
    const project = projects.find(({ id }) => id === summary.projectId)
    if (!project || !bridge?.headless?.readSession) return cancelHistoryOpen()
    if (isProjectBot(summary, project.id)) {
      await openProjectBot(project)
      return
    }
    const generation = workspace.workspaceRef.current.generation
    const request = { projectId: project.id, generation, summary }
    historyOpenRequest.current = request
    const isCurrent = () => historyOpenRequest.current === request && workspace.workspaceRef.current.generation === generation
    const inCurrentProject = workspace.workspaceRef.current.project?.id === project.id
    const timeout = window.setTimeout(() => {
      if (!isCurrent()) return
      historyOpenRequest.current = undefined
      historyWorktrees.current.clear()
      historyTrash.current.clear()
      setPendingHistory(current => current?.summary === summary ? { ...current, timedOut: true } : current)
    }, 15_000)
    const sourceCwd = inCurrentProject ? activeCwd ?? project.primaryFolder : project.primaryFolder
    const reveal = () => {
      if (!inCurrentProject) void selectProject(project)
      expandHeadlessPane()
      setGitGraphOpen(false)
      setView('session')
    }
    try {
      // Worktree histories must recheck trash and release state before enabling input.
      if (summary.cwd === project.primaryFolder && headlessTabsRef.current?.selectLoadedSession(summary, sourceCwd)) {
        reveal()
        return
      }
      const loaded = headlessTabsRef.current?.loadedSession(summary, sourceCwd, { suspendWrites: summary.cwd !== project.primaryFolder })
      const preview = inCurrentProject && summary.cwd !== project.primaryFolder ? loaded : undefined
      setPendingHistory({ summary, generation, preview })
      expandHeadlessPane()
      setGitGraphOpen(false)
      setPageHistory((history) => history.length ? [] : history)
      const checkWorktrees = () => shareHistoryCheck(historyWorktrees.current, project.primaryFolder,
        () => bridge.projects.listAgentWorktrees?.(project.primaryFolder, false) ?? Promise.resolve([]))
      const checkTrash = () => shareHistoryCheck(historyTrash.current, project.id,
        () => bridge.projects.listTrashedAgentWorktrees?.() ?? Promise.resolve([]))
      let revision = trashRequest.current
      const read = loaded ?? bridge.headless.readSession(project.id, summary.id).then(session => {
        if (session && session.id === summary.id && session.cwd === summary.cwd && isCurrent()) {
          setPendingHistory({ summary, generation, transcript: session })
        }
        return session
      })
      const [restored, worktrees, trash] = await Promise.all([
        read,
        checkWorktrees(),
        summary.cwd !== project.primaryFolder ? checkTrash() : [],
      ])
      if (!isCurrent()) return
      if (!restored) throw new Error(t('app.toast.referencedSessionUnavailable'))
      let status = headlessHistoryWorktree(project, restored.cwd, worktrees, trash, platform)
      // A slow session read can outlive the ledger snapshot, even without a local trash event.
      if (revision !== trashRequest.current || (!loaded && restored.cwd !== project.primaryFolder && !status.readOnly)) {
        do {
          revision = trashRequest.current
          const [currentTrees, currentTrash] = await Promise.all([checkWorktrees(), checkTrash()])
          if (!isCurrent()) return
          status = headlessHistoryWorktree(project, restored.cwd, currentTrees, currentTrash, platform)
        } while (revision !== trashRequest.current)
      }
      const { worktree, readOnly, recoverable } = status
      const unverified = restored.cwd !== project.primaryFolder
        && (!bridge.projects.listAgentWorktrees || !bridge.projects.listTrashedAgentWorktrees)
      if (loaded && headlessTabsRef.current?.loadedSession(summary, sourceCwd) !== loaded) return
      const isolatedSession = worktree && restored.projectId !== worktree.projectId ? { ...restored, projectId: worktree.projectId } : restored
      if (!headlessTabsRef.current?.restoreSession(isolatedSession, sourceCwd, project.id, worktree?.id, readOnly || unverified, !unverified && recoverable)) return
      reveal()
    } catch (error) { if (isCurrent()) reportError(error) }
    finally {
      window.clearTimeout(timeout)
      if (historyOpenRequest.current === request) cancelHistoryOpen()
    }
  })
  const worktreeProjectNames = useMemo(() => new Map([...projectLibrary, ...projects].map((project) => [project.id, project.name])), [projectLibrary, projects])
  const restoreWorktreeTab = useStableCallback(async (entry: AgentWorktreeTrashEntry) => {
    const restore = bridge?.projects.restoreTrashedAgentWorktree
    const tabs = headlessTabsRef.current
    const project = projects.find((item) => item.id === entry.ownerProjectId) ?? projectLibrary.find((item) => item.id === entry.ownerProjectId)
    if (!restore || !tabs || !project) throw new Error(t('worktreeTrash.ownerUnavailable'))
    const restored = await restore(entry.id)
    setTrashedWorktrees((entries) => entries.filter((row) => row.id !== entry.id))
    refreshTrashedWorktrees()
    if (workspace.workspaceRef.current.project?.id !== project.id) void selectProject(project)
    setRailPage(null)
    tabs.restoreWorktreeTab(restored.tab, workspace.workspaceRef.current.cwd ?? project.primaryFolder)
    expandHeadlessPane()
    setGitGraphOpen(false)
    setView('session')
  })
  const restoreRequests = useRef(new Map<string, symbol>())
  useEffect(() => {
    const requests = restoreRequests.current
    return () => requests.clear()
  }, [])
  useEffect(() => {
    const requests = restoreRequests.current
    if (!codingSelectorAvailable || !bridge?.terminal.listRestorable || !workspaceReady) return requests.clear()
    for (const id of requests.keys()) if (!expandedHistoryProjects.has(id)) requests.delete(id)
    const ids = [...expandedHistoryProjects].filter((id) => !requests.has(id))
    if (!ids.length) return
    const request = Symbol()
    for (const id of ids) requests.set(id, request)
    void bridge.terminal.listRestorable(ids).then((entries) => {
      const current = ids.filter((id) => requests.get(id) === request)
      if (current.length) setTerminalRestoreEntries((previous) => ({
        ...previous, ...Object.fromEntries(current.map((id) => [id, entries[id] ?? []])),
      }))
    }).catch((error) => { if (ids.some((id) => requests.get(id) === request)) reportError(error) })
  }, [bridge, codingSelectorAvailable, expandedHistoryProjects, reportError, workspaceReady])
  const terminalRestoreRows = useMemo(() => Object.fromEntries(Object.entries(terminalRestoreEntries).map(
    ([id, entries]) => [id, entries.filter((entry) => !restoredTerminals.has(entry.id))],
  )), [restoredTerminals, terminalRestoreEntries])
  const terminalRestoreSettled = useCallback((id: string, started: boolean) => {
    setRestoredTerminals((current) => {
      if (current.has(id) === started) return current
      const next = new Set(current)
      if (started) next.add(id)
      else next.delete(id)
      return next
    })
    pendingRestoreRef.current.delete(id)
    setPendingTerminalRestores(new Set(pendingRestoreRef.current))
  }, [])
  const restoreTerminal = useCallback((project: ProjectRecord, entry: TerminalRestoreEntry, background = false) => {
    if (pendingRestoreRef.current.has(entry.id) || restoredTerminals.has(entry.id)) return
    pendingRestoreRef.current.add(entry.id)
    setPendingTerminalRestores(new Set(pendingRestoreRef.current))
    if (!background && workspace.workspaceRef.current.project?.id !== project.id) void selectProject(project)
    if (!background && dualWorkspaceEnabled) {
      setTerminalChoice(entry.agent)
      expandTerminalPane()
    }
    const launchContext: TerminalLaunchContext = {
      ownerProject: project,
      targetProjectId: entry.projectId,
      cwd: entry.cwd,
      branch: entry.branch,
    }
    void openTerminal(entry.agent, false, entry, entry.role, undefined, launchContext).then((queued) => {
      if (!queued) terminalRestoreSettled(entry.id, false)
    }).catch((error) => {
      terminalRestoreSettled(entry.id, false)
      reportError(error)
    })
  }, [dualWorkspaceEnabled, expandTerminalPane, openTerminal, reportError, restoredTerminals, selectProject, terminalRestoreSettled, workspace.workspaceRef])
  useEffect(() => {
    const list = bridge?.terminal.listRestorable
    if (!list || !dualWorkspaceEnabled || !workspaceReady || !projects.length) return
    const eligible = projects.filter((project) => !project.inferred)
    if (!eligible.length) return
    let cancelled = false
    void list(eligible.map(({ id }) => id)).then((entries) => {
      if (cancelled) return
      for (const project of eligible) for (const entry of entries[project.id] ?? []) {
        if (!entry.autoResume || autoRestoreAttempted.current.has(entry.id)
          || (registry && !cliPlugins.some((plugin) => plugin.id === entry.agent && plugin.ready))) continue
        autoRestoreAttempted.current.add(entry.id)
        restoreTerminal(project, entry, true)
      }
    }).catch((error) => { if (!cancelled) reportError(error) })
    return () => { cancelled = true }
  }, [bridge, cliPlugins, dualWorkspaceEnabled, projects, registry, reportError, restoreTerminal, workspaceReady])
  const manageCliPlugins = useCallback(() => { setView('plugins') }, [setView])
  const cliSettings = registry ? <CodingCliPluginsSettings plugins={cliPlugins} onChange={changeCliPlugin} onRefresh={redetectCliPlugins}
    onInstallCli={registry.installCli ? installCli : undefined} installingCliId={installingCliId}
    onSetExecutable={setCliPluginExecutable} onChooseExecutable={() => registry.chooseExecutable()} executableConfiguration={platform === 'win32'} /> : null
  const page = view === 'projects' ? <ProjectsPage projects={bridge ? projectLibrary : projects} onAdd={() => void addProject()} onOpen={selectProject} onRemove={async (project) => {
    if (await removeProject(project)) setProjectLibrary((items) => items.filter((item) => item.id !== project.id))
  }} />
    : view === 'memory' ? activeProject
      ? <ProjectMemoryDialog key={activeProject.id} project={activeProject} />
      : <div className="memory-page"><h1>{t('nav.memory')}</h1><p>{t('memory.choose')}</p>
          <button className="button" type="button" onClick={() => setView('projects')}>{t('nav.projects')}</button></div>
    : view === 'activity' ? <ActivityPage />
    : view === 'plugins' && !ompReady ? <div className="page scroll-area"><div className="page-container">{cliSettings}</div></div>
    : view === 'plugins' ? <PluginsPage key={activeProject?.id} projectId={activeProject?.id}
        projectGrants={bridge?.plugins.projectGrants}
        staticPackages={bridge?.plugins.staticPackages}
        projectArtifacts={bridge?.plugins.projectArtifacts}
        distributionV1={bridge?.plugins.distributionV1}
        onProjectGrantsInvalidated={bridge?.plugins.onProjectGrantsInvalidated}
        onStaticPackagesChanged={bridge?.plugins.onStaticPackagesChanged}
        onStaticPackagesInvalidated={bridge?.plugins.onStaticPackagesInvalidated}
        onProjectArtifactsChanged={bridge?.plugins.onProjectArtifactsChanged}
        onProjectArtifactsInvalidated={bridge?.plugins.onProjectArtifactsInvalidated}
        onDistributionChanged={bridge?.plugins.onDistributionChanged}
        onDistributionInvalidated={bridge?.plugins.onDistributionInvalidated}
        resources={projectResources} artifacts={bridge?.plugins.artifacts} workflows={bridge?.plugins.workflows} probe={bridge?.plugins.probe} review={bridge?.plugins.review} cancelReview={bridge?.plugins.cancelReview} operation={bridge?.plugins.operation ? pluginOperation : undefined} cliSettings={cliSettings} cliPlugins={registry ? cliPlugins : undefined} providerCatalog={provider.catalog} harness={activeHarness} skills={pluginSkills.skills} warnings={pluginSkills.warnings} loading={pluginSkills.loading} activeProjectPath={activeProject?.primaryFolder} askUserEnabled={settingsState.settings.askUserEnabled} onSetAskUserEnabled={(enabled) => settingsState.updateSettings({ askUserEnabled: enabled })} browserEnabled={settingsState.settings.browserEnabled} onSetBrowserEnabled={(enabled) => settingsState.updateSettings({ browserEnabled: enabled })} onOpenExternal={openExternal} onRefresh={pluginSkills.refresh} onInstall={installSkill} onInstallExtension={installExtension} onConnectMcp={connectMcp} onSetMcpEnabled={setMcpEnabled} onMutateCapability={mutateCapability} />
    : view === 'skills' ? <SkillsPage harness={activeHarness} skills={pluginSkills.skills} warnings={pluginSkills.warnings} loading={pluginSkills.loading} onRefresh={pluginSkills.refresh} onReveal={revealInFileManager} onReadDocument={(path) => bridge ? bridge.plugins.readSkillDocument(path, activeHarness) : Promise.reject(new Error(t('app.error.skillsDesktopOnly')))} onImportSkills={bridge?.plugins.importSkills ? (input) => bridge.plugins.importSkills!(input) : undefined} onSetSkillEnabled={bridge?.plugins.setSkillEnabled ? async (path, enabled) => { await bridge.plugins.setSkillEnabled!(path, enabled, pluginScope) } : undefined} skillRun={liveSkillRun ?? undefined} onStartSkillRun={async (options: SkillRunStartOptions) => { if (!bridge) throw new Error(t('app.error.skillsDesktopOnly')); setLiveSkillRun(await bridge.skillRuns.start(options)) }} onStopSkillRun={async () => { if (!bridge) return; await bridge.skillRuns.stop() }} onContinueSkillRun={async (runId) => { if (!bridge) return; setLiveSkillRun(await bridge.skillRuns.continue(runId, 30 * 60_000)) }} onInstallSkillRun={async (runId, name) => { if (!bridge) return; await bridge.skillRuns.install(runId, name); await pluginSkills.refresh(); setToast('Skill installed to your personal library.') }} onReportSkillRun={(runId) => bridge ? bridge.skillRuns.report(runId) : Promise.reject(new Error(t('app.error.skillsDesktopOnly')))} />
    : view === 'usage' ? <UsageDashboard api={bridge?.usage} />
    : view === 'gateway' ? <div className="settings-content__inner"><GatewaySettings bridge={bridge} plugins={cliPlugins} /></div>
    : view === 'settings' ? <SettingsPage cliSettings={cliSettings} showOmpSettings={!registry || cliPlugins.some((plugin) => plugin.id === 'omp' && plugin.installed && plugin.enabled)} initialSection={settingsSectionRequest.section} initialSectionRequestId={settingsSectionRequest.id} settings={settingsState.settings} meta={meta} providerCatalog={provider.catalog} onUpdate={settingsState.updateSettings} onRefreshHarnesses={refreshDetectedHarnesses} onRefreshProviders={() => provider.refresh(true)} onSetProviderEnabled={provider.setEnabled} onSetAllProvidersEnabled={provider.setAllEnabled} onSetAllProvidersDisabled={provider.setAllDisabled} onSetModelEnabled={provider.setModelEnabled} onResetBrowser={async () => {
        if (!bridge) throw new Error(t('app.error.browserDataDesktopOnly'))
        if (!await bridge.settings.resetBrowserData()) { const error = new Error(t('app.error.browserDataClearFailed')); reportError(error); throw error }
        setBrowserGeneration((value) => value + 1)
      }} onOpenDocs={() => openExternal(HARNESS_PROVIDER_DOCS[activeHarness])} onDiagnosticsSummary={() => bridge ? bridge.diagnostics.summary() : Promise.reject(new Error(t('app.error.diagnosticsDesktopOnly')))} onExportDiagnostics={() => bridge ? bridge.diagnostics.export() : Promise.reject(new Error(t('app.error.diagnosticsDesktopOnly')))} onRevealDiagnostics={() => bridge ? bridge.diagnostics.reveal() : Promise.reject(new Error(t('app.error.diagnosticsDesktopOnly')))} /> : null

  const availableWidth = window.innerWidth - 44 - (sidebarVisible ? 280 : 0)
  const toolsMax = Math.max(260, Math.min(460, availableWidth - 380))
  const toolsWidth = Math.min(projectToolsWidth, toolsMax)
  const toolsDockWidth = projectToolsOpen && window.innerWidth > 760 ? toolsWidth : 0
  const filesDockMax = Math.max(FILES_DOCK_MIN, availableWidth - toolsDockWidth - 80)
  const boundedFilesDockWidth = Math.min(filesDockMax, Math.max(FILES_DOCK_MIN, filesDockWidth))
  const filesTreeMax = Math.max(FILES_TREE_MIN, Math.min(520, window.innerWidth - 480, boundedFilesDockWidth - 108))
  const boundedFilesTreeWidth = Math.min(filesTreeMax, Math.max(FILES_TREE_MIN, filesTreeWidth))
  const filesPaneWidth = filePreviewOpen ? boundedFilesDockWidth : boundedFilesTreeWidth
  const filesPaneMin = filePreviewOpen ? FILES_DOCK_MIN : FILES_TREE_MIN
  const resizeFilesTree = (value: number) => {
    setFilesTreeWidth(value)
    try { window.localStorage.setItem('aio.files-tree-width.v1', String(value)) } catch {}
  }
  const resizeFilesDock = (value: number) => {
    setFilesDockWidth(value)
    try { window.localStorage.setItem('aio.files-dock-width.v1', String(value)) } catch {}
  }
  const gatewayAgentId = (agent?: string): GatewayAgentId | undefined => agent === 'omp' || agent === 'claude' || agent === 'pi' ? agent : undefined
  const configuredGatewayRoute = (agent?: string) => {
    const id = gatewayAgentId(agent)
    return id ? gatewayModels.wiring?.[id]?.model : undefined
  }
  const resolveGatewayRoute = async (agent: HeadlessProvider, fallback?: string) => {
    const id = gatewayAgentId(agent)
    if (!id) return fallback
    let selected = fallback
    let pending = gatewaySelections.current.get(id)
    while (pending) {
      selected = await pending
      const next = gatewaySelections.current.get(id)
      if (next === pending) break
      pending = next
    }
    return selected
  }
  const availableGatewayRoutes = (agent?: string) => {
    const id = gatewayAgentId(agent)
    return id ? gatewayModels.routesByAgent[id] : []
  }
  const applyGatewayRoute = (agent: string | undefined, route: string, switchCurrentTerminal = false) => {
    const id = gatewayAgentId(agent)
    if (!id) return
    const target = switchCurrentTerminal ? terminalDrawerRef.current?.getActiveModelSwitchTarget(id) : undefined
    const selection = gatewayModels.applyModel(id, route).then(() => route)
    gatewaySelections.current.set(id, selection)
    if (!target) {
      void selection.catch(reportError).finally(() => {
        if (gatewaySelections.current.get(id) === selection) gatewaySelections.current.delete(id)
      })
      return
    }
    const { tabId } = target
    setPendingTerminalModels((current) => ({ ...current, [tabId]: route }))
    const switching = selection.then(() => {
      if (terminalModelRequests.current.get(tabId) === switching) return target.switchModel(route)
    })
    terminalModelRequests.current.set(tabId, switching)
    void switching.catch((error) => {
      if (terminalModelRequests.current.get(tabId) === switching) reportError(error)
    }).finally(() => {
      if (gatewaySelections.current.get(id) === selection) gatewaySelections.current.delete(id)
      if (terminalModelRequests.current.get(tabId) !== switching) return
      terminalModelRequests.current.delete(tabId)
      setPendingTerminalModels(({ [tabId]: _, ...current }) => current)
    })
  }
  const pendingTerminalModel = activeTerminalGroup?.activeTabId ? pendingTerminalModels[activeTerminalGroup.activeTabId] : undefined
  const terminalBotPicker = <BotSelector compactMenu={dualWorkspaceEnabled} value={dualWorkspaceEnabled ? workspaceTerminalBot : botChoice} disabled={!activeProject} frequencyKey={dualWorkspaceEnabled ? 'terminal-bot' : undefined} onChange={selectTerminalBot} />
  const terminalAgentModelPicker = <GatewayModelSelector
    kind="agent"
    agent={workspaceTerminalAgent}
    value={configuredGatewayRoute(workspaceTerminalAgent)}
    runningValue={workspaceTerminalAgent === 'claude' || (selectedTerminalDraft && selectedTerminalDraft.role !== 'bot')
      ? undefined
      : workspaceTerminalRole === 'bot'
        ? activeTerminalGroup?.activeCompanionGatewayRoute
        : activeTerminalGroup?.activeAgentGatewayRoute}
    routes={availableGatewayRoutes(workspaceTerminalAgent)}
    pendingValue={!selectedTerminalDraft && workspaceTerminalRole !== 'bot' ? pendingTerminalModel : undefined}
    busy={gatewayModels.applying === gatewayAgentId(workspaceTerminalAgent)}
    disabled={!activeProject}
    onChange={(route) => applyGatewayRoute(workspaceTerminalAgent, route, !selectedTerminalDraft && workspaceTerminalRole !== 'bot')}
  />
  const terminalBotModelPicker = <GatewayModelSelector
    kind="bot"
    agent={workspaceTerminalBot === 'none' ? undefined : workspaceTerminalBot}
    value={workspaceTerminalBot === 'none' ? undefined : configuredGatewayRoute(workspaceTerminalBot)}
    runningValue={workspaceTerminalBot !== 'none' && workspaceTerminalBot !== 'claude' && !selectedTerminalDraft
      ? activeTerminalGroup?.activeBotGatewayRoute : undefined}
    routes={availableGatewayRoutes(workspaceTerminalBot)}
    busy={workspaceTerminalBot !== 'none' && gatewayModels.applying === gatewayAgentId(workspaceTerminalBot)}
    disabled={!activeProject || workspaceTerminalBot === 'none'}
    onChange={(route) => applyGatewayRoute(workspaceTerminalBot === 'none' ? undefined : workspaceTerminalBot, route)}
  />
  const headlessModelPicker = (agent: HeadlessProvider | undefined, role: 'ordinary' | 'bot', disabled: boolean, route?: string, companion?: boolean) => <GatewayModelSelector
    kind={role === 'bot' ? 'bot' : 'agent'}
    agent={agent}
    value={configuredGatewayRoute(agent)}
    runningValue={agent === 'claude' && companion ? undefined : route}
    pendingValue={role === 'ordinary' && companion && agent === terminalAgent && workspaceTerminalRole !== 'bot' ? pendingTerminalModel : undefined}
    routes={availableGatewayRoutes(agent)}
    busy={gatewayModels.applying === gatewayAgentId(agent)}
    disabled={disabled}
    onChange={(nextRoute) => applyGatewayRoute(agent, nextRoute, role === 'ordinary' && Boolean(companion) && !selectedTerminalDraft)}
  />
  const terminalDock = (
    <Suspense fallback={terminalVisible ? <TerminalLoadingPanel /> : null}>
      {Object.entries(projectTerminals).map(([key, group]) => {
        const isCurrent = key === terminalProjectKey
        const visible = isCurrent && terminalVisible
        return <TerminalDrawer key={key} ref={isCurrent ? terminalDrawerRef : null} visible={visible} preserveInputFocus={dualWorkspaceEnabled} showPaneActions={!dualWorkspaceEnabled}
          initialLaunch={group.initialLaunch} workspaceGeneration={isCurrent ? workspace.workspaceGeneration : -1}
          sessionPath={isCurrent ? activeTerminalSessionPath : undefined}
          onRestoreSettled={terminalRestoreSettled}
          onNewTerminal={() => {
            if (!dualWorkspaceEnabled) return resolveTerminalLaunch(key)
            return isCurrent ? resolveTerminalLaunch(key, undefined, true) : Promise.resolve(undefined)
          }}
          launches={group.launches}
          onLaunchesConsumed={(ids) => setProjectTerminals((current) => {
            const terminalGroup = current[key]
            if (!terminalGroup) return current
            return { ...current, [key]: { ...terminalGroup, launches: terminalGroup.launches.filter((request) => !ids.includes(request.id)) } }
          })}
          onTabInteract={dualWorkspaceEnabled && visible ? (tabId) => {
            setSelectedTerminalTab({ projectKey: key, tabId })
            setTerminalSelectionDraft((current) => current?.projectKey === key ? undefined : current)
          } : undefined}
          onActiveAgentChange={(agent, role, isolated, tabId, gatewayRoute, companionAgent, companionGatewayRoute) => {
            if (!visible) return
            setProjectTerminals((current) => {
              const terminalGroup = current[key]
              const routeMatches = role === 'bot'
                ? terminalGroup?.activeBotGatewayRoute === gatewayRoute
                : terminalGroup?.activeAgentGatewayRoute === gatewayRoute
              if (!terminalGroup || (terminalGroup.activeAgent === agent && terminalGroup.activeRole === role
                && terminalGroup.activeIsolated === isolated && terminalGroup.activeTabId === tabId && routeMatches)) return current
              return { ...current, [key]: {
                ...terminalGroup,
                activeAgent: agent,
                activeRole: role,
                activeIsolated: isolated,
                activeTabId: tabId,
                activeCompanionAgent: role === 'bot' ? companionAgent : undefined,
                activeCompanionGatewayRoute: role === 'bot' ? companionGatewayRoute : undefined,
                ...(role === 'bot' ? { activeBotGatewayRoute: gatewayRoute } : { activeAgentGatewayRoute: gatewayRoute }),
              } }
            })
            if (dualWorkspaceEnabled && agent && role !== 'bot') {
              setTerminalChoice(agent)
            } else if (agent && agent !== 'pi' && role !== 'bot') setCodingChoice(agent)
          }}
          onBotChange={(agent) => {
            const pending = pendingProjectBotsRef.current.get(key)
            if (pending && agent !== pending) return
            if (pending === agent) pendingProjectBotsRef.current.delete(key)
            setProjectBots((current) => ({ ...current, [key]: agent ?? 'none' }))
          }}
          onBotTerminated={(agent) => {
            const pending = pendingProjectBotsRef.current.get(key)
            if (pending && pending !== agent) return
            if (pending === agent) pendingProjectBotsRef.current.delete(key)
            setProjectBots((current) => ({ ...current, [key]: 'none' }))
          }}
          height={layout.terminalHeight} minHeight={TERMINAL_MIN} maxHeight={layout.terminalMax}
          defaultHeight={compactTerminalWorkspace ? layout.terminalMax : TERMINAL_DEFAULT} onHeightChange={layout.setTerminalHeight}
          onHide={() => setHiddenTerminalProject(key)} onClose={() => closeProjectTerminals(key)} onError={reportError}
          onSelectionChange={(value) => setProjectTerminalSelection((current) => visible && value
            ? { key, value }
            : current?.key === key ? undefined : current)}
        />
      })}
    </Suspense>
  )
  const changesCard = (dualWorkspaceEnabled || !terminalOpen) && !activeLongRun && git.files.length > 0
    && settingsState.settings.showFileChangesPopup && !changesCardDismissed
    ? <ChangesCard git={git} onOpenChanges={openChanges} onClose={() => setChangesCardDismissed(true)} />
    : null
  const defaultWorkspaceCli = TERMINAL_AGENTS
    .find((id) => !registry || cliPlugins.some((plugin) => plugin.id === id && plugin.ready))
  const sendConversationPrompt: typeof sendPrompt = (prompt, images, intent) => {
    if (settingsState.settings.headlessWorkspaceCards) headlessTabsRef.current?.showConversation()
    return sendPrompt(prompt, images, intent)
  }
  const ordinaryConversation = (controls?: ReactNode) => (
    <main className={`conversation-pane ${!dualWorkspaceEnabled && terminalOpen && compactTerminalWorkspace ? 'conversation-pane--terminal-compact' : ''}`}>
      <CodingCliPanel skills={pluginSkills.skills} onEnableSkill={enableWorkspaceSkill} onPrepareTerminal={dualWorkspaceEnabled ? undefined : preloadTerminalDrawer} onRefreshCliPlugins={registry && !ompReady ? redetectCliPlugins : undefined} cliPlugins={registry ? cliPlugins : undefined} onManageCliPlugins={manageCliPlugins} enabled={codingSelectorAvailable} cwd={activeCwd} selected={codingChoice} onSelect={dualWorkspaceEnabled ? (agent) => headlessTabsRef.current?.openTab(agent) : setCodingChoice}
        botPicker={dualWorkspaceEnabled ? controls : terminalBotPicker}
        terminalTarget={!dualWorkspaceEnabled && botChoice !== 'none' ? BOT_AGENT_LABELS[botChoice] : undefined}
        onLaunch={dualWorkspaceEnabled ? undefined : (agent, fresh) => { void openTerminal(agent, fresh) }} onSendToTerminal={dualWorkspaceEnabled ? undefined : botChoice !== 'none' ? sendComposerToBot : terminalOpen && terminalAgent !== 'omp' && terminalAgent === codingChoice ? sendComposerToTerminal : undefined}
        onError={reportError} renderOmp={(runtimePicker, visible) => (
      <div className="omp-conversation-runtime" hidden={!visible}>
      <div className="conversation-body"><Suspense fallback={<LoadingPanel label="conversation" />}><Transcript key={workspace.activeSessionId ?? 'new-session'} messages={workspace.messages} git={git} harness={activeHarness} loading={workspace.loadingSession} active={busy || activeSession?.status === 'running'} showReasoning={settingsState.settings.showReasoningSummaries} showTools={settingsState.settings.showToolCalls} onOpenChanges={openChanges} onSuggestion={(prompt) => { void sendPrompt(prompt).catch(() => undefined) }} suggestionsDisabled={!activeProject || workspace.loadingSession || submitting} showPinnedChanges={false} showWelcome={!dualWorkspaceEnabled && !terminalOpen} onOpenSessionReference={(sessionId, harness) => { const session = sessions.find((candidate) => candidate.id === sessionId && candidate.harness === harness && !candidate.archived && candidate.depth === 0); if (session) void selectSession(session); else setToast(t('app.toast.referencedSessionUnavailable')) }} skills={pluginSkills.skills} /></Suspense></div>
      <div className="conversation-bottom-dock">
        {activeLongRun ? <LongRunSummary
          snapshot={activeLongRun}
          onOpenChanges={openChanges}
          onStop={stopLongRun}
          onDismiss={activeLongRun.stopReason ? () => { setLiveLongRun(null); setDismissedLongRunId(activeLongRun.runId) } : undefined}
          onContinue={activeLongRun.stopReason && activeLongRun.stopReason !== 'completed' ? () => continueLongRun(activeLongRun.runId) : undefined}
          onDiscard={activeLongRun.stopReason && activeLongRun.branch.startsWith('longrun/') ? () => discardLongRun(activeLongRun.runId, activeLongRun.worktreePath) : undefined}
          onOpenIteration={activeLongRun.currentSessionFile ? () => {
            const file = activeLongRun.currentSessionFile
            if (file) openLongRunIteration(file)
          } : undefined}
        /> : null}
        {dualWorkspaceEnabled ? null : changesCard}
        <Composer
          predictionSessionId={predictionSession(activeHarness, activeCwd, activeSession?.filePath ?? workspace.runtime?.sessionFile, workspace.runtime?.runtimeId)}
          predictionRuntimeId={workspace.runtime?.runtimeId}
          onEnableSkill={enableWorkspaceSkill} compactHeadless={dualWorkspaceEnabled} runtimePicker={dualWorkspaceEnabled ? controls : runtimePicker} botPicker={dualWorkspaceEnabled ? undefined : terminalBotPicker} terminalTarget={dualWorkspaceEnabled ? undefined : botChoice !== 'none' ? BOT_AGENT_LABELS[botChoice] : ompTerminalActive ? 'OMP' : undefined} key={workspace.activeSessionId ? `${activeProject?.id ?? 'no-project'}:${workspace.activeSessionId}` : `${activeProject?.id ?? 'no-project'}:new:${workspace.workspaceGeneration}`} busy={busy && (dualWorkspaceEnabled || (botChoice === 'none' && !ompTerminalActive))} submitting={submitting && (dualWorkspaceEnabled || (botChoice === 'none' && !ompTerminalActive))} loading={workspace.loadingSession && (dualWorkspaceEnabled || (botChoice === 'none' && !ompTerminalActive))} disabled={!activeProject} messageEnterAction={settingsState.settings.messageEnterAction} model={provider.model} effort={provider.effort} modelsByProvider={provider.modelsByProvider} providers={provider.catalog?.providers ?? EMPTY_PROVIDERS} reasoningLevels={provider.reasoningLevels} fast={provider.fast} fastSupported={provider.selectedModel?.fastModeSupported ?? false} fastAvailable={workspace.runtime?.fastModeAvailable !== false} worktrees={worktrees} activeWorktreePath={activeProject?.primaryFolder} checkoutLabel={git.branch ?? activeProject?.gitBranch ?? activeProject?.name} worktreesLoading={worktreesLoading} onOpenWorktree={bridge && activeProject && !activeProject.inferred && worktrees.length > 0 ? openWorktree : undefined} onCreateWorktree={bridge && activeProject && !activeProject.inferred && worktrees.length > 0 ? createWorktree : undefined} longRunActive={longRunActive} nightTasksAvailable={!dualWorkspaceEnabled && Boolean(bridge && activeProject && !activeProject.inferred && worktrees.length > 0)} onCreateNightTask={!dualWorkspaceEnabled && bridge ? createNightTask : undefined} agentName={HARNESS_AGENT_NAMES[activeHarness]} shortName={HARNESS_SHORT_NAMES[activeHarness]} imageInputSupported={provider.model === 'auto' || Boolean(provider.selectedModel?.input.includes('image'))} contextUsage={workspace.runtime?.contextUsage} skills={pluginSkills.skills} sessions={mentionableSessions} annotations={browserAnnotations.annotations} terminalSelection={dualWorkspaceEnabled ? undefined : terminalSelection} getTerminalContext={dualWorkspaceEnabled ? undefined : () => terminalDrawerRef.current?.readSelectionContext()} queuedMessages={queuedMessages} onDeleteQueuedMessage={(message) => workspace.removeQueuedPrompt(message.id)} onEditQueuedMessage={(message) => workspace.removeQueuedPrompt(message.id)} sendSignal={browserAnnotations.sendSignal} onModelChange={provider.changeModel} onEffortChange={provider.changeEffort} onFastChange={provider.changeFast} onSend={sendConversationPrompt} onSendToTerminal={dualWorkspaceEnabled ? undefined : botChoice !== 'none' ? sendComposerToBot : ompTerminalActive ? sendComposerToTerminal : undefined} onStop={stopRuntime} onRemoveAnnotation={browserAnnotations.remove} onClearAnnotations={browserAnnotations.clear} onClearTerminalSelection={dualWorkspaceEnabled ? undefined : () => { terminalDrawerRef.current?.clearSelection() }} />
      </div>
      </div>
      )} />
    </main>
  )
  const workbenchPage = <div className="workbench-page"><Suspense fallback={<LoadingPanel label={view} />}>{page}</Suspense></div>
  return <I18nProvider preference={settingsState.settings.locale}><div className="app-shell" style={{ '--project-tools-width': `${toolsDockWidth}px`, '--files-pane-user-width': `${filesPaneWidth}px`, '--files-pane-min-width': `${filesPaneMin}px` } as CSSProperties} data-platform={platform} data-native-titlebar={codingSelectorAvailable || undefined} data-terminal-visible={terminalVisible || undefined} data-ready={workspaceReady ? 'true' : 'false'}
    onPointerDownCapture={(event) => {
      terminalOwnsKeyboard.current = terminalVisible && event.target instanceof Element && Boolean(event.target.closest('.terminal-surface:not([hidden])'))
    }}
    onFocusCapture={(event) => {
      if (!terminalVisible || !(event.target instanceof Element)) return
      if (event.target.closest('.terminal-surface:not([hidden])')) {
        terminalOwnsKeyboard.current = true
      } else if (dualWorkspaceEnabled) {
        terminalOwnsKeyboard.current = false
      } else if (terminalOwnsKeyboard.current && event.target.matches('.coding-cli-composer textarea, .composer textarea') && !isOverlayOpen()) {
        terminalDrawerRef.current?.focus()
      }
    }}>
    <div className="sidebar-rail" inert={trashBusy || undefined} onClickCapture={(event) => {
      if (railPage && event.target instanceof Element && !event.target.closest('#workbench-subscriptions-button, #workbench-worktree-trash-button')) setRailPage(null)
    }} onPointerEnter={cancelSidebarHide} onPointerLeave={hideSidebarOnExit} onBlur={(event) => handlePanelBlur(event, 'sidebar')}>
      <IconButton data-testid="sidebar-hover-trigger" label={t(sidebarVisible ? 'layout.hideSidebar' : 'layout.showSidebar', { shortcut: shortcutLabel(platform, ['Primary', 'B']) })} aria-expanded={sidebarVisible} aria-controls="workbench-sidebar" disabled={sidebarLocked} onPointerEnter={railPage ? undefined : revealAutomaticSidebar} onFocus={railPage ? undefined : revealAutomaticSidebar} onClick={toggleSidebar}><PanelLeft size={17} /></IconButton>
      <IconButton id="workbench-files-button" label={t('inspector.tabs.files')} aria-expanded={filesOpen} aria-controls="inspector-panel-files" className={!railPage && filesOpen ? 'is-active' : ''} onClick={() => {
        if (!filesOpen) {
          setGitGraphOpen(false)
          setFilesPaneMounted(true)
        }
        setFilesOpen(!filesOpen)
      }}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          <g data-folder-level="1"><path d="M8.5 14H4a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 4 3.5h3l1.7 1.7H13a1.5 1.5 0 0 1 1.5 1.5v3.4" /></g>
          <g data-folder-level="2">
            <path d="M8.5 19.3v-9.1A1.5 1.5 0 0 1 10 8.7h3.1l1.7 1.7H20a1.5 1.5 0 0 1 1.5 1.5v7.4a1.5 1.5 0 0 1-1.5 1.5H10a1.5 1.5 0 0 1-1.5-1.5Z" />
          </g>
        </svg>
      </IconButton>
      <IconButton id="workbench-git-button" data-testid="workbench-git-button" label={t('gitWorkspace.toggle')} aria-expanded={gitGraphVisible} aria-controls="workbench-git-pane" className={!railPage && gitGraphVisible ? 'is-active' : ''} onClick={() => {
        if (gitGraphVisible) setGitGraphOpen(false)
        else openChanges()
      }}><GitBranch size={17} /></IconButton>
      <DesktopIdeMenu projectRoot={activeProject?.primaryFolder} />
      {dualWorkspaceEnabled ? <LongRunPanel
        placement="rail"
        prompt=""
        cwd={activeCwd}
        branch={git.branch ?? activeProject?.gitBranch}
        active={longRunActive}
        model={provider.model}
        modelsByProvider={provider.modelsByProvider}
        providers={provider.catalog?.providers ?? EMPTY_PROVIDERS}
      /> : null}
      {projectToolsAvailable ? <IconButton
        id="workbench-project-tools-button"
        label={t('projectTools.toggle')}
        disabled={switchingProject}
        aria-expanded={projectToolsOpen}
        aria-controls="workbench-project-tools"
        className={projectToolsOpen ? 'is-active' : ''}
        onClick={() => {
          setGitGraphOpen(false)
          setProjectToolsScope(projectToolsOpen ? undefined : workflowProjectKey)
        }}
      ><MonitorCloud size={17} /></IconButton> : null}
      <IconButton id="workbench-memory-button" label={t('nav.memory')} className={activeRailView === 'memory' ? 'is-active' : ''} aria-current={activeRailView === 'memory' ? 'page' : undefined}
        onPointerEnter={() => prewarmMemory(activeProjectId)} onFocus={() => prewarmMemory(activeProjectId)}
        onClick={() => setView('memory')}><BookOpen size={17} /></IconButton>
      <IconButton id="workbench-subscriptions-button" label={t('subscriptions.title')} aria-haspopup="dialog" aria-expanded={subscriptionsOpen} className={subscriptionsOpen ? 'is-active' : undefined} onClick={() => { cancelHistoryOpen(); setRailPage(subscriptionsOpen ? null : 'subscriptions') }}><Wallet size={17} /></IconButton>
      {dualWorkspaceEnabled && bridge?.projects.listTrashedAgentWorktrees ? <IconButton id="workbench-worktree-trash-button" label={t('worktreeTrash.title')} aria-haspopup="dialog" aria-expanded={worktreeTrashOpen} className={worktreeTrashOpen ? 'is-active' : undefined} onClick={() => { cancelHistoryOpen(); setRailPage(worktreeTrashOpen ? null : 'trash') }}><Trash2 size={17} /></IconButton> : null}
      <IconButton id="workbench-usage-button" label={t('usage.title')} className={[activeRailView === 'usage' ? 'is-active' : '', tokenConsuming ? 'is-consuming' : ''].filter(Boolean).join(' ')} data-token-active={tokenConsuming ? 'true' : undefined} aria-current={activeRailView === 'usage' ? 'page' : undefined} onClick={() => setView('usage')}><ChartColumn size={17} /></IconButton>
      <IconButton
        id="workbench-gateway-button"
        label={t(gatewayAlert ? 'gateway.navStopped' : 'gateway.title')}
        className={activeRailView === 'gateway' ? 'is-active' : ''}
        aria-current={activeRailView === 'gateway' ? 'page' : undefined}
        onClick={() => setView('gateway')}
      >
        <Network size={17} />
        {gatewayAlert && <span className="gateway-alert-dot" data-testid="gateway-alert-dot" aria-hidden="true" />}
      </IconButton>
      <IconButton id="workbench-settings-button" label={t('nav.settings')} title={`${t('nav.settings')} (${shortcutLabel(platform, ['Primary', ','])})`} className={activeRailView === 'settings' ? 'is-active' : ''} aria-current={activeRailView === 'settings' ? 'page' : undefined} onClick={() => setView('settings')}><Settings size={17} /></IconButton>
    </div>
    <div className="workbench-content" inert={railPage !== null || undefined}>
    {autoHidePanels || sidebarVisible ? <div className="auto-hide-panel auto-hide-panel--sidebar" data-collapsed={autoHidePanels && !sidebarVisible ? true : undefined} inert={autoHidePanels && !sidebarVisible ? true : undefined} onPointerEnter={cancelSidebarHide} onPointerLeave={hideSidebarOnExit} onBlur={(event) => handlePanelBlur(event, 'sidebar')}><Sidebar onOpenProjectFolder={codingSelectorAvailable && bridge?.projects.openFolder ? openSidebarProjectFolder : undefined} onWarmProjectHistory={warmProjectHistory} pendingHistoryProjects={pendingHistoryProjects} cliPlugins={registry ? cliPlugins : undefined} onManageCliPlugin={manageCliPlugins} projects={sidebarProjects} sessions={sidebarSessions} terminalSessions={codingSelectorAvailable ? terminalRestoreRows : undefined} pendingTerminalRestores={pendingTerminalRestores} onRestoreTerminal={restoreTerminal} headlessSessions={headlessHistory} trashedWorktrees={trashedWorktrees} runningHeadlessJobs={runningHeadlessJobs} busyHeadlessProjects={busyHeadlessProjects} pendingHeadlessSession={currentHistory?.summary} activeHeadlessSessionId={activeHeadlessHistoryId} onOpenHeadlessSession={openHeadlessHistory} activeProjectBotOwnerId={activeProjectBotOwnerId} onOpenProjectBot={dualWorkspaceEnabled ? openProjectBot : undefined} catalogLoading={!initialized} expandedHistoryProjects={bridge ? expandedHistoryProjects : undefined} onToggleSessionHistory={toggleSessionHistory} onCloseProjects={codingSelectorAvailable ? closeSidebarProjects : undefined} clearedAttention={clearedAttention} activeProjectId={activeProjectId} activeSessionId={workspace.activeSessionId} activeView={view} activeHarness={activeHarness} harnesses={meta?.harnesses ?? null} updateState={appUpdates.state} onUpdateAction={appUpdates.act} onSelectHarness={selectHarness} {...sidebarActions} onClose={sidebarPinned ? undefined : sidebarActions.onClose} overlay={!autoHidePanels && layout.compactLayout} platform={platform} /></div> : null}
    {!autoHidePanels && sidebarVisible ? <button type="button" className="panel-scrim panel-scrim--sidebar" aria-label={t('app.closeSidebarAria')} onClick={toggleSidebar} /> : null}
    {projectToolsOpen && activeProjectId && activeCwd ? (
      <section id="workbench-project-tools" key={workflowScope.key} className="project-tools-panel" aria-labelledby="workbench-project-tools-button">
        <header>
          <MonitorCloud size={16} />
          <strong>{t('projectTools.title')}</strong>
          <IconButton label={t('projectTools.close')} onClick={() => setProjectToolsScope(undefined)}><X size={16} /></IconButton>
        </header>
        <div className="project-tools-panel__scroll">
          {bridge?.projectTools ? <ProjectTools api={bridge.projectTools} scheduledTasks={bridge.scheduledTasks} projectId={activeProjectId} cwd={activeCwd} /> : null}
          {bridge?.workflows ? <ProjectWorkflows
            pendingStart={workflowScope.pendingStart}
            workflows={bridge.workflows}
            projectId={activeProjectId}
            cwd={activeCwd}
            reportError={reportError}
            onRevealWorkspace={revealInFileManager}
          /> : null}
        </div>
        <footer>{t('projectTools.resizeHint')}</footer>
        <ResizeHandle orientation="vertical" inverted label={t('projectTools.resize')} value={toolsWidth} min={260} max={toolsMax} defaultValue={320} containerSelector=".app-shell" cssVariable="--project-tools-width" testId="project-tools-resize" onChange={setProjectToolsWidth} />
      </section>
    ) : null}
    {filesPaneMounted ? <aside id="inspector-panel-files" className={filesOpen ? 'workbench-files-pane' : undefined} hidden={!filesOpen} aria-labelledby="workbench-files-button">
      <Suspense fallback={<LoadingPanel label="files" />}><FilesPanel project={activeProject} git={git} visible={filesOpen} treeWidth={boundedFilesTreeWidth} treeWidthMax={filesTreeMax} onTreeWidthChange={resizeFilesTree} onPreviewVisibilityChange={setFilePreviewOpen} onReveal={revealInFileManager} previewRequest={filePreviewRequest} /></Suspense>
    </aside> : null}
    {filesOpen ? <ResizeHandle orientation="vertical" inverted label={t(filePreviewOpen ? 'inspector.files.resizeDock' : 'inspector.files.resizeTree')} value={filesPaneWidth} min={filesPaneMin} max={filePreviewOpen ? filesDockMax : filesTreeMax} defaultValue={filePreviewOpen ? FILES_DOCK_DEFAULT : FILES_TREE_DEFAULT} containerSelector=".app-shell" cssVariable="--files-pane-user-width" testId="files-dock-resize" onChange={filePreviewOpen ? resizeFilesDock : resizeFilesTree} /> : null}
    <div className="workbench" aria-busy={!workspaceReady} inert={!autoHidePanels && layout.compactLayout && sidebarVisible ? true : undefined}>
      <TitleToolbar notice={view === 'session' && dualWorkspaceEnabled ? changesCard : undefined} project={view === 'session' ? activeProject : undefined} view={view} productName={registry ? 'AIO' : HARNESS_PRODUCT_NAMES[activeHarness]} sidebarOpen={sidebarVisible} inspectorOpen={inspectorVisible} showInspector={!gitGraphVisible} onToggleInspector={toggleInspector} onRevealInspector={revealInspectorOnHover} onLeaveInspector={hideInspectorOnExit} terminalOpen={terminalVisible} onToggleTerminal={toggleTerminal} onCreateTerminal={codingSelectorAvailable ? createTerminal : undefined} onClosePage={closePage} platform={platform} />
      <div className="night-task-global-entry">
        <NightTaskList
          tasks={nightTasks}
          onPause={pauseNightTask}
          onResume={resumeNightTask}
          onCancel={cancelNightTask}
          onRecheckQuota={recheckNightTaskQuota}
          onDelete={deleteNightTask}
          onRevealWorktree={bridge ? revealInFileManager : undefined}
          onRevealLog={bridge ? revealInFileManager : undefined}
        />
      </div>
      {gitGraphMounted ? <section id="workbench-git-pane" className="workbench__content" aria-labelledby="workbench-git-button" hidden={!gitGraphVisible}>
        <Suspense fallback={<LoadingPanel label="git-graph" />}>
          <GitWorkspace key={activeCwd} active={gitGraphVisible} projectRoot={activeCwd} projectName={activeProject?.name} status={git} statusPending={Boolean(bridge && activeCwd && !activeProject?.inferred && gitSnapshot.cwd !== activeCwd)} onRefreshStatus={refreshGit} />
        </Suspense>
      </section> : null}
      <div className="workbench__content" hidden={gitGraphVisible}><div ref={layout.workspaceRowRef} className="session-workspace" style={{ '--inspector-width': `${layout.inspectorWidth}px`, '--terminal-height': `${layout.terminalHeight}px` } as CSSProperties}>
        <div ref={layout.sessionWorkspaceRef} className="conversation-column">
          {dualWorkspaceEnabled ? <>
            <div className="dual-workspace-viewport" hidden={view !== 'session'}>
              <DualWorkspace
                terminal={<>{terminalDock}<TerminalWorkspaceInput
                  skills={pluginSkills.skills} onEnableSkill={enableWorkspaceSkill}
                  key={`${terminalProjectKey ?? ''}\0${activeCwd ?? ''}`}
                  cwd={activeCwd}
                  agent={workspaceTerminalAgent}
                  worktreeAvailable={!sessionWorktreeUnavailable}
                  useWorktree={terminalUseWorktree}
                  onUseWorktreeChange={(enabled) => {
                    setSelectedTerminalTab(undefined)
                    setTerminalWorktreeGeneration(enabled ? workspace.workspaceGeneration : undefined)
                  }}
                  cliPlugins={registry ? cliPlugins : undefined}
                  onSelect={selectTerminalChoice}
                  agentModelPicker={terminalAgentModelPicker}
                  botPicker={terminalBotPicker}
                  botModelPicker={terminalBotModelPicker}
                  targetLabel={workspaceTerminalBot !== 'none' ? BOT_AGENT_LABELS[workspaceTerminalBot] : undefined}
                  submissionTarget={terminalSubmissionTarget}
                  canCancelSubmission={Boolean(bridge?.terminal.cancelTaskSubmission)}
                  onSend={submitTerminalWorkspaceInput}
                /></>}
                headless={<>
                  {currentHistory && (currentHistory.transcript || currentHistory.timedOut) ? <section className="headless-history-preview">
                    <header>
                      <strong>{currentHistory.summary.title}</strong>
                      <span role="status">{currentHistory.timedOut
                        ? (locale === 'zh-CN' ? '加载超时，请重试' : 'Loading timed out. Try again.')
                        : (locale === 'zh-CN' ? '正在核验工作树，暂时只读' : 'Checking worktree. Read-only for now.')}</span>
                      {currentHistory.timedOut && <button type="button" onClick={() => void openHeadlessHistory(currentHistory.summary)}>
                        {locale === 'zh-CN' ? '重试' : 'Retry'}
                      </button>}
                      <button type="button" onClick={() => cancelHistoryOpen()}>{t('common.cancel')}</button>
                    </header>
                    <div className="scroll-area" ref={node => { if (node) node.scrollTop = node.scrollHeight }}>
                      {currentHistory.transcript?.messages.slice(-24).map((message, index) => {
                        if (message.role === 'assistant' && isWorktreeControl(message.text)) return null
                        const text = message.role === 'user' ? visibleHeadlessPrompt(message.text) : message.text
                        return text && <p key={index}>{text.slice(-4096)}</p>
                      })}
                    </div>
                  </section> : loadingHistory && <div className="headless-history-loading" role="status">
                    <strong>{loadingHistory.title}</strong>
                    <span>{t('common.loading')}</span>
                    <button type="button" onClick={() => cancelHistoryOpen()}>{t('common.cancel')}</button>
                  </div>}
                  <div className="headless-history-content" hidden={!!loadingHistory} inert={!!loadingHistory}>
                  <HeadlessWorkspaceTabs skills={pluginSkills.skills} onEnableSkill={enableWorkspaceSkill}
                  ref={headlessTabsRef}
                  previewSession={currentHistory?.preview}
                  projects={projects}
                  cardsLayout={settingsState.settings.headlessWorkspaceCards}
                  onCardsLayoutChange={(headlessWorkspaceCards) => { void settingsState.updateSettings({ headlessWorkspaceCards }) }}
                  onError={reportError}
                  onOpenFileLink={bridge ? openTranscriptFile : undefined}
                  sessionWorktreeUnavailable={sessionWorktreeUnavailable}
                  projectId={activeProject?.id}
                  cwd={activeCwd}
                  branch={git.branch ?? activeProject?.gitBranch}
                  cliPlugins={registry ? cliPlugins : undefined}
                  defaultProvider={defaultWorkspaceCli}
                  getModelRoute={configuredGatewayRoute}
                  resolveModelRoute={resolveGatewayRoute}
                  renderModelPicker={headlessModelPicker}
                  onBusyProjectsChange={updateBusyProjects}
                  onActiveHistoryChange={setActiveHeadlessHistoryId}
                  onActiveProjectBotChange={setActiveProjectBotOwnerId}
                  onTrashChange={refreshTrashedWorktrees}
                  onNavigate={cancelHistoryOpen}
                  legacyTitle={activeSession ? HARNESS_SHORT_NAMES[activeSession.harness] : undefined}
                  legacyUpdatedAt={activeSession?.updatedAt}
                  legacyMessages={workspace.messages}
                  legacyAgent={!workspace.activeSessionId}
                  legacy={(visible, controls, codexModel, codexReasoningEffort, agent) => <>
                    {workspace.activeSessionId ? ordinaryConversation(controls) : null}
                    <HeadlessBotWorkspace
                      skills={pluginSkills.skills} onEnableSkill={enableWorkspaceSkill}
                      projectId={activeProject?.id}
                      cwd={activeCwd}
                      {...agent}
                      model={agent.choice === 'codex' ? codexModel : configuredGatewayRoute(agent.choice)}
                      codexReasoningEffort={codexReasoningEffort}
                      resolveModelRoute={resolveGatewayRoute}
                      showEmpty={false}
                      onMessageAccepted={settingsState.settings.headlessWorkspaceCards ? () => headlessTabsRef.current?.showConversation() : undefined}
                      botPicker={controls}
                      visible={visible && !workspace.activeSessionId}
                      messageEnterAction={settingsState.settings.messageEnterAction}
                      onOpenFileLink={bridge ? openTranscriptFile : undefined}
                    />
                  </>}
                  messageEnterAction={settingsState.settings.messageEnterAction}
                  />
                  </div>
                </>}
                terminalCollapsed={terminalPaneCollapsed}
                headlessCollapsed={headlessPaneCollapsed}
                onToggleTerminal={() => setDualWorkspaceLayout((layout) => layout === 'terminal-collapsed' ? 'split' : 'terminal-collapsed')}
                onToggleHeadless={() => {
                  if (!headlessPaneCollapsed) cancelHistoryOpen()
                  setDualWorkspaceLayout(headlessPaneCollapsed ? 'split' : 'bot-collapsed')
                }}
              />
            </div>
            {view !== 'session' ? workbenchPage : null}
          </> : <>{terminalDock}{view === 'session' ? ordinaryConversation() : workbenchPage}</>}

        </div>
          {inspectorVisible && !layout.compactLayout ? <div className="floating-inspector-resize" onPointerEnter={cancelInspectorHide} onPointerLeave={hideInspectorOnExit}><ResizeHandle orientation="vertical" label={t('app.resizeInspectorAria')} value={layout.inspectorWidth} min={INSPECTOR_MIN} max={layout.inspectorMax} defaultValue={INSPECTOR_DEFAULT} onChange={layout.setInspectorWidth} /></div> : null}
          {inspectorVisible ? <div className="auto-hide-panel auto-hide-panel--inspector" onPointerEnter={cancelInspectorHide} onPointerLeave={hideInspectorOnExit} onBlur={(event) => handlePanelBlur(event, 'inspector')}><Suspense fallback={<LoadingPanel label="inspector" />}><Inspector key={`inspector-${browserGeneration}`} onClose={closeInspector} browserHome={settingsState.settings.browserHome} browserAnnotations={browserAnnotations} agentBrowserTabs={activeAgentTabs} activeAgentTabId={activeAgentTabId} agentPreviewSelected={agentPreviewSelected} onSelectAgentTab={(tabId) => { setAgentPreviewSelected(false); agentBrowser.select(tabId) }} onCloseAgentTab={agentBrowser.close} onShowBrowserPreview={() => setAgentPreviewSelected(true)} onAgentSlotRect={setAgentSlotRect} agentSessionKey={activeRuntimeSessionFile ?? activeSessionFilePath} onPreviewContext={(webContentsId, sessionFile) => { if (bridge) void bridge.browser.setPreviewContext(webContentsId, sessionFile).catch(() => undefined) }} previewPointerEvent={agentBrowser.pointerEvent?.tabId === 'preview' ? agentBrowser.pointerEvent : null} onNavigateAgentTab={(tabId, action) => { if (bridge) void bridge.browser.navigateTab(tabId, action).catch(reportError) }} onOpenExternal={openExternal} overlay={!autoHidePanels && layout.compactLayout} platform={platform} /></Suspense></div> : null}
          {!autoHidePanels && inspectorVisible ? <button type="button" className="panel-scrim panel-scrim--inspector" aria-label={t('app.closeInspectorAria')} onClick={closeInspector} /> : null}
      </div></div>
    </div>
    </div>
    {worktreeTrashOpen ? <WorktreeTrash onBusyChange={setTrashBusy} onTrashChange={refreshTrashedWorktrees} projectNames={worktreeProjectNames} onClose={() => setRailPage(null)} onRestore={restoreWorktreeTab} /> : null}
    {preview}
    {subscriptionsOpen ? <Modal fullPage title={t('subscriptions.title')} onClose={() => setRailPage(null)}><SubscriptionPanel /></Modal> : null}
    {paletteOpen ? <Suspense fallback={null}><CommandPalette open onClose={() => setPaletteOpen(false)} onNavigate={navigate} onNewSession={startNewSession} onToggleSidebar={toggleSidebar} onToggleTerminal={toggleTerminal} onOpenBrowser={openBrowser} onVaultDemo={() => { void sendPrompt(ANCODER_VAULT_DEMO_PROMPT).catch(() => undefined) }} platform={platform} /></Suspense> : null}
    {extension.extensionUi ? <Suspense fallback={<LoadingPanel label="request" />}><ExtensionUiModal request={extension.extensionUi.request} onRespond={(response) => void extension.respondToExtensionUi(response)} platform={platform} /></Suspense> : null}
    {!registry && meta && workspaceReady && !settingsState.settings.onboardingCompleted ? (
      <Suspense fallback={null}>
        <OnboardingWizard
          meta={meta}
          settings={settingsState.settings}
          hasProject={projects.length > 0}
          onUpdateSettings={settingsState.updateSettings}
          onRefreshHarnesses={refreshDetectedHarnesses}
          onInstallOmp={() => { if (!bridge) throw new Error(t('app.error.ompDesktopOnly')); return bridge.app.installOmp() }}
          onSubscribeInstallProgress={(callback) => bridge?.app.onInstallOmpProgress(callback) ?? (() => undefined)}
          onAddProject={addProject}
          onOpenTerminal={() => { void toggleTerminal() }}
          onOpenHarnessSettings={() => { setSettingsSectionRequest((current) => ({ section: 'agent', id: current.id + 1 })); setView('settings') }}
          onFinish={() => { void settingsState.updateSettings({ onboardingCompleted: true }) }}
        />
      </Suspense>
    ) : !registry && meta && !detectedHarnesses.length && !noHarnessPromptDismissed ? (
      <NoHarnessPrompt
        onClose={() => setNoHarnessPromptDismissed(true)}
        onOpenHarnessSettings={() => {
          setNoHarnessPromptDismissed(true)
          setSettingsSectionRequest((current) => ({ section: 'agent', id: current.id + 1 }))
          setView('settings')
        }}
      />
    ) : null}
    {toast ? <div className="toast" role="status">{toast}<button type="button" aria-label={t('common.dismiss')} onClick={() => setToast(null)}>×</button></div> : null}
    {bridge ? <AgentBrowserLayer tabs={agentBrowser.tabs} visibleTabId={agentTabVisible ? activeAgentTabId : null} rect={agentTabVisible ? agentSlotRect : null} pointerEvent={agentBrowser.pointerEvent} onAttach={agentBrowser.attach} onPointerEnter={() => setInspectorRevealed(true)} onPointerLeave={() => hideInspectorOnExit()} /> : null}
  </div></I18nProvider>
}

function ProjectWorkflows({ workflows, projectId, cwd, pendingStart, reportError, onRevealWorkspace }: {
  workflows: WorkflowsApi
  pendingStart: { current: Promise<WorkflowRun> | null }
  projectId: string
  cwd: string
  reportError(error: unknown): void
  onRevealWorkspace(path: string): void
}) {
  const [page, setPage] = useState<WorkflowPage>({ runs: [], revision: '', issues: [] })
  const [initialQuery, setInitialQuery] = useState<'loading' | 'failed' | 'ready'>('loading')
  const [starting, setStarting] = useState(false)
  const revision = useRef<string | undefined>(undefined)
  const sequence = useRef(0)
  const active = useRef(false)
  const loadingHistory = useRef(false)

  const applyRun = useCallback((run: WorkflowRun) => {
    sequence.current += 1
    setPage((previous) => ({ ...previous, runs: [run, ...previous.runs.filter((item) => item.id !== run.id)] }))
  }, [])

  // Keep the promise until a mounted panel in this workspace receives its result.
  const observeStart = useCallback(async (request: Promise<WorkflowRun>) => {
    setStarting(true)
    const current = () => active.current && pendingStart.current === request
    try {
      const run = await request
      if (current()) applyRun(run)
    } catch (error) {
      if (current()) reportError(error)
    } finally {
      if (current()) {
        pendingStart.current = null
        setStarting(false)
      }
    }
  }, [applyRun, pendingStart, reportError])

  useLayoutEffect(() => {
    active.current = true
    if (pendingStart.current) void observeStart(pendingStart.current)
    return () => {
      active.current = false
      sequence.current += 1
    }
  }, [observeStart, pendingStart])

  const refreshPage = useCallback(async (cursor?: string) => {
    const request = ++sequence.current
    const current = () => active.current && request === sequence.current
    try {
      if (!workflows.page) {
        const runs = await workflows.list(projectId, cwd)
        if (current()) {
          setPage({ runs, revision: '', issues: [] })
          setInitialQuery('ready')
        }
        return
      }
      const query = cursor ? { cursor } : revision.current === undefined ? {} : { revision: revision.current }
      let result = await workflows.page(projectId, cwd, query)
      if (!current() || result.unchanged) return
      if (cursor && result.revision === revision.current) {
        const { runs, nextCursor } = result
        setPage((previous) => {
          const seen = new Set(previous.runs.map((run) => run.id))
          return { ...previous, nextCursor, runs: [...previous.runs, ...runs.filter((run) => !seen.has(run.id))] }
        })
        return
      }
      if (cursor) {
        // A cursor from another revision cannot safely be appended.
        result = await workflows.page(projectId, cwd, {})
        if (!current() || result.unchanged) return
      }
      revision.current = result.revision
      setPage(result)
      setInitialQuery('ready')
    } catch (error) {
      if (current()) {
        setInitialQuery((state) => state === 'ready' ? state : 'failed')
        throw error
      }
    }
  }, [cwd, projectId, workflows])

  useEffect(() => {
    let cancelled = false
    let errorReported = false
    let timer: number | undefined
    const scheduleRefresh = () => {
      if (!cancelled) timer = window.setTimeout(refresh, 2_000)
    }
    const refresh = () => {
      if (loadingHistory.current) return scheduleRefresh()
      void refreshPage()
        .then(() => { errorReported = false })
        .catch((error) => {
          if (cancelled || errorReported) return
          errorReported = true
          reportError(error)
        })
        .finally(scheduleRefresh)
    }
    refresh()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [refreshPage, reportError])

  async function perform<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action()
    } catch (error) {
      if (active.current) reportError(error)
      throw error
    }
  }

  return (
    <WorkflowPanel
      initialQuery={initialQuery}
      starting={starting}
      runs={page.runs}
      issues={page.issues}
      onStart={async (input) => {
        if (pendingStart.current) return
        const request = Promise.resolve().then(() => workflows.start(projectId, cwd, input))
        pendingStart.current = request
        void observeStart(request)
        await request
      }}
      onResume={async (id, input) => {
        const run = await perform(() => workflows.resume(projectId, cwd, id, input))
        if (active.current) applyRun(run)
      }}
      onRevealWorkspace={onRevealWorkspace}
      onLoadMore={page.nextCursor ? async () => {
        loadingHistory.current = true
        try {
          await perform(() => refreshPage(page.nextCursor))
        } finally {
          loadingHistory.current = false
        }
      } : undefined}
      onResolveIssue={workflows.resolveIssue ? (id, action) => perform(async () => {
        await workflows.resolveIssue?.(projectId, cwd, id, action)
        if (active.current) await refreshPage()
      }) : undefined}
      onReport={workflows.report ? (attemptId) => perform(() => workflows.report!(projectId, cwd, attemptId)) : undefined}
    />
  )
}
