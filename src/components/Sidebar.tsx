import {
  Archive,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Download,
  EyeOff,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderTree,
  LoaderCircle,
  MessageCircleQuestion,
  NotebookPen,
  PackageOpen,
  PanelLeftClose,
  MoreHorizontal,
  Search,
  SquarePen,
  Terminal as TerminalIcon,
  Trash2,
  WandSparkles,
} from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from 'react'
import type { AgentWorktreeTrashEntry, AppMeta, AppUpdateState, CodingCliPluginStatus, HarnessId, HeadlessJob, HeadlessSessionSummary, ProjectRecord, SessionRecord, TerminalAgent, TerminalRestoreEntry, WorkspaceView } from '@/types/api'
import { formatRelative } from '@/lib/data'
import { HARNESS_PRODUCT_NAMES, HARNESS_SHORT_NAMES } from '@/lib/harness'
import { useI18n, type MessageKey } from '@/lib/i18n'
import { shortcutLabel } from '@/lib/platform-shortcuts'
import { isProjectBot } from '@/lib/project-bot'
import { sessionAttentionSignature } from '@/app/session-attention'
import { AppMark, DevCorner, IconButton, Modal, OmpMark, useFocusTrap } from './ui'
import { ProjectCategoryRow } from './ProjectCategoryTree'
import { ProjectMemoryDialog } from './ProjectMemoryDialog'
import {
  buildProjectCategoryTree,
  categoryDescendantIds,
  deleteProjectCategory,
  filterProjectCategoryTree,
  flattenProjectCategoryTree,
  normalizeProjectCategoryName,
  readProjectCategoryState,
  writeProjectCategoryState,
  type ProjectCategory,
} from '@/lib/project-categories'

export interface SidebarProps {
  projects: ProjectRecord[]
  sessions: SessionRecord[]
  catalogLoading?: boolean
  activeProjectId?: string
  activeSessionId?: string
  activeView: WorkspaceView
  activeHarness?: HarnessId
  harnesses?: AppMeta['harnesses'] | null
  clearedAttention?: Record<string, string>
  cliPlugins?: readonly CodingCliPluginStatus[]
  terminalSessions?: Readonly<Record<string, readonly TerminalRestoreEntry[]>>
  headlessSessions?: Readonly<Record<string, readonly HeadlessSessionSummary[]>>
  trashedWorktrees?: readonly AgentWorktreeTrashEntry[]
  busyHeadlessProjects?: ReadonlySet<string>
  runningHeadlessJobs?: readonly HeadlessJob[]
  pendingHeadlessSession?: HeadlessSessionSummary
  activeHeadlessSessionId?: string
  activeProjectBotOwnerId?: string
  onOpenProjectBot?(project: ProjectRecord): void
  pendingTerminalRestores?: ReadonlySet<string>
  expandedHistoryProjects?: ReadonlySet<string>
  pendingHistoryProjects?: ReadonlySet<string>
  onToggleSessionHistory?(projectId: string): void
  updateState?: AppUpdateState
  onUpdateAction?(): void | Promise<void>
  onSelectHarness?(harness: HarnessId): void
  onSelectProject(project: ProjectRecord): void
  onOpenProjectFolder?(project: ProjectRecord): void
  onWarmProjectHistory?(projectId: string): void
  onCloseProjects?(projectIds: string[]): void
  onSelectSession(session: SessionRecord): void
  onManageCliPlugin?(pluginId: TerminalAgent): void
  onRestoreTerminal?(project: ProjectRecord, entry: TerminalRestoreEntry): void
  onOpenHeadlessSession?(session: HeadlessSessionSummary): void
  onNavigate(view: WorkspaceView): void
  onNewSession(project?: ProjectRecord): void
  onAddProject(): void
  onRemoveProject(project: ProjectRecord): void
  onClose?(): void
  onOpenPalette(): void
 onRenameSession(session: SessionRecord, title: string): Promise<void>
  onArchiveSession(session: SessionRecord): Promise<void>
  overlay?: boolean
  platform?: NodeJS.Platform
}

const statusLabelKey: Record<SessionRecord['status'], MessageKey> = {
  idle: 'sidebar.status.idle', running: 'sidebar.status.running', waiting: 'sidebar.status.waiting', complete: 'sidebar.status.finished', failed: 'sidebar.status.failed', unknown: 'sidebar.status.unknown',
}

export const SIDEBAR_SESSION_LIMIT = 7
export const SIDEBAR_HISTORY_STATE_KEY = 'aio.sidebar-history.v1'

interface SidebarHistoryState {
  expandedProjectIds: string[]
  visibleSessionLimits: Record<string, number>
}

const EMPTY_SIDEBAR_HISTORY_STATE: SidebarHistoryState = { expandedProjectIds: [], visibleSessionLimits: {} }

export function readSidebarHistoryState(): SidebarHistoryState {
  if (typeof window === 'undefined') return EMPTY_SIDEBAR_HISTORY_STATE
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(SIDEBAR_HISTORY_STATE_KEY) ?? 'null')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return EMPTY_SIDEBAR_HISTORY_STATE
    const value = parsed as Record<string, unknown>
    const expandedProjectIds = Array.isArray(value.expandedProjectIds)
      ? [...new Set(value.expandedProjectIds.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 512))].slice(0, 500)
      : []
    const limits = value.visibleSessionLimits
    const visibleSessionLimits = limits && typeof limits === 'object' && !Array.isArray(limits)
      ? Object.fromEntries(Object.entries(limits).filter(([id, limit]) => id.length > 0 && id.length <= 512
        && typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= SIDEBAR_SESSION_LIMIT && limit <= 10_000).slice(0, 500))
      : {}
    return { expandedProjectIds, visibleSessionLimits }
  } catch {
    return EMPTY_SIDEBAR_HISTORY_STATE
  }
}

export function writeSidebarHistoryState(update: Partial<SidebarHistoryState>): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(SIDEBAR_HISTORY_STATE_KEY, JSON.stringify({ ...readSidebarHistoryState(), ...update }))
  } catch {}
}

export interface SidebarIndexStats {
  projectPaths: number
  sessionScans: number
}

export function indexSidebarSessions(
  projects: ProjectRecord[],
  sessions: SessionRecord[],
  stats?: SidebarIndexStats,
): { activeSessions: SessionRecord[]; sessionsByProject: Map<string, SessionRecord[]> } {
  const activeSessions: SessionRecord[] = []
  const owners = new Map<string, string[]>()
  const sessionsByProject = new Map(projects.map((project) => [project.id, [] as SessionRecord[]]))
  for (const project of projects) for (const path of new Set([project.path, ...project.folders])) {
    if (stats) stats.projectPaths += 1
    const entries = owners.get(path) ?? []
    entries.push(project.id)
    owners.set(path, entries)
  }
  for (const session of sessions) {
    if (stats) stats.sessionScans += 1
    if (session.archived) continue
    activeSessions.push(session)
    for (const projectId of owners.get(session.projectPath) ?? []) sessionsByProject.get(projectId)?.push(session)
  }
  const compareByLastUserMessage = (left: SessionRecord, right: SessionRecord) => {
    const difference = Date.parse(right.lastUserMessageAt ?? right.createdAt) - Date.parse(left.lastUserMessageAt ?? left.createdAt)
    return difference || right.createdAt.localeCompare(left.createdAt) || left.filePath.localeCompare(right.filePath)
  }
  activeSessions.sort(compareByLastUserMessage)
  for (const projectSessions of sessionsByProject.values()) projectSessions.sort(compareByLastUserMessage)
  return { activeSessions, sessionsByProject }
}

