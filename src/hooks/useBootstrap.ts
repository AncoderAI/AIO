import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { projectContainsPath, readClosedSidebarProjects } from '@/lib/workspace'
import type { WorkspaceSnapshot } from '@/app/workspace'
import type {
  AppMeta,
  HarnessId,
  PrimeWorkApi,
  ProjectRecord,
  SessionRecord,
} from '@/types/api'

interface UseBootstrapOptions {
  bridge: PrimeWorkApi | null
  /** Wait until persisted settings select the authoritative startup harness. */
  ready?: boolean
  /** Harness whose projects, sessions, and runtimes populate the workspace. */
  harness?: HarnessId
  setProjects: React.Dispatch<React.SetStateAction<ProjectRecord[]>>
  setSessions: React.Dispatch<React.SetStateAction<SessionRecord[]>>
  activeProject?: ProjectRecord
  loadSessionCatalog?: boolean
  recentProjectLimit?: number
  workspaceRef: React.RefObject<WorkspaceSnapshot>
  activateWorkspace(project?: ProjectRecord): number
  sessionHasOpenExtensionUi?(filePath: string): boolean
  /** Runs when the effect notices a harness change, before refetching (view reset). Must be identity-stable. */
  onHarnessSwitch?(): void
  reportError(error: unknown): void
}

const NO_OPEN_EXTENSION_UI = () => false

function sessionRecordChanged(previous: SessionRecord, record: SessionRecord, status = record.status): boolean {
  return previous.id !== record.id
    || previous.projectPath !== record.projectPath
    || previous.title !== record.title
    || previous.createdAt !== record.createdAt
    || previous.updatedAt !== record.updatedAt
    || previous.lastUserMessageAt !== record.lastUserMessageAt
    || previous.status !== status
    || previous.model !== record.model
    || previous.provider !== record.provider
    || previous.thinkingLevel !== record.thinkingLevel
    || previous.depth !== record.depth
    || previous.pinned !== record.pinned
    || previous.preview !== record.preview
    || previous.archived !== record.archived
}

function catalogMergeStatus(
  previous: SessionRecord | undefined,
  record: SessionRecord,
  sessionHasOpenExtensionUi: (filePath: string) => boolean,
): SessionRecord['status'] {
  // The catalog cannot see an open extension-UI request, so renderer-owned
  // waiting state remains authoritative until that request settles.
  if (previous?.status === 'waiting' && sessionHasOpenExtensionUi(record.filePath)) return previous.status
  // Runtime-backed catalog scans can report idle after agent_end even though
  // the renderer has already observed the terminal event. The matching status
  // revision proves that this non-idle status is live renderer state;
  // startup/external records and catalog-owned transitions have no provenance.
  if (record.status === 'idle' && typeof previous?.statusEventRevision === 'number'
    && previous.statusEventRevision === previous.eventRevision
    && (previous.status === 'running' || previous.status === 'waiting'
      || previous.status === 'complete' || previous.status === 'failed')) return previous.status
  return record.status
}

export function mergeSessionCatalog(
  current: SessionRecord[],
  records: SessionRecord[],
  activeFile: string | undefined,
  changedFiles: ReadonlyMap<string, number>,
  catalogRevision: number,
  sessionHasOpenExtensionUi: (filePath: string) => boolean = NO_OPEN_EXTENSION_UI,
): SessionRecord[] {
  const previousByPath = new Map(current.map((session) => [session.filePath, session]))
  return records.map((record) => {
    const previous = previousByPath.get(record.filePath)
    const status = catalogMergeStatus(previous, record, sessionHasOpenExtensionUi)
    // Status provenance survives corroborating or deliberately ignored
    // snapshots, but a catalog transition to a different status takes
    // ownership. eventRevision itself remains monotonic for attention IDs.
    const statusEventRevision = status === previous?.status ? previous.statusEventRevision : undefined
    const needsAttention = (record.status === 'waiting' || record.status === 'complete')
      && previous?.status !== record.status
    const recordChanged = !previous || sessionRecordChanged(previous, record, status)
    // A session's sync revision only advances when its own file changed:
    // catalog-wide ticks must not re-sync (or re-render) untouched sessions.
    const syncRevision = changedFiles.get(record.filePath)
      ?? (catalogRevision && recordChanged ? catalogRevision : previous?.syncRevision ?? record.syncRevision)
    const lastUserMessageAt = previous?.lastUserMessageAt
      && (!record.lastUserMessageAt || Date.parse(previous.lastUserMessageAt) > Date.parse(record.lastUserMessageAt))
      ? previous.lastUserMessageAt
      : record.lastUserMessageAt
    const unread = record.filePath === activeFile ? false : needsAttention ? true : previous?.unread ?? record.unread
    if (previous && !recordChanged && previous.unread === unread && previous.syncRevision === syncRevision
      && previous.status === status && previous.statusEventRevision === statusEventRevision
      && previous.lastUserMessageAt === lastUserMessageAt) return previous
    return {
      ...record,
      status,
      lastUserMessageAt,
      // eventRevision is renderer-only lifecycle state; disk records never
      // carry it, so always keep the live value.
      eventRevision: previous?.eventRevision,
      statusEventRevision,
      unread,
      syncRevision,
    }
  })
}

