import { parseWorktreeName } from '../../research/tauri-spike/contracts/plugins/providers'
import type { AgentWorktreeRecord, AgentWorktreeTrashEntry, GitStatus, ProjectRecord, RuntimeInfo, SessionRecord } from '@/types/api'

export const MAX_OPEN_PROJECTS = 20
const CLOSED_SIDEBAR_PROJECTS = 'aio.closed-sidebar-projects'

export function readClosedSidebarProjects(): Set<string> {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(CLOSED_SIDEBAR_PROJECTS) ?? '[]')
    return new Set(Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

export function setSidebarProjectsClosed(ids: Iterable<string>, closed: boolean): void {
  const stored = readClosedSidebarProjects()
  let changed = false
  for (const id of ids) {
    if (closed && !stored.has(id)) { stored.add(id); changed = true }
    else if (!closed && stored.delete(id)) changed = true
  }
  if (changed) window.localStorage.setItem(CLOSED_SIDEBAR_PROJECTS, JSON.stringify([...stored]))
}

export function rememberOpenedProject(projects: ProjectRecord[], project: ProjectRecord, lastOpenedAt: string, placeFirst: boolean): ProjectRecord[] {
  const opened = { ...project, lastOpenedAt }
  const existing = projects.findIndex((item) => item.id === project.id)
  if (existing >= 0) {
    return placeFirst
      ? [opened, ...projects.filter((item) => item.id !== project.id)]
      : projects.map((item, index) => index === existing ? opened : item)
  }
  const oldest = projects.length >= MAX_OPEN_PROJECTS
    ? projects.reduce((previous, item) => item.lastOpenedAt <= previous.lastOpenedAt ? item : previous)
    : undefined
  const remaining = oldest ? projects.filter((item) => item.id !== oldest.id) : projects
  return placeFirst ? [opened, ...remaining] : [...remaining, opened]
}

export interface OwnedGitStatus {
  cwd?: string
  status: GitStatus
}

export function gitStatusForWorkspace(snapshot: OwnedGitStatus, cwd?: string): GitStatus {
  return cwd && snapshot.cwd === cwd ? snapshot.status : { isRepo: false, files: [] }
}

export interface WorkspaceSelection {
  project?: ProjectRecord
  session?: SessionRecord
  runtime?: RuntimeInfo
  cwd?: string
}

export interface SingleFlightAdmission {
  readonly active: boolean
  run(task: () => Promise<void> | void): Promise<boolean>
}

export function projectContainsPath(project: ProjectRecord, path?: string): boolean {
  return Boolean(path && (project.path === path || project.folders.includes(path)))
}

export function headlessHistoryWorktree(
  project: Pick<ProjectRecord, 'id' | 'path' | 'primaryFolder' | 'folders'>,
  cwd: string,
  worktrees: readonly AgentWorktreeRecord[],
  trash: readonly AgentWorktreeTrashEntry[],
  platform: NodeJS.Platform,
): { worktree?: AgentWorktreeRecord; readOnly: boolean; recoverable?: boolean } {
  const pathKey = (path: string) => {
    const normalized = path.replaceAll('\\', '/').replace(/\/+$/, '')
    return platform === 'win32' ? normalized.toLowerCase() : normalized
  }
  const target = pathKey(cwd)
  const trashed = trash.find((entry) => entry.ownerProjectId === project.id && pathKey(entry.cwd) === target)
  if (trashed) return { readOnly: true, recoverable: trashed.tab?.role === 'bot' }
  // A foreign trash entry must not fall through to the removed-directory heuristic.
  if (trash.some((entry) => pathKey(entry.cwd) === target)) return { readOnly: true }
  const worktree = worktrees.find((entry) => pathKey(entry.cwd) === target)
  if (worktree) return worktree.status === 'missing' || worktree.released ? { readOnly: true, recoverable: worktree.ownerProjectId === project.id && worktree.role === 'bot' } : { worktree, readOnly: false }
  const projectFolder = [project.primaryFolder, project.path, ...project.folders].some((folder) => pathKey(folder) === target)
  // Removed worktrees have no ledger entry. History keeps their original managed directory name.
  const managed = /(?:\.worktrees|\/session-worktrees\/[^/]+)\/([^/]+)$/.exec(target)
  const removed = !projectFolder && managed && parseWorktreeName(managed[1])
  return removed ? { readOnly: true, recoverable: true } : { readOnly: false }
}

export function findProjectForSession(projects: ProjectRecord[], session?: SessionRecord): ProjectRecord | undefined {
  return session ? projects.find((project) => projectContainsPath(project, session.projectPath)) : undefined
}

export function workspaceCwd(project?: ProjectRecord, session?: SessionRecord): string | undefined {
  if (!project) return undefined
  return session && projectContainsPath(project, session.projectPath) ? session.projectPath : project.primaryFolder
}

export function newSessionProject(
  requestedProject?: ProjectRecord,
  workspaceProject?: ProjectRecord,
  displayedProject?: ProjectRecord,
): ProjectRecord | undefined {
  return requestedProject ?? workspaceProject ?? displayedProject
}

/**
 * Git status refreshes on turn boundaries, never on per-append catalog ticks:
 * an externally running session triggers one refresh when it stops running.
 * Locally owned runtimes already refresh through their own agent_end events.
 */
export function shouldRefreshGitOnSessionTransition(
  previousStatus: SessionRecord['status'] | undefined,
  status: SessionRecord['status'] | undefined,
  locallyOwned: boolean,
): boolean {
  return !locallyOwned && previousStatus === 'running' && status !== undefined && status !== 'running'
}

export function runtimeMatchesWorkspace(runtime: RuntimeInfo, cwd: string, sessionFile: string): boolean {
  return runtime.cwd === cwd && runtime.sessionFile === sessionFile
}

export function findRuntimeForWorkspace(runtimes: RuntimeInfo[], cwd?: string, sessionFile?: string): RuntimeInfo | undefined {
  if (!cwd || !sessionFile) return undefined
  return runtimes.find((runtime) => runtimeMatchesWorkspace(runtime, cwd, sessionFile))
}

export function selectStartupWorkspace(
  projects: ProjectRecord[],
  sessions: SessionRecord[],
  runtimes: RuntimeInfo[],
): WorkspaceSelection {
  const session = sessions.find((candidate) => !candidate.archived && Boolean(findProjectForSession(projects, candidate)))
  const project = findProjectForSession(projects, session) ?? projects[0]
  const cwd = workspaceCwd(project, session)
  const runtime = findRuntimeForWorkspace(runtimes, cwd, session?.filePath)
  return { project, session, runtime, cwd }
}

export function createSingleFlightAdmission(): SingleFlightAdmission {
  let active = false
  return {
    get active() { return active },
    async run(task) {
      if (active) return false
      active = true
      try {
        await task()
        return true
      } finally {
        active = false
      }
    },
  }
}
