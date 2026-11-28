import { X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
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

  return {
    tabs: state.tabs,
    active: state.tabs.find((tab) => tab.path === state.activePath),
    open,
    select,
    close,
  }
}

export function FilePreviewTabs({
  tabs,
  activePath,
  onSelect,
  onClose,
}: {
  tabs: readonly FilePreviewTab[]
  activePath?: string
  onSelect(path: string): void
  onClose(path: string): void
}) {
  const { t } = useI18n()
  if (!tabs.length) return null

  return <div className="file-preview-tabs" data-testid="file-preview-tabs">
    <div className="file-preview-tabs__list" role="tablist" aria-label={t('inspector.codeViewer.openFiles')}>
      {tabs.map((tab) => {
        const active = tab.path === activePath
        const name = tab.relativePath.split(/[\\/]/).at(-1) ?? tab.relativePath
        return <div
          className={active ? 'file-preview-tab is-active' : 'file-preview-tab'}
          key={tab.path}
          title={tab.path}
        >
          <button type="button" className="file-preview-tab__select" role="tab" aria-selected={active} tabIndex={active ? 0 : -1} onClick={() => onSelect(tab.path)}>{name}</button>
          <button type="button" className="file-preview-tab__close" aria-label={t('inspector.codeViewer.closeTab', { name })} onClick={() => onClose(tab.path)}><X size={13} /></button>
        </div>
      })}
    </div>
  </div>
}