export function useBootstrap({
  bridge,
  ready = true,
  harness = 'omp',
  setProjects,
  setSessions,
  activeProject,
  loadSessionCatalog = true,
  recentProjectLimit,
  workspaceRef,
  activateWorkspace,
  sessionHasOpenExtensionUi = NO_OPEN_EXTENSION_UI,
  onHarnessSwitch,
  reportError,
}: UseBootstrapOptions) {
  const [meta, setMeta] = useState<AppMeta | null>(null)
  const [initialized, setInitialized] = useState(!bridge)
  const [workspaceReady, setWorkspaceReady] = useState(!bridge)
  const previousHarnessRef = useRef(harness)
  // Remember the last catalog per project so revisiting one paints its rows
  // instead of an empty list while the refreshed catalog is in flight.
  const sessionCatalogRef = useRef(new Map<string, SessionRecord[]>())
  const activeCacheKeyRef = useRef<string | undefined>(undefined)

  const refreshHarnesses = useCallback(async () => {
    if (!bridge) return null
    const result = await bridge.app.refreshHarnesses()
    setMeta(result.meta)
    return result
  }, [bridge])

  useEffect(() => {
    if (!bridge || !ready) {
      setWorkspaceReady(!bridge)
      return
    }
    setWorkspaceReady(false)
    if (previousHarnessRef.current !== harness) {
      previousHarnessRef.current = harness
      setProjects([])
      onHarnessSwitch?.()
      activateWorkspace()
    }
    let cancelled = false
    const startupGeneration = workspaceRef.current.generation
    const request = (recentProjectLimit === undefined
      ? bridge.projects.listInitial?.(harness, true)
      : bridge.projects.listInitial?.(harness, true, recentProjectLimit)) ?? bridge.projects.list(harness)
    void request.then((records) => {
      if (cancelled || workspaceRef.current.generation !== startupGeneration) return
      const closed = recentProjectLimit === undefined ? undefined : readClosedSidebarProjects()
      const initial = records.slice(0, recentProjectLimit ?? 1).filter((project) => !closed?.has(project.id))
      setProjects(initial)
      activateWorkspace(initial[0])
    }).catch((error) => {
      if (!cancelled) reportError(error)
    }).finally(() => {
      if (!cancelled) setWorkspaceReady(true)
    })
    void bridge.app.getMeta().then((value) => {
      if (!cancelled) setMeta(value)
    }).catch((error) => { if (!cancelled) reportError(error) })
    return () => { cancelled = true }
  }, [activateWorkspace, bridge, harness, onHarnessSwitch, ready, recentProjectLimit, reportError, setProjects, workspaceRef])

  useLayoutEffect(() => {
    setInitialized(workspaceReady)
    if (!bridge || !ready || !workspaceReady || !loadSessionCatalog) return
    if (!activeProject || activeProject.harness !== harness) {
      setSessions([])
      return
    }
    let disposed = false
    let refreshTimer: number | undefined
    let requestId = 0
    const pendingChangedFiles = new Map<string, number>()
    let pendingCatalogRevision = 0
    let nextRevision = 0
    const cacheKey = `${harness}\0${activeProject.id}`
    const previousCacheKey = activeCacheKeyRef.current
    activeCacheKeyRef.current = cacheKey
    setInitialized(false)
    setSessions((current) => {
      if (previousCacheKey && previousCacheKey !== cacheKey && current.length) sessionCatalogRef.current.set(previousCacheKey, current)
      const scoped = current.filter((session) => projectContainsPath(activeProject, session.projectPath))
      return scoped.length ? scoped : sessionCatalogRef.current.get(cacheKey) ?? []
    })
    const refresh = () => {
      const currentRequest = ++requestId
      const changedFiles = new Map(pendingChangedFiles)
      const catalogRevision = pendingCatalogRevision
      const folders = [...new Set([activeProject.path, ...activeProject.folders])]
      void Promise.all(folders.map((folder) => bridge.sessions.list(folder, true, harness))).then((results) => {
        if (disposed || currentRequest !== requestId || workspaceRef.current.project?.id !== activeProject.id) return
        const records = [...new Map(results.flat().map((session) => [session.filePath, session])).values()]
          .sort((a, b) => Date.parse(b.lastUserMessageAt ?? b.createdAt) - Date.parse(a.lastUserMessageAt ?? a.createdAt))
        setSessions((current) => {
          const next = mergeSessionCatalog(
            current,
            records,
            workspaceRef.current.sessionFile,
            changedFiles,
            catalogRevision,
            sessionHasOpenExtensionUi,
          )
          sessionCatalogRef.current.set(cacheKey, next)
          return next
        })
        for (const [filePath, revision] of changedFiles) {
          if (pendingChangedFiles.get(filePath) === revision) pendingChangedFiles.delete(filePath)
        }
        if (pendingCatalogRevision === catalogRevision) pendingCatalogRevision = 0
      }).catch((error) => {
        if (!disposed && currentRequest === requestId) reportError(error)
      }).finally(() => {
        if (!disposed && currentRequest === requestId) setInitialized(true)
      })
    }
    const unsubscribe = bridge.sessions.onChanged((change) => {
      if ((change.harness ?? 'omp') !== harness) return
      const revision = ++nextRevision
      if (change.filePath) pendingChangedFiles.set(change.filePath, revision)
      else pendingCatalogRevision = revision
      window.clearTimeout(refreshTimer)
      refreshTimer = window.setTimeout(refresh, 80)
    })
    refresh()
    return () => {
      disposed = true
      unsubscribe()
      window.clearTimeout(refreshTimer)
    }
  }, [activeProject, bridge, harness, loadSessionCatalog, ready, reportError, sessionHasOpenExtensionUi, setSessions, workspaceReady, workspaceRef])

  return { meta, initialized, workspaceReady, refreshHarnesses }
}
