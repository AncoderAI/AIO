import { ArrowLeft, ArrowRightLeft, Bot, BrainCircuit, Grid2X2, PanelBottom, SlidersHorizontal, SquareTerminal, X } from 'lucide-react'
import { officialProviders, parseWorktreeName } from '../../research/tauri-spike/contracts/plugins/providers'
import { PROVIDER_NAMES } from '@/lib/headless-provider-names'
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { HeadlessBotWorkspace, type HeadlessBotWorkspaceHandle } from './HeadlessBotWorkspace'
import { HeadlessWorkspaceOverview, type HeadlessWorkspaceOverviewEntry } from './HeadlessWorkspaceOverview'
import type { FilePreviewLink } from '@/lib/file-preview-link'
import { errorMessage, isWorktreeBaseUnavailable } from '@/lib/errors'
import { agentHandoffRequest, botHandoffRequest } from '@/lib/bot-handoff'
import { useI18n } from '@/lib/i18n'
import { isProjectBot, projectBotConversationId } from '@/lib/project-bot'
import { MenuSelect } from './ui'
import { useChoiceFrequency } from '@/hooks/useChoiceFrequency'
import { useGrokBuildStatus } from '@/hooks/useGrokBuildStatus'
import { useModelCatalog } from '@/hooks/useModelCatalog'
import { isHeadlessProvider } from '@/types/api'
import type { AgentWorktreeRecord, AgentWorktreeTrashTab, CodingCliPluginStatus, HeadlessProvider, HeadlessSession, HeadlessSessionSummary, MessageEnterAction, SkillRecord, TerminalAgent, TranscriptMessage } from '@/types/api'
import './HeadlessWorkspaceTabs.css'

function latestExchange(messages?: readonly ({ role: string; text: string } | TranscriptMessage)[]) {
  if (!messages?.length) return
  let start = messages.length - 1
  while (start >= 0 && messages[start].role !== 'user') start--
  if (start < 0) return
  const texts = messages.slice(start)
    .filter((message) => ['user', 'assistant', 'agent'].includes(message.role))
    .map((message) => ('text' in message ? message.text : message.parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n')).trim())
  texts[0] = agentHandoffRequest(texts[0]) ?? botHandoffRequest(texts[0]) ?? texts[0]
  return { input: texts[0], preview: texts.filter(Boolean).join('\n\n') }
}

interface HeadlessWorkspaceTab {
  id: string
  projectId: string
  cwd: string
  ownerProjectId: string
  sourceCwd: string
  sourceBranch?: string
  createdFrom?: string
  provider: HeadlessProvider
  companionProvider?: HeadlessProvider
  role?: 'bot'
  botConversationId?: string
  ordinal: number
  running: boolean
  pendingStart?: 'starting' | 'queued'
  runningModelRoute?: string
  codexModel?: string
  codexReasoningEffort?: string
  grokBuildModel?: string
  initialSession?: HeadlessSession
  readOnly?: boolean
  archiveOnly?: boolean
  needsValidation?: boolean
  // Keep the same workspace mounted across recovery so its draft and paged history survive.
  recoverySessionId?: string
  lastUserInput?: string
  resume?: string
  detachedHistory?: boolean
  handoffPendingResume?: boolean
  branch?: string
  preparing?: boolean
  // Keep the ability to request isolation across restarts until the tab has a grant.
  lazyWorktree?: boolean
  preparationError?: string
  worktreeId?: string
  hydrationError?: string
  historyChecked?: boolean
  closed?: boolean
  submitted?: boolean
  lastActivityAt?: number
}

interface TabScope {
  tabs: HeadlessWorkspaceTab[]
  activeId: string
  detailActive?: boolean
  ordinaryProvider?: HeadlessProvider
  ordinaryResume?: string
  codexModel?: string
  codexReasoningEffort?: string
}

const TABS_STORAGE_KEY = 'aio.headless-workspace-tabs.v1'

function storedText(value: unknown, max = 4096): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined
}

function parseStoredTab(value: unknown, ordinal: number): HeadlessWorkspaceTab | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const tab = value as Record<string, unknown>
  const id = storedText(tab.id, 256)
  const projectId = storedText(tab.projectId, 256)
  const cwd = storedText(tab.cwd)
  const ownerProjectId = storedText(tab.ownerProjectId, 256)
  const sourceCwd = storedText(tab.sourceCwd)
  const provider = isHeadlessProvider(tab.provider) ? tab.provider : undefined
  const role = tab.role === 'bot' ? 'bot' : undefined
  const botConversationId = storedText(tab.botConversationId, 256)
  if (!id || !projectId || !cwd || !ownerProjectId || !sourceCwd || !provider) return undefined
  const projectBot = isProjectBot({ role, botConversationId }, ownerProjectId)
  // History tabs persist ordinal 0 and must stay unnumbered after a restart;
  // fall back to the stored position only when the field is missing.
  const storedOrdinal = typeof tab.ordinal === 'number' && Number.isSafeInteger(tab.ordinal) && tab.ordinal >= 0 ? tab.ordinal : ordinal
  return {
    id, projectId: projectBot ? ownerProjectId : projectId, cwd: projectBot ? sourceCwd : cwd,
    ownerProjectId, sourceCwd, provider, ordinal: storedOrdinal, running: false,
    role, botConversationId,
    ...(isHeadlessProvider(tab.companionProvider) ? { companionProvider: tab.companionProvider } : {}),
    ...(!projectBot && storedText(tab.sourceBranch, 255) ? { sourceBranch: storedText(tab.sourceBranch, 255) } : {}),
    ...(storedText(tab.codexModel, 256) ? { codexModel: storedText(tab.codexModel, 256) } : {}),
    ...(storedText(tab.codexReasoningEffort, 64) ? { codexReasoningEffort: storedText(tab.codexReasoningEffort, 64) } : {}),
    ...(storedText(tab.grokBuildModel, 256) ? { grokBuildModel: storedText(tab.grokBuildModel, 256) } : {}),
    ...(tab.handoffPendingResume !== true && (!projectBot || tab.submitted === true) && storedText(tab.resume) ? { resume: storedText(tab.resume) } : {}),
    ...(tab.detachedHistory === true ? { detachedHistory: true } : {}),
    ...(role === 'bot' && tab.handoffPendingResume === true ? { handoffPendingResume: true } : {}),
    ...(!projectBot && storedText(tab.branch, 255) ? { branch: storedText(tab.branch, 255) } : {}),
    ...(!projectBot && storedText(tab.worktreeId, 256) ? { worktreeId: storedText(tab.worktreeId, 256) } : {}),
    ...(!projectBot && role === 'bot' && tab.lazyWorktree === true && !tab.worktreeId ? { lazyWorktree: true } : {}),
    ...(!projectBot && tab.needsValidation === true ? { needsValidation: true } : {}),
    ...(typeof tab.submitted === 'boolean' ? { submitted: tab.submitted } : {}),
    ...(tab.closed === true && projectBot ? { closed: true } : {}),
    ...(typeof tab.lastActivityAt === 'number' && Number.isFinite(tab.lastActivityAt)
      && tab.lastActivityAt > 0 && tab.lastActivityAt <= 8.64e15 ? { lastActivityAt: tab.lastActivityAt } : {}),
  }
}

function activityTimestamp(value?: string): number | undefined {
  const timestamp = Date.parse(value ?? '')
  return timestamp > 0 ? timestamp : undefined
}

function tabActivityTime(tab: HeadlessWorkspaceTab): number | undefined {
  return Math.max(tab.lastActivityAt ?? 0, activityTimestamp(tab.initialSession?.updatedAt) ?? 0) || undefined
}

function matchesWorktree(tab: HeadlessWorkspaceTab, target: { projectId: string; cwd: string }, id?: string) {
  return Boolean(id && tab.worktreeId === id && tab.projectId === target.projectId && tab.cwd === target.cwd)
}

function managedWorktreeDescriptor(tab: Pick<HeadlessWorkspaceTab, 'cwd' | 'branch'>) {
  const folder = tab.cwd.replaceAll('\\', '/').split('/').filter(Boolean).at(-1)
  const fromCwd = folder ? parseWorktreeName(folder) : undefined
  if (fromCwd) return fromCwd
  const branch = tab.branch?.startsWith('aio/session/') ? tab.branch.slice('aio/session/'.length) : undefined
  return branch ? parseWorktreeName(branch) : undefined
}

function tabOwnsWorktree(tab: HeadlessWorkspaceTab, record?: Pick<AgentWorktreeRecord, 'agent' | 'role'> | null) {
  if (record) return record.agent === tab.provider && record.role === tab.role
  const descriptor = managedWorktreeDescriptor(tab)
  // Unnamed checkouts keep the previous last-tab recycle rule.
  if (!descriptor) return true
  return descriptor.agent === tab.provider && descriptor.bot === (tab.role === 'bot')
}

function historyId(tab: HeadlessWorkspaceTab): string | undefined {
  return tab.initialSession?.id ?? (!tab.detachedHistory && tab.id.startsWith('history-') ? tab.id.slice('history-'.length) : undefined)
}

function matchesHistoryScope(item: HeadlessSessionSummary, tab: HeadlessWorkspaceTab) {
  return item.projectId === tab.ownerProjectId && item.cwd === tab.cwd && item.role === tab.role
    && (!tab.botConversationId || !item.botConversationId || item.botConversationId === tab.botConversationId)
}

function findHistorySession(summaries: HeadlessSessionSummary[], tab: HeadlessWorkspaceTab): HeadlessSessionSummary | undefined {
  if (isProjectBot(tab, tab.ownerProjectId)) {
    return summaries.reduce<HeadlessSessionSummary | undefined>((latest, item) =>
      item.projectId === tab.ownerProjectId && isProjectBot(item, tab.ownerProjectId)
        && (!tab.submitted || tab.handoffPendingResume || item.pluginId === tab.provider)
        && (!latest || item.updatedAt > latest.updatedAt) ? item : latest, undefined)
  }
  if (tab.role === 'bot' && tab.handoffPendingResume) {
    return summaries.find((item) => matchesHistoryScope(item, tab)
      && tab.botConversationId && item.botConversationId === tab.botConversationId)
  }
  // Interrupted first turns may have persisted output before the provider assigned a resume token.
  const id = historyId(tab)
  const matchingSession = summaries.find((item) => item.pluginId === tab.provider && matchesHistoryScope(item, tab)
    && (id ? item.id === id : Boolean(tab.resume) && item.resume === tab.resume))
  if (matchingSession || tab.role !== 'bot' || tab.resume || !tab.botConversationId) return matchingSession
  const conversation = summaries.filter((item) => matchesHistoryScope(item, tab) && item.botConversationId === tab.botConversationId)
  return conversation.find((item) => item.pluginId === tab.provider) ?? conversation[0]
}

function snapshotTab(tab: HeadlessWorkspaceTab) {
  return {
    id: tab.id, projectId: tab.projectId, cwd: tab.cwd, ownerProjectId: tab.ownerProjectId,
    sourceCwd: tab.sourceCwd, sourceBranch: tab.sourceBranch, provider: tab.provider,
    companionProvider: tab.companionProvider, role: tab.role, botConversationId: tab.botConversationId,
    ordinal: tab.ordinal, codexModel: tab.codexModel, codexReasoningEffort: tab.codexReasoningEffort,
    grokBuildModel: tab.grokBuildModel, resume: tab.resume, branch: tab.branch,
    detachedHistory: tab.detachedHistory, handoffPendingResume: tab.handoffPendingResume,
    lazyWorktree: tab.lazyWorktree,
    needsValidation: tab.needsValidation, worktreeId: tab.worktreeId, submitted: tab.submitted, lastActivityAt: tabActivityTime(tab),
  }
}

