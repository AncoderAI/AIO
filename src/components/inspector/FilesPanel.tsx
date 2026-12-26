import {
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Folder,
  FolderOpen,
  RefreshCw,
  Search,
} from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { codeFileKind } from '@/lib/code-file-kind'
import { basename } from '@/lib/data'
import { errorMessage } from '@/lib/errors'
import { resolveFilePrediction } from '@/lib/file-prediction-navigation'
import { absoluteProjectPath, type FilePreviewRequest } from '@/lib/file-preview-link'
import { useI18n } from '@/lib/i18n'
import { canOpenDocument } from '@/lib/open-document'
import type { Prediction } from '@/lib/prediction'
import type { GitStatus, ProjectFileEntry, ProjectFileListing, ProjectRecord } from '@/types/api'
import { EmptyState } from '../ui'
import { ResizeHandle } from '../ResizeHandle'
import { FilePreviewTabs, useFilePreviewTabs } from './FilePreviewTabs'
import { FileSearchSplit } from './FileSearchSplit'
import { ReadOnlyCodeViewer } from './ReadOnlyCodeViewer'
import './FilesPanelInteractions.css'

export interface FileTreeNode {
  id: string
  name: string
  path: string
  fullPath: string
  root: string
  type: 'directory' | 'file'
  children: FileTreeNode[]
  /** Whether `children` reflects a real fetch. Always true for files; false for a directory not yet expanded. */
  childrenLoaded: boolean
  depth: number
}

const TREE_REFRESH_MS = 3_000

interface FileSearchResult { root: string; path: string }
interface CodeSearchResult extends FileSearchResult { line: number; column: number; preview: string }

type ProjectSearchApi = typeof window.prime.projects & {
  searchProjectFiles?(root: string, query: string, requestId: string): Promise<{ paths: string[]; truncated: boolean }>
  searchProjectCode?(root: string, query: string, requestId: string): Promise<{ matches: Array<{ path: string; line: number; column: number; preview: string }>; truncated: boolean }>
  cancelProjectSearch?(requestId: string): Promise<void>
}

function fileLocationQuery(value: string): { query: string; line?: number; column?: number } {
  const match = /^(.*?):(\d+)(?::(\d+))?$/.exec(value.trim())
  if (!match?.[1]) return { query: value.trim() }
  return { query: match[1], line: Number(match[2]), column: match[3] ? Number(match[3]) : undefined }
}

export function isReadOnlyPreviewFile(filename: string): boolean {
  return codeFileKind(filename) !== undefined
}

function compareNodes(a: FileTreeNode, b: FileTreeNode): number {
  if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
}

export function buildTreeFromEntries(
  entries: ProjectFileEntry[],
  root: string,
  baseDepth = 0,
  /** Whether `entries` is a complete recursive listing (true, e.g. search) vs. a single directory level (false). */
  childrenLoaded = true,
): FileTreeNode[] {
  const rootNodes: FileTreeNode[] = []
  const nodeMap = new Map<string, FileTreeNode>()

  const getOrCreateDir = (dirPath: string): FileTreeNode => {
    const normalized = dirPath.replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/')
    let node = nodeMap.get(normalized)
    if (node) return node

    const lastSlash = normalized.lastIndexOf('/')
    const parentPath = lastSlash === -1 ? '' : normalized.slice(0, lastSlash)
    const name = lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1)
    const depth = baseDepth + (normalized ? normalized.split('/').length - 1 : 0)

    node = {
      id: `${root}\0${normalized}`,
      name,
      path: normalized,
      fullPath: `${root}/${normalized}`,
      root,
      type: 'directory',
      children: [],
      childrenLoaded,
      depth,
    }
    nodeMap.set(normalized, node)

    if (parentPath) {
      getOrCreateDir(parentPath).children.push(node)
    } else {
      rootNodes.push(node)
    }
    return node
  }

  for (const entry of entries) {
    if (!entry.path) continue
    const normalized = entry.path.replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/')
    if (!normalized) continue
    const lastSlash = normalized.lastIndexOf('/')
    const parentPath = lastSlash === -1 ? '' : normalized.slice(0, lastSlash)
    const name = lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1)
    const depth = baseDepth + (lastSlash === -1 ? 0 : normalized.split('/').length - 1)

    let node = nodeMap.get(normalized)
    if (node) {
      node.type = entry.type
    } else {
      node = {
        id: `${root}\0${normalized}`,
        name,
        path: normalized,
        fullPath: `${root}/${normalized}`,
        root,
        type: entry.type,
        children: [],
        childrenLoaded: entry.type === 'file' ? true : childrenLoaded,
        depth,
      }
      nodeMap.set(normalized, node)

      if (parentPath) {
        getOrCreateDir(parentPath).children.push(node)
      } else {
        rootNodes.push(node)
      }
    }
  }

  const sortNodes = (nodes: FileTreeNode[]) => {
    nodes.sort(compareNodes)
    for (const node of nodes) {
      if (node.children.length > 0) {
        sortNodes(node.children)
      }
    }
  }

  sortNodes(rootNodes)
  return rootNodes
}

