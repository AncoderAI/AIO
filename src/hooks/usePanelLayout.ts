import { useEffect, useRef, useState } from 'react'
import type { WorkspaceView } from '@/types/api'

export const INSPECTOR_MIN = 340
export const INSPECTOR_DEFAULT = 520
export const CHAT_MIN = 360
export const TERMINAL_MIN = 170
export const TERMINAL_DEFAULT = 310
export const WORKSPACE_ROW_MIN = 220
export const SMALLEST_LAYOUT_BREAKPOINT = 720

const readPanelSize = (key: string, fallback: number) => {
  if (typeof window === 'undefined') return fallback
  const value = Number(window.localStorage.getItem(key))
  return Number.isFinite(value) && value > 0 ? value : fallback
}

interface UsePanelLayoutOptions {
  sidebarOpen: boolean
  inspectorOpen: boolean
  setInspectorOpen(value: boolean): void
  closeSmallestPanels(patch: { sidebarOpen?: false; inspectorOpen?: false }): void
  terminalOpen: boolean
  terminalCompact: boolean
  composerRuntime: string
  view: WorkspaceView
}

export function usePanelLayout({
  sidebarOpen,
  inspectorOpen,
  setInspectorOpen,
  closeSmallestPanels,
  terminalOpen,
  terminalCompact,
  composerRuntime,
  view,
}: UsePanelLayoutOptions) {
  const [compactLayout, setCompactLayout] = useState(() => window.matchMedia('(max-width: 980px)').matches)
  const [smallestLayout, setSmallestLayout] = useState(() => window.matchMedia(`(max-width: ${SMALLEST_LAYOUT_BREAKPOINT}px)`).matches)
  const [smallestSidebarAllowed, setSmallestSidebarAllowed] = useState(false)
  const [smallestInspectorAllowed, setSmallestInspectorAllowed] = useState(false)
  const [inspectorWidth, setInspectorWidth] = useState(() => readPanelSize('prime-work.inspector-width', INSPECTOR_DEFAULT))
  const [terminalHeight, setTerminalHeight] = useState(() => readPanelSize('prime-work.terminal-height', TERMINAL_DEFAULT))
  const [inspectorMax, setInspectorMax] = useState(660)
  const [terminalMax, setTerminalMax] = useState(520)
  const workspaceRowRef = useRef<HTMLDivElement>(null)
  const sessionWorkspaceRef = useRef<HTMLDivElement>(null)
  const compactRestoreRef = useRef<'inspector' | null>(null)
  const terminalBounds = useRef({ compact: false, max: 520 })
  const sidebarSuppressed = smallestLayout && sidebarOpen && !smallestSidebarAllowed
  const inspectorSuppressed = smallestLayout && inspectorOpen && !smallestInspectorAllowed
  const visibleSidebarOpen = sidebarOpen && !sidebarSuppressed
  const visibleInspectorOpen = inspectorOpen && !inspectorSuppressed

  useEffect(() => {
    const sync = () => {
      const smallestLayout = window.innerWidth <= SMALLEST_LAYOUT_BREAKPOINT
      setCompactLayout(window.innerWidth <= 980)
      setSmallestLayout(smallestLayout)
      if (smallestLayout) {
        setSmallestSidebarAllowed(false)
        setSmallestInspectorAllowed(false)
      }
    }
    sync()
    window.addEventListener('resize', sync)
    return () => window.removeEventListener('resize', sync)
  }, [])

  useEffect(() => {
    if (!smallestLayout) return
    const patch: { sidebarOpen?: false; inspectorOpen?: false } = {}
    if (sidebarSuppressed) patch.sidebarOpen = false
    if (inspectorSuppressed) patch.inspectorOpen = false
    if (patch.sidebarOpen === false || patch.inspectorOpen === false) closeSmallestPanels(patch)
  }, [closeSmallestPanels, inspectorSuppressed, sidebarSuppressed, smallestLayout])

  useEffect(() => {
    if (compactLayout && visibleSidebarOpen && visibleInspectorOpen) {
      compactRestoreRef.current = 'inspector'
      setInspectorOpen(false)
    } else if (!compactLayout && compactRestoreRef.current === 'inspector' && visibleSidebarOpen && !visibleInspectorOpen) {
      compactRestoreRef.current = null
      setInspectorOpen(true)
    }
  }, [compactLayout, setInspectorOpen, visibleInspectorOpen, visibleSidebarOpen])

  useEffect(() => {
    if (view !== 'session' || !compactLayout || !visibleInspectorOpen) return
    const selectors = window.innerWidth <= SMALLEST_LAYOUT_BREAKPOINT
      ? '.conversation-pane, .terminal-drawer, .session-workspace > .resize-handle'
      : '.title-toolbar, .conversation-pane, .terminal-drawer, .session-workspace > .resize-handle'
    const targets = [...document.querySelectorAll<HTMLElement>(selectors)]
    for (const target of targets) target.inert = true
    return () => { for (const target of targets) target.inert = false }
  }, [compactLayout, terminalOpen, view, visibleInspectorOpen])

  useEffect(() => {
    const row = workspaceRowRef.current
    const workspace = sessionWorkspaceRef.current
    if (!row || !workspace) return
    const compact = terminalCompact && view === 'session'
    const docks = [...workspace.querySelectorAll<HTMLElement>('.conversation-bottom-dock, .coding-cli-composer')]
    const syncBounds = () => {
      if (!window.matchMedia('(max-width: 980px)').matches) {
        setInspectorMax(Math.max(INSPECTOR_MIN, row.clientWidth - CHAT_MIN))
      }
      const dock = compact ? docks.find((element) => element.offsetHeight > 0) : undefined
      if (compact && !dock && docks.length) return
      let reservedHeight = WORKSPACE_ROW_MIN
      if (dock) {
        const style = getComputedStyle(dock)
        reservedHeight = dock.getBoundingClientRect().height + Number.parseFloat(style.marginBlockStart) + Number.parseFloat(style.marginBlockEnd)
      }
      const max = Math.max(TERMINAL_MIN, Math.floor(workspace.clientHeight - reservedHeight))
      const previous = terminalBounds.current
      terminalBounds.current = { compact, max }
      setTerminalMax(max)
      setTerminalHeight((height) => compact && (!previous.compact || height === previous.max)
        ? max
        : Math.min(max, Math.max(TERMINAL_MIN, height)))
    }
    syncBounds()
    const observer = new ResizeObserver(syncBounds)
    observer.observe(row)
    observer.observe(workspace)
    for (const dock of docks) observer.observe(dock, { box: 'border-box' })
    return () => observer.disconnect()
  }, [composerRuntime, inspectorOpen, terminalCompact, terminalOpen, view])

  useEffect(() => setInspectorWidth((value) => Math.min(inspectorMax, Math.max(INSPECTOR_MIN, value))), [inspectorMax])
  useEffect(() => { window.localStorage.setItem('prime-work.inspector-width', String(inspectorWidth)) }, [inspectorWidth])
  useEffect(() => { window.localStorage.setItem('prime-work.terminal-height', String(terminalHeight)) }, [terminalHeight])

  return {
    compactLayout,
    sidebarSuppressed,
    inspectorSuppressed,
    setSmallestSidebarAllowed,
    setSmallestInspectorAllowed,
    compactRestoreRef,
    inspectorWidth,
    setInspectorWidth,
    terminalHeight,
    setTerminalHeight,
    inspectorMax,
    terminalMax,
    workspaceRowRef,
    sessionWorkspaceRef,
  }
}
