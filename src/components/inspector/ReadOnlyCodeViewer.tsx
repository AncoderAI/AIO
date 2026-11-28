import { Clipboard, Code2, FileJson2, FileText, LocateFixed, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { errorMessage } from '@/lib/errors'
import { highlightVisibleCode, type CodeHighlightToken } from '@/lib/code-viewer-syntax'
import { useI18n } from '@/lib/i18n'
import type { PrimeWorkApi } from '@/types/api'
import { IconButton } from '../ui'

export type CodeViewerMode = 'range' | 'whole' | 'preview'
export interface CodeViewerTarget { line: number; column?: number; revision: number }

interface CodeFileHandle {
  id: string
  fileName: string
  byteLength: number
  totalLines: number
  kind: 'source' | 'markdown' | 'json'
}

interface CodeLinePage {
  start: number
  lines: string[]
}

type CodeProjectApi = PrimeWorkApi['projects'] & {
  openCodeFile(root: string, path: string): Promise<CodeFileHandle>
  readCodeLines(id: string, start: number, count: number): Promise<CodeLinePage>
  readCodeText(id: string): Promise<string>
  closeCodeFile(id: string): Promise<void>
}

const ROW_HEIGHT = 20
const WINDOW_LINES = 96
const WHOLE_TEXT_LIMIT = 512 * 1024
const MARKDOWN_PREVIEW_LIMIT = 16 * 1024
const JSON_PREVIEW_LIMIT = 32 * 1024
const MARKDOWN_TOKEN_LIMIT = 1_024
const MAX_RENDERED_COLUMNS = 4_096
const MAX_SCROLL_HEIGHT = 8_000_000

function previewTextLimit(kind: CodeFileHandle['kind']): number {
  if (kind === 'markdown') return MARKDOWN_PREVIEW_LIMIT
  if (kind === 'json') return JSON_PREVIEW_LIMIT
  return 0
}

function markdownWorkloadTooLarge(text: string): boolean {
  let tokens = 0
  for (const character of text) {
    if ('#*_`[]()>|~-'.includes(character) && ++tokens > MARKDOWN_TOKEN_LIMIT) return true
  }
  return false
}

function fileIcon(kind: CodeFileHandle['kind']) {
  if (kind === 'json') return <FileJson2 size={14} />
  if (kind === 'markdown') return <FileText size={14} />
  return <Code2 size={14} />
}

function highlightColor(kind: CodeHighlightToken['kind']): string | undefined {
  if (kind === 'comment') return 'var(--text-tertiary)'
  if (kind === 'string') return 'var(--success)'
  if (kind === 'keyword' || kind === 'function') return 'var(--accent)'
  if (kind === 'number') return 'var(--warning)'
  if (kind === 'type' || kind === 'heading') return 'var(--annotation)'
  if (kind === 'property' || kind === 'emphasis') return 'var(--text-secondary)'
  return undefined
}

export function ReadOnlyCodeViewer({
  root,
  path,
  relativePath,
  target,
  onClose,
}: {
  root: string
  path: string
  relativePath: string
  target?: CodeViewerTarget
  onClose(): void
}) {
  const { t } = useI18n()
  const [handle, setHandle] = useState<CodeFileHandle>()
  const [mode, setMode] = useState<CodeViewerMode>('range')
  const [start, setStart] = useState(0)
  const [page, setPage] = useState<CodeLinePage>({ start: 0, lines: [] })
  const [wholeText, setWholeText] = useState<string>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [jumpInput, setJumpInput] = useState('')
  const [currentLine, setCurrentLine] = useState<number>()
  const [currentColumn, setCurrentColumn] = useState<number>()
  const requestRevision = useRef(0)
  const textRevision = useRef(0)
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
    setWholeText(undefined)
    setMode('range')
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
      requestRevision.current += 1
      textRevision.current += 1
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
        setStart(next.start)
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

  const jumpTo = useCallback((lineValue: number, columnValue?: number) => {
    if (!handle || !Number.isFinite(lineValue)) return
    const line = Math.max(1, Math.min(Math.trunc(lineValue), Math.max(1, handle.totalLines)))
    const column = columnValue === undefined || !Number.isFinite(columnValue)
      ? undefined
      : Math.max(1, Math.trunc(columnValue))
    setMode('range')
    setCurrentLine(line)
    setCurrentColumn(column)
    setJumpInput(column === undefined ? String(line) : `${line}:${column}`)
    const revision = ++navigationRevision.current
    void loadPage(Math.max(0, line - 1 - 24)).then(() => {
      if (navigationRevision.current === revision) requestAnimationFrame(() => scrollToLine(line))
    })
  }, [handle, loadPage, scrollToLine])

  useEffect(() => {
    if (!handle || !target || targetRevision.current === target.revision) return
    targetRevision.current = target.revision
    jumpTo(target.line, target.column)
  }, [handle, target, jumpTo])

  const submitJump = () => {
    const match = /^\s*(\d+)(?::(\d+))?\s*$/.exec(jumpInput)
    if (match) jumpTo(Number(match[1]), match[2] === undefined ? undefined : Number(match[2]))
  }

  useEffect(() => {
    if (handle && mode === 'range' && currentLine === undefined && target === undefined) void loadPage(0)
  }, [handle, mode, currentLine, target, loadPage])

  useEffect(() => {
    if (!api || !handle || mode === 'range' || wholeText !== undefined) return
    const limit = mode === 'whole' ? WHOLE_TEXT_LIMIT : previewTextLimit(handle.kind)
    if (limit === 0 || handle.byteLength > limit) return
    const revision = ++textRevision.current
    setLoading(true)
    void api.readCodeText(handle.id).then((text) => {
      if (textRevision.current === revision) setWholeText(text)
    }).catch((reason) => {
      if (textRevision.current === revision) setError(errorMessage(reason))
    }).finally(() => {
      if (textRevision.current === revision) setLoading(false)
    })
    return () => { textRevision.current += 1 }
  }, [api, handle, mode, wholeText])

  const wholeLines = useMemo(() => wholeText?.split(/\r?\n/) ?? [], [wholeText])
  const visiblePage = mode === 'whole'
    ? { start, lines: wholeLines.slice(start, start + WINDOW_LINES) }
    : page
  const highlightedLines = useMemo(
    () => highlightVisibleCode(relativePath, visiblePage.lines.map((line) => line.slice(0, MAX_RENDERED_COLUMNS))),
    [relativePath, visiblePage.lines],
  )

  const onScroll = () => {
    const element = scroller.current
    if (!element || !handle) return
    const totalLines = mode === 'whole' ? wholeLines.length : handle.totalLines
    const directHeight = totalLines * ROW_HEIGHT
    const visibleStart = directHeight <= MAX_SCROLL_HEIGHT
      ? Math.max(0, Math.floor(element.scrollTop / ROW_HEIGHT) - 16)
      : Math.floor((element.scrollTop / Math.max(1, element.scrollHeight - element.clientHeight)) * Math.max(0, totalLines - WINDOW_LINES))
    if (mode === 'whole') {
      setStart(Math.min(visibleStart, Math.max(0, wholeLines.length - WINDOW_LINES)))
    } else if (mode === 'range' && (visibleStart < page.start || visibleStart + 64 > page.start + page.lines.length)) {
      void loadPage(visibleStart)
    }
  }

  const copyReference = async () => {
    const first = start + 1
    const last = Math.min(handle?.totalLines ?? first, first + Math.max(0, visiblePage.lines.length - 1))
    await navigator.clipboard.writeText(`@${relativePath}:${first}-${last}`)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1_500)
  }

  const displayedLineCount = mode === 'range' ? handle?.totalLines ?? 0 : wholeLines.length
  const directHeight = displayedLineCount * ROW_HEIGHT
  const scrollHeight = Math.min(directHeight, MAX_SCROLL_HEIGHT)
  const rowOffset = directHeight <= MAX_SCROLL_HEIGHT
    ? visiblePage.start * ROW_HEIGHT
    : (visiblePage.start / Math.max(1, displayedLineCount - WINDOW_LINES)) * Math.max(0, scrollHeight - WINDOW_LINES * ROW_HEIGHT)

  const preview = () => {
    if (!handle || mode !== 'preview') return null
    const previewLimit = previewTextLimit(handle.kind)
    if (previewLimit === 0) {
      return <div className="code-viewer__message"><p>{t('inspector.codeViewer.sourceOnly')}</p><button type="button" className="button" onClick={() => setMode('range')}>{t('inspector.codeViewer.showSource')}</button></div>
    }
    if (handle.byteLength > previewLimit) {
      return <div className="code-viewer__message"><p>{t('inspector.codeViewer.previewTooLarge')}</p><button type="button" className="button" onClick={() => setMode('range')}>{t('inspector.codeViewer.showSource')}</button></div>
    }
    if (wholeText === undefined) return null
    if (handle.kind === 'markdown') {
      if (markdownWorkloadTooLarge(wholeText)) {
        return <div className="code-viewer__message"><p>{t('inspector.codeViewer.previewTooComplex')}</p><button type="button" className="button" onClick={() => setMode('range')}>{t('inspector.codeViewer.showSource')}</button></div>
      }
      return <article className="code-viewer__document markdown-body"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ img: () => null, a: ({ children }) => <span>{children}</span> }}>{wholeText}</ReactMarkdown></article>
    }
    if (handle.kind === 'json') {
      try {
        return <pre className="code-viewer__json">{JSON.stringify(JSON.parse(wholeText), null, 2)}</pre>
      } catch {
        return <div className="code-viewer__message"><p>{t('inspector.codeViewer.invalidJson')}</p><button type="button" className="button" onClick={() => setMode('range')}>{t('inspector.codeViewer.showSource')}</button></div>
      }
    }
    return null
  }

  const renderHighlightedSourceLine = (line: string, tokens: CodeHighlightToken[], lineNumber: number) => {
    const column = lineNumber === currentLine ? currentColumn : undefined
    const locatedIndex = column === undefined ? undefined : Math.min(line.slice(0, MAX_RENDERED_COLUMNS).length, column - 1)
    let offset = 0
    const rendered = tokens.map((token, index) => {
      const start = offset
      const end = start + token.text.length
      offset = end
      const style = { color: highlightColor(token.kind) }
      if (locatedIndex === undefined || locatedIndex < start || locatedIndex >= end) {
        return <span className={`code-highlight code-highlight--${token.kind}`} style={style} key={`${index}:${start}`}>{token.text}</span>
      }
      const local = locatedIndex - start
      return <span className={`code-highlight code-highlight--${token.kind}`} style={style} key={`${index}:${start}`}>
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
    <header className="code-viewer__toolbar">
      <IconButton size="small" label={t('inspector.codeViewer.close')} onClick={onClose}><X size={14} /></IconButton>
      <span className="code-viewer__file-icon">{handle ? fileIcon(handle.kind) : <FileText size={14} />}</span>
      <strong title={path}>{handle?.fileName ?? relativePath}</strong>
      {handle ? <small>{t('inspector.codeViewer.metadata', { lines: handle.totalLines, bytes: handle.byteLength })}</small> : null}
      <form className="code-viewer__jump" style={{ display: 'flex', marginLeft: 'auto' }} onSubmit={(event) => { event.preventDefault(); submitJump() }}>
        <input
          data-testid="code-viewer-jump-line"
          aria-label={t('inspector.codeViewer.jumpLabel')}
          inputMode="numeric"
          placeholder={t('inspector.codeViewer.jumpPlaceholder')}
          style={{ width: 78 }}
          value={jumpInput}
          onChange={(event) => setJumpInput(event.target.value)}
        />
        <IconButton size="small" label={t('inspector.codeViewer.jump')} type="submit" data-testid="code-viewer-jump-submit"><LocateFixed size={13} /></IconButton>
      </form>
      <IconButton size="small" label={copied ? t('inspector.codeViewer.copied') : t('inspector.codeViewer.copyReference')} onClick={() => void copyReference()}><Clipboard size={13} /></IconButton>
    </header>
    <nav className="code-viewer__modes" aria-label={t('inspector.codeViewer.modeAria')}>
      {(['range', 'whole', 'preview'] as const).map((choice) => <button type="button" data-viewer-mode={choice} className={mode === choice ? 'is-active' : ''} key={choice} onClick={() => { setMode(choice); setStart(0); if (scroller.current) scroller.current.scrollTop = 0 }}>{t(`inspector.codeViewer.mode.${choice}`)}</button>)}
    </nav>
    {error ? <div className="code-viewer__message" role="alert">{error}</div> : null}
    {loading ? <div className="code-viewer__message">{t('inspector.codeViewer.loading')}</div> : null}
    {!error && !loading && mode === 'preview' ? preview() : null}
    {!error && !loading && mode === 'whole' && handle && handle.byteLength > WHOLE_TEXT_LIMIT ? <div className="code-viewer__message"><p>{t('inspector.codeViewer.wholeTooLarge')}</p><button type="button" className="button" onClick={() => setMode('range')}>{t('inspector.codeViewer.showSource')}</button></div> : null}
    {!error && !loading && mode !== 'preview' && handle && (mode !== 'whole' || wholeText !== undefined) ? <div ref={scroller} className="code-viewer__source scroll-area" data-testid="code-viewer-scroll" data-loaded-start={visiblePage.start} data-loaded-end={visiblePage.start + visiblePage.lines.length} onScroll={onScroll}>
      <div className="code-viewer__spacer" style={{ height: `${scrollHeight}px` }}>
        <div className="code-viewer__rows" style={{ transform: `translateY(${rowOffset}px)` }}>
          {visiblePage.lines.map((line, index) => {
            const lineNumber = visiblePage.start + index + 1
            return <div className="code-viewer__line" aria-current={lineNumber === currentLine ? 'true' : undefined} style={{ height: ROW_HEIGHT, background: lineNumber === currentLine ? 'color-mix(in srgb, var(--accent) 12%, transparent)' : undefined }} key={`${visiblePage.start + index}:${line.length}`}><span>{lineNumber}</span><code>{renderHighlightedSourceLine(line, highlightedLines[index] ?? [], lineNumber)}</code></div>
          })}
        </div>
      </div>
    </div> : null}
  </section>
}