/**
 * Maps one directory's immediate children (from `listDirectory`) to sibling nodes. Unlike
 * `buildTreeFromEntries`, it never fabricates ancestor placeholders — every entry here already
 * shares the same, already-known parent, so there is nothing to reconstruct.
 */
export function mapEntriesToNodes(entries: ProjectFileEntry[], root: string, depth: number): FileTreeNode[] {
  const nodes = entries.map((entry): FileTreeNode => {
    const normalized = entry.path.replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/')
    const lastSlash = normalized.lastIndexOf('/')
    const name = lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1)
    return {
      id: `${root}\0${normalized}`,
      name,
      path: normalized,
      fullPath: `${root}/${normalized}`,
      root,
      type: entry.type,
      children: [],
      childrenLoaded: entry.type === 'file',
      depth,
    }
  })
  nodes.sort(compareNodes)
  return nodes
}

function reconcileDirectory(nodes: FileTreeNode[], entries: ProjectFileEntry[], root: string, depth: number): FileTreeNode[] {
  const previous = new Map(nodes.map((node) => [node.path, node]))
  if (nodes.length === entries.length && entries.every(({ path, type }) => previous.get(path)?.type === type)) return nodes
  return mapEntriesToNodes(entries, root, depth).map((node) => {
    const existing = previous.get(node.path)
    return existing?.type === node.type ? existing : node
  })
}

/** Immutably replaces one node's children by id; the rest of the tree is left untouched (same array reference if `targetId` isn't found). */
export function updateNode(
  nodes: FileTreeNode[],
  targetId: string,
  updater: (node: FileTreeNode) => FileTreeNode,
): FileTreeNode[] {
  let changed = false
  const next = nodes.map((node) => {
    if (node.id === targetId) {
      const updated = updater(node)
      changed ||= updated !== node
      return updated
    }
    if (node.type === 'directory' && node.children.length > 0) {
      const children = updateNode(node.children, targetId, updater)
      if (children !== node.children) {
        changed = true
        return { ...node, children }
      }
    }
    return node
  })
  return changed ? next : nodes
}

export function buildProjectTree(
  groups: Array<{ root: string; listing: { entries: ProjectFileEntry[]; skipped: number } }>,
  _primaryFolder: string,
  /** Whether each group's `entries` is a complete recursive listing (true, e.g. search) vs. a single directory level (false). */
  childrenLoaded = true,
): FileTreeNode[] {
  if (groups.length === 0) return []
  if (groups.length === 1) {
    return buildTreeFromEntries(groups[0].listing.entries, groups[0].root, 0, childrenLoaded)
  }

  return groups.map(({ root, listing }) => ({
    id: root,
    name: basename(root),
    path: '',
    fullPath: root,
    root,
    type: 'directory' as const,
    children: buildTreeFromEntries(listing.entries, root, 1, childrenLoaded),
    childrenLoaded: true,
    depth: 0,
  }))
}

export function filterFileTree(nodes: FileTreeNode[], query: string): FileTreeNode[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return nodes

  const filterNode = (node: FileTreeNode): FileTreeNode | null => {
    const isMatch =
      node.name.toLowerCase().includes(normalized) || node.path.toLowerCase().includes(normalized)
    if (node.type === 'file') {
      return isMatch ? node : null
    }

    const filteredChildren = node.children
      .map(filterNode)
      .filter((child): child is FileTreeNode => child !== null)

    if (isMatch || filteredChildren.length > 0) {
      return {
        ...node,
        children: filteredChildren,
      }
    }
    return null
  }

  return nodes.map(filterNode).filter((node): node is FileTreeNode => node !== null)
}

export function flattenVisibleTree(
  nodes: FileTreeNode[],
  expandedIds: ReadonlySet<string>,
  isSearching: boolean,
): FileTreeNode[] {
  const result: FileTreeNode[] = []
  const traverse = (list: FileTreeNode[]) => {
    for (const node of list) {
      result.push(node)
      if (node.type === 'directory' && node.children.length > 0) {
        const isExpanded = isSearching || expandedIds.has(node.id)
        if (isExpanded) {
          traverse(node.children)
        }
      }
    }
  }
  traverse(nodes)
  return result
}

export function collectDirectoryIds(nodes: FileTreeNode[]): Set<string> {
  const ids = new Set<string>()
  const collect = (list: FileTreeNode[]) => {
    for (const node of list) {
      if (node.type === 'directory') {
        ids.add(node.id)
        collect(node.children)
      }
    }
  }
  collect(nodes)
  return ids
}

