import { ChevronDown, ChevronUp, ChevronsUpDown } from 'lucide-react'
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useI18n } from '@/lib/i18n'
import { ResizeHandle } from '../ResizeHandle'
import { IconButton } from '../ui'
import './FileSearchSplit.css'

const DEFAULT_RESULTS_HEIGHT = 220
const MIN_PANE_HEIGHT = 72
const DIVIDER_HEIGHT = 22
type CollapsedPane = 'results' | 'tree'

export function FileSearchSplit({ searching, results, children }: { searching: boolean; results: ReactNode; children: ReactNode }) {
  const { t } = useI18n()
  const split = useRef<HTMLDivElement>(null)
  const divider = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState(DEFAULT_RESULTS_HEIGHT)
  const [availableHeight, setAvailableHeight] = useState(DEFAULT_RESULTS_HEIGHT + MIN_PANE_HEIGHT + DIVIDER_HEIGHT)
  const [collapsed, setCollapsed] = useState<CollapsedPane>()
  const [menuOpen, setMenuOpen] = useState(false)
  const maxHeight = Math.max(MIN_PANE_HEIGHT, availableHeight - MIN_PANE_HEIGHT - DIVIDER_HEIGHT)
  const boundedHeight = Math.max(MIN_PANE_HEIGHT, Math.min(height, maxHeight))

  useEffect(() => {
    if (!split.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => { if (entry) setAvailableHeight(entry.contentRect.height) })
    observer.observe(split.current)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (searching) return
    setCollapsed(undefined)
    setMenuOpen(false)
  }, [searching])

  useEffect(() => {
    if (!menuOpen) return
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !divider.current?.contains(event.target)) setMenuOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setMenuOpen(false)
      divider.current?.querySelector<HTMLButtonElement>('.icon-button')?.focus()
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [menuOpen])

  const collapse = (pane: CollapsedPane) => {
    setCollapsed(pane)
    setMenuOpen(false)
    divider.current?.querySelector<HTMLButtonElement>('.icon-button')?.focus()
  }

  return <div className="file-search-split" ref={split} data-collapsed={searching ? collapsed : undefined} style={{ '--files-search-results-height': `${boundedHeight}px` } as CSSProperties}>
    {searching ? <div className="files-search-results scroll-area" data-testid="project-search-results" hidden={collapsed === 'results'}>{results}</div> : null}
    {searching ? <div ref={divider} className="file-search-split__divider">
      {!collapsed ? <ResizeHandle orientation="horizontal" inverted label={t('inspector.files.resizeSearchSplit')} value={boundedHeight} min={MIN_PANE_HEIGHT} max={maxHeight} defaultValue={DEFAULT_RESULTS_HEIGHT} containerSelector=".file-search-split" cssVariable="--files-search-results-height" testId="files-search-resize" onChange={setHeight} /> : null}
      <IconButton size="small" data-testid="files-search-split-toggle" label={t(collapsed ? 'inspector.files.restoreSearchSplit' : 'inspector.files.searchSplitOptions')} aria-haspopup={collapsed ? undefined : 'menu'} aria-expanded={collapsed ? undefined : menuOpen} onClick={() => {
        if (collapsed) setCollapsed(undefined)
        else setMenuOpen(!menuOpen)
      }}>{collapsed === 'results' ? <ChevronDown size={14} /> : collapsed === 'tree' ? <ChevronUp size={14} /> : <ChevronsUpDown size={14} />}</IconButton>
      {menuOpen ? <div className="file-search-split__menu" role="menu">
        <button type="button" role="menuitem" data-testid="collapse-search-results" onClick={() => collapse('results')}>{t('inspector.files.collapseSearchResults')}</button>
        <button type="button" role="menuitem" data-testid="collapse-file-tree" onClick={() => collapse('tree')}>{t('inspector.files.collapseFileTree')}</button>
      </div> : null}
    </div> : null}
    <div className="file-search-split__tree" hidden={searching && collapsed === 'tree'}>{children}</div>
  </div>
}
