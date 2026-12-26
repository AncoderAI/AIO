import { X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { errorMessage } from '@/lib/errors'
import { highlightVisibleCode, type CodeHighlightToken } from '@/lib/code-viewer-syntax'
import { useI18n } from '@/lib/i18n'
import type { PrimeWorkApi } from '@/types/api'
import { IconButton } from '../ui'

export interface CodeViewerTarget { line: number; column?: number; revision: number; onNavigate?(success: boolean): void }

interface CodeFileHandle {
  id: string
  fileName: string
  totalLines: number
}

interface CodeLinePage {
  start: number
  lines: string[]
}

type CodeProjectApi = PrimeWorkApi['projects'] & {
  openCodeFile(root: string, path: string): Promise<CodeFileHandle>
  readCodeLines(id: string, start: number, count: number): Promise<CodeLinePage>
  closeCodeFile(id: string): Promise<void>
}

const ROW_HEIGHT = 20
const WINDOW_LINES = 96
const MAX_RENDERED_COLUMNS = 4_096
const MAX_SCROLL_HEIGHT = 8_000_000

export function ReadOnlyCodeViewer({
  root,
  path,
  relativePath,
  target,
  showHeader = true,
  onClose,
}: {
  root: string
  path: string
  relativePath: string
  target?: CodeViewerTarget
  showHeader?: boolean
  onClose(): void
}) {
  const { t } = useI18n()
  const [handle, setHandle] = useState<CodeFileHandle>()
  const [page, setPage] = useState<CodeLinePage>({ start: 0, lines: [] })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [currentLine, setCurrentLine] = useState<number>()
  const [currentColumn, setCurrentColumn] = useState<number>()
  const requestRevision = useRef(0)
  const targetRevision = useRef<number | undefined>(undefined)
  const navigationRevision = useRef(0)
  const scroller = useRef<HTMLDivElement>(null)

  const api = useMemo(() => window.prime?.projects as CodeProjectApi | undefined, [])

  useEffect(() => {
    let active = true
    let opened: CodeFileHandle | undefined
    setLoading(true)
    setError('')
    setHandle(undefined)
    setPage({ start: 0, lines: [] })
    setCurrentLine(undefined)
    setCurrentColumn(undefined)
    targetRevision.current = undefined
    navigationRevision.current += 1
    void api?.openCodeFile(root, path).then((next) => {
      opened = next
      if (!active) return api.closeCodeFile(next.id)
      setHandle(next)
      setLoading(false)
    }).catch((reason) => {
      if (!active) return
      setError(errorMessage(reason))
      setLoading(false)
    })
    return () => {
      active = false
      navigationRevision.current += 1
      requestRevision.current += 1
      if (opened) void api?.closeCodeFile(opened.id).catch(() => undefined)
    }
  }, [api, root, path])

  const loadPage = useCallback(async (line: number) => {
    if (!api || !handle) return
    const nextStart = Math.max(0, Math.min(line, Math.max(0, handle.totalLines - WINDOW_LINES)))
    const revision = ++requestRevision.current
    try {
      const next = await api.readCodeLines(handle.id, nextStart, WINDOW_LINES)
      if (requestRevision.current === revision) {
        setPage(next)
        return true
      }
    } catch (reason) {
      if (requestRevision.current === revision) setError(errorMessage(reason))
    }
  }, [api, handle])

  const scrollToLine = useCallback((line: number) => {
    const element = scroller.current
    if (!element || !handle) return
    const zeroBased = Math.max(0, Math.min(line - 1, Math.max(0, handle.totalLines - 1)))
    const directHeight = handle.totalLines * ROW_HEIGHT
    element.scrollTop = directHeight <= MAX_SCROLL_HEIGHT
      ? zeroBased * ROW_HEIGHT
      : (zeroBased / Math.max(1, handle.totalLines - 1)) * Math.max(0, element.scrollHeight - element.clientHeight)
  }, [handle])

  const jumpTo = useCallback((lineValue: number, columnValue?: number, onNavigate?: CodeViewerTarget['onNavigate']) => {
    if (!handle || !Number.isFinite(lineValue)) return
    const line = Math.max(1, Math.min(Math.trunc(lineValue), Math.max(1, handle.totalLines)))
    const column = columnValue === undefined || !Number.isFinite(columnValue)
      ? undefined
      : Math.max(1, Math.trunc(columnValue))
    setCurrentLine(line)
    setCurrentColumn(column)
    const revision = ++navigationRevision.current
    void loadPage(Math.max(0, line - 1 - 24)).then((loaded) => {
      if (navigationRevision.current !== revision || !loaded) {
        onNavigate?.(false)
        return
      }
      requestAnimationFrame(() => {
        if (navigationRevision.current !== revision) return
        scrollToLine(line)
        onNavigate?.(true)
      })
    })
  }, [handle, loadPage, scrollToLine])

  useEffect(() => {
    if (!handle || !target || targetRevision.current === target.revision) return
    targetRevision.current = target.revision
    jumpTo(target.line, target.column, target.onNavigate)
  }, [handle, target, jumpTo])

  useEffect(() => {
    if (error) target?.onNavigate?.(false)
  }, [error, target])

  useEffect(() => {
    if (handle && currentLine === undefined && target === undefined) void loadPage(0)
  }, [handle, currentLine, target, loadPage])

  const highlightedLines = useMemo(
    () => highlightVisibleCode(relativePath, page.lines.map((line) => line.slice(0, MAX_RENDERED_COLUMNS))),
    [relativePath, page.lines],
  )

  const onScroll = () => {
    const element = scroller.current
    if (!element || !handle) return
    const directHeight = handle.totalLines * ROW_HEIGHT
    const visibleStart = directHeight <= MAX_SCROLL_HEIGHT
      ? Math.max(0, Math.floor(element.scrollTop / ROW_HEIGHT) - 16)
      : Math.floor((element.scrollTop / Math.max(1, element.scrollHeight - element.clientHeight)) * Math.max(0, handle.totalLines - WINDOW_LINES))
    if (visibleStart < page.start || visibleStart + 64 > page.start + page.lines.length) {
      void loadPage(visibleStart)
    }
  }

  const displayedLineCount = handle?.totalLines ?? 0
  const directHeight = displayedLineCount * ROW_HEIGHT
  const scrollHeight = Math.min(directHeight, MAX_SCROLL_HEIGHT)
  const rowOffset = directHeight <= MAX_SCROLL_HEIGHT
    ? page.start * ROW_HEIGHT
    : (page.start / Math.max(1, displayedLineCount - WINDOW_LINES)) * Math.max(0, scrollHeight - WINDOW_LINES * ROW_HEIGHT)

  const renderHighlightedSourceLine = (line: string, tokens: CodeHighlightToken[], lineNumber: number) => {
    const column = lineNumber === currentLine ? currentColumn : undefined
    const locatedIndex = column === undefined ? undefined : Math.min(line.slice(0, MAX_RENDERED_COLUMNS).length, column - 1)
    let offset = 0
    const rendered = tokens.map((token, index) => {
      const start = offset
      const end = start + token.text.length
      offset = end
      const colored = token.kind !== 'plain' && token.kind !== 'operator' && token.kind !== 'punctuation'
      if (locatedIndex === undefined || locatedIndex < start || locatedIndex >= end) {
        return colored ? <span className={`code-highlight code-highlight--${token.kind}`} key={`${index}:${start}`}>{token.text}</span> : token.text
      }
      const local = locatedIndex - start
      return <span className={colored ? `code-highlight code-highlight--${token.kind}` : undefined} key={`${index}:${start}`}>
        {token.text.slice(0, local)}
        <mark className="code-viewer__located-column">{token.text[local]}</mark>
        {token.text.slice(local + 1)}
      </span>
    })
    if (locatedIndex === offset) rendered.push(<mark className="code-viewer__located-column" key="located-eol"> </mark>)
    return <>
      {rendered.length ? rendered : ' '}
      {line.length > MAX_RENDERED_COLUMNS ? <span className="code-viewer__truncated"> {t('inspector.codeViewer.lineTruncated', { count: line.length - MAX_RENDERED_COLUMNS })}</span> : null}
    </>
  }

  return <section className="code-viewer" data-testid="read-only-code-viewer" data-ready={handle ? 'true' : 'false'}>
    {showHeader ? <header className="code-viewer__toolbar">
      <IconButton size="small" label={t('inspector.codeViewer.close')} onClick={onClose}><X size={14} /></IconButton>
      <strong title={path}>{handle?.fileName ?? relativePath}</strong>
    </header> : null}
    {error ? <div className="code-viewer__message" role="alert">{error}</div> : null}
    {loading ? <div className="code-viewer__message">{t('inspector.codeViewer.loading')}</div> : null}
    {!error && !loading && handle ? <div ref={scroller} className="code-viewer__source scroll-area" data-testid="code-viewer-scroll" data-loaded-start={page.start} data-loaded-end={page.start + page.lines.length} onScroll={onScroll}>
      <div className="code-viewer__spacer" style={{ height: `${scrollHeight}px` }}>
        <div className="code-viewer__rows" style={{ transform: `translateY(${rowOffset}px)` }}>
          {page.lines.map((line, index) => {
            const lineNumber = page.start + index + 1
            return <div className="code-viewer__line" aria-current={lineNumber === currentLine ? 'true' : undefined} style={{ height: ROW_HEIGHT, background: lineNumber === currentLine ? 'color-mix(in srgb, var(--accent) 12%, transparent)' : undefined }} key={`${page.start + index}:${line.length}`}><span>{lineNumber}</span><code>{renderHighlightedSourceLine(line, highlightedLines[index] ?? [], lineNumber)}</code></div>
          })}
        </div>
      </div>
    </div> : null}
  </section>
}