export function FilesPanel({
  project,
  git,
  visible = true,
  treeWidth = 220,
  treeWidthMax = Math.min(520, window.innerWidth - 480),
  onTreeWidthChange = () => undefined,
  onPreviewVisibilityChange,
  onReveal,
  previewRequest,
  predictionTarget,
}: {
  project?: ProjectRecord
  git: GitStatus
  visible?: boolean
  treeWidth?: number
  treeWidthMax?: number
  onTreeWidthChange?(value: number): void
  onPreviewVisibilityChange?(open: boolean): void
  onReveal(path: string): void
  previewRequest?: FilePreviewRequest
  predictionTarget?: { id: number; action: Prediction; settle?(success: boolean): void }
}) {
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  const [treeRoots, setTreeRoots] = useState<FileTreeNode[]>([])
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [skipped, setSkipped] = useState(0)
  const [visibleLimit, setVisibleLimit] = useState(1_000)
  const [loadingIds, setLoadingIds] = useState<Set<string>>(() => new Set())
  const [expandErrors, setExpandErrors] = useState<Map<string, string>>(() => new Map())
  const [fileResults, setFileResults] = useState<FileSearchResult[]>([])
  const [codeResults, setCodeResults] = useState<CodeSearchResult[]>([])
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [searchTruncated, setSearchTruncated] = useState(false)
  const [contextMenu, setContextMenu] = useState<{ path: string; x: number; y: number; previewHtml: boolean; openDocument: boolean }>()
  const contextMenuRef = useRef<HTMLDivElement>(null)
  const [htmlPreviewError, setHtmlPreviewError] = useState('')
  const documentRequest = useRef(0)
  const pendingReveal = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(pendingReveal.current), [])
  const [openDocumentError, setOpenDocumentError] = useState(false)
  const loadToken = useRef(0)
  const loadedProject = useRef<string>(undefined)
  const initialListing = useRef<Promise<ProjectFileListing | undefined>>(undefined)
  const consumedPredictions = useRef(new Set<number>())
  const predictionRevision = useRef(0)
  const [directoryReveal, setDirectoryReveal] = useState<string>()
  const directoryReceipt = useRef<((success: boolean) => void) | undefined>(undefined)
  const revealButton = useRef<HTMLButtonElement>(null)
  const searchRevision = useRef(0)
  const navigationRevision = useRef(0)
  const previewTabs = useFilePreviewTabs(project?.id)
  const openPreviewTab = previewTabs.open
  const consumedPreviewRequest = useRef<FilePreviewRequest>(undefined)
  useEffect(() => {
    if (!previewRequest || previewRequest === consumedPreviewRequest.current || previewRequest.projectId !== project?.id) return
    consumedPreviewRequest.current = previewRequest
    const { root, relativePath, line, column } = previewRequest
    openPreviewTab({
      root,
      relativePath,
      path: absoluteProjectPath(root, relativePath),
      ...(line ? { target: { line, column, revision: ++navigationRevision.current } } : {}),
    })
  }, [openPreviewTab, previewRequest, project?.id])
  const previewVisible = Boolean(previewTabs.active)
  useLayoutEffect(() => { onPreviewVisibilityChange?.(visible && previewVisible) }, [onPreviewVisibilityChange, previewVisible, visible])

  const visibleNodes = useMemo(
    () => flattenVisibleTree(treeRoots, expandedIds, false),
    [treeRoots, expandedIds],
  )
  const liveFolders = useRef({ visibleNodes, expandedIds, loadingIds })
  liveFolders.current = { visibleNodes, expandedIds, loadingIds }
  const projectKey = project && JSON.stringify([project.id, project.primaryFolder, project.folders, project.harness])

  useEffect(() => {
    const api = window.prime?.projects
    if (!visible || !project || !projectKey || !api) return
    const token = ++loadToken.current
    const roots = project.folders.length ? project.folders : [project.primaryFolder]
    const isCurrent = () => loadToken.current === token
    let timer: number | undefined
    setLoadingIds(new Set())

    const load = async () => {
      loadedProject.current = undefined
      setTreeRoots([])
      setExpandedIds(new Set())
      setError('')
      setHtmlPreviewError('')
      setOpenDocumentError(false)
      setContextMenu(undefined)
      setSkipped(0)
      setVisibleLimit(1_000)
      setExpandErrors(new Map())
      setFileResults([])
      setCodeResults([])
      setSearchError('')
      setSearchTruncated(false)
      setSearchLoading(false)
      setLoading(true)
      try {
        const groups = await Promise.all(roots.map(async (root) => ({
          root, listing: await api.listDirectory(root, root, project.harness),
        })))
        if (!isCurrent()) return
        setSkipped(groups.reduce((sum, group) => sum + group.listing.skipped, 0))
        setTreeRoots(buildProjectTree(groups, project.primaryFolder, false))
        loadedProject.current = projectKey
        return groups.find(({ root }) => root === project.primaryFolder)?.listing
      } catch (reason) {
        if (isCurrent()) setError(errorMessage(reason))
      } finally {
        if (isCurrent()) {
          initialListing.current = undefined
          setLoading(false)
        }
      }
    }

    const refresh = async () => {
      const refreshDirectory = async (root: string, path: string, depth: number, id?: string) => {
        if (!isCurrent()) return
        const listing = await api.listDirectory(root, path, project.harness).catch(() => undefined)
        if (!isCurrent() || !listing || listing.skipped) return
        const reconcile = (nodes: FileTreeNode[]) => reconcileDirectory(nodes, listing.entries, root, depth)
        setTreeRoots((nodes) => {
          if (!id) return reconcile(nodes)
          return updateNode(nodes, id, (node) => {
            if (node.type !== 'directory') return node
            const children = reconcile(node.children)
            return node.childrenLoaded && children === node.children ? node : { ...node, children, childrenLoaded: true }
          })
        })
      }
      for (const root of roots) {
        await refreshDirectory(root, root, roots.length > 1 ? 1 : 0, roots.length > 1 ? root : undefined)
      }
      const { visibleNodes, expandedIds, loadingIds } = liveFolders.current
      for (const node of visibleNodes) {
        if (node.type === 'directory' && node.path && expandedIds.has(node.id) && !loadingIds.has(node.id)) {
          await refreshDirectory(node.root, node.fullPath, node.depth + 1, node.id)
        }
      }
    }
    const update = async () => {
      if (loadedProject.current === projectKey) await refresh()
      else {
        initialListing.current = load()
        await initialListing.current
      }
      if (isCurrent()) timer = window.setTimeout(() => { void update() }, TREE_REFRESH_MS)
    }
    void update()
    return () => {
      loadToken.current += 1
      initialListing.current = undefined
      window.clearTimeout(timer)
    }
  }, [visible, projectKey])

  useEffect(() => {
    const revision = ++predictionRevision.current
    if (!predictionTarget || consumedPredictions.current.has(predictionTarget.id)) return
    const { id, action } = predictionTarget
    const current = () => predictionRevision.current === revision
    let settled = false
    const settle = (success: boolean) => {
      if (settled) return
      settled = true
      predictionTarget.settle?.(success && current())
    }
    // Wait for the root load effect and let StrictMode discard its first setup.
    queueMicrotask(async () => {
      if (!current()) return
      consumedPredictions.current.add(id)
      const api = window.prime?.projects
      if (!visible || !project || !api || (action.type === 'file' && !api.openCodeFile)) return settle(false)
      const root = project.primaryFolder
      const multi = project.folders.length > 1
      if (project.folders.length && !project.folders.includes(root)) return settle(false)
      const list = async (directory: string) => {
        if (directory === root && initialListing.current) {
          const listing = await initialListing.current
          if (!listing) throw new Error('Root unavailable')
          return listing
        }
        return api.listDirectory(root, directory, project.harness)
      }
      const result = await resolveFilePrediction(action, root, list, current).catch(() => undefined)
      if (!result || !current()) return settle(false)
      if (action.type === 'file') {
        const { line } = action
        openPreviewTab({
          root, relativePath: result.path, path: absoluteProjectPath(root, result.path),
          target: { line: line ?? 1, revision: ++navigationRevision.current, onNavigate: settle },
        })
        return
      }
      const levels = result.directories.map(({ parent, entries }) => ({
        id: parent ? `${root}\0${parent}` : multi ? root : undefined,
        entries,
      }))
      setTreeRoots((nodes) => levels.reduce((tree, { id, entries }) => {
        if (!id) return reconcileDirectory(tree, entries, root, 0)
        return updateNode(tree, id, (node) => ({
          ...node, childrenLoaded: true,
          children: reconcileDirectory(node.children, entries, root, node.depth + 1),
        }))
      }, nodes))
      setExpandedIds((previous) => {
        const next = new Set(previous)
        for (const { id } of levels) if (id) next.add(id)
        return next
      })
      directoryReceipt.current = settle
      setDirectoryReveal(`${root}\0${result.path}`)
    })
    return () => {
      predictionRevision.current += 1
      if (consumedPredictions.current.has(id)) settle(false)
    }
  }, [predictionTarget?.id, projectKey, visible, previewRequest, openPreviewTab])

  useLayoutEffect(() => {
    if (!directoryReveal) return
    const index = visibleNodes.findIndex((node) => node.id === directoryReveal)
    if (index >= visibleLimit) {
      setVisibleLimit(index + 1_000)
      return
    }
    revealButton.current?.scrollIntoView?.({ block: 'nearest' })
    directoryReceipt.current?.(revealButton.current?.getAttribute('aria-expanded') === 'true')
    directoryReceipt.current = undefined
    setDirectoryReveal(undefined)
  }, [directoryReveal, visibleLimit, visibleNodes])

  useEffect(() => {
    if (!visible) return
    const trimmed = query.trim()
    const api = window.prime?.projects as ProjectSearchApi | undefined
    if (!project || !api || !trimmed) {
      setSearchLoading(false)
      setSearchError('')
      setSearchTruncated(false)
      setFileResults([])
      setCodeResults([])
      return
    }
    const revision = ++searchRevision.current
    const requestIds: string[] = []
    const timer = window.setTimeout(() => {
      const roots = project.folders.length ? project.folders : [project.primaryFolder]
      const location = fileLocationQuery(trimmed)
      setSearchLoading(true)
      setSearchError('')
      const run = async () => {
        const files: FileSearchResult[] = []
        const code: CodeSearchResult[] = []
        let truncated = false
        for (const root of roots) {
          if (searchRevision.current !== revision) break
          if (!api.searchProjectFiles || !api.searchProjectCode) throw new Error(t('inspector.files.searchUnavailable'))
          const fileRequestId = crypto.randomUUID()
          const codeRequestId = crypto.randomUUID()
          requestIds.push(fileRequestId, codeRequestId)
          const [fileResult, codeResult] = await Promise.all([
            api.searchProjectFiles(root, location.query, fileRequestId),
            api.searchProjectCode(root, location.query, codeRequestId),
          ])
          truncated ||= fileResult.truncated || codeResult.truncated
          files.push(...fileResult.paths.map((path) => ({ root, path })))
          code.push(...codeResult.matches.map((match) => ({ root, ...match })))
        }
        return { files, code, truncated }
      }
      void run().then(({ files, code, truncated }) => {
        if (searchRevision.current !== revision) return
        setSearchTruncated(truncated)
        setFileResults(files)
        const seen = new Set<string>()
        setCodeResults(code.filter((match) => {
          const key = `${match.root}\0${match.path}\0${match.line}\0${match.column}`
          if (seen.has(key)) return false
          seen.add(key)
          return true
        }))
      }).catch((reason) => {
        if (searchRevision.current === revision) setSearchError(errorMessage(reason))
      }).finally(() => {
        if (searchRevision.current === revision) setSearchLoading(false)
      })
    }, 180)
    return () => {
      window.clearTimeout(timer)
      searchRevision.current += 1
      for (const requestId of requestIds) void api.cancelProjectSearch?.(requestId).catch(() => undefined)
    }
  }, [project, query, t, visible])

  useLayoutEffect(() => {
    const menu = contextMenuRef.current
    if (!contextMenu || !menu) return
    const positionMenu = () => {
      const { width, height } = menu.getBoundingClientRect()
      menu.style.left = `${Math.max(4, Math.min(contextMenu.x, window.innerWidth - width - 4))}px`
      menu.style.top = `${Math.max(4, Math.min(contextMenu.y, window.innerHeight - height - 4))}px`
    }
    positionMenu()
    window.addEventListener('resize', positionMenu)
    return () => window.removeEventListener('resize', positionMenu)
  }, [contextMenu, t, visible])

  useEffect(() => {
    if (!visible) {
      setContextMenu(undefined)
      return
    }
    if (!contextMenu) return
    const close = () => setContextMenu(undefined)
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    window.addEventListener('pointerdown', close)
    window.addEventListener('blur', close)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('blur', close)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [contextMenu, visible])

  const loadChildren = async (node: FileTreeNode) => {
    if (!project || !window.prime) return
    const token = loadToken.current
    setExpandErrors((prev) => {
      if (!prev.has(node.id)) return prev
      const next = new Map(prev)
      next.delete(node.id)
      return next
    })
    setLoadingIds((prev) => new Set(prev).add(node.id))
    try {
      const listing = await window.prime.projects.listDirectory(node.root, node.fullPath, project.harness)
      if (loadToken.current !== token) return
      const children = mapEntriesToNodes(listing.entries, node.root, node.depth + 1)
      setTreeRoots((prev) =>
        updateNode(prev, node.id, (current) => ({ ...current, children, childrenLoaded: true })),
      )
      if (listing.skipped > 0) setSkipped((prev) => prev + listing.skipped)
    } catch (reason) {
      if (loadToken.current !== token) return
      setExpandErrors((prev) => new Map(prev).set(node.id, errorMessage(reason)))
      setExpandedIds((prev) => {
        const next = new Set(prev)
        next.delete(node.id)
        return next
      })
    } finally {
      if (loadToken.current === token) {
        setLoadingIds((prev) => {
          const next = new Set(prev)
          next.delete(node.id)
          return next
        })
      }
    }
  }

  const changed = useMemo(
    () => new Map(git.files.map((file) => [file.path, file.status])),
    [git.files],
  )

  const isSearching = Boolean(query.trim())
  const displayedNodes = visibleNodes.slice(0, visibleLimit)

  const handleQueryChange = (value: string) => {
    if (value === query) return
    searchRevision.current += 1
    setFileResults([])
    setCodeResults([])
    setSearchTruncated(false)
    setSearchError('')
    setSearchLoading(Boolean(value.trim()))
    setQuery(value)
  }

  const openContextMenu = (event: ReactMouseEvent, path: string, isFile = false) => {
    event.preventDefault()
    event.stopPropagation()
    const previewHtml = isFile && /\.html?$/i.test(path) && typeof window.prime?.projects.previewHtml === 'function'
    const openDocument = isFile && typeof window.prime?.app?.openDocument === 'function' && canOpenDocument(path)
    setContextMenu({ path, previewHtml, openDocument, x: event.clientX, y: event.clientY })
  }

  const previewContextHtml = async () => {
    const previewHtml = window.prime?.projects.previewHtml
    if (!contextMenu?.previewHtml || !previewHtml) return
    setContextMenu(undefined)
    setHtmlPreviewError('')
    try {
      await previewHtml(contextMenu.path)
    } catch (reason) {
      setHtmlPreviewError(errorMessage(reason))
    }
  }

  const openDocument = async (path: string) => {
    const app = window.prime?.app
    if (!app?.openDocument || !canOpenDocument(path)) return
    const token = loadToken.current
    const request = ++documentRequest.current
    setOpenDocumentError(false)
    let opened = false
    try {
      opened = await app.openDocument(path)
    } catch {
      // The bridge can reject or report failure with false.
    }
    if (loadToken.current === token && documentRequest.current === request) setOpenDocumentError(!opened)
  }

  const openContextDocument = async () => {
    if (!contextMenu?.openDocument) return
    const path = contextMenu.path
    setContextMenu(undefined)
    await openDocument(path)
  }

  const copyContextPath = async () => {
    if (!contextMenu) return
    await navigator.clipboard.writeText(contextMenu.path)
    setContextMenu(undefined)
  }

  const openSearchResult = (root: string, path: string, line?: number, column?: number) => {
    if (!project) return
    previewTabs.open({
      root,
      path: absoluteProjectPath(root, path),
      relativePath: path,
      ...(line ? { target: { line, ...(column ? { column } : {}), revision: ++navigationRevision.current } } : {}),
    })
  }

  const toggleExpand = (node: FileTreeNode) => {
    if (expandedIds.has(node.id)) {
      setExpandedIds((prev) => {
        const next = new Set(prev)
        next.delete(node.id)
        return next
      })
      return
    }
    setExpandedIds((prev) => new Set(prev).add(node.id))
    if (node.childrenLoaded || loadingIds.has(node.id)) return
    void loadChildren(node)
  }

  if (!visible) return null
  if (!project) {
    return (
      <EmptyState icon={<Folder size={24} />} title={t('inspector.files.emptyTitle')}>
        {t('inspector.files.emptyBody')}
      </EmptyState>
    )
  }

  const preview = previewTabs.active
  const treeMax = Math.max(120, treeWidthMax)
  const boundedTreeWidth = Math.min(treeMax, Math.max(120, treeWidth))
  return (
    <div className={preview ? 'files-panel files-panel--preview' : 'files-panel'} style={{ '--files-tree-width': `${boundedTreeWidth}px` } as CSSProperties}
      onClickCapture={() => { predictionRevision.current += 1 }}>
      <div className="files-panel__left">
      <div className="files-search">
        <Search size={13} />
        <input
          data-testid="project-search-input"
          value={query}
          onChange={(event) => handleQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || (fileResults.length === 0 && codeResults.length === 0)) return
            const location = fileLocationQuery(query)
            const exact = fileResults.find(({ path }) => path.toLowerCase() === location.query.toLowerCase()) ?? fileResults[0]
            if (exact) openSearchResult(exact.root, exact.path, location.line, location.column)
            else if (codeResults[0]) openSearchResult(codeResults[0].root, codeResults[0].path, codeResults[0].line, codeResults[0].column)
          }}
          placeholder={t('inspector.files.unifiedSearchPlaceholder')}
        />
      </div>

      <FileSearchSplit searching={isSearching} revealTree={Boolean(directoryReveal)} results={<>
        {searchLoading ? <p>{t('inspector.files.loading')}</p> : null}
        {searchError ? <p>{t('inspector.files.listError', { error: searchError })}</p> : null}
        {!searchLoading && !searchError && searchTruncated ? <p className="file-tree__skipped">{t('inspector.files.searchTruncated')}</p> : null}
        {!searchLoading && !searchError ? fileResults.map((result) => {
          const location = fileLocationQuery(query)
          return <button type="button" data-testid="project-search-result" data-search-kind="file" className="project-search-result" key={`file:${result.root}\0${result.path}`} onClick={() => openSearchResult(result.root, result.path, location.line, location.column)}>
            <span>{result.path}</span>
            {project.folders.length > 1 ? <small>{basename(result.root)}</small> : null}
          </button>
        }) : null}
        {!searchLoading && !searchError ? codeResults.map((result, index) => <button type="button" data-testid="project-search-result" data-search-kind="code" className="project-search-result project-search-result--code" key={`code:${result.root}\0${result.path}:${result.line}:${result.column}:${index}`} onClick={() => openSearchResult(result.root, result.path, result.line, result.column)}>
          <span>{result.path}:{result.line}:{result.column}</span>
          <code>{result.preview}</code>
          {project.folders.length > 1 ? <small>{basename(result.root)}</small> : null}
        </button>) : null}
        {!searchLoading && !searchError && fileResults.length === 0 && codeResults.length === 0 ? <p>{t('inspector.files.noMatch', { query })}</p> : null}
      </>}>

      <div className="file-tree scroll-area">
        <div className="file-tree__root-row" onContextMenu={(event) => openContextMenu(event, project.primaryFolder)}>
          <button
            type="button"
            className="tree-root"
            onClick={() => onReveal(project.primaryFolder)}
            title={project.primaryFolder}
          >
            <Folder size={14} />
            <strong>
              {project.folders.length > 1
                ? t('inspector.files.projectFoldersCount', { count: project.folders.length })
                : basename(project.primaryFolder)}
            </strong>
          </button>
          <button
            type="button"
            className="file-tree__open-folder"
            aria-label={t('inspector.files.openFolder')}
            title={t('inspector.files.openFolder')}
            onClick={(event) => {
              event.stopPropagation()
              onReveal(project.primaryFolder)
            }}
          >
            <FolderOpen size={12} />
          </button>
        </div>

        {loading ? <p>{t('inspector.files.loading')}</p> : null}
        {error ? <p>{t('inspector.files.listError', { error })}</p> : null}
        {htmlPreviewError ? <p role="alert">{t('inspector.files.previewHtmlError', { error: htmlPreviewError })}</p> : null}
        {openDocumentError ? <p role="alert">{t('inspector.files.openDocumentError')}</p> : null}
        {!loading && !error && skipped > 0 ? (
          <p className="file-tree__skipped">
            {t('inspector.files.skippedFolders', { count: skipped })}
          </p>
        ) : null}

        {!loading && !error
          ? displayedNodes.map((node) => {
              const isDirectory = node.type === 'directory'
              const isExpanded = expandedIds.has(node.id)
              const isLoadingNode = loadingIds.has(node.id)
              const nodeError = expandErrors.get(node.id)
              const canExpand = isDirectory && (!node.childrenLoaded || node.children.length > 0)
              const status =
                node.root === project.primaryFolder ? changed.get(node.path) : undefined

              if (isDirectory) {
                return (
                  <div className="file-tree__row" key={node.id} onContextMenu={(event) => openContextMenu(event, absoluteProjectPath(node.root, node.path))}>
                    <button
                      type="button"
                      className="file-tree__item is-directory"
                      ref={directoryReveal === node.id ? revealButton : undefined}
                      style={{ '--file-tree-depth': node.depth } as CSSProperties}
                      title={nodeError ? `${node.path || node.name}\n${nodeError}` : node.path || node.name}
                      aria-expanded={isExpanded}
                      onClick={() => toggleExpand(node)}
                      onDoubleClick={(e) => {
                        e.stopPropagation()
                        onReveal(node.fullPath)
                      }}
                    >
                      <span className="file-tree__chevron">
                        {isLoadingNode ? (
                          <RefreshCw className="spin" size={13} />
                        ) : canExpand ? (
                          isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />
                        ) : (
                          <span className="file-tree__expander-placeholder" />
                        )}
                      </span>
                      <span className="file-tree__icon">
                        {isExpanded ? <FolderOpen size={13} /> : <Folder size={13} />}
                      </span>
                      <span className="file-tree__name">{node.name}</span>
                      {nodeError ? <small className="file-tree__status file-tree__status--deleted">!</small> : null}
                      {status ? (
                        <small
                          className={`file-tree__status ${
                            status === 'M'
                              ? 'file-tree__status--modified'
                              : status === 'A'
                                ? 'file-tree__status--added'
                                : status === 'D'
                                  ? 'file-tree__status--deleted'
                                  : ''
                          }`}
                        >
                          {status}
                        </small>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      className="file-tree__open-folder"
                      aria-label={t('inspector.files.openFolder')}
                      title={t('inspector.files.openFolder')}
                      onClick={(event) => {
                        event.stopPropagation()
                        onReveal(node.fullPath)
                      }}
                    >
                      <FolderOpen size={12} />
                    </button>
                  </div>
                )
              }

              return (
                <button
                  type="button"
                  key={node.id}
                  className={preview?.path === node.fullPath ? 'file-tree__item is-file is-previewed' : 'file-tree__item is-file'}
                  style={{ '--file-tree-depth': node.depth } as CSSProperties}
                  title={node.path}
                  aria-current={preview?.path === node.fullPath ? 'true' : undefined}
                  onContextMenu={(event) => openContextMenu(event, absoluteProjectPath(node.root, node.path), true)}
                  onClick={(event) => {
                    window.clearTimeout(pendingReveal.current)
                    if (isReadOnlyPreviewFile(node.name) && typeof window.prime?.projects.openCodeFile === 'function') {
                      previewTabs.open({ root: node.root, path: node.fullPath, relativePath: node.path })
                    } else if (event.detail > 0 && canOpenDocument(node.fullPath) && window.prime?.app?.openDocument) {
                      // Let a double click open the document before Explorer takes focus.
                      const token = loadToken.current
                      pendingReveal.current = window.setTimeout(() => {
                        if (token === loadToken.current) onReveal(node.fullPath)
                      }, 400)
                    } else {
                      onReveal(node.fullPath)
                    }
                  }}
                  onDoubleClick={() => {
                    window.clearTimeout(pendingReveal.current)
                    if (canOpenDocument(node.fullPath) && typeof window.prime?.app?.openDocument === 'function') {
                      void openDocument(node.fullPath)
                    } else {
                      onReveal(node.fullPath)
                    }
                  }}
                >
                  <span className="file-tree__expander-placeholder" />
                  <span className="file-tree__name">{node.name}</span>
                  {status ? (
                    <small
                      className={`file-tree__status ${
                        status === 'M'
                          ? 'file-tree__status--modified'
                          : status === 'A'
                            ? 'file-tree__status--added'
                            : status === 'D'
                              ? 'file-tree__status--deleted'
                              : ''
                      }`}
                    >
                      {status}
                    </small>
                  ) : null}
                </button>
              )
            })
          : null}

        {!loading && !error && visibleNodes.length > displayedNodes.length ? (
          <button
            type="button"
            className="file-tree__show-more"
            onClick={() =>
              setVisibleLimit((limit) => Math.min(visibleNodes.length, limit + 1_000))
            }
          >
            {t('inspector.files.showMore', { count: Math.min(1_000, visibleNodes.length - displayedNodes.length) })}
          </button>
        ) : null}

        {!loading && !error && treeRoots.length > 0 && visibleNodes.length === 0 ? <p>{t('inspector.files.noProjectFiles')}</p> : null}
        {!loading && !error && treeRoots.length === 0 ? <p>{t('inspector.files.noProjectFiles')}</p> : null}
      </div>
      </FileSearchSplit>
      </div>
      {preview ? <ResizeHandle orientation="vertical" inverted label={t('inspector.files.resizeTree')} value={boundedTreeWidth} min={120} max={treeMax} defaultValue={220} containerSelector=".files-panel" cssVariable="--files-tree-width" testId="files-tree-resize" onChange={onTreeWidthChange} /> : null}
      {preview ? <div className="files-panel__preview">
        <FilePreviewTabs tabs={previewTabs.tabs} activePath={preview.path} onSelect={previewTabs.select} onClose={previewTabs.close} onCloseToRight={previewTabs.closeToRight} onCloseAll={previewTabs.closeAll} />
        <ReadOnlyCodeViewer
          key={`${preview.root}\0${preview.path}`}
          root={preview.root}
          path={preview.path}
          relativePath={preview.relativePath}
          target={preview.target}
          showHeader={false}
          onClose={() => previewTabs.close(preview.path)}
        />
      </div> : null}
      {contextMenu ? createPortal(<div ref={contextMenuRef} className="file-tree-context-menu" role="menu" onPointerDown={(event) => event.stopPropagation()}>
        {contextMenu.previewHtml ? <button type="button" role="menuitem" onClick={() => void previewContextHtml()}><ExternalLink size={13} />{t('inspector.files.previewHtml')}</button> : null}
        {contextMenu.openDocument ? <button type="button" role="menuitem" onClick={() => void openContextDocument()}><ExternalLink size={13} />{t('inspector.files.openDocument')}</button> : null}
        <button type="button" role="menuitem" data-testid="copy-path-menu-item" onClick={() => void copyContextPath()}><Copy size={13} />{t('inspector.files.copyPath')}</button>
      </div>, document.body) : null}
    </div>
  )
}