function loadScopes(): Record<string, TabScope> {
  try {
    const raw = window.localStorage.getItem(TABS_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const stored = parsed as Record<string, unknown>
    if (stored.version !== 1 || !stored.scopes || typeof stored.scopes !== 'object' || Array.isArray(stored.scopes)) return {}
    const scopes: Record<string, TabScope> = {}
    for (const [key, value] of Object.entries(stored.scopes as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const entry = value as Record<string, unknown>
      if (!Array.isArray(entry.tabs)) continue
      // Ordinary scopes include a NUL separator between the project and folder.
      const botScope = !key.includes('\0') && key.startsWith('project-bot-')
      const seen = new Set<string>()
      const tabs = entry.tabs.map((tab, index) => parseStoredTab(tab, index + 1))
        .filter((tab): tab is HeadlessWorkspaceTab => {
          if (!tab || seen.has(tab.id)) return false
          const botId = projectBotConversationId(tab.ownerProjectId)
          if (isProjectBot(tab, tab.ownerProjectId)) {
            if (key !== botId || tab.id !== botId) return false
          } else if (botScope || tab.id === botId) return false
          seen.add(tab.id)
          return true
        })
      const ordinaryProvider = !botScope && isHeadlessProvider(entry.ordinaryProvider) ? entry.ordinaryProvider : undefined
      if (!tabs.length && !ordinaryProvider) continue
      const activeId = storedText(entry.activeId, 256)
      const codexModel = storedText(entry.codexModel, 256)
      const codexReasoningEffort = storedText(entry.codexReasoningEffort, 64)
      scopes[key] = {
        tabs,
        activeId: activeId && (activeId === LEGACY_ID || tabs.some((tab) => tab.id === activeId)) ? activeId : tabs[0]?.id ?? LEGACY_ID,
        ordinaryProvider,
        ordinaryResume: ordinaryProvider ? storedText(entry.ordinaryResume) : undefined,
        ...(entry.detailActive === true ? { detailActive: true } : {}),
        ...(codexModel ? { codexModel } : {}),
        ...(codexReasoningEffort ? { codexReasoningEffort } : {}),
      }
    }
    return scopes
  } catch {
    return {}
  }
}

function persistScopes(scopes: Record<string, TabScope>): void {
  try {
    const stored = Object.fromEntries(Object.entries(scopes).flatMap(([key, scope]) => {
      // A tab that is still creating its worktree cannot be restored safely:
      // reopening it would create a second worktree.
      const tabs = scope.tabs.filter((tab) => !tab.preparing && !tab.preparationError && !tab.readOnly)
      if (!tabs.length && !scope.ordinaryProvider) return []
      return [[key, {
        ordinaryProvider: scope.ordinaryProvider,
        ordinaryResume: scope.ordinaryResume,
        activeId: scope.tabs.some((tab) => tab.id === scope.activeId && tab.readOnly) ? tabs[0].id : scope.activeId,
        ...(scope.detailActive ? { detailActive: true } : {}),
        tabs: tabs.map((tab) => ({ ...snapshotTab(tab), ...(tab.closed ? { closed: true } : {}) })),
        ...(scope.codexModel ? { codexModel: scope.codexModel } : {}),
        ...(scope.codexReasoningEffort ? { codexReasoningEffort: scope.codexReasoningEffort } : {}),
      }]]
    }))
    if (!Object.keys(stored).length) window.localStorage.removeItem(TABS_STORAGE_KEY)
    else window.localStorage.setItem(TABS_STORAGE_KEY, JSON.stringify({ version: 1, scopes: stored }))
  } catch {
    // A renderer without writable storage keeps tabs for this run only.
  }
}

function persistedDetailScope(projectId: string | undefined, scopes: Record<string, TabScope>): string | undefined {
  if (!projectId) return undefined
  return Object.entries(scopes).find(([key, scope]) => scope.detailActive && key.startsWith(`${projectId}\0`))?.[0]
}

interface TabPreparation {
  scope: string
  root: string
  provider: HeadlessProvider
  generation: number
  target?: { id: string; projectId: string; cwd: string; branch: string; createdFrom?: string }
  pending?: Promise<void>
}

function canRequestWorktree(tab: HeadlessWorkspaceTab) {
  return tab.lazyWorktree && tab.role === 'bot' && !isProjectBot(tab, tab.ownerProjectId)
    && !tab.readOnly && !tab.needsValidation && !tab.closed && !tab.worktreeId
    && tab.projectId === tab.ownerProjectId && tab.cwd === tab.sourceCwd
}

export interface HeadlessWorkspaceTabsHandle {
  prefetchProject(projectId: string, cwd: string, summaries: Promise<HeadlessSessionSummary[]>): void
  loadedSession(summary: HeadlessSessionSummary, projectCwd: string, options?: { suspendWrites: boolean }): HeadlessSession | undefined
  selectLoadedSession(summary: HeadlessSessionSummary, projectCwd: string): boolean
  openTab(provider: HeadlessProvider, role?: 'bot'): void
  openProjectBot(ownerProjectId: string, primaryFolder: string): void
  showConversation(projectId?: string, cwd?: string): void
  restoreSession(session: HeadlessSession, projectCwd: string, ownerProjectId?: string, worktreeId?: string, readOnly?: boolean, recoverable?: boolean): boolean
  restoreWorktreeTab(tab: AgentWorktreeTrashTab, projectCwd: string): void
}

const LEGACY_ID = 'conversation'
const LAYOUT_SWITCH_STARTUP_MS = 30_000
const EFFORT_LABELS: Record<string, [string, string]> = {
  none: ['关闭', 'None'], minimal: ['极低', 'Minimal'], low: ['低', 'Low'], medium: ['中', 'Medium'],
  high: ['高', 'High'], xhigh: ['超高', 'Extra high'], max: ['最高', 'Max'], ultra: ['极限', 'Ultra'],
}

function scopeKey(projectId?: string, cwd?: string): string | undefined {
  return projectId && cwd ? `${projectId}\0${cwd}` : undefined
}

function runtimeTabKey(scope: string, id: string): string {
  return `${scope}\0${id}`
}

export const HeadlessWorkspaceTabs = forwardRef<HeadlessWorkspaceTabsHandle, {
  projectId?: string
  cwd?: string
  branch?: string
  previewSession?: HeadlessSession
  sessionWorktreeUnavailable?: boolean
  projects?: readonly { id: string; primaryFolder: string }[]
  defaultProvider?: TerminalAgent
  skills?: SkillRecord[]
  onEnableSkill?(path: string): Promise<string | undefined>
  cliPlugins?: CodingCliPluginStatus[]
  legacyAgent?: boolean
  legacy(visible: boolean, controls: ReactNode, codexModel: string | undefined, codexReasoningEffort: string | undefined, agent: {
    ref: (value: HeadlessBotWorkspaceHandle | null) => void
    choice: HeadlessProvider | 'none'
    initialResume?: string
    onResumeChange(resume: string): void
    available: boolean
    handoffProviders: HeadlessProvider[]
    onBotHandoff(target: HeadlessProvider): void
  }): ReactNode
  legacyTitle?: string
  legacyUpdatedAt?: string
  legacyMessages?: TranscriptMessage[]
  cardsLayout?: boolean
  onCardsLayoutChange?(cards: boolean): void
  messageEnterAction?: MessageEnterAction | 'send' | 'newline'
  getModelRoute?(provider: HeadlessProvider): string | undefined
  resolveModelRoute?(provider: HeadlessProvider, fallback?: string): Promise<string | undefined>
  renderModelPicker?(provider: HeadlessProvider | undefined, role: 'ordinary' | 'bot', disabled: boolean, route?: string, companion?: boolean): ReactNode
  onBusyProjectsChange?(ids: ReadonlySet<string>): void
  onActiveHistoryChange?(id?: string): void
  onNavigate?(matches?: (projectId: string, summary?: HeadlessSessionSummary) => boolean): void
  onActiveProjectBotChange?(activeOwnerId?: string): void
  onTrashChange?(): void
  onError?(error: unknown): void
  onOpenFileLink?(cwd: string, file: FilePreviewLink): void
}>(function HeadlessWorkspaceTabs({ previewSession, projects, projectId, cwd, branch, sessionWorktreeUnavailable, defaultProvider, cliPlugins, skills, onEnableSkill, legacy, legacyAgent, legacyTitle, legacyUpdatedAt, legacyMessages, cardsLayout = false, onCardsLayoutChange, messageEnterAction, getModelRoute, resolveModelRoute, renderModelPicker, onBusyProjectsChange, onActiveHistoryChange, onNavigate, onActiveProjectBotChange, onTrashChange, onError, onOpenFileLink }, forwardedRef) {
  const { locale, t } = useI18n()
  const grokBuild = useGrokBuildStatus()
  const grokBuildReady = grokBuild?.status === 'logged-in' && grokBuild.enabled !== false
  const cliFrequency = useChoiceFrequency('headless-cli')
  const botFrequency = useChoiceFrequency('headless-bot')
  const [scopes, setScopes] = useState<Record<string, TabScope>>(loadScopes)
  useLayoutEffect(() => {
    if (!projects) return
    setScopes((current) => {
      let next = current
      for (const { id, primaryFolder } of projects) {
        const key = projectBotConversationId(id)
        const scope = current[key]
        const tab = scope?.tabs[0]
        if (!tab || !isProjectBot(tab, id) || tab.cwd === primaryFolder) continue
        if (next === current) next = { ...current }
        next[key] = { ...scope, tabs: [{ ...tab, cwd: primaryFolder, sourceCwd: primaryFolder }] }
      }
      return next
    })
  }, [projects])
  const scopesRef = useRef(scopes)
  useLayoutEffect(() => { scopesRef.current = scopes }, [scopes])
  const closingTabs = useRef(new Set<string>())
  const replacingTabs = useRef(new Set<string>())
  // A ledger read started before trash can resolve even after the tab disappears.
  const unavailableWorktrees = useRef(new Map<string, { ownerProjectId: string; cwd: string }>())
  const [reconciledTrash, setReconciledTrash] = useState(() => !window.prime?.projects?.listTrashedAgentWorktrees)
  const backfilledTabs = useRef(new Set<string>())
  const backfillInFlight = useRef(new Set<string>())
  const hydratingTabs = useRef(new Map<string, { foreground: boolean }>())
  const pendingSessionLists = useRef(new Map<string, Promise<HeadlessSessionSummary[]>>())
  const warmSessionList = useRef<{ projectId: string; summaries: HeadlessSessionSummary[]; expiresAt: number } | undefined>(undefined)
  const [historyActivity, setHistoryActivity] = useState<{ projectId: string; summaries: Map<string, HeadlessSessionSummary> }>()
  const [hoveredExchange, setHoveredExchange] = useState<{ id: string; input: string; preview: string }>()
  const claimedTabs = useRef(new Set<string>())
  const grokCatalog = useModelCatalog('aio.grok-build.models.v1', grokBuildReady ? grokBuild.email ?? '' : undefined,
    () => window.prime?.grokBuild?.listModels?.() ?? Promise.resolve([]))
  const preparations = useRef(new Map<string, TabPreparation>())
  const workspaceRefs = useRef(new Map<string, HeadlessBotWorkspaceHandle>())
  const activeTabRef = useRef<HTMLButtonElement>(null)
  const currentScope = scopeKey(projectId, cwd)
  useEffect(() => window.prime?.headless?.onEvent?.(job => {
    const owner = job.ownerProjectId ?? job.projectId
    const source = owner === projectId ? cwd : projects?.find(project => project.id === owner)?.primaryFolder
    const { projectId: grant, cwd: directory, botConversationId, resume, worktreeId } = job
    if (!job.projectBotCreated || job.role !== 'bot' || !owner || !source || !grant || !directory
      || !botConversationId || !resume || (owner !== grant && !worktreeId)) return
    const key = scopeKey(owner, source)!
    const id = crypto.randomUUID()
    setScopes(current => {
      const scope = current[key] ?? { tabs: [], activeId: LEGACY_ID }
      if (scope.tabs.some(tab => tab.botConversationId === botConversationId)) return current
      const tab: HeadlessWorkspaceTab = {
        id, projectId: grant, cwd: directory, sourceCwd: source, ownerProjectId: owner,
        provider: job.pluginId, companionProvider: defaultProvider, role: 'bot', botConversationId,
        worktreeId, resume, submitted: true, running: false, lastUserInput: job.projectBotName,
        lazyWorktree: !worktreeId && !sessionWorktreeUnavailable,
        ordinal: 1 + Math.max(0, ...scope.tabs.filter(item => item.provider === job.pluginId && item.role === 'bot').map(item => item.ordinal)),
      }
      return { ...current, [key]: { ...scope, tabs: [...scope.tabs, tab] } }
    })
  }), [cwd, defaultProvider, projectId, projects, sessionWorktreeUnavailable])
  const projectBotScope = projectId ? projectBotConversationId(projectId) : undefined
  const projectBot = projectBotScope ? scopes[projectBotScope]?.tabs[0] : undefined
  const projectBotFocused = Boolean(reconciledTrash && projectBot && !projectBot.closed && scopes[projectBot.id]?.detailActive)
  const codexCatalog = useModelCatalog('aio.codex.models.v1', projectBotFocused ? projectBot?.sourceCwd : cwd,
    (projectRoot) => window.prime?.headless?.listCodexModels?.(projectRoot) ?? Promise.resolve([]))
  const visibleScope = reconciledTrash && currentScope ? scopes[currentScope] ?? { tabs: [], activeId: LEGACY_ID } : { tabs: [], activeId: LEGACY_ID }
  const showDetail = useCallback((ownerProjectId: string, scope: string) => {
    const botScope = projectBotConversationId(ownerProjectId)
    if (!cardsLayout && scope !== botScope) {
      setScopes((current) => current[botScope]?.detailActive
        ? { ...current, [botScope]: { ...current[botScope], detailActive: undefined } }
        : current)
      return
    }
    setScopes((current) => Object.fromEntries(Object.entries(current).map(([key, value]) => [key, {
      ...value,
      detailActive: key === scope ? true : (key === botScope || key.startsWith(`${ownerProjectId}\0`)) ? undefined : value.detailActive,
    }])))
  }, [cardsLayout])
  const showOverview = useCallback(() => {
    if (!projectId) return
    onNavigate?.()
    setScopes((current) => Object.fromEntries(Object.entries(current).map(([key, value]) => [key,
      key === projectBotConversationId(projectId) || key.startsWith(`${projectId}\0`) ? { ...value, detailActive: undefined } : value,
    ])))
  }, [onNavigate, projectId])
  const panelScope = projectBotFocused ? projectBotScope : cardsLayout ? persistedDetailScope(projectId, scopes) : currentScope
  const panel = reconciledTrash && panelScope ? scopes[panelScope] : undefined
  const panelId = panelScope ? panel?.activeId ?? LEGACY_ID : undefined
  const selectedTab = panel?.tabs.find((tab) => tab.id === panelId)
  const legacyFocused = cardsLayout && panelId === LEGACY_ID && panelScope === currentScope
  const overviewVisible = cardsLayout && !legacyFocused && !selectedTab
  const legacyVisible = cardsLayout ? legacyFocused || overviewVisible : panelId === LEGACY_ID || !panelId
  const copy = locale === 'zh-CN' ? {
    conversation: '对话', ordinary: '新建无头任务', bot: '新建无头 Bot', close: '关闭 {name}', cancelClose: '取消任务并关闭 {name}', unavailable: '不可用', running: '正在运行',
  } : {
    conversation: 'Conversation', ordinary: 'New headless task', bot: 'New headless Bot', close: 'Close {name}', cancelClose: 'Cancel task and close {name}', unavailable: 'Unavailable', running: 'Running',
  }

  const updateTab = useCallback((key: string, id: string, changes: Partial<HeadlessWorkspaceTab>) => {
    setScopes((current) => {
      const scope = current[key]
      if (!scope?.tabs.some((tab) => tab.id === id)) return current
      return { ...current, [key]: { ...scope, tabs: scope.tabs.map((tab) => tab.id === id ? { ...tab, ...changes } : tab) } }
    })
  }, [])

  const discardWorktree = useCallback((root: string, id: string) => {
    void window.prime?.projects.discardAgentWorktree?.(root, id).catch((error: unknown) => onError?.(error))
  }, [onError])

  const prepareTab = useCallback(async (id: string, entry: TabPreparation) => {
    const runtimeKey = runtimeTabKey(entry.scope, id)
    const generation = ++entry.generation
    const current = () => preparations.current.get(runtimeKey) === entry && entry.generation === generation
    try {
      const create = window.prime?.projects.createAgentWorktree
      if (!create) throw new Error('Session worktree creation is unavailable')
      const target = await create(entry.root, { kind: 'headless', agent: entry.provider })
      if (!current()) {
        discardWorktree(entry.root, target.id)
        return
      }
      entry.target = target
      if (!closingTabs.current.has(runtimeKey)) {
        updateTab(entry.scope, id, {
          preparing: false, projectId: target.projectId, cwd: target.cwd, branch: target.branch, worktreeId: target.id,
        })
      }
    } catch (error) {
      if (!current()) return
      if (isWorktreeBaseUnavailable(error)) {
        preparations.current.delete(runtimeKey)
        updateTab(entry.scope, id, { preparing: false, cwd: entry.root })
      } else {
        updateTab(entry.scope, id, { preparing: false, preparationError: (error instanceof Error ? error.message : String(error)) || 'Session worktree creation failed' })
        onError?.(error)
      }
    }
  }, [discardWorktree, onError, updateTab])

  const requestWorktree = async (scope: string, tab: HeadlessWorkspaceTab, baseBranch?: string): Promise<AgentWorktreeRecord> => {
    const key = runtimeTabKey(scope, tab.id)
    const current = () => {
      const latest = scopesRef.current[scope]?.tabs.find((item) => item.id === tab.id)
      return workspaceRefs.current.has(key) && latest?.provider === tab.provider && canRequestWorktree(latest)
    }
    const create = window.prime?.projects.createAgentWorktree
    if (!create || !current() || closingTabs.current.has(key) || preparations.current.has(key)) {
      throw new Error('Session worktree creation is unavailable')
    }
    const entry: TabPreparation = { scope, root: tab.sourceCwd, provider: tab.provider, generation: 0 }
    preparations.current.set(key, entry)
    try {
      const pending = create(entry.root, { kind: 'headless', agent: tab.provider, role: 'bot', ...(baseBranch ? { baseBranch } : {}) })
      // Close waits for the grant and recycles it even if replay was cancelled.
      entry.pending = pending.then(() => {}, () => {})
      const target = await pending
      if (!current() || preparations.current.get(key) !== entry) {
        discardWorktree(entry.root, target.id)
        throw new Error('The Bot workspace changed during worktree creation')
      }
      entry.target = target
      if (closingTabs.current.has(key)) throw new Error('The Bot workspace is closing')
      updateTab(scope, tab.id, {
        lazyWorktree: undefined, resume: undefined, initialSession: undefined, detachedHistory: true,
        projectId: target.projectId, cwd: target.cwd, branch: target.branch, worktreeId: target.id,
        sourceBranch: target.createdFrom, createdFrom: target.createdFrom,
      })
      return target
    } finally {
      if (!entry.target && preparations.current.get(key) === entry) preparations.current.delete(key)
    }
  }

  const replaceWorktree = async (scope: string, tab: HeadlessWorkspaceTab, baseBranch: string) => {
    const key = runtimeTabKey(scope, tab.id)
    const projects = window.prime?.projects
    const oldId = tab.worktreeId
    if (!oldId || !projects?.createAgentWorktree || !projects.trashAgentWorktree || !projects.listAgentWorktrees
      || closingTabs.current.has(key) || replacingTabs.current.has(key)) throw new Error('Worktree replacement unavailable')
    const check = async () => {
      const records = await projects.listAgentWorktrees?.(tab.sourceCwd, true)
      const old = records?.find(item => item.id === oldId && item.projectId === tab.projectId && item.cwd === tab.cwd)
      const current = scopesRef.current[scope]?.tabs.find(item => item.id === tab.id)
      if (!old || old.status !== 'ready' || old.dirty || old.changeCount || current?.worktreeId !== oldId
        || current.provider !== tab.provider || !workspaceRefs.current.has(key)
        || Object.values(scopesRef.current).some(group => group.tabs.some(other => other !== current && !other.closed
          && !other.readOnly && (other.worktreeId === oldId || other.cwd === tab.cwd)))) {
        throw new Error(locale === 'zh-CN' ? '原工作树有改动、被共享或不可用，已保留。' : 'Original worktree is dirty, shared or unavailable. It was preserved.')
      }
      return current
    }
    replacingTabs.current.add(key)
    try {
      await check()
      const target = await projects.createAgentWorktree(tab.sourceCwd, { kind: 'headless', agent: tab.provider, role: 'bot', baseBranch })
      try {
        const current = await check()
        if (!await projects.trashAgentWorktree(tab.sourceCwd, oldId, {
          ...snapshotTab(current), id: crypto.randomUUID(), worktreeId: oldId,
        })) throw new Error(locale === 'zh-CN' ? '无法回收原工作树，已取消切换。' : 'Cannot recycle original worktree. Switch cancelled.')
      } catch (error) {
        discardWorktree(tab.sourceCwd, target.id)
        throw error
      }
      preparations.current.delete(key)
      updateTab(scope, tab.id, {
        projectId: target.projectId, cwd: target.cwd, branch: target.branch, worktreeId: target.id,
        sourceBranch: target.createdFrom, createdFrom: target.createdFrom, resume: undefined, initialSession: undefined,
        botConversationId: crypto.randomUUID(),
      })
      onTrashChange?.()
      return target
    } finally {
      replacingTabs.current.delete(key)
    }
  }

  const openTab = useCallback((provider: HeadlessProvider, role?: 'bot') => {
    onNavigate?.()
    if (!projectId || !cwd) return
    if (provider === 'grok-build' && !grokBuildReady) return
    const key = scopeKey(projectId, cwd)!
    // Tab ids also scope persisted pending input. A random id prevents a new
    // tab from inheriting a stale queue left by an earlier AIO run.
    const id = crypto.randomUUID()
    const preparing = role !== 'bot' && !sessionWorktreeUnavailable
    setScopes((current) => {
      const scope = current[key] ?? { tabs: [], activeId: LEGACY_ID }
      const activeTab = scope.tabs.find((candidate) => candidate.id === scope.activeId)
      const ordinal = Math.max(0, ...scope.tabs.filter((tab) => tab.provider === provider && tab.role === role).map((tab) => tab.ordinal)) + 1
      const tab: HeadlessWorkspaceTab = {
        id,
        projectId,
        cwd,
        ownerProjectId: projectId,
        sourceCwd: cwd,
        sourceBranch: branch,
        preparing,
        lazyWorktree: role === 'bot' && !sessionWorktreeUnavailable,
        provider,
        ...(role === 'bot' ? { companionProvider: activeTab && !activeTab.role ? activeTab.provider : defaultProvider } : {}),
        role,
        ...(role === 'bot' ? { botConversationId: crypto.randomUUID() } : {}),
        ordinal,
        running: false,
        submitted: false,
      }
      return { ...current, [key]: { ...scope, tabs: [...scope.tabs, tab], activeId: tab.id } }
    })
    showDetail(projectId, key)
    if (preparing) {
      const entry: TabPreparation = { scope: key, root: cwd, provider, generation: 0 }
      preparations.current.set(runtimeTabKey(key, id), entry)
      entry.pending = prepareTab(id, entry)
    }
  }, [branch, cwd, defaultProvider, grokBuildReady, onNavigate, prepareTab, projectId, sessionWorktreeUnavailable, showDetail])

  const showConversation = useCallback((targetProjectId = projectId, targetCwd = cwd) => {
    onNavigate?.()
    const targetScope = scopeKey(targetProjectId, targetCwd)
    if (!targetScope || !targetProjectId) return
    setScopes((current) => ({ ...current, [targetScope]: { ...(current[targetScope] ?? { tabs: [] }), activeId: LEGACY_ID } }))
    showDetail(targetProjectId, targetScope)
  }, [cwd, onNavigate, projectId, showDetail])

  const openProjectBot = useCallback(async (ownerProjectId: string, primaryFolder: string, session?: HeadlessSession) => {
    const id = projectBotConversationId(ownerProjectId)
    const defaults = session || scopesRef.current[id]?.tabs.length ? undefined
      : await window.prime?.headless?.projectBotDefaults?.(ownerProjectId)
    setScopes((current) => {
      const existing = current[id]?.tabs[0]
      // A history selection can point to a different Agent even after the target has bound.
      const restored = existing?.handoffPendingResume
        || (existing && (existing.submitted || existing.running) && existing.provider !== session?.pluginId)
        ? undefined : session
      const previousScope = current[scopeKey(ownerProjectId, projectId === ownerProjectId ? cwd ?? primaryFolder : primaryFolder)!]
      const previousTab = previousScope?.tabs.find((tab) => tab.id === previousScope.activeId)
      const provider = restored?.pluginId ?? existing?.provider ?? defaults?.agent ?? previousTab?.provider ?? defaultProvider ?? 'omp'
      const tab: HeadlessWorkspaceTab = {
        companionProvider: previousTab?.companionProvider ?? defaultProvider,
        codexModel: defaults?.agent === 'codex' ? defaults.model : previousTab?.codexModel ?? previousScope?.codexModel,
        codexReasoningEffort: defaults?.agent === 'codex' ? defaults.reasoningEffort : previousTab?.codexReasoningEffort ?? previousScope?.codexReasoningEffort,
        grokBuildModel: defaults?.agent === 'grok-build' ? defaults.model : previousTab?.grokBuildModel,
        ...(existing ?? { ordinal: 0, running: false, submitted: false }),
        id, provider, role: 'bot', botConversationId: id, ownerProjectId, projectId: ownerProjectId,
        cwd: primaryFolder, sourceCwd: primaryFolder, closed: false, hydrationError: undefined,
        branch: undefined, sourceBranch: undefined, worktreeId: undefined,
        ...(restored ? { initialSession: restored, resume: restored.resume, submitted: true, historyChecked: true } : {}),
      }
      return { ...current, [id]: { tabs: [tab], activeId: id, detailActive: true } }
    })
    showDetail(ownerProjectId, id)
  }, [cwd, defaultProvider, projectId, showDetail])

  const loadedTab = useCallback((summary: HeadlessSessionSummary, projectCwd: string) => {
    const key = scopeKey(summary.projectId, projectCwd)
    if (!key || !reconciledTrash) return
    const tab = scopesRef.current[key]?.tabs.find((item) => item.initialSession?.id === summary.id
      && !item.hydrationError && item.initialSession.updatedAt === summary.updatedAt
      && item.initialSession.botConversationId === summary.botConversationId
      && item.initialSession.resume === summary.resume && item.cwd === summary.cwd && item.provider === summary.pluginId && item.role === summary.role)
    if (!tab || closingTabs.current.has(runtimeTabKey(key, tab.id))) return
    return { key, tab }
  }, [reconciledTrash])

  const loadedSession = useCallback((summary: HeadlessSessionSummary, projectCwd: string, options?: { suspendWrites: boolean }) => {
    const loaded = loadedTab(summary, projectCwd)
    // Ending a preview (including navigation or a rejected check) is not authorization to send.
    if (options?.suspendWrites && loaded && !loaded.tab.readOnly && !loaded.tab.needsValidation) {
      updateTab(loaded.key, loaded.tab.id, { needsValidation: true })
    }
    return loaded?.tab.initialSession
  }, [loadedTab, updateTab])

  const selectLoadedSession = useCallback((summary: HeadlessSessionSummary, projectCwd: string) => {
    const loaded = loadedTab(summary, projectCwd)
    if (!loaded || loaded.tab.readOnly || loaded.tab.needsValidation) return false
    const { key, tab } = loaded
    setScopes((current) => ({ ...current, [key]: { ...current[key], activeId: tab.id } }))
    showDetail(summary.projectId, key)
    return true
  }, [loadedTab, showDetail])

  const restoreSession = useCallback((session: HeadlessSession, projectCwd: string, ownerProjectId = session.projectId, worktreeId?: string, readOnly = false, recoverable = false) => {
    if (isProjectBot(session, ownerProjectId)) {
      if (session.projectId !== ownerProjectId) return false
      openProjectBot(ownerProjectId, projectCwd, session)
      return true
    }
    const key = scopeKey(ownerProjectId, projectCwd)!
    const lazyWorktree = session.role === 'bot' && !readOnly && !worktreeId
      && session.projectId === ownerProjectId && session.cwd === projectCwd
    if (!readOnly && (worktreeId ? unavailableWorktrees.current.has(worktreeId)
      : Array.from(unavailableWorktrees.current.values()).some((tree) => tree.ownerProjectId === ownerProjectId && tree.cwd === session.cwd))) return false
    const restore = () => setScopes((current) => {
      const scope = current[key] ?? { tabs: [], activeId: LEGACY_ID }
      // Different providers can share a Bot owner after handoff. The owner alone
      // must never select another provider's transcript or overwrite its draft.
      const existing = scope.tabs.find((tab) => tab.provider === session.pluginId && historyId(tab) === session.id)
        ?? scope.tabs.find((tab) => !readOnly && !tab.readOnly && session.role === 'bot' && tab.role === 'bot'
          && tab.provider === session.pluginId && !tab.handoffPendingResume && !historyId(tab)
          && tab.projectId === session.projectId && tab.cwd === session.cwd
          && (!tab.resume || tab.resume === session.resume)
          && session.botConversationId && tab.botConversationId === session.botConversationId)
        ?? scope.tabs.find((tab) => !historyId(tab) && !tab.handoffPendingResume && tab.provider === session.pluginId && tab.role === session.role
          && tab.ownerProjectId === ownerProjectId && tab.cwd === session.cwd
          && (!session.botConversationId || !tab.botConversationId || tab.botConversationId === session.botConversationId)
          && (session.resume ? tab.resume === session.resume : !tab.resume && worktreeId && tab.worktreeId === worktreeId))
      // A reused path cannot establish identity. Keep downgraded workspaces mounted for drafts and jobs.
      if (existing && (readOnly || existing.readOnly || (existing.worktreeId && !matchesWorktree(existing, session, worktreeId)))) {
        const archived = readOnly || !matchesWorktree(existing, session, worktreeId)
        const updated = {
          ...existing, initialSession: session, hydrationError: undefined, readOnly: archived,
          recoverySessionId: archived && recoverable && session.role === 'bot' ? session.id : undefined,
          needsValidation: undefined, resume: archived ? undefined : session.resume,
        }
        return { ...current, [key]: { ...scope, activeId: existing.id,
          tabs: scope.tabs.map((tab) => tab === existing ? updated : tab),
        } }
      }
      if (existing) {
        if (existing.role === 'bot' && (existing.provider !== session.pluginId || existing.handoffPendingResume)) {
          return { ...current, [key]: { ...scope, activeId: existing.id } }
        }
        const hydrated: HeadlessWorkspaceTab = {
          ...existing,
          lazyWorktree: lazyWorktree || undefined,
          needsValidation: undefined,
          hydrationError: undefined,
          initialSession: session,
          submitted: true,
          ...(existing.resume || !session.resume ? {} : { resume: session.resume }),
          ...(existing.botConversationId || !session.botConversationId ? {} : { botConversationId: session.botConversationId }),
          ...(!existing.worktreeId && worktreeId ? { worktreeId } : {}),
        }
        return { ...current, [key]: {
          ...scope, activeId: existing.id,
          tabs: scope.tabs.map((tab) => tab.id === existing.id ? hydrated : tab),
        } }
      }
      const tab: HeadlessWorkspaceTab = {
        id: scope.tabs.some((item) => item.id === `history-${session.id}`) ? crypto.randomUUID() : `history-${session.id}`,
        projectId: session.projectId,
        cwd: session.cwd,
        ownerProjectId,
        sourceCwd: projectCwd,
        provider: session.pluginId,
        // A restored Bot tab keeps a runtime companion; without one the
        // composer falls back to OMP and the tab looks like it never changed.
        ...(session.role === 'bot' ? { companionProvider: defaultProvider } : {}),
        role: session.role,
        botConversationId: session.botConversationId ?? (session.role === 'bot' ? session.id : undefined),
        ordinal: 0,
        lazyWorktree: lazyWorktree || undefined,
        running: false,
        initialSession: session,
        submitted: true,
        ...(readOnly ? { readOnly: true, archiveOnly: true, recoverySessionId: recoverable && session.role === 'bot' ? session.id : undefined }
          : { resume: session.resume, worktreeId }),
      }
      const tabs = [...scope.tabs, tab]
      return { ...current, [key]: { ...scope, tabs, activeId: tab.id } }
    })
    // Publish ownership before a concurrent close checks the last committed scopes.
    if (worktreeId && !readOnly) flushSync(restore)
    else restore()
    showDetail(ownerProjectId, key)
    return true
  }, [defaultProvider, openProjectBot, showDetail])

  const recoverWorktree = async (scope: string, tab: HeadlessWorkspaceTab) => {
    const recover = window.prime?.projects?.recoverSessionAgentWorktree
    if (!recover) throw new Error(t('headlessBot.recoveryUnavailable'))
    const record = await recover(tab.ownerProjectId, tab.cwd)
    unavailableWorktrees.current.delete(record.id)
    onTrashChange?.()
    const current = scopesRef.current[scope]?.tabs.find((item) => item.id === tab.id)
    if (closingTabs.current.has(runtimeTabKey(scope, tab.id)) || !current?.readOnly
      || current.recoverySessionId !== tab.recoverySessionId || current.cwd !== tab.cwd) return false
    updateTab(scope, tab.id, {
      projectId: record.projectId, cwd: record.cwd, branch: record.branch, worktreeId: record.id,
      createdFrom: undefined, sourceBranch: record.targetBranch ?? record.baseCommit?.slice(0, 8),
      readOnly: false, archiveOnly: false, needsValidation: undefined, recoverySessionId: undefined, resume: undefined,
    })
    return { mergeHistory: record.mergeHistory, recoveryWarning: record.recoveryWarning }
  }

  const restoreWorktreeTab = useCallback((snapshot: AgentWorktreeTrashTab, projectCwd: string) => {
    const tab = parseStoredTab(snapshot, snapshot.ordinal)
    if (!tab || isProjectBot(tab, tab.ownerProjectId)) throw new Error('Invalid worktree tab')
    if (tab.worktreeId) unavailableWorktrees.current.delete(tab.worktreeId)
    const key = scopeKey(tab.ownerProjectId, projectCwd)!
    const current = scopesRef.current
    const scope = current[key] ?? { tabs: [], activeId: LEGACY_ID }
    const tabs = scope.tabs.filter((candidate) => !candidate.archiveOnly || candidate.id !== tab.id)
      .map((candidate) => candidate.readOnly && candidate.id === tab.id && matchesWorktree(candidate, tab, tab.worktreeId)
        ? { ...candidate, readOnly: false, resume: tab.resume } : candidate)
    const existing = tabs.find((candidate) => candidate.id === tab.id || (!candidate.readOnly && matchesWorktree(candidate, tab, tab.worktreeId)))
    const next = { ...current, [key]: { ...scope, tabs: existing ? tabs : [...tabs, tab], activeId: existing?.id ?? tab.id } }
    persistScopes(next)
    scopesRef.current = next
    setScopes(next)
    showDetail(tab.ownerProjectId, key)
  }, [showDetail])

  const listProjectSessions = useCallback((ownerProjectId: string, useWarmList = false) => {
    const existing = pendingSessionLists.current.get(ownerProjectId)
    if (existing) return existing
    const warm = warmSessionList.current
    if (useWarmList && warm?.projectId === ownerProjectId && warm.expiresAt > Date.now()) return Promise.resolve(warm.summaries)
    const listSessions = window.prime?.headless?.listSessions
    if (!listSessions) return undefined
    const pending = listSessions(ownerProjectId).finally(() => pendingSessionLists.current.delete(ownerProjectId))
    pendingSessionLists.current.set(ownerProjectId, pending)
    return pending
  }, [])

  useEffect(() => {
    if (!overviewVisible || !reconciledTrash || !projectId || historyActivity?.projectId === projectId) return
    const missing = Object.entries(scopesRef.current).flatMap(([scope, stored]) => stored.tabs
      .filter((tab) => tab.ownerProjectId === projectId && (tab.resume || historyId(tab)) && (!tab.initialSession || !tabActivityTime(tab)))
      .map((tab) => ({ scope, tab })))
    if (!missing.length) return
    let cancelled = false
    void listProjectSessions(projectId, true)?.then((summaries) => {
      if (cancelled) return
      warmSessionList.current = { projectId, summaries, expiresAt: Date.now() + 15_000 }
      const byTab = new Map<string, HeadlessSessionSummary>()
      for (const { scope, tab } of missing) {
        const summary = findHistorySession(summaries, tab)
        if (summary) byTab.set(runtimeTabKey(scope, tab.id), summary)
      }
      setHistoryActivity({ projectId, summaries: byTab })
    }).catch(() => { /* History can still be read when a card opens. */ })
    return () => { cancelled = true }
  }, [historyActivity?.projectId, listProjectSessions, overviewVisible, projectId, reconciledTrash])

  const hydrateTab = useCallback(async (key: string, tab: HeadlessWorkspaceTab, prefetch = false) => {
    const projectBot = isProjectBot(tab, tab.ownerProjectId)
    const pendingHandoff = tab.role === 'bot' && tab.handoffPendingResume ? tab.botConversationId : undefined
    const boundSession = !projectBot && !pendingHandoff && tab.resume
      && (tab.role === 'bot' ? tab.botConversationId : !tab.botConversationId)
    if ((prefetch && tab.archiveOnly) || tab.closed || (projectBot ? tab.historyChecked : !tab.resume && !historyId(tab) && !pendingHandoff)
      || tab.initialSession || (tab.running && !boundSession) || tab.preparing || tab.preparationError || tab.hydrationError) return
    const runtimeKey = runtimeTabKey(key, tab.id)
    const pending = hydratingTabs.current.get(runtimeKey)
    if (pending) {
      if (!prefetch) pending.foreground = true
      return
    }
    const readSession = window.prime?.headless?.readSession
    const request = { foreground: !prefetch }
    hydratingTabs.current.set(runtimeKey, request)
    const apply = (changes: Partial<HeadlessWorkspaceTab>) => {
      setScopes((current) => {
        const scope = current[key]
        const latest = scope?.tabs.find((candidate) => candidate.id === tab.id)
        if (!scope || !latest || latest.closed || latest.initialSession || latest.provider !== tab.provider) return current
        // An adopted turn can start streaming before the saved transcript arrives.
        // Settlement also updates lastActivityAt while the same read is pending.
        const session = changes.initialSession
        const matchingSession = boundSession && session && session.resume === tab.resume
          && matchesHistoryScope(session, tab) && session.pluginId === tab.provider
          && session.botConversationId === tab.botConversationId && latest.botConversationId === tab.botConversationId
          && latest.role === tab.role && latest.ownerProjectId === tab.ownerProjectId
        if (((latest.running || latest.lastActivityAt !== tab.lastActivityAt) && !matchingSession)
          || latest.resume !== tab.resume || latest.handoffPendingResume !== tab.handoffPendingResume
          || latest.projectId !== tab.projectId || (!projectBot && latest.cwd !== tab.cwd)) return current
        return { ...current, [key]: { ...scope, tabs: scope.tabs.map((candidate) => candidate === latest ? { ...candidate, ...changes } : candidate) } }
      })
    }
    try {
      if (projectBot && (!readSession || !window.prime?.headless?.listSessions)) {
        apply({ historyChecked: true })
        return
      }
      if (!readSession) return
      if (tab.archiveOnly) {
        const session = await readSession(tab.ownerProjectId, historyId(tab)!)
        if (!session || session.id !== historyId(tab) || session.cwd !== tab.cwd) {
          apply({ hydrationError: locale === 'zh-CN' ? '此会话暂不可用' : 'This conversation is unavailable' })
        } else apply({ initialSession: session })
        return
      }
      const cached = warmSessionList.current
      let summary = !projectBot && cached?.projectId === tab.ownerProjectId && cached.expiresAt > Date.now()
        ? findHistorySession(cached.summaries, tab) : undefined
      if (!summary) {
        const list = listProjectSessions(tab.ownerProjectId)
        if (!list) return
        summary = findHistorySession(await list, tab)
      }
      if (!summary) {
        if (projectBot) apply({ historyChecked: true, resume: undefined, submitted: false })
        else if (request.foreground && !pendingHandoff) apply({ hydrationError: locale === 'zh-CN' ? '未找到这次会话的记录' : 'This conversation is no longer available' })
        return
      }
      const session = await readSession(tab.ownerProjectId, summary.id)
      if (!projectBot && pendingHandoff && (session?.role !== 'bot' || session.cwd !== tab.cwd || session.botConversationId !== pendingHandoff)) return
      if (!session || session.id !== summary.id || session.pluginId !== summary.pluginId
        || (projectBot ? session.projectId !== tab.ownerProjectId || !isProjectBot(session, tab.ownerProjectId)
          : !matchesHistoryScope(session, tab) || (tab.resume && session.resume && tab.resume !== session.resume))) {
        if (request.foreground) apply({ hydrationError: locale === 'zh-CN' ? '这次会话的记录不可用' : 'This conversation is unavailable' })
        return
      }
      const resume = tab.handoffPendingResume ? undefined : projectBot ? session.resume
        : session.pluginId === tab.provider ? session.resume ?? tab.resume : undefined
      apply({
        initialSession: { ...session, resume },
        submitted: true,
        resume,
        ...(projectBot ? { provider: tab.handoffPendingResume ? tab.provider : session.pluginId, historyChecked: true }
          : { botConversationId: session.botConversationId ?? tab.botConversationId }),
      })
    } catch (error) {
      if (request.foreground) apply({ hydrationError: errorMessage(error) })
    } finally {
      hydratingTabs.current.delete(runtimeKey)
    }
  }, [listProjectSessions, locale])

  const prefetchProject = useCallback((id: string, folder: string, summaries: Promise<HeadlessSessionSummary[]>) => {
    const pending = pendingSessionLists.current
    if (!pending.has(id)) {
      pending.set(id, summaries)
      void summaries.then((entries) => {
        warmSessionList.current = { projectId: id, summaries: entries, expiresAt: Date.now() + 15_000 }
      }, () => { /* A foreground selection can retry. */ }).finally(() => pending.delete(id))
    }
    if (cardsLayout || !reconciledTrash) return
    const key = scopeKey(id, folder)
    if (!key) return
    const scope = scopesRef.current[key]
    const tab = scope?.tabs.find((item) => item.id === scope.activeId)
    if (tab) void hydrateTab(key, tab, true)
  }, [cardsLayout, hydrateTab, reconciledTrash])

  useImperativeHandle(forwardedRef, () => ({ openTab, openProjectBot, showConversation, loadedSession, selectLoadedSession, restoreSession, restoreWorktreeTab, prefetchProject }),
    [openTab, openProjectBot, showConversation, loadedSession, selectLoadedSession, restoreSession, restoreWorktreeTab, prefetchProject])

  useEffect(() => {
    const list = window.prime?.projects?.listTrashedAgentWorktrees
    if (!list) return
    let disposed = false
    void list().then((entries) => {
      if (disposed) return
      setScopes((current) => {
        const next = { ...current }
        for (const [key, scope] of Object.entries(current)) {
          const tabs = scope.tabs.filter((tab) => tab.readOnly || isProjectBot(tab, tab.ownerProjectId)
            || !entries.some((entry) => entry.id === tab.worktreeId || entry.tab?.projectId === tab.projectId
              || (entry.ownerProjectId === tab.ownerProjectId && entry.cwd === tab.cwd)))
          if (tabs.length !== scope.tabs.length) next[key] = {
            ...scope, tabs, activeId: tabs.some((tab) => tab.id === scope.activeId) ? scope.activeId : LEGACY_ID,
          }
        }
        return next
      })
    }).catch((error: unknown) => {
      if (disposed) return
      // A failed restart check must not grant writes or claim a potentially trashed tree.
      setScopes((current) => Object.fromEntries(Object.entries(current).map(([key, scope]) => [key, {
        ...scope,
        tabs: scope.tabs.map((tab) => !tab.readOnly && !isProjectBot(tab, tab.ownerProjectId)
          && (tab.worktreeId || tab.cwd !== tab.sourceCwd) ? { ...tab, needsValidation: true } : tab),
      }])))
      onError?.(error)
    })
      .finally(() => { if (!disposed) setReconciledTrash(true) })
    return () => { disposed = true }
  }, [onError])

  useEffect(() => {
    if (panelScope && selectedTab) void hydrateTab(panelScope, selectedTab)
  }, [panelScope, selectedTab, hydrateTab])

  useEffect(() => {
    const list = window.prime?.projects?.listAgentWorktrees
    if (!list) return
    const pending = new Map<string, { id: string; key: string; projectId: string; cwd: string }[]>()
    for (const [scopeKeyValue, scope] of Object.entries(scopes)) for (const tab of scope.tabs) {
      const key = runtimeTabKey(scopeKeyValue, tab.id)
      if (tab.readOnly || tab.worktreeId || isProjectBot(tab, tab.ownerProjectId) || backfilledTabs.current.has(key) || backfillInFlight.current.has(key)) continue
      backfillInFlight.current.add(key)
      const tabs = pending.get(tab.sourceCwd) ?? []
      tabs.push({ id: tab.id, key, projectId: tab.projectId, cwd: tab.cwd })
      pending.set(tab.sourceCwd, tabs)
    }
    if (!pending.size) return
    let cancelled = false
    for (const [sourceCwd, tabs] of pending) {
      void list(sourceCwd, false).then((records) => {
        if (cancelled) return
        const ids = new Map<string, string>()
        for (const tab of tabs) {
          const record = records.find((item) => item.projectId === tab.projectId)
            ?? records.find((item) => item.cwd === tab.cwd)
          if (record) ids.set(tab.key, record.id)
        }
        for (const tab of tabs) {
          backfillInFlight.current.delete(tab.key)
          if (!ids.has(tab.key)) backfilledTabs.current.add(tab.key)
        }
        if (!ids.size) return
        setScopes((current) => {
          let changed = false
          const next: Record<string, TabScope> = {}
          for (const [key, scope] of Object.entries(current)) {
            let scopeChanged = false
            const updated = scope.tabs.map((tab) => {
              const worktreeId = ids.get(runtimeTabKey(key, tab.id))
              if (!worktreeId || tab.worktreeId || tab.readOnly) return tab
              scopeChanged = true
              return { ...tab, worktreeId }
            })
            if (scopeChanged) { changed = true; next[key] = { ...scope, tabs: updated } }
            else next[key] = scope
          }
          return changed ? next : current
        })
      }).catch(() => { for (const tab of tabs) backfillInFlight.current.delete(tab.key) })
    }
    return () => {
      cancelled = true
      for (const tabs of pending.values()) for (const tab of tabs) backfillInFlight.current.delete(tab.key)
    }
  }, [scopes])
  useEffect(() => {
    if (!reconciledTrash) return
    const claim = window.prime?.projects?.claimAgentWorktree
    if (!claim) return
    for (const scope of Object.values(scopes)) for (const tab of scope.tabs) {
      if (tab.readOnly || tab.needsValidation || isProjectBot(tab, tab.ownerProjectId) || !tab.worktreeId || claimedTabs.current.has(tab.worktreeId)) continue
      const id = tab.worktreeId
      claimedTabs.current.add(id)
      void claim(tab.sourceCwd, id).catch(() => { claimedTabs.current.delete(id) })
    }
  }, [scopes, reconciledTrash])
  useEffect(() => { if (reconciledTrash) persistScopes(scopes) }, [scopes, reconciledTrash])
  const select = (id: string, scope = currentScope) => {
    if (!scope || !projectId) return
    onNavigate?.()
    setScopes((current) => ({ ...current, [scope]: { ...(current[scope] ?? { tabs: [] }), activeId: id } }))
    showDetail(projectId, scope)
  }

  useEffect(() => {
    if (!onBusyProjectsChange) return
    const ids = new Set<string>()
    for (const group of Object.values(scopes)) {
      for (const tab of group.tabs) if (!tab.closed && tab.running && tab.ownerProjectId) ids.add(tab.ownerProjectId)
    }
    onBusyProjectsChange(ids)
  }, [scopes, onBusyProjectsChange])
  useEffect(() => () => onBusyProjectsChange?.(new Set()), [onBusyProjectsChange])

  const setRunning = (scope: string, id: string, running: boolean, route?: string, pendingStart?: 'starting' | 'queued') => {
    const changedAt = Date.now()
    setScopes((current) => {
      const existing = current[scope]
      if (!existing) return current
      return { ...current, [scope]: { ...existing, tabs: existing.tabs.map((tab) => tab.id === id
        ? { ...tab, running, pendingStart, runningModelRoute: running ? route : undefined,
          ...(tab.running && !running ? { lastActivityAt: changedAt } : {}),
        }
        : tab) } }
    })
  }

  const close = async (scopeKeyValue: string, id: string) => {
    const runtimeKey = runtimeTabKey(scopeKeyValue, id)
    if (closingTabs.current.has(runtimeKey) || replacingTabs.current.has(runtimeKey)) return
    const closing = scopesRef.current[scopeKeyValue]?.tabs.find((tab) => tab.id === id)
    if (!closing) return
    closingTabs.current.add(runtimeKey)
    onNavigate?.((owner, summary) => {
      if (closing.ownerProjectId !== owner) return false
      if (!summary) return isProjectBot(closing, owner)
      const exact = scopesRef.current[scopeKeyValue]?.tabs.find((tab) => tab.provider === summary.pluginId && historyId(tab) === summary.id)
      if (exact) return exact.id === id
      if (!historyId(closing) && closing.provider === summary.pluginId && closing.cwd === summary.cwd
        && summary.role === 'bot' && summary.botConversationId && closing.botConversationId === summary.botConversationId
        && (!closing.resume || closing.resume === summary.resume)) return true
      return !historyId(closing) && closing.provider === summary.pluginId && closing.role === summary.role
        && (summary.resume ? closing.resume === summary.resume : !closing.resume && !!closing.worktreeId && closing.cwd !== closing.sourceCwd && closing.cwd === summary.cwd)
    })
    try {
      const entry = preparations.current.get(runtimeKey)
      // Closing the project overview must leave its host turn running.
      if (!isProjectBot(closing, closing.ownerProjectId)) await workspaceRefs.current.get(runtimeKey)?.cancel()
      await entry?.pending
      const tab = scopesRef.current[scopeKeyValue]?.tabs.find((candidate) => candidate.id === id)
      if (!tab) return
      if (isProjectBot(tab, tab.ownerProjectId)) {
        setScopes((current) => {
          const latest = current[scopeKeyValue].tabs[0]
          return { ...current, [scopeKeyValue]: { activeId: LEGACY_ID, tabs: [{
            ...latest, closed: true, running: false, runningModelRoute: undefined, initialSession: undefined, historyChecked: undefined, hydrationError: undefined,
          }] } }
        })
        return
      }
      const projects = window.prime?.projects
      const recorded = !tab.readOnly && !entry?.target && !tab.worktreeId && tab.cwd !== tab.sourceCwd
        ? (await projects?.listAgentWorktrees?.(tab.sourceCwd, false))?.find((record) => record.projectId === tab.projectId || record.cwd === tab.cwd)
        : undefined
      const target = entry?.target ?? recorded
      const worktreeId = tab.readOnly ? undefined : target?.id ?? tab.worktreeId
      // Ownership uses the ledger record for this id. The lookup must not rewrite the tab snapshot.
      const owned = !worktreeId || tab.readOnly ? undefined
        : recorded ?? (tab.worktreeId
          ? (await projects?.listAgentWorktrees?.(tab.sourceCwd, false))?.find((record) => record.id === tab.worktreeId)
          : undefined)
      // Separate histories can share a worktree. Only its last tab owns disposal.
      // A history card that merely references another Agent's tree closes without recycling it.
      if (worktreeId && tabOwnsWorktree(tab, owned) && !Object.entries(scopesRef.current).some(([key, scope]) =>
        scope.tabs.some((other) => (key !== scopeKeyValue || other.id !== id) && !other.readOnly && !other.closed
          && (other.worktreeId ? other.worktreeId === worktreeId
            : other.projectId === (target?.projectId ?? tab.projectId) || other.cwd === (target?.cwd ?? tab.cwd))))) {
        const snapshot: AgentWorktreeTrashTab = { ...snapshotTab(tab), worktreeId,
          ...(target ? { projectId: target.projectId, cwd: target.cwd, branch: target.branch } : {}),
          ...(entry?.target?.createdFrom ? { sourceBranch: entry.target.createdFrom } : {}),
        }
        if (projects?.trashAgentWorktree) {
          unavailableWorktrees.current.set(worktreeId, { ownerProjectId: tab.ownerProjectId, cwd: snapshot.cwd })
          let moved = false
          try {
            moved = await projects.trashAgentWorktree(tab.sourceCwd, worktreeId, snapshot)
          } finally {
            if (!moved) unavailableWorktrees.current.delete(worktreeId)
          }
          if (!moved) throw new Error(locale === 'zh-CN' ? '无法将 Worktree 移入回收站' : 'Could not move worktree to the recycle bin')
          onTrashChange?.()
        } else {
          throw new Error(locale === 'zh-CN' ? 'Worktree 回收站不可用' : 'The worktree recycle bin is unavailable')
        }
      }
      const current = scopesRef.current
      const latest = current[scopeKeyValue]
      const index = latest.tabs.findIndex((candidate) => candidate.id === id)
      if (index < 0) return
      const tabs = latest.tabs.filter((candidate) => candidate.id !== id)
      const activeId = latest.activeId === id ? latest.tabs[index + 1]?.id ?? latest.tabs[index - 1]?.id ?? LEGACY_ID : latest.activeId
      const next = { ...current, [scopeKeyValue]: { ...latest, tabs, activeId,
        ...(tabs.length ? {} : { detailActive: undefined }) } }
      preparations.current.delete(runtimeKey)
      persistScopes(next)
      scopesRef.current = next
      setScopes(next)
    } catch (error) {
      const target = preparations.current.get(runtimeKey)?.target
      if (target) updateTab(scopeKeyValue, id, {
        preparing: false, projectId: target.projectId, cwd: target.cwd, branch: target.branch, worktreeId: target.id,
        ...(target.createdFrom ? { sourceBranch: target.createdFrom, createdFrom: target.createdFrom } : {}),
      })
      onError?.(error)
    } finally {
      closingTabs.current.delete(runtimeKey)
    }
  }

  const status = (provider: HeadlessProvider) => cliPlugins?.find((plugin) => plugin.id === provider)
  const optionDisabled = (provider: HeadlessProvider) => {
    if (provider === 'grok-build') return !grokBuildReady
    // Without a registry there is no status to judge; every provider stays
    // selectable instead of treating PI differently from the rest.
    if (!cliPlugins) return false
    const plugin = status(provider)
    return !plugin?.installed || !plugin.enabled || !plugin.compatible || !plugin.ready
  }
  const handoffProviders = officialProviders.handoff.filter((provider) => (
    (provider === 'grok-build' || status(provider)?.available) && !optionDisabled(provider)
  ))
  const handoffTab = (scope: string, id: string, provider: HeadlessProvider) => {
    if (!handoffProviders.includes(provider)) return
    setScopes((current) => {
      const stored = current[scope]
      const tab = stored?.tabs.find((item) => item.id === id)
      if (!tab || tab.readOnly || tab.needsValidation || tab.provider === provider) return current
      const ordinals = stored.tabs.filter((item) => item.provider === provider && item.role === tab.role).map((item) => item.ordinal)
      const ordinal = tab.ordinal > 0 && ordinals.includes(tab.ordinal) ? Math.max(...ordinals) + 1 : tab.ordinal
      const next: HeadlessWorkspaceTab = {
        ...tab,
        provider,
        ordinal,
        resume: undefined,
        // Both roles start fresh native sessions. The tab ID still identifies the source.
        detachedHistory: tab.id.startsWith('history-') || undefined,
        handoffPendingResume: tab.role === 'bot' || undefined,
        initialSession: tab.role && tab.initialSession ? { ...tab.initialSession, resume: undefined } : undefined,
        hydrationError: undefined,
        runningModelRoute: undefined,
        codexModel: undefined,
        codexReasoningEffort: undefined,
        grokBuildModel: undefined,
      }
      return { ...current, [scope]: { ...stored, tabs: stored.tabs.map((item) => item === tab ? next : item) } }
    })
  }
  const unavailableDetail = (provider: HeadlessProvider): string => {
    if (provider === 'grok-build') return grokBuildReady ? '' : (locale === 'zh-CN' ? 'Grok Build 未就绪' : 'Grok Build is not ready')
    const plugin = status(provider)
    if (!plugin) return locale === 'zh-CN' ? '未读取到 CLI 状态' : 'CLI status is unavailable'
    if (!plugin.installed) return locale === 'zh-CN' ? '插件未安装' : 'Plugin is not installed'
    if (!plugin.enabled) return locale === 'zh-CN' ? '插件已禁用' : 'Plugin is disabled'
    if (!plugin.compatible) return locale === 'zh-CN' ? '插件与当前版本不兼容' : 'Plugin is incompatible with this build'
    if (!plugin.ready) {
      const issue = plugin.executableIssue
      const reason = issue === 'not-found' ? (locale === 'zh-CN' ? '未找到可执行文件' : 'executable not found')
        : issue === 'invalid-path' ? (locale === 'zh-CN' ? '可执行文件路径无效' : 'invalid executable path')
          : issue === 'cannot-run' ? (locale === 'zh-CN' ? '可执行文件无法运行' : 'executable cannot run')
            : issue === 'script-only' ? (locale === 'zh-CN' ? '只找到脚本，未找到 .exe' : 'only a script was found, not an .exe')
              : issue === 'override-invalid' ? (locale === 'zh-CN' ? '手动指定的路径无效' : 'the configured path is invalid')
                : (locale === 'zh-CN' ? 'CLI 未就绪' : 'CLI is not ready')
      return reason
    }
    return ''
  }
  const tabName = (tab: HeadlessWorkspaceTab) => {
    if (isProjectBot(tab, tab.ownerProjectId)) return t('projectBot.title')
    const provider = PROVIDER_NAMES[tab.provider] + (tab.role ? ' Bot' : '')
    // History tabs have ordinal 0; restored tabs keep their number even after
    // their transcript is hydrated, so two Bot tabs stay distinguishable.
    return tab.ordinal > 0 ? `${provider} ${tab.ordinal}` : provider
  }
  const allTabs = reconciledTrash ? Object.entries(scopes).flatMap(([scope, value]) =>
    value.tabs.filter((tab) => !tab.closed).map((tab) => ({ scope, tab }))) : []
  // Only swap the displayed page. Selection, persistence and hydration follow the committed panel.
  const preview = previewSession && allTabs.find(({ scope, tab }) =>
    scope === currentScope && tab.ownerProjectId === projectId && tab.initialSession === previewSession)?.tab
  // A tab opened as an archive has never accepted input. Keep its identity for on-demand reload.
  useEffect(() => {
    for (const { scope, tab } of allTabs) {
      if (tab.archiveOnly && tab.initialSession && tab !== selectedTab && tab !== preview) {
        updateTab(scope, tab.id, { initialSession: undefined, lastActivityAt: tabActivityTime(tab) })
      }
    }
  }, [allTabs, preview, selectedTab, updateTab])
  const showOverviewPage = overviewVisible && !preview
  const bottomTabs = allTabs.filter(({ scope }) => scope === currentScope || scope === projectBotScope)

  useLayoutEffect(() => {
    activeTabRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [cardsLayout, panelScope, panelId, bottomTabs.length])
  const hoverTimer = useRef<number | undefined>(undefined)
  const cancelTabPrefetch = useCallback(() => {
    window.clearTimeout(hoverTimer.current)
    hoverTimer.current = undefined
  }, [])
  useEffect(() => cancelTabPrefetch, [cancelTabPrefetch, currentScope, cardsLayout, visibleScope.activeId])

  const prefetchTab = (scope: string, tab: HeadlessWorkspaceTab, delay = 0) => {
    cancelTabPrefetch()
    if (tab.id === panelId || (!tab.resume && !isProjectBot(tab, tab.ownerProjectId)) || tab.initialSession) return
    const load = () => { void hydrateTab(scope, tab, true) }
    if (delay) hoverTimer.current = window.setTimeout(load, delay)
    else load()
  }
  const activeHistoryId = selectedTab && historyId(selectedTab)
  useLayoutEffect(() => { onActiveHistoryChange?.(activeHistoryId) }, [activeHistoryId, onActiveHistoryChange])
  useLayoutEffect(() => {
    onActiveProjectBotChange?.(projectBotFocused ? projectId : undefined)
  }, [onActiveProjectBotChange, projectBotFocused, projectId])

  const menuOptions = (bot: boolean) => {
    const providers = officialProviders.menu.filter(provider =>
      (provider !== 'grok-build' || window.prime?.grokBuild) && (provider !== 'pi' || status('pi')))
    return providers.map((provider) => ({
      value: provider,
      label: bot ? t(`bot.option.${provider}`) : PROVIDER_NAMES[provider],
      disabled: optionDisabled(provider),
      hint: optionDisabled(provider) ? provider === 'grok-build' ? t('settings.grokBuild.loginHint') : copy.unavailable : undefined,
    }))
  }
  const ordinaryScope = currentScope ? scopes[currentScope] : undefined
  const ordinaryProvider = ordinaryScope?.ordinaryProvider ?? defaultProvider
  const ordinaryRef = useRef<HeadlessBotWorkspaceHandle | null>(null)
  const creationMenus = (tab?: HeadlessWorkspaceTab, tabScope?: string) => {
    const provider = tab?.role === 'bot' ? tab.companionProvider ?? defaultProvider : tab?.provider ?? ordinaryProvider
    const bot = tab?.role === 'bot' ? tab.provider : undefined
    const projectBot = tab && isProjectBot(tab, tab.ownerProjectId)
    const targets = handoffProviders.filter((target) => target !== (bot ?? provider))
    const grokPicker = (tab: HeadlessWorkspaceTab) => {
      const key = tabScope
      const value = tab.grokBuildModel ?? ''
      const chinese = locale === 'zh-CN'
      const defaultLabel = chinese ? 'AIO 默认模型' : 'AIO default model'
      const selected = value ? grokCatalog.models.find(({ id }) => id === value)?.displayName ?? value : defaultLabel
      const status = grokCatalog.loading ? (chinese ? '正在加载模型…' : 'Loading models…')
        : grokCatalog.error ? (chinese ? '加载失败，重新打开可重试' : 'Loading failed. Reopen to retry')
          : (chinese ? '没有可用模型' : 'No models available')
      const options = grokCatalog.models.map(({ id, displayName, description }) => ({ value: id, label: displayName || id, hint: description ?? id }))
      return <div data-testid="headless-grok-build-model-picker"><MenuSelect compact
        label={tab.role === 'bot' ? (chinese ? 'Grok Build Bot 模型' : 'Grok Build Bot model') : (chinese ? 'Grok Build 模型' : 'Grok Build model')}
        icon={<BrainCircuit size={13} />} value={value}
        valueLabel={tab.running && (tab.runningModelRoute ?? '') !== value ? (chinese ? `下一轮：${selected}` : `Next turn: ${selected}`) : selected}
        disabled={!key || !grokBuildReady || !window.prime?.grokBuild?.listModels}
        groups={[{ key: 'models', options: [{ value: '', label: defaultLabel }, ...(options.length ? options : [{ value: 'status', label: status, disabled: true }])] }]}
        searchPlaceholder={chinese ? '搜索 Grok Build 模型…' : 'Search Grok Build models…'}
        emptySearchLabel={chinese ? '没有匹配模型' : 'No matching models'}
        onOpen={grokCatalog.refreshIfStale}
        onChange={(model) => { if (key) updateTab(key, tab.id, { grokBuildModel: model || undefined }) }}
      /></div>
    }
    const codexPicker = (role: 'ordinary' | 'bot') => {
      const projectRoot = tab?.sourceCwd ?? cwd
      const key = tabScope ?? currentScope
      const catalog = codexCatalog
      const models = catalog?.models ?? []
      const value = (tab ? tab.codexModel : visibleScope.codexModel) ?? ''
      const effort = tab ? tab.codexReasoningEffort : visibleScope.codexReasoningEffort
      const selectedModel = models.find((entry) => entry.model === value)
      const effortOptions = selectedModel?.supportedReasoningEfforts ?? []
      const name = (model: string) => models.find((entry) => entry.model === model)?.displayName ?? model
      const chinese = locale === 'zh-CN'
      const effortLabel = (item: string) => EFFORT_LABELS[item]?.[chinese ? 0 : 1] ?? item
      const selectedEffort = effort ?? selectedModel?.defaultReasoningEffort
      const saveModel = (codexModel: string, codexReasoningEffort?: string) => {
        if (!key) return
        if (tab) updateTab(key, tab.id, { codexModel, codexReasoningEffort })
        else setScopes((current) => ({
          ...current,
          [key]: { ...(current[key] ?? { tabs: [], activeId: LEGACY_ID }), codexModel, codexReasoningEffort },
        }))
      }
      const defaultLabel = chinese ? '沿用 Codex 默认模型' : 'Use Codex default'
      const catalogStatus = catalog?.loading ? (chinese ? '正在加载模型…' : 'Loading models…')
        : catalog?.error ? (chinese ? '加载失败，重新打开可重试' : 'Loading failed. Reopen to retry')
          : (chinese ? '没有可用模型' : 'No models available')
      const options = models.map((model) => ({
        value: model.model,
        label: model.displayName,
        hint: model.isDefault ? (chinese ? 'Codex 推荐默认模型' : 'Codex recommended default') : model.description ?? model.model,
      }))
      const running = tab?.running ? tab.runningModelRoute : undefined
      const selectedLabel = value ? name(value) : defaultLabel
      return <><div data-testid="headless-codex-model-picker"><MenuSelect compact
        label={role === 'bot' ? (chinese ? 'Codex Bot 模型' : 'Codex Bot model') : (chinese ? 'Codex 模型' : 'Codex model')}
        icon={<BrainCircuit size={13} />} value={value}
        valueLabel={tab?.running && (running ?? '') !== value ? (chinese ? `下一轮：${selectedLabel}` : `Next turn: ${selectedLabel}`) : selectedLabel}
        disabled={!key || !projectRoot || !window.prime?.headless?.listCodexModels}
        groups={[{ key: 'models', options: options.length ? options : [{ value: '', label: catalogStatus, disabled: true }] }]}
        searchPlaceholder={chinese ? '搜索 Codex 模型…' : 'Search Codex models…'}
        emptySearchLabel={chinese ? '没有匹配模型' : 'No matching models'}
        onOpen={catalog.refreshIfStale}
        onChange={(model) => {
          const next = models.find((entry) => entry.model === model)
          const nextEffort = next?.supportedReasoningEfforts?.some((item) => item.reasoningEffort === effort)
            ? effort : next?.defaultReasoningEffort
          saveModel(model, nextEffort)
        }}
      /></div>
        <div data-testid="headless-codex-effort-picker"><MenuSelect compact
          label={chinese ? 'Codex 思考强度' : 'Codex reasoning effort'}
          icon={<SlidersHorizontal size={13} />}
          value={selectedEffort ?? ''}
          valueLabel={selectedEffort ? effortLabel(selectedEffort) : (chinese ? '思考强度' : 'Reasoning')}
          disabled={!key || !effortOptions.length}
          groups={[{ key: 'effort', options: effortOptions.map((item) => ({
            value: item.reasoningEffort, label: effortLabel(item.reasoningEffort), hint: item.description,
          })) }]}
          onChange={(nextEffort) => saveModel(value, nextEffort)}
        /></div></>
    }
    return <div className="headless-workspace-tabs__menus">
      <div data-testid="headless-new-runtime"><MenuSelect compact label={copy.ordinary} icon={<SquareTerminal size={13} />}
        value={provider ?? ''} valueLabel={provider ? PROVIDER_NAMES[provider] : '—'}
        disabled={!currentScope} groups={[{ key: 'runtime', options: cliFrequency.rankOptions(menuOptions(false)) }]}
        onChange={(value) => { cliFrequency.countSelection(value); openTab(value as HeadlessProvider) }} /></div>
      {tab?.provider === 'grok-build' && !tab.role ? grokPicker(tab)
        : provider === 'codex' && !tab?.role ? codexPicker('ordinary') : renderModelPicker?.(provider, 'ordinary', !currentScope, tab && !tab.role && tab.running ? tab.runningModelRoute : undefined, Boolean(tab?.role))}
      <div data-testid="headless-new-bot"><MenuSelect compact label={copy.bot} icon={<Bot size={13} />}
        value={bot ?? 'none'} valueLabel={t(`bot.option.${bot ?? 'none'}`)}
        disabled={!currentScope || Boolean(projectBot && (tab?.submitted || tab?.running || tab?.handoffPendingResume))}
        groups={[{ key: 'bot', options: botFrequency.rankOptions([...menuOptions(true), ...(!projectBot ? [{ value: 'none', label: t('bot.option.none') }] : [])]) }]}
        onChange={(value) => {
          botFrequency.countSelection(value)
          if (projectBot && tabScope && value !== 'none') {
            if (value !== tab.provider) updateTab(tabScope, tab.id, { provider: value as HeadlessProvider, resume: undefined })
          } else if (value !== 'none') {
            openTab(value as HeadlessProvider, 'bot')
          } else if (bot) {
            select([...visibleScope.tabs].reverse().find((candidate) => candidate.provider === bot && !candidate.role)?.id ?? LEGACY_ID)
          }
        }} /></div>
      {bot === 'grok-build' && tab ? grokPicker(tab)
        : bot === 'codex' ? codexPicker('bot') : renderModelPicker?.(bot, 'bot', !currentScope || !bot, tab?.role === 'bot' && tab.running ? tab.runningModelRoute : undefined)}
      {(tab || (legacyAgent && provider && currentScope)) && <div data-testid={bot ? 'headless-bot-handoff' : 'headless-agent-handoff'}>
        <MenuSelect compact align="end" icon={<ArrowRightLeft size={13} />}
          label={locale === 'zh-CN' ? '交接给其他 Agent' : 'Hand off to another Agent'}
          value="" valueLabel={locale === 'zh-CN' ? '交接' : 'Hand off'}
          disabled={tab?.readOnly || tab?.needsValidation || tab?.preparing || Boolean(tab?.preparationError || tab?.hydrationError) || !targets.length}
          groups={[{ key: 'handoff', options: targets.map((value) => ({ value, label: PROVIDER_NAMES[value] })) }]}
          onChange={(value) => {
            if (isHeadlessProvider(value) && targets.includes(value)) {
              const workspace = tab && tabScope ? workspaceRefs.current.get(runtimeTabKey(tabScope, tab.id)) : ordinaryRef.current
              workspace?.requestHandoff(value)
            }
          }} />
      </div>}
    </div>
  }

  const projectTabs = cardsLayout && projectId ? allTabs.filter(({ tab }) => tab.ownerProjectId === projectId) : []
  const focusedTitle = selectedTab
    ? (isProjectBot(selectedTab, selectedTab.ownerProjectId) ? tabName(selectedTab) : selectedTab.initialSession?.title || tabName(selectedTab))
    : legacyTitle ?? copy.conversation
  const history = historyActivity?.projectId === projectId ? historyActivity?.summaries : undefined
  const legacyExchange = overviewVisible && legacyTitle ? latestExchange(legacyMessages) : undefined
  const overviewEntries: HeadlessWorkspaceOverviewEntry[] = [
    ...(legacyTitle ? [{ id: LEGACY_ID, title: legacyExchange?.input || legacyTitle, preview: legacyExchange?.preview, branch, cwd, lastActivityAt: activityTimestamp(legacyUpdatedAt), onOpen: () => select(LEGACY_ID) }] : []),
    ...projectTabs.map(({ scope, tab }) => {
      const id = runtimeTabKey(scope, tab.id)
      const summary = history?.get(id)
      const exchange = latestExchange(tab.initialSession?.messages)
      const input = tab.lastUserInput || exchange?.input || tab.initialSession?.lastUserInput || summary?.lastUserInput
      const live = hoveredExchange?.id === id && hoveredExchange.input === input ? hoveredExchange.preview : undefined
      return {
        id,
        title: isProjectBot(tab, tab.ownerProjectId) ? tabName(tab) : input || tab.initialSession?.title || tabName(tab),
        preview: live || (exchange?.input === input ? exchange?.preview : input),
        agent: tabName(tab),
        branch: tab.branch ?? tab.sourceBranch,
        cwd: tab.cwd,
        running: tab.running,
        pendingStart: tab.pendingStart,
        unsent: tab.submitted === false,
        lastActivityAt: tabActivityTime(tab) ?? activityTimestamp(summary?.updatedAt),
        onPrefetch: () => {
          const current = latestExchange(workspaceRefs.current.get(id)?.latestMessages())
          if (current) setHoveredExchange({ id, ...current })
          if (!current && tab.resume && !tab.initialSession) void hydrateTab(scope, tab, true)
        },
        onOpen: () => {
          select(tab.id, scope)
          void hydrateTab(scope, tab)
        },
        onClose: () => { void close(scope, tab.id) },
      }
    }),
  ]
  overviewEntries.sort((left, right) => (right.lastActivityAt ?? 0) - (left.lastActivityAt ?? 0))

  const gridLabel = locale === 'zh-CN' ? '平铺卡片' : 'Grid'
  const tabsLabel = locale === 'zh-CN' ? '底部标签' : 'Tabs'
  // The WebView clock survives project changes and workspace remounts.
  const [showLayoutSwitch, setShowLayoutSwitch] = useState(() => performance.now() < LAYOUT_SWITCH_STARTUP_MS)
  useEffect(() => {
    if (!showLayoutSwitch) return
    const timer = window.setTimeout(() => setShowLayoutSwitch(false), Math.ceil(LAYOUT_SWITCH_STARTUP_MS - performance.now()))
    return () => window.clearTimeout(timer)
  }, [showLayoutSwitch])
  const layoutSwitch = showLayoutSwitch && onCardsLayoutChange && (
    <div className="headless-workspace-overview__layout" role="group" aria-label={locale === 'zh-CN' ? '会话布局' : 'Session layout'}>
      <button type="button" aria-label={gridLabel} title={gridLabel} aria-pressed={cardsLayout} onClick={() => !cardsLayout && onCardsLayoutChange(true)}>
        <Grid2X2 size={14} />
      </button>
      <button type="button" aria-label={tabsLabel} title={tabsLabel} aria-pressed={!cardsLayout} onClick={() => cardsLayout && onCardsLayoutChange(false)}>
        <PanelBottom size={15} />
      </button>
    </div>
  )

  return <section className="headless-workspace-tabs" data-testid="headless-workspace-tabs" data-cards-view={cardsLayout ? showOverviewPage ? 'overview' : 'detail' : undefined}>
    {cardsLayout && <div className="headless-workspace-tabs__overview" hidden={!showOverviewPage}><HeadlessWorkspaceOverview
      key={projectId}
      locale={locale}
      visible={showOverviewPage}
      entries={overviewEntries}
    >{layoutSwitch}</HeadlessWorkspaceOverview></div>}
    {cardsLayout && !showOverviewPage && <header className="headless-workspace-tabs__detail">
      <button type="button" className="button button--compact" onClick={showOverview}>
        <ArrowLeft size={14} aria-hidden="true" />
        {locale === 'zh-CN' ? '返回会话总览' : 'Back to sessions'}
      </button>
      <strong title={preview?.initialSession?.title ?? focusedTitle}>{preview?.initialSession?.title ?? focusedTitle}</strong>
    </header>}
    {!cardsLayout && layoutSwitch && <div className="headless-workspace-overview__actions">{layoutSwitch}</div>}
    {!cardsLayout && (legacyTitle || bottomTabs.length) ? <header className="headless-workspace-tabs__bar">
      <div className="headless-workspace-tabs__list" role="tablist" aria-label={copy.conversation}>
        {legacyTitle ? <div className={legacyVisible ? 'headless-workspace-tab is-active' : 'headless-workspace-tab'}>
          <button ref={legacyVisible ? activeTabRef : undefined} type="button" role="tab" aria-selected={legacyVisible} onClick={() => select(LEGACY_ID)}>{legacyTitle}</button>
        </div> : null}
        {bottomTabs.map(({ scope, tab }) => <div className={panelId === tab.id ? 'headless-workspace-tab is-active' : 'headless-workspace-tab'} key={tab.id} data-provider={tab.provider} data-role={tab.role ?? 'ordinary'} data-worktree-id={tab.worktreeId}>
          <button ref={panelId === tab.id ? activeTabRef : undefined} type="button" role="tab" aria-label={tabName(tab)} title={[tab.branch, tab.cwd, tab.worktreeId ? `worktree ${tab.worktreeId}` : undefined].filter(Boolean).join(' | ') || undefined} aria-selected={panelId === tab.id}
            onPointerEnter={(event) => { if (event.pointerType === 'mouse' || event.pointerType === 'pen') prefetchTab(scope, tab, 60) }}
            onPointerLeave={cancelTabPrefetch}
            onFocus={() => prefetchTab(scope, tab)}
            disabled={tab === preview} onClick={() => select(tab.id, scope)}>
            {tabName(tab)}
            {tab.running ? <span className="headless-workspace-tab__running" title={copy.running} aria-hidden="true" /> : null}
            {tab.branch ? <small>{tab.branch.split('/').at(-1)}</small> : null}
          </button>
          <button type="button" className="headless-workspace-tab__close" aria-label={(tab.running && !isProjectBot(tab, tab.ownerProjectId) ? copy.cancelClose : copy.close).replace('{name}', tabName(tab))} onClick={() => void close(scope, tab.id)}><X size={11} /></button>
        </div>)}
      </div>
    </header> : null}
    <div className="headless-workspace-tabs__pages">
      <div className="headless-workspace-tabs__page" data-headless-tab={LEGACY_ID} hidden={!!preview || !legacyVisible}>{legacy(legacyVisible, creationMenus(), visibleScope.codexModel, visibleScope.codexReasoningEffort, {
        ref: (value) => { ordinaryRef.current = value },
        choice: ordinaryProvider ?? 'none',
        initialResume: ordinaryScope?.ordinaryResume,
        onResumeChange: (resume) => {
          if (!currentScope || !ordinaryScope?.ordinaryProvider) return
          setScopes((current) => {
            const scope = current[currentScope]
            if (scope?.ordinaryProvider !== ordinaryProvider || scope.ordinaryResume === resume) return current
            return { ...current, [currentScope]: { ...scope, ordinaryResume: resume } }
          })
        },
        available: Boolean(ordinaryProvider && !optionDisabled(ordinaryProvider)),
        handoffProviders: handoffProviders.filter((target) => target !== ordinaryProvider),
        onBotHandoff: (target) => {
          if (!currentScope || !handoffProviders.includes(target)) return
          setScopes((current) => ({ ...current, [currentScope]: {
            ...(current[currentScope] ?? { tabs: [], activeId: LEGACY_ID }), ordinaryProvider: target, ordinaryResume: undefined,
          } }))
        },
      })}</div>
      {allTabs.map(({ scope, tab }) => <div className="headless-workspace-tabs__page" data-headless-tab={tab.id} key={runtimeTabKey(scope, tab.id)}
        hidden={preview ? preview !== tab : scope !== panelScope || panelId !== tab.id}
        inert={preview === tab || undefined} aria-busy={preview === tab || undefined}>
        {tab.preparationError && <button className="button button--compact" type="button" onClick={() => {
          const entry = preparations.current.get(runtimeTabKey(scope, tab.id))
          if (!entry) return
          updateTab(scope, tab.id, { preparing: true, preparationError: undefined })
          entry.pending = prepareTab(tab.id, entry)
        }}>{locale === 'zh-CN' ? '重试创建会话' : 'Retry session creation'}</button>}
        {tab.hydrationError && <div role="alert" className="headless-bot-workspace__error">
          {tab.hydrationError} <button type="button" onClick={() => {
            updateTab(scope, tab.id, { hydrationError: undefined })
            void hydrateTab(scope, { ...tab, hydrationError: undefined })
          }}>{locale === 'zh-CN' ? '重新读取会话' : 'Retry session history'}</button>
        </div>}
        {(tab.archiveOnly && !tab.initialSession) || (isProjectBot(tab, tab.ownerProjectId) && !tab.historyChecked)
          ? !tab.hydrationError && <p role="status">{t('sidebar.sessionHistory.loading')}</p>
          : <HeadlessBotWorkspace
          readOnly={tab.readOnly}
          needsValidation={tab.needsValidation}
          onRecoverWorktree={tab.readOnly && tab.recoverySessionId ? () => recoverWorktree(scope, tab) : undefined}
          onRequestWorktree={canRequestWorktree(tab) ? (baseBranch) => requestWorktree(scope, tab, baseBranch) : undefined}
          onReplaceWorktree={tab.role === 'bot' && tab.worktreeId && !tab.readOnly && !tab.needsValidation && !isProjectBot(tab, tab.ownerProjectId)
            ? (baseBranch) => replaceWorktree(scope, tab, baseBranch) : undefined}
          key={isProjectBot(tab, tab.ownerProjectId) ? tab.initialSession?.id : undefined}
          skills={skills} onEnableSkill={onEnableSkill}
          ref={(value) => {
            const key = runtimeTabKey(scope, tab.id)
            if (value) workspaceRefs.current.set(key, value)
            else workspaceRefs.current.delete(key)
          }}
          tabId={tab.id}
          onMessageAccepted={(lastUserInput) => updateTab(scope, tab.id, { submitted: true, lastActivityAt: Date.now(), lastUserInput })}
          preparing={tab.preparing}
          preparationError={tab.preparationError}
          projectId={tab.preparing || tab.preparationError ? undefined : tab.projectId}
          cwd={tab.preparing || tab.preparationError ? undefined : tab.cwd}
          ownerProjectId={tab.ownerProjectId}
          sourceCwd={tab.sourceCwd}
          worktreeId={tab.worktreeId}
          sourceBranch={tab.sourceBranch}
          createdFrom={tab.readOnly ? undefined : tab.createdFrom}
          choice={tab.provider}
          model={tab.provider === 'grok-build' ? tab.grokBuildModel
            : tab.provider === 'codex' ? tab.codexModel : getModelRoute?.(tab.provider)}
          codexReasoningEffort={tab.codexReasoningEffort}
          resolveModelRoute={resolveModelRoute}
          role={tab.role ?? 'ordinary'}
          botPicker={creationMenus(tab, scope)}
          initialSession={tab.initialSession}
          initialResume={tab.resume}
          botConversationId={tab.botConversationId}
          onBotHandoff={(target) => handoffTab(scope, tab.id, target)}
          handoffProviders={handoffProviders.filter((provider) => provider !== tab.provider)}
          onBotConversationIdChange={(botConversationId) => {
            if (!isProjectBot(tab, tab.ownerProjectId) && botConversationId !== tab.botConversationId) updateTab(scope, tab.id, { botConversationId })
          }}
          onResumeChange={(resume) => setScopes((current) => {
            const stored = current[scope]
            if (!stored) return current
            const tabs = stored.tabs.map((item) => item.id === tab.id && item.provider === tab.provider
              ? { ...item, resume, handoffPendingResume: undefined }
              : item)
            return { ...current, [scope]: { ...stored, tabs } }
          })}
          available={!optionDisabled(tab.provider)}
          unavailableDetail={unavailableDetail(tab.provider)}
          messageEnterAction={messageEnterAction}
          preview={preview === tab}
          visible={preview !== tab && scope === panelScope && panelId === tab.id}
          onRunningChange={(running, route, pending) => setRunning(scope, tab.id, running, route, pending)}
          onOpenFileLink={onOpenFileLink}
          onOpenOriginalSession={isProjectBot(tab, tab.ownerProjectId) ? async (sessionId, resultCwd) => {
            for (const [targetScope, value] of Object.entries(scopesRef.current)) {
              const target = value.tabs.find((candidate) => historyId(candidate) === sessionId
                || candidate.initialSession?.id === sessionId)
              if (!target || target.closed || target.readOnly || target.role !== 'bot' || target.ownerProjectId !== tab.ownerProjectId
                || (resultCwd && resultCwd !== target.cwd) || isProjectBot(target, tab.ownerProjectId)) continue
              select(target.id, targetScope)
              void hydrateTab(targetScope, target)
              return true
            }
            const session = await window.prime?.headless?.readSession?.(tab.ownerProjectId, sessionId)
            if (!session || session.id !== sessionId || session.role !== 'bot' || !session.resume
              || session.projectId !== tab.ownerProjectId || session.cwd !== tab.sourceCwd
              || (resultCwd && resultCwd !== session.cwd) || isProjectBot(session, tab.ownerProjectId)
              || !scopesRef.current[scope]?.tabs.some(candidate => candidate.id === tab.id && !candidate.closed)) return false
            return restoreSession(session, tab.sourceCwd, tab.ownerProjectId)
          } : undefined}
        />}
      </div>)}
    </div>
  </section>
})