export function boundedSidebarSessions(sessions: SessionRecord[]): SessionRecord[] {
  return sessions.slice(0, SIDEBAR_SESSION_LIMIT)
}


function SessionStatusMark({ status, attention }: { status: SessionRecord['status']; attention: boolean }) {
  const { t } = useI18n()
  const title = status === 'failed' && !attention ? t('sidebar.status.failedCleared') : t(statusLabelKey[status])
  if (status === 'running') return <span className="session-status-mark session-status-mark--running" title={t(statusLabelKey[status])}><span /></span>
  if (status === 'waiting') return <span className="session-status-mark session-status-mark--waiting" title={t(statusLabelKey[status])}><MessageCircleQuestion size={12} /></span>
  if (status === 'complete') return <span className="session-status-mark session-status-mark--complete" title={t(statusLabelKey[status])}><CheckCircle2 size={12} /></span>
  return <span className={`session-status-mark session-status-mark--${status}`} title={title}><span /></span>
}

const HARNESS_MARKS: Record<HarnessId, (props: { size?: number }) => ReactElement> = { omp: OmpMark }
const TERMINAL_AGENT_NAMES: Record<TerminalRestoreEntry['agent'], string> = { omp: 'OMP', claude: 'Claude Code', codex: 'Codex', pi: 'PI' }

function terminalAgentName(plugins: ReadonlyMap<CodingCliPluginStatus['id'], CodingCliPluginStatus>, agent: TerminalAgent): string {
  return plugins.get(agent)?.name ?? TERMINAL_AGENT_NAMES[agent]
}

function headlessAgentName(plugins: ReadonlyMap<CodingCliPluginStatus['id'], CodingCliPluginStatus>, session: HeadlessSessionSummary): string {
  const provider = session.pluginId === 'grok-build' ? 'Grok Build' : session.pluginId === 'pi' ? 'PI' : terminalAgentName(plugins, session.pluginId)
  return session.role === 'bot' ? `${provider} Bot` : provider
}

function normalizedRuntimePath(path: string, platform: NodeJS.Platform): string {
  const normalized = path.replaceAll('\\', '/').replace(/\/+$/, '')
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

function trashSessionKey(projectId: string, cwd: string, platform: NodeJS.Platform): string {
  return `${projectId}\0${normalizedRuntimePath(cwd, platform)}`
}

function runningHistoryId(job: HeadlessJob, history: HeadlessSessionSummary[], platform: NodeJS.Platform) {
  // A replay may request the root Bot's ID while the host binds a new worktree Bot.
  const conversation = job.botConversationId ?? job.requestedBotConversationId
  const candidates = history.filter(row => row.pluginId === job.pluginId && row.role === job.role
    && (!job.cwd || normalizedRuntimePath(job.cwd, platform) === normalizedRuntimePath(row.cwd, platform))
    && (!conversation || !row.botConversationId || row.botConversationId === conversation))
  const resume = job.resume
  const matches = resume
    ? candidates.filter(row => job.pluginId === 'omp'
      ? row.resume && normalizedRuntimePath(resume, platform) === normalizedRuntimePath(row.resume, platform)
      : resume === row.resume || (!row.resume && row.id === `coding:${resume}`))
    : conversation ? candidates.filter(row => row.botConversationId === conversation)
      : job.cwd ? candidates : []
  return matches.length === 1 ? matches[0].id : undefined
}
const NO_PENDING_TERMINAL_RESTORES: ReadonlySet<string> = new Set()

function HarnessMark({ harness, size }: { harness: HarnessId; size: number }) {
  const Mark = HARNESS_MARKS[harness]
  return <Mark size={size} />
}

type Translate = (key: MessageKey, values?: Record<string, string | number>) => string

function updateControlCopy(state: AppUpdateState, t: Translate): { label: string; title: string } {
  const version = state.version ? ` ${state.version}` : ''
  switch (state.phase) {
    case 'checking': return { label: t('sidebar.update.checking.label'), title: t('sidebar.update.checking.title') }
    case 'available': return { label: t('sidebar.update.download.label', { version }), title: t('sidebar.update.download.title', { version }) }
    case 'downloading': return {
      label: state.percent === undefined ? t('sidebar.update.downloading.label', { version }) : t('sidebar.update.downloading.labelPercent', { version, percent: state.percent }),
      title: t('sidebar.update.downloading.title', { version }),
    }
    case 'downloaded': return { label: t('sidebar.update.downloaded.label', { version }), title: t('sidebar.update.downloaded.title', { version }) }
    case 'not-available': return { label: t('sidebar.update.notAvailable.label'), title: t('sidebar.update.notAvailable.title') }
    case 'error': return { label: t('sidebar.update.error.label', { version }), title: state.message ?? t('sidebar.update.error.title') }
    case 'unsupported': return { label: t('sidebar.update.unsupported.label'), title: state.message ?? t('sidebar.update.unsupported.title') }
    default: return { label: t('sidebar.update.default.label'), title: t('sidebar.update.default.title') }
  }
}

/** Announced without the percentage so progress ticks do not spam assistive tech. */
function updateAnnouncement(state: AppUpdateState, t: Translate): string {
  const version = state.version ? ` ${state.version}` : ''
  switch (state.phase) {
    case 'available': return t('sidebar.update.announce.available', { version })
    case 'downloading': return t('sidebar.update.announce.downloading', { version })
    case 'downloaded': return t('sidebar.update.announce.downloaded', { version })
    case 'error': return t('sidebar.update.announce.error', { detail: state.message ?? t('common.tryAgain') })
    default: return ''
  }
}

function updateConfirmCopy(state: AppUpdateState, t: Translate): { title: string; body: string } {
  if (state.phase === 'downloaded') return {
    title: t('sidebar.update.confirmRestart.title'),
    body: t('sidebar.update.confirmRestart.body'),
  }
  return {
    title: t('sidebar.update.confirmDownload.title'),
    body: t('sidebar.update.confirmDownload.body'),
  }
}

/** Manual "Check for Updates…" already lives in the app menu, so the sidebar control only needs to surface a concrete update to act on. */
function hasVisibleUpdate(state: AppUpdateState): boolean {
  return state.phase === 'available' || state.phase === 'downloading' || state.phase === 'downloaded'
    || (state.phase === 'error' && Boolean(state.version))
}

async function copySidebarText(id: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(id)
      return
    } catch {
      // Fall back to the document copy command when clipboard permission is unavailable.
    }
  }
  const input = document.createElement('textarea')
  input.value = id
  input.style.position = 'fixed'
  input.style.opacity = '0'
  document.body.append(input)
  input.select()
  const copied = document.execCommand('copy')
  input.remove()
  if (!copied) throw new Error('Copy is unavailable')
}

