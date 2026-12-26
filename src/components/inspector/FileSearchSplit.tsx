import { ChevronDown, ChevronRight } from 'lucide-react'
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useI18n } from '@/lib/i18n'
import { ResizeHandle } from '../ResizeHandle'
import './FileSearchSplit.css'

const DEFAULT_RESULTS_HEIGHT = 220
const MIN_PANE_HEIGHT = 72
const SPLIT_OVERHEAD = 26 * 2 + 7

export function FileSearchSplit({ searching, results, children, revealTree }: { searching: boolean; results: ReactNode; children: ReactNode; revealTree?: boolean }) {
  const { t } = useI18n()
  const split = useRef<HTMLDivElement>(null)
  const id = useId()
  const [height, setHeight] = useState(DEFAULT_RESULTS_HEIGHT)
  const [availableHeight, setAvailableHeight] = useState(DEFAULT_RESULTS_HEIGHT + MIN_PANE_HEIGHT + SPLIT_OVERHEAD)
  const [resultsCollapsed, setResultsCollapsed] = useState(false)
  const [treeCollapsed, setTreeCollapsed] = useState(false)
  if (revealTree && treeCollapsed) setTreeCollapsed(false)
  const maxHeight = Math.max(MIN_PANE_HEIGHT, availableHeight - MIN_PANE_HEIGHT - SPLIT_OVERHEAD)
  const boundedHeight = Math.max(MIN_PANE_HEIGHT, Math.min(height, maxHeight))

  useEffect(() => {
    if (!split.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => { if (entry) setAvailableHeight(entry.contentRect.height) })
    observer.observe(split.current)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!searching) setResultsCollapsed(false)
  }, [searching])

  return <div className="file-search-split" ref={split} data-results-collapsed={searching && resultsCollapsed || undefined} data-tree-collapsed={treeCollapsed || undefined} style={{ '--files-search-results-height': `${boundedHeight}px` } as CSSProperties}>
    {searching ? <section className="file-search-split__results">
      <button type="button" className="file-search-split__heading" data-testid="search-results-toggle" aria-expanded={!resultsCollapsed} aria-controls={`${id}-results`} onClick={() => setResultsCollapsed((collapsed) => !collapsed)}>
        {resultsCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}{t('inspector.files.searchResultsHeading')}
      </button>
      <div id={`${id}-results`} className="files-search-results scroll-area" data-testid="project-search-results" hidden={resultsCollapsed}>{results}</div>
    </section> : null}
    {searching && !resultsCollapsed && !treeCollapsed ? <ResizeHandle orientation="horizontal" inverted label={t('inspector.files.resizeSearchSplit')} value={boundedHeight} min={MIN_PANE_HEIGHT} max={maxHeight} defaultValue={DEFAULT_RESULTS_HEIGHT} containerSelector=".file-search-split" cssVariable="--files-search-results-height" testId="files-search-resize" onChange={setHeight} /> : null}
    <section className="file-search-split__tree">
      <button type="button" className="file-search-split__heading" data-testid="file-tree-toggle" aria-expanded={!treeCollapsed} aria-controls={`${id}-tree`} onClick={() => setTreeCollapsed((collapsed) => !collapsed)}>
        {treeCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}{t('inspector.files.fileTreeHeading')}
      </button>
      <div id={`${id}-tree`} className="file-search-split__tree-body" hidden={treeCollapsed}>{children}</div>
    </section>
  </div>
}
