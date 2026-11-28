import { X } from 'lucide-react'
import { createPortal } from 'react-dom'
import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import type { CodeViewerTarget } from './ReadOnlyCodeViewer'
import { useI18n } from '@/lib/i18n'
import './FilePreviewTabs.css'

export interface FilePreviewTab {
  root: string
  path: string
  relativePath: string
  target?: CodeViewerTarget
}

export interface FilePreviewTabsState {
  tabs: FilePreviewTab[]
  active?: FilePreviewTab
  open(tab: FilePreviewTab): void
  select(path: string): void
  close(path: string): void
  closeToRight(path: string): void
  closeAll(): void
}

export function useFilePreviewTabs(projectId?: string): FilePreviewTabsState {
  const [state, setState] = useState<{ tabs: FilePreviewTab[]; activePath?: string }>({ tabs: [] })
  const projectRef = useRef(projectId)

  useEffect(() => {
    if (projectRef.current === projectId) return
    projectRef.current = projectId
    setState({ tabs: [] })
  }, [projectId])

  const open = useCallback((tab: FilePreviewTab) => {
    setState((current) => {
      const index = current.tabs.findIndex((candidate) => candidate.path === tab.path)
      if (index < 0) return { tabs: [...current.tabs, tab], activePath: tab.path }
      const existing = current.tabs[index]
      const next = [...current.tabs]
      next[index] = {
        ...existing,
        root: tab.root,
        relativePath: tab.relativePath,
        ...(tab.target ? { target: tab.target } : {}),
      }
      return { tabs: next, activePath: tab.path }
    })
  }, [])

  const select = useCallback((path: string) => {
    setState((current) => current.tabs.some((tab) => tab.path === path) ? { ...current, activePath: path } : current)
  }, [])

  const close = useCallback((path: string) => {
    setState((current) => {
      const index = current.tabs.findIndex((tab) => tab.path === path)
      if (index < 0) return current
      const tabs = current.tabs.filter((tab) => tab.path !== path)
      const activePath = current.activePath === path
        ? current.tabs[index + 1]?.path ?? current.tabs[index - 1]?.path
        : current.activePath
      return { tabs, activePath }
    })
  }, [])

  const closeToRight = useCallback((path: string) => {
    setState((current) => {
      const index = current.tabs.findIndex((tab) => tab.path === path)
      if (index < 0 || index === current.tabs.length - 1) return current
      const tabs = current.tabs.slice(0, index + 1)
      const activePath = tabs.some((tab) => tab.path === current.activePath) ? current.activePath : path
      return { tabs, activePath }
    })
  }, [])

  const closeAll = useCallback(() => {
    setState({ tabs: [] })
  }, [])

  return {
    tabs: state.tabs,
    active: state.tabs.find((tab) => tab.path === state.activePath),
    open,
    select,
    close,
    closeToRight,
    closeAll,
  }
}

export function FilePreviewTabs({
  tabs,
  activePath,
  onSelect,
  onClose,
  onCloseToRight,
  onCloseAll,
}: {
  tabs: readonly FilePreviewTab[]
  activePath?: string
  onSelect(path: string): void
  onClose(path: string): void
  onCloseToRight(path: string): void
  onCloseAll(): void
}) {
  const { t } = useI18n()
  const rootRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [menu, setMenu] = useState<{ path: string; x: number; y: number }>()

  useEffect(() => {
    if (!menu) return
    const closeMenu = (event: PointerEvent) => {
      if (event.target instanceof Node && (rootRef.current?.contains(event.target) || menuRef.current?.contains(event.target))) return
      setMenu(undefined)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(undefined)
    }
    document.addEventListener('pointerdown', closeMenu, true)
    document.addEventListener('keydown', closeOnEscape, true)
    return () => {
      document.removeEventListener('pointerdown', closeMenu, true)
      document.removeEventListener('keydown', closeOnEscape, true)
    }
  }, [menu])

  const openMenu = (event: ReactMouseEvent, path: string) => {
    event.preventDefault()
    setMenu({
      path,
      x: Math.max(0, Math.min(event.clientX, window.innerWidth - 190)),
      y: Math.max(0, Math.min(event.clientY, window.innerHeight - 74)),
    })
  }

  if (!tabs.length) return null
  const menuIndex = menu ? tabs.findIndex((tab) => tab.path === menu.path) : -1

  return <div className="file-preview-tabs" ref={rootRef} data-testid="file-preview-tabs">
    <div className="file-preview-tabs__list" role="tablist" aria-label={t('inspector.codeViewer.openFiles')}>
      {tabs.map((tab) => {
        const active = tab.path === activePath
        const name = tab.relativePath.split(/[\\/]/).at(-1) ?? tab.relativePath
        return <div
          className={active ? 'file-preview-tab is-active' : 'file-preview-tab'}
          key={tab.path}
          title={tab.path}
          onContextMenu={(event) => openMenu(event, tab.path)}
        >
          <button type="button" className="file-preview-tab__select" role="tab" aria-selected={active} tabIndex={active ? 0 : -1} onClick={() => onSelect(tab.path)}>{name}</button>
          <button type="button" className="file-preview-tab__close" aria-label={t('inspector.codeViewer.closeTab', { name })} onClick={() => onClose(tab.path)}><X size={13} /></button>
        </div>
      })}
    </div>
    {menu ? createPortal(<div ref={menuRef} className="file-preview-tabs__menu" role="menu" style={{ left: menu.x, top: menu.y }}>
      <button
        type="button"
        role="menuitem"
        disabled={menuIndex < 0 || menuIndex === tabs.length - 1}
        onClick={() => {
          onCloseToRight(menu.path)
          setMenu(undefined)
        }}
      >{t('inspector.codeViewer.closeFilesToRight')}</button>
      <button type="button" role="menuitem" data-testid="close-all-file-tabs" onClick={() => { onCloseAll(); setMenu(undefined) }}>{t('inspector.codeViewer.closeAllFiles')}</button>
    </div>, document.body) : null}
  </div>
}