function PairingDialog({ project, onClose }: { project: ProjectRecord; onClose(): void }) {
  const { t } = useI18n()
  const [pending, setPending] = useState(false)
  const [owners, setOwners] = useState<{ ownerId: string; tasks: string[] }[]>([])
  const [ownerId, setOwnerId] = useState('')
  const [pair, setPair] = useState<{ code: string; expiresAt: string }>()
  const [status, setStatus] = useState('')
  useEffect(() => {
    let active = true
    window.prime.projects.listPairingOwners?.(project.id).then(
      rows => { if (active) setOwners(rows) },
      () => { if (active) setStatus(t('sidebar.pair.error')) },
    )
    return () => { active = false }
  }, [project.id, t])
  useEffect(() => {
    if (!pair) return
    const timer = window.setTimeout(() => {
      setPair(undefined)
      setStatus('')
    }, Date.parse(pair.expiresAt) - Date.now())
    return () => window.clearTimeout(timer)
  }, [pair])

  async function run(action: 'issue' | 'revoke' | 'copy') {
    setPending(true)
    setStatus('')
    try {
      const projects = window.prime.projects
      if (!projects.issuePairingCode || !projects.revokePairings) throw new Error('CLI pairing is unavailable')
      if (action === 'issue') {
        setPair(ownerId ? await projects.issuePairingCode(project.id, ownerId) : await projects.issuePairingCode(project.id))
      }
      if (action === 'revoke') {
        await projects.revokePairings(project.id)
        setPair(undefined)
        setStatus(t('sidebar.pair.revoked'))
      }
      if (action === 'copy' && pair) {
        await copySidebarText(pair.code)
        setStatus(t('common.copied'))
      }
    } catch {
      setStatus(t('sidebar.pair.error'))
    } finally {
      setPending(false)
    }
  }

  return <Modal title={t('sidebar.pair.title')} onClose={onClose} footer={<>
    <button type="button" className="button button--danger" disabled={pending} onClick={() => void run('revoke')}>{t('sidebar.pair.revoke')}</button>
    <button type="button" className="button" onClick={onClose}>{t('common.close')}</button>
    <button type="button" className="button button--primary" disabled={pending} onClick={() => void run(pair ? 'copy' : 'issue')}>{pair ? t('common.copy') : t('sidebar.pair.issue')}</button>
  </>}>
    <p>{t('sidebar.pair.info', { path: project.primaryFolder })}</p>
    {!pair ? <label className="field">
      <span>{t('sidebar.pair.owner')}</span>
      <select value={ownerId} disabled={pending} onChange={event => setOwnerId(event.currentTarget.value)}>
        <option value="">{t('sidebar.pair.fresh')}</option>
        {owners.map(owner => <option key={owner.ownerId} value={owner.ownerId}>
          {owner.ownerId.slice(4, 12)} · {owner.tasks.join(', ')}
        </option>)}
      </select>
      <small>{t(ownerId ? 'sidebar.pair.transfer' : 'sidebar.pair.legacy')}</small>
    </label> : null}
    {pair ? <label className="field">
      <span>{t('sidebar.pair.expires', { time: new Date(pair.expiresAt).toLocaleTimeString() })}</span>
      <input readOnly value={pair.code} onFocus={event => event.currentTarget.select()} />
    </label> : null}
    <div role="status">{status}</div>
  </Modal>
}

function SidebarView({ projects, sessions, catalogLoading, activeProjectId, activeSessionId, activeView, activeHarness = 'omp', clearedAttention = {}, cliPlugins, terminalSessions, headlessSessions, trashedWorktrees, runningHeadlessJobs = [], busyHeadlessProjects, pendingHeadlessSession, activeHeadlessSessionId, activeProjectBotOwnerId, onOpenProjectBot, pendingTerminalRestores = NO_PENDING_TERMINAL_RESTORES, expandedHistoryProjects, pendingHistoryProjects, onToggleSessionHistory, updateState = { phase: 'unsupported' }, onUpdateAction, onSelectProject, onOpenProjectFolder, onWarmProjectHistory, onCloseProjects, onSelectSession, onManageCliPlugin, onRestoreTerminal, onOpenHeadlessSession, onNavigate, onNewSession, onAddProject, onRemoveProject, onClose, onOpenPalette, onRenameSession, onArchiveSession, overlay = false, platform = 'darwin' }: SidebarProps) {
  const warmTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(warmTimer.current), [])
  const { t, locale } = useI18n()
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [visibleSessionLimits, setVisibleSessionLimits] = useState<Record<string, number>>(() => readSidebarHistoryState().visibleSessionLimits)
  useEffect(() => writeSidebarHistoryState({ visibleSessionLimits }), [visibleSessionLimits])
  const [searchOpen, setSearchOpen] = useState(false)
  const sidebarRef = useFocusTrap<HTMLElement>(overlay, onClose)
  const [projectMenu, setProjectMenu] = useState<string | null>(null)
  const [pairTarget, setPairTarget] = useState<ProjectRecord | null>(null)
  const [selectedProjectIds, setSelectedProjectIds] = useState<ReadonlySet<string>>(() => new Set())
  const [sessionMenu, setSessionMenu] = useState<string | null>(null)
  const [renameTarget, setRenameTarget] = useState<SessionRecord | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [archiveTarget, setArchiveTarget] = useState<SessionRecord | null>(null)
  const [removeTarget, setRemoveTarget] = useState<ProjectRecord | null>(null)
  const [confirmUpdate, setConfirmUpdate] = useState(false)
  const [categoryState, setCategoryState] = useState(readProjectCategoryState)
  const [categoryMenu, setCategoryMenu] = useState<string | null>(null)
  const [categoryEditor, setCategoryEditor] = useState<{ categoryId?: string; parentId?: string } | null>(null)
  const [categoryName, setCategoryName] = useState('')
  const [deleteCategoryId, setDeleteCategoryId] = useState<string | null>(null)
  const [moveProjectTarget, setMoveProjectTarget] = useState<ProjectRecord | null>(null)
  const [memoryTarget, setMemoryTarget] = useState<ProjectRecord | null>(null)
  const memoryLabel = locale.startsWith('zh') ? '项目记忆' : 'Project memory'
  const sessionsByProject = useMemo(() => indexSidebarSessions(projects, sessions).sessionsByProject, [projects, sessions])
  const cliPluginsById = useMemo(() => new Map(cliPlugins?.map((plugin) => [plugin.id, plugin])), [cliPlugins])
  const trashedSessionPaths = useMemo(() => new Set(trashedWorktrees?.map((entry) =>
    trashSessionKey(entry.ownerProjectId, entry.cwd, platform))), [trashedWorktrees, platform])
  const needsAttention = (session: SessionRecord) => {
    const signature = sessionAttentionSignature(session)
    return Boolean(signature && clearedAttention[session.id] !== signature)
  }
  const newSessionShortcut = shortcutLabel(platform, ['Primary', 'N'])
  const projectBotTitle = t('projectBot.title')
  const sidebarShortcut = shortcutLabel(platform, ['Primary', 'B'])
  const commandsShortcut = shortcutLabel(platform, ['Primary', 'K'])
  const updateCopy = updateControlCopy(updateState, t)
  const updateConfirm = updateConfirmCopy(updateState, t)
  const updateBusy = updateState.phase === 'checking' || updateState.phase === 'downloading'
  const updateIndeterminate = updateState.phase === 'downloading' && updateState.percent === undefined
  const updateVisible = hasVisibleUpdate(updateState)
  useEffect(() => writeProjectCategoryState(categoryState), [categoryState])
  useEffect(() => {
    if (!projectMenu) return
    const dismiss = (event: PointerEvent) => { if (!(event.target instanceof Element) || !event.target.closest('.project-group')) setProjectMenu(null) }
    const dismissOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); setProjectMenu(null) } }
    document.addEventListener('pointerdown', dismiss, true); document.addEventListener('keydown', dismissOnEscape, true)
    return () => { document.removeEventListener('pointerdown', dismiss, true); document.removeEventListener('keydown', dismissOnEscape, true) }
  }, [projectMenu])
  useEffect(() => {
    if (!categoryMenu) return
    const dismiss = (event: PointerEvent) => { if (!(event.target instanceof Element) || !event.target.closest('.project-category')) setCategoryMenu(null) }
    const dismissOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); setCategoryMenu(null) } }
    document.addEventListener('pointerdown', dismiss, true); document.addEventListener('keydown', dismissOnEscape, true)
    return () => { document.removeEventListener('pointerdown', dismiss, true); document.removeEventListener('keydown', dismissOnEscape, true) }
  }, [categoryMenu])
  useEffect(() => {
    if (!sessionMenu) return
    const dismiss = (event: PointerEvent) => { if (!(event.target instanceof Element) || !event.target.closest('.session-row-wrap')) setSessionMenu(null) }
    const dismissOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); setSessionMenu(null) } }
    document.addEventListener('pointerdown', dismiss, true); document.addEventListener('keydown', dismissOnEscape, true)
    return () => { document.removeEventListener('pointerdown', dismiss, true); document.removeEventListener('keydown', dismissOnEscape, true) }
  }, [sessionMenu])
  useEffect(() => {
    if (!archiveTarget) return
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('[data-archive-confirming="true"]')) setArchiveTarget(null)
    }
    const dismissOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); setArchiveTarget(null) } }
    document.addEventListener('pointerdown', dismiss, true); document.addEventListener('keydown', dismissOnEscape, true)
    return () => { document.removeEventListener('pointerdown', dismiss, true); document.removeEventListener('keydown', dismissOnEscape, true) }
  }, [archiveTarget])
  const normalized = query.trim().toLowerCase()
  const categoryMatchedProjectIds = useMemo(() => {
    if (!normalized) return new Set<string>()
    const matchingCategoryIds = new Set<string>()
    for (const category of categoryState.categories) if (category.name.toLocaleLowerCase().includes(normalized)) {
      matchingCategoryIds.add(category.id)
      for (const descendantId of categoryDescendantIds(categoryState.categories, category.id)) matchingCategoryIds.add(descendantId)
    }
    return new Set(Object.entries(categoryState.projectCategoryIds).filter(([, categoryId]) => matchingCategoryIds.has(categoryId)).map(([projectId]) => projectId))
  }, [categoryState.categories, categoryState.projectCategoryIds, normalized])
  const visibleProjects = useMemo(() => projects.filter((project) => !normalized
    || project.name.toLowerCase().includes(normalized)
    || categoryMatchedProjectIds.has(project.id)
    || (onOpenProjectBot && projectBotTitle.toLowerCase().includes(normalized))
    || (sessionsByProject.get(project.id) ?? []).some((session) => session.title.toLowerCase().includes(normalized))
    || (terminalSessions?.[project.id] ?? []).some((entry) => terminalAgentName(cliPluginsById, entry.agent).toLowerCase().includes(normalized))
    || (headlessSessions?.[project.id] ?? []).some((entry) => entry.projectId === project.id
      && (entry.title.toLowerCase().includes(normalized) || headlessAgentName(cliPluginsById, entry).toLowerCase().includes(normalized)))),
  [projects, sessionsByProject, normalized, terminalSessions, headlessSessions, cliPluginsById, categoryMatchedProjectIds, onOpenProjectBot, projectBotTitle])
  const selectedVisibleIds = visibleProjects.filter((project) => selectedProjectIds.has(project.id)).map((project) => project.id)
  const categoryTree = useMemo(() => buildProjectCategoryTree(visibleProjects, categoryState), [categoryState, visibleProjects])
  const completeCategoryTree = useMemo(() => buildProjectCategoryTree([], categoryState), [categoryState])
  const collapsedCategoryIds = useMemo(() => new Set(categoryState.collapsedIds), [categoryState.collapsedIds])
  const projectRows = useMemo(() => flattenProjectCategoryTree(filterProjectCategoryTree(categoryTree.roots, normalized), categoryTree.uncategorized, collapsedCategoryIds, Boolean(normalized)), [categoryTree, collapsedCategoryIds, normalized])
  const categoryEditorTarget = categoryEditor?.categoryId ? categoryState.categories.find((category) => category.id === categoryEditor.categoryId) : undefined
  const categoryChoices = useMemo(() => {
    const result: Array<{ category: ProjectCategory; depth: number }> = []
    const append = (category: (typeof completeCategoryTree.roots)[number], depth: number) => {
      result.push({ category, depth })
      for (const child of category.children) append(child, depth + 1)
    }
    for (const root of completeCategoryTree.roots) append(root, 0)
    return result
  }, [completeCategoryTree.roots])
  const openCategoryEditor = (options: { categoryId?: string; parentId?: string } = {}) => {
    setCategoryMenu(null)
    const target = options.categoryId ? categoryState.categories.find((category) => category.id === options.categoryId) : undefined
    setCategoryEditor({ ...options, parentId: options.parentId ?? target?.parentId })
    setCategoryName(target?.name ?? '')
  }
  const saveCategory = () => {
    const name = normalizeProjectCategoryName(categoryName)
    if (!name || !categoryEditor) return
    setCategoryState((current) => {
      if (categoryEditor.categoryId) return {
        ...current,
        categories: current.categories.map((category) => category.id === categoryEditor.categoryId ? { ...category, name, parentId: categoryEditor.parentId } : category),
      }
      const id = `category-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      return { ...current, categories: [...current.categories, { id, name, parentId: categoryEditor.parentId }] }
    })
    setCategoryEditor(null)
  }

  return (
    <aside ref={sidebarRef} id="workbench-sidebar" className="sidebar" aria-label={t('sidebar.nav.aria')} tabIndex={overlay ? -1 : undefined}>
      <div className="sidebar__titlebar drag-region">
        <div className="traffic-light-clearance" aria-hidden="true" />
        <div className="sidebar__brand no-drag" title={import.meta.env.DEV ? `${cliPlugins ? 'AIO' : HARNESS_PRODUCT_NAMES[activeHarness]} · ${t('sidebar.brand.devTitle')}` : cliPlugins ? 'AIO' : HARNESS_PRODUCT_NAMES[activeHarness]}>
          <DevCorner>
            {cliPlugins ? <AppMark size={24} /> : <HarnessMark harness={activeHarness} size={24} />}
          </DevCorner>
          <span className="brand-switcher__name"><strong>{cliPlugins ? 'AIO' : HARNESS_SHORT_NAMES[activeHarness]}</strong>{cliPlugins ? null : <small>Work</small>}</span>
        </div>
        {onClose ? <div className="sidebar__title-actions no-drag">
          <IconButton label={t('layout.hideSidebar', { shortcut: sidebarShortcut })} onClick={onClose}><PanelLeftClose size={16} /></IconButton>
        </div> : null}
      </div>

      <nav className="sidebar__primary" aria-label={t('sidebar.nav.primaryAria')}>
        <button type="button" className="sidebar__new-session" title={t('sidebar.newSession.withShortcut', { shortcut: newSessionShortcut })} onClick={() => onNewSession()}><NotebookPen size={15} /><span>{t('sidebar.newSession')}</span><kbd>{newSessionShortcut}</kbd></button>
      </nav>

      <div className="sidebar__scroll scroll-area">
        <div className="sidebar__section-heading">
          <span>{t('nav.projects')}</span>
          {onCloseProjects && selectedVisibleIds.length > 0 ? <button type="button" className="button button--compact sidebar__close-projects" onClick={() => {
            onCloseProjects(selectedVisibleIds)
            setSelectedProjectIds(new Set())
          }}>{t('sidebar.project.closeSelected', { count: selectedVisibleIds.length })}</button> : null}
          <IconButton size="small" label={t('sidebar.category.addRoot')} onClick={() => openCategoryEditor()}><FolderTree size={13} /></IconButton>
          <IconButton size="small" label={t('sidebar.addProject')} data-testid="sidebar-add-project" onClick={onAddProject}><FolderPlus size={13} /></IconButton>
        </div>
        {projectRows.length === 0 ? (catalogLoading
          ? <p className="sidebar__empty" role="status">{t('sidebar.catalogLoading')}</p>
          : <p className="sidebar__empty">{t('sidebar.noMatchingWork')}</p>) : null}
        {projectRows.map((row) => {
          if (row.kind === 'category') return <ProjectCategoryRow
            key={`category:${row.category.id}`}
            category={row.category}
            depth={row.depth}
            collapsed={!normalized && collapsedCategoryIds.has(row.category.id)}
            menuId={categoryMenu}
            onToggle={(id) => setCategoryState((current) => ({
              ...current,
              collapsedIds: current.collapsedIds.includes(id) ? current.collapsedIds.filter((value) => value !== id) : [...current.collapsedIds, id],
            }))}
            onMenu={setCategoryMenu}
            onCreateChild={(parentId) => openCategoryEditor({ parentId })}
            onRename={(categoryId) => openCategoryEditor({ categoryId })}
            onDelete={(categoryId) => { setCategoryMenu(null); setDeleteCategoryId(categoryId) }}
          />
          const project = row.project
          const history = (headlessSessions?.[project.id] ?? []).filter((entry) => entry.projectId === project.id)
          const indexedOmpPaths = new Set(history.filter((entry) => entry.pluginId === 'omp' && entry.resume)
            .map((entry) => normalizedRuntimePath(entry.resume!, platform)))
          const projectSessions = (sessionsByProject.get(project.id) ?? []).filter((session) => !indexedOmpPaths.has(normalizedRuntimePath(session.filePath, platform))
            && (!normalized || session.title.toLowerCase().includes(normalized) || project.name.toLowerCase().includes(normalized)))
          const projectTerminalSessions = (terminalSessions?.[project.id] ?? []).filter((entry) => !normalized
            || project.name.toLowerCase().includes(normalized)
            || terminalAgentName(cliPluginsById, entry.agent).toLowerCase().includes(normalized))
          const projectHeadlessSessions = history.filter((entry) => !onOpenProjectBot || !isProjectBot(entry, project.id)).filter((entry) => !normalized
            || project.name.toLowerCase().includes(normalized)
            || entry.title.toLowerCase().includes(normalized)
            || headlessAgentName(cliPluginsById, entry).toLowerCase().includes(normalized))
          const controlledHistory = expandedHistoryProjects !== undefined
          const isCollapsed = controlledHistory ? !expandedHistoryProjects.has(project.id) : collapsed[project.id] ?? false
          const sessionLimit = visibleSessionLimits[project.id] ?? SIDEBAR_SESSION_LIMIT
          const displayedSessions = projectSessions.slice(0, sessionLimit)
          const displayedHeadless = projectHeadlessSessions.slice(0, sessionLimit)
          const nextSessionCount = Math.min(SIDEBAR_SESSION_LIMIT, projectSessions.length - displayedSessions.length)
            + Math.min(SIDEBAR_SESSION_LIMIT, projectHeadlessSessions.length - displayedHeadless.length)
          const hasHistory = projectTerminalSessions.length + projectSessions.length + projectHeadlessSessions.length > 0
          const historyPending = !isCollapsed && ((catalogLoading && project.id === activeProjectId) || pendingHistoryProjects?.has(project.id) === true)
          const runningHistoryIds = new Set<string>()
          let projectBotRunning = false
          let showProjectDot = busyHeadlessProjects?.has(project.id) || (sessionsByProject.get(project.id) ?? []).some(session =>
            session.status === 'running')
          for (const job of runningHeadlessJobs) {
            if (job.status !== 'running' || (job.ownerProjectId && job.ownerProjectId !== project.id)) continue
            const id = runningHistoryId(job, history, platform)
            if ((job.ownerProjectId ?? job.projectId) !== project.id && !(id && (job.resume || job.botConversationId))) continue
            showProjectDot = true
            if (isCollapsed) continue
            if (onOpenProjectBot && isProjectBot(job, project.id)) projectBotRunning = true
            else if (id && displayedHeadless.some(row => row.id === id)) runningHistoryIds.add(id)
          }
          const selected = selectedProjectIds.has(project.id)
          const projectBotSelected = !pendingHeadlessSession && activeProjectBotOwnerId === project.id && activeView === 'session'
          return (
            <div className="project-group" key={project.id} style={row.depth ? { marginLeft: `${row.depth * 14}px` } : undefined}>
              <div
                className={`project-row${(pendingHeadlessSession?.projectId ?? activeProjectId) === project.id && activeView === 'session' ? ' is-selected' : ''}${selected ? ' is-multi-selected' : ''}`}
                onPointerEnter={() => {
                  window.clearTimeout(warmTimer.current)
                  warmTimer.current = window.setTimeout(() => onWarmProjectHistory?.(project.id), 75)
                }}
                onPointerLeave={() => window.clearTimeout(warmTimer.current)}
                onFocus={() => onWarmProjectHistory?.(project.id)}
                onContextMenu={(event) => { event.preventDefault(); setProjectMenu(project.id) }}
              >
                <button className="project-row__collapse" type="button" aria-expanded={!isCollapsed} aria-label={t(isCollapsed ? 'sidebar.project.expand' : 'sidebar.project.collapse', { name: project.name })} title={t(isCollapsed ? 'sidebar.project.expand' : 'sidebar.project.collapse', { name: project.name })} onClick={() => {
                  setProjectMenu(null)
                  if (controlledHistory) onToggleSessionHistory?.(project.id)
                  else setCollapsed((value) => ({ ...value, [project.id]: !isCollapsed }))
                }}>
                  {historyPending ? <LoaderCircle aria-hidden="true" className="spin" size={13} /> : isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                </button>
                {historyPending ? <span className="sr-only" role="status">{t('sidebar.sessionHistory.loading')}</span> : null}
                <button className="project-row__main" type="button" aria-pressed={onCloseProjects ? selected : undefined} onClick={(event) => {
                  setProjectMenu(null)
                  if (onCloseProjects && event.ctrlKey) {
                    setSelectedProjectIds((current) => {
                      const next = new Set(current)
                      if (next.size === 0 && activeProjectId && activeProjectId !== project.id) next.add(activeProjectId)
                      if (!next.delete(project.id)) next.add(project.id)
                      return next
                    })
                    return
                  }
                  if (selectedProjectIds.size) setSelectedProjectIds(new Set())
                  onSelectProject(project)
                }} title={project.path}>
                  {activeProjectId === project.id ? <FolderOpen size={14} /> : <Folder size={14} />}
                  <span>{project.name}</span>
                </button>
                {showProjectDot ? <span className="project-working" title={t('sidebar.agentWorking')}><span /></span> : null}
                {onOpenProjectFolder && !project.inferred ? <IconButton size="small" className="project-row__open-folder row-action" label={t('sidebar.project.openFolder', { name: project.name })} onClick={() => { setProjectMenu(null); onOpenProjectFolder(project) }}><FolderOpen size={13} /></IconButton> : null}
                <IconButton size="small" className="project-row__new-session row-action" label={t('sidebar.project.newSessionIn', { name: project.name })} onClick={() => { setProjectMenu(null); onNewSession(project) }}><NotebookPen size={13} /></IconButton>
                {projectMenu === project.id ? <div className="project-row__menu" role="menu" aria-label={t('sidebar.project.optionsAria', { name: project.name })}>
                  {!project.inferred && window.prime?.projects?.issuePairingCode && window.prime.projects.revokePairings ? <button type="button" role="menuitem" onClick={() => {
                    setProjectMenu(null)
                    setPairTarget(project)
                  }}>{t('sidebar.pair.title')}</button> : null}
                  <button type="button" role="menuitem" className="project-row__memory" onClick={() => { setProjectMenu(null); setMemoryTarget(project) }}><BookOpen size={12} /> {memoryLabel}</button>
                  <button type="button" role="menuitem" className="project-row__move-category" onClick={() => { setProjectMenu(null); setMoveProjectTarget(project) }}><FolderTree size={12} /> {t('sidebar.category.moveProject')}</button>
                  {onCloseProjects ? <button type="button" role="menuitem" className="project-row__hide" onClick={() => {
                    setProjectMenu(null)
                    setSelectedProjectIds(new Set())
                    onCloseProjects([project.id])
                  }}><EyeOff size={12} /> {t('sidebar.project.hide')}</button> : <button type="button" role="menuitem" onClick={() => { setProjectMenu(null); setRemoveTarget(project) }}><Trash2 size={12} /> {t('sidebar.project.remove')}</button>}
                </div> : null}
              </div>
              {!isCollapsed ? (
                <div className="session-list">
                  {onOpenProjectBot ? (
                    <button
                      type="button"
                      className={`session-row session-row--project-bot${projectBotSelected ? ' is-selected' : ''}`}
                      aria-current={projectBotSelected ? 'true' : undefined}
                      onClick={() => onOpenProjectBot(project)}
                    >
                      {projectBotRunning
                        ? <span className="session-status-mark session-status-mark--running" title={t('sidebar.status.running')}><span /></span>
                        : (
                          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true">
                            <path d="M8 4.5V2M.8 8.5V10m14.4-1.5V10" />
                            <path d="M2.25 9.5q0-5 5-5h1.5q5 0 5 5 0 4.5-4.5 4.5h-2.5q-4.5 0-4.5-4.5Z" />
                            <g className="project-bot-icon__accent">
                              <circle cx="8" cy="1.75" r="1.25" fill="currentColor" stroke="none" />
                              <path d="M6 8.5V10m4-1.5V10" strokeWidth="1.85" />
                            </g>
                          </svg>
                        )}
                      <span className="session-row__text"><span className="session-row__title">{projectBotTitle}</span></span>
                    </button>
                  ) : null}
                  {projectTerminalSessions.map((entry) => {
                    const pending = pendingTerminalRestores.has(entry.id)
                    const plugin = cliPluginsById.get(entry.agent)
                    const agentName = terminalAgentName(cliPluginsById, entry.agent)
                    const managePlugin = cliPlugins !== undefined && plugin?.ready !== true
                    return <div key={entry.id} className="session-row-wrap">
                      <div className="session-row" style={{ alignItems: 'center', paddingRight: 6 }}>
                        <TerminalIcon size={13} />
                        <span className="session-row__text"><span className="session-row__title">{agentName}</span>{managePlugin ? <span className="session-row__meta">{t('sidebar.terminal.pluginUnavailable')}</span> : null}</span>
                        <button type="button" className="button" style={{ minHeight: 24, padding: '0 8px' }} disabled={!managePlugin && pending} onClick={() => {
                          if (managePlugin) onManageCliPlugin?.(entry.agent)
                          else onRestoreTerminal?.(project, entry)
                        }}>
                          {managePlugin ? t('sidebar.terminal.managePlugin') : pending ? t('sidebar.terminal.restoring') : entry.selectionRequired ? t('sidebar.terminal.chooseSession') : t('sidebar.terminal.restore')}
                        </button>
                      </div>
                    </div>
                  })}
                  {displayedHeadless.map((session) => {
                    const pending = pendingHeadlessSession?.projectId === project.id && pendingHeadlessSession.id === session.id
                    const selected = activeView === 'session' && (pendingHeadlessSession ? pending : !activeProjectBotOwnerId && session.id === activeHeadlessSessionId)
                    const provider = headlessAgentName(cliPluginsById, session)
                    const running = runningHistoryIds.has(session.id)
                    const inTrash = trashedSessionPaths.has(trashSessionKey(project.id, session.cwd, platform))
                    return <button
                      key={`headless:${session.id}`}
                      type="button"
                      data-headless-session-id={session.id}
                      aria-busy={pending || undefined}
                      title={`${session.title}\n${session.cwd}`}
                      aria-current={selected ? 'true' : undefined}
                      className={`session-row${selected ? ' is-selected' : ''}`}
                      onClick={() => { setSessionMenu(null); onOpenHeadlessSession?.(session) }}
                    >
                      {running ? <span className="session-status-mark session-status-mark--running" title={t('sidebar.status.running')}><span /></span> : null}
                      <span className="session-row__text">
                        <span className="session-row__title">{session.title}</span>
                        {inTrash ? <span className="session-row__trash-badge"><Trash2 size={10} aria-hidden="true" />{t('sidebar.session.inTrash')}</span> : null}
                        <span className="session-row__meta">{provider}{session.updatedAt && ` · ${formatRelative(session.updatedAt)}`}</span>
                      </span>
                    </button>
                  })}
                  {displayedSessions.map((session) => (
                    <div key={session.id} className={`session-row-wrap session-row-wrap--${session.status} ${needsAttention(session) ? 'has-attention' : ''} ${!pendingHeadlessSession && !activeProjectBotOwnerId && activeSessionId === session.id && activeView === 'session' ? 'is-selected' : ''}`}>
                      <button type="button" title={session.title} className="session-row" onClick={() => { setSessionMenu(null); onSelectSession(session) }} onContextMenu={(event) => { event.preventDefault(); setSessionMenu(session.id) }}>
                        {!controlledHistory || session.status !== 'idle' ? <SessionStatusMark status={session.status} attention={needsAttention(session)} /> : null}
                        <span className="session-row__text"><span className="session-row__title">{session.title}</span>{controlledHistory ? null : <span className="session-row__meta">{session.status === 'running' ? t('sidebar.session.working') : session.status === 'waiting' ? t('sidebar.session.needsAttention') : session.status === 'complete' ? t('sidebar.status.finished') : formatRelative(session.updatedAt)}</span>}</span>
                      </button>
                      <IconButton
                        size="small"
                        className={`session-row__archive ${archiveTarget?.id === session.id ? 'is-confirming' : ''}`}
                        label={archiveTarget?.id === session.id ? t('sidebar.session.confirmArchive', { title: session.title }) : t('sidebar.session.archive', { title: session.title })}
                        data-archive-confirming={archiveTarget?.id === session.id}
                        onClick={() => {
                          setSessionMenu(null)
                          if (archiveTarget?.id !== session.id) { setArchiveTarget(session); return }
                          setArchiveTarget(null)
                          void onArchiveSession(session)
                        }}
                      >{archiveTarget?.id === session.id ? <Check size={13} /> : <Archive size={13}/>}</IconButton>
                      <IconButton size="small" className="session-row__more" label={t('sidebar.session.optionsAria', { title: session.title })} onClick={() => setSessionMenu((current) => current === session.id ? null : session.id)}><MoreHorizontal size={13}/></IconButton>
                      {sessionMenu === session.id ? <div className="session-row__menu" aria-label={t('sidebar.session.optionsMenuAria')}><button type="button" onClick={() => { void copySidebarText(session.id); setSessionMenu(null) }}><Copy size={12}/> {t('sidebar.session.copyUuid')}</button><button type="button" onClick={() => { setRenameTarget(session); setRenameValue(session.title); setSessionMenu(null) }}><SquarePen size={12}/> {t('common.rename')}</button></div> : null}
                    </div>
                  ))}
                  {nextSessionCount > 0 ? <button type="button" className="session-list__show-more" onClick={() => setVisibleSessionLimits((current) => ({
                    ...current,
                    [project.id]: sessionLimit + SIDEBAR_SESSION_LIMIT,
                  }))}>{t('sidebar.sessionHistory.showMore', { count: nextSessionCount })}</button> : null}
                  {!catalogLoading && !historyPending && !hasHistory ? <button type="button" title={t('sidebar.project.newSessionIn', { name: project.name })} className="session-row session-row--empty" onClick={() => { setProjectMenu(null); onNewSession(project) }}><NotebookPen size={12} /> {t('sidebar.newSession')}</button> : null}
                </div>
              ) : null}
            </div>
          )
        })}
      </div>

      <div className="sidebar__footer">
        <nav className="sidebar__secondary" aria-label={t('sidebar.nav.secondaryAria')}>
          <button type="button" title={t('common.search')} onClick={() => {
            setSearchOpen(!searchOpen)
            if (!searchOpen && activeProjectId && expandedHistoryProjects && !expandedHistoryProjects.has(activeProjectId)) onToggleSessionHistory?.(activeProjectId)
            if (!searchOpen) window.setTimeout(() => document.getElementById('session-search')?.focus(), 0)
          }} className={searchOpen ? 'is-active' : ''}><Search size={15} /><span>{t('common.search')}</span></button>
          {searchOpen ? (
            <div className="sidebar-search">
              <Search size={13} />
              <input id="session-search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t('sidebar.search.placeholder')} aria-label={t('sidebar.search.aria')} />
              {query ? <button type="button" title={t('sidebar.search.clear')} aria-label={t('sidebar.search.clear')} onClick={() => setQuery('')}>×</button> : null}
            </div>
          ) : null}
          <button type="button" title={t('nav.projects')} className={activeView === 'projects' ? 'is-active' : ''} onClick={() => onNavigate('projects')}><Folder size={15} /><span>{t('nav.projects')}</span></button>
          <button type="button" title={t('nav.activity')} className={activeView === 'activity' ? 'is-active' : ''} onClick={() => onNavigate('activity')}><Cpu size={15} /><span>{t('nav.activity')}</span></button>
          <button type="button" title={t('nav.plugins')} className={activeView === 'plugins' ? 'is-active' : ''} onClick={() => onNavigate('plugins')}><PackageOpen size={15} /><span>{t('nav.plugins')}</span></button>
        </nav>
        <button type="button" title={t('sidebar.commands')} onClick={onOpenPalette}><Search size={15} /><span>{t('sidebar.commands')}</span><kbd>{commandsShortcut}</kbd></button>
        <div className="sidebar__footer-row">
          <button type="button" title={t('nav.skills')} className={activeView === 'skills' ? 'is-active' : ''} onClick={() => onNavigate('skills')}><WandSparkles size={15} /><span>{t('nav.skills')}</span></button>
         {updateVisible ? (
            <>
              <span className="sr-only" role="status" aria-live="polite">{updateAnnouncement(updateState, t)}</span>
              <button
                type="button"
                className={`sidebar-update sidebar-update--${updateState.phase} ${updateIndeterminate ? 'sidebar-update--indeterminate' : ''}`}
                title={updateCopy.title}
                aria-label={updateCopy.title}
                disabled={updateBusy}
                onClick={() => {
                  if (updateState.phase === 'available' || updateState.phase === 'downloaded') setConfirmUpdate(true)
                  else void onUpdateAction?.()
                }}
              >
                <span className="sidebar-update__icon" style={{ '--update-progress': `${updateState.percent ?? 0}%` } as CSSProperties}><Download size={12} /></span>
              </button>
            </>
          ) : null}
        </div>
      </div>
      {renameTarget ? <Modal title={t('sidebar.renameSession.title')} onClose={() => setRenameTarget(null)} footer={<><button type="button" className="button" onClick={() => setRenameTarget(null)}>{t('common.cancel')}</button><button type="button" className="button button--primary" disabled={!renameValue.trim()} onClick={() => { const target = renameTarget; const title = renameValue.trim(); setRenameTarget(null); void onRenameSession(target, title) }}>{t('common.rename')}</button></>}><label className="field"><span>{t('sidebar.renameSession.fieldLabel')}</span><input autoFocus value={renameValue} maxLength={200} onChange={(event) => setRenameValue(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && renameValue.trim()) { event.preventDefault(); const target = renameTarget; const title = renameValue.trim(); setRenameTarget(null); void onRenameSession(target, title) } }}/></label></Modal> : null}
      {categoryEditor ? <Modal title={t(categoryEditorTarget ? 'sidebar.category.renameTitle' : 'sidebar.category.createTitle')} onClose={() => setCategoryEditor(null)} footer={<><button type="button" className="button" onClick={() => setCategoryEditor(null)}>{t('common.cancel')}</button><button type="button" className="button button--primary" disabled={!normalizeProjectCategoryName(categoryName)} onClick={saveCategory}>{t(categoryEditorTarget ? 'common.rename' : 'common.add')}</button></>}>
        <label className="field"><span>{t('sidebar.category.name')}</span><input autoFocus value={categoryName} maxLength={80} onChange={(event) => setCategoryName(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && normalizeProjectCategoryName(categoryName)) { event.preventDefault(); saveCategory() } }}/></label>
        <label className="field"><span>{t('sidebar.category.parent')}</span><select value={categoryEditor.parentId ?? ''} onChange={(event) => setCategoryEditor((current) => current ? { ...current, parentId: event.target.value || undefined } : current)}>
          <option value="">{t('sidebar.category.root')}</option>
          {categoryChoices.filter(({ category }) => category.id !== categoryEditor.categoryId && !(categoryEditor.categoryId && categoryDescendantIds(categoryState.categories, categoryEditor.categoryId).has(category.id))).map(({ category, depth }) => <option key={category.id} value={category.id}>{`${'— '.repeat(depth)}${category.name}`}</option>)}
        </select></label>
      </Modal> : null}
      {moveProjectTarget ? <Modal title={t('sidebar.category.moveProjectTitle', { name: moveProjectTarget.name })} onClose={() => setMoveProjectTarget(null)} footer={<button type="button" className="button" onClick={() => setMoveProjectTarget(null)}>{t('common.cancel')}</button>}>
        <div className="project-category-picker">
          <button type="button" className={!categoryState.projectCategoryIds[moveProjectTarget.id] ? 'is-selected' : ''} onClick={() => { setCategoryState((current) => { const projectCategoryIds = { ...current.projectCategoryIds }; delete projectCategoryIds[moveProjectTarget.id]; return { ...current, projectCategoryIds } }); setMoveProjectTarget(null) }}><Folder size={14}/>{t('sidebar.category.uncategorized')}</button>
          {categoryChoices.map(({ category, depth }) => <button type="button" style={{ paddingLeft: `${10 + depth * 16}px` }} className={categoryState.projectCategoryIds[moveProjectTarget.id] === category.id ? 'is-selected' : ''} key={category.id} onClick={() => { setCategoryState((current) => ({ ...current, projectCategoryIds: { ...current.projectCategoryIds, [moveProjectTarget.id]: category.id } })); setMoveProjectTarget(null) }}><Folder size={14}/>{category.name}</button>)}
        </div>
      </Modal> : null}
      {deleteCategoryId ? <Modal title={t('sidebar.category.deleteTitle')} onClose={() => setDeleteCategoryId(null)} footer={<><button type="button" className="button" onClick={() => setDeleteCategoryId(null)}>{t('common.cancel')}</button><button type="button" className="button button--danger" onClick={() => { setCategoryState((current) => deleteProjectCategory(current, deleteCategoryId)); setDeleteCategoryId(null) }}>{t('common.delete')}</button></>}><p>{t('sidebar.category.deleteBody')}</p></Modal> : null}
      {memoryTarget ? <ProjectMemoryDialog key={memoryTarget.id} project={memoryTarget} onClose={() => setMemoryTarget(null)} /> : null}
      {pairTarget ? <PairingDialog project={pairTarget} onClose={() => setPairTarget(null)} /> : null}
      {removeTarget ? <Modal title={t('sidebar.project.remove')} onClose={() => setRemoveTarget(null)} footer={<><button type="button" className="button" onClick={() => setRemoveTarget(null)}>{t('common.cancel')}</button><button type="button" className="button button--danger" onClick={() => { const target = removeTarget; setRemoveTarget(null); onRemoveProject(target) }}>{t('common.remove')}</button></>}><p>{t('sidebar.removeProject.body', { name: removeTarget.name, product: HARNESS_PRODUCT_NAMES[activeHarness] })}</p></Modal> : null}
      {confirmUpdate ? <Modal title={updateConfirm.title} onClose={() => setConfirmUpdate(false)} footer={<><button type="button" className="button" onClick={() => setConfirmUpdate(false)}>{t('common.no')}</button><button type="button" className="button button--primary" onClick={() => { setConfirmUpdate(false); void onUpdateAction?.() }}>{t('common.yes')}</button></>}><p>{updateConfirm.body}</p></Modal> : null}
    </aside>
  )
}

export function areSidebarPropsEqual(previous: SidebarProps, next: SidebarProps): boolean {
  return previous.projects === next.projects
    && previous.sessions === next.sessions
    && previous.catalogLoading === next.catalogLoading
    && previous.activeProjectId === next.activeProjectId
    && previous.activeSessionId === next.activeSessionId
    && previous.activeView === next.activeView
    && previous.activeHarness === next.activeHarness
    && previous.harnesses === next.harnesses
    && previous.clearedAttention === next.clearedAttention
    && previous.cliPlugins === next.cliPlugins
    && previous.terminalSessions === next.terminalSessions
    && previous.headlessSessions === next.headlessSessions
    && previous.trashedWorktrees === next.trashedWorktrees
    && previous.runningHeadlessJobs === next.runningHeadlessJobs
    && previous.busyHeadlessProjects === next.busyHeadlessProjects
    && previous.pendingHeadlessSession === next.pendingHeadlessSession
    && previous.activeHeadlessSessionId === next.activeHeadlessSessionId
    && previous.activeProjectBotOwnerId === next.activeProjectBotOwnerId
    && previous.pendingTerminalRestores === next.pendingTerminalRestores
    && previous.expandedHistoryProjects === next.expandedHistoryProjects
    && previous.pendingHistoryProjects === next.pendingHistoryProjects
    && previous.onToggleSessionHistory === next.onToggleSessionHistory
    && previous.updateState === next.updateState
    && previous.onUpdateAction === next.onUpdateAction
    && previous.onSelectHarness === next.onSelectHarness
    && previous.onWarmProjectHistory === next.onWarmProjectHistory
    && previous.onSelectProject === next.onSelectProject
    && previous.onOpenProjectFolder === next.onOpenProjectFolder
    && previous.onCloseProjects === next.onCloseProjects
    && previous.onSelectSession === next.onSelectSession
    && previous.onManageCliPlugin === next.onManageCliPlugin
    && previous.onRestoreTerminal === next.onRestoreTerminal
    && previous.onOpenHeadlessSession === next.onOpenHeadlessSession
    && previous.onOpenProjectBot === next.onOpenProjectBot
    && previous.onNavigate === next.onNavigate
    && previous.onNewSession === next.onNewSession
    && previous.onAddProject === next.onAddProject
    && previous.onRemoveProject === next.onRemoveProject
    && previous.onClose === next.onClose
    && previous.onOpenPalette === next.onOpenPalette
   && previous.onRenameSession === next.onRenameSession
    && previous.onArchiveSession === next.onArchiveSession
    && previous.overlay === next.overlay
    && previous.platform === next.platform
}

export const Sidebar = memo(SidebarView, areSidebarPropsEqual)
