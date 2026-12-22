import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import type { Components } from 'react-markdown'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { chatMathRemarkPlugins } from '@/lib/markdown-math'
import { MarkdownFormula } from './MarkdownFormula'
import { fenceStandaloneSvg, isSvgCodeClassName, isRenderableSvg, MarkdownSvg, MAX_INLINE_SVG_LENGTH } from './MarkdownSvg'
import { openExternalUrl } from '@/lib/desktop-actions'
import { parseFilePreviewLink, type FilePreviewLink } from '@/lib/file-preview-link'
import { useI18n } from '@/lib/i18n'
import { rendererLog } from '@/lib/log'
import { markdownPages } from '@/lib/markdown-pages'
import { MAX_MARKDOWN_RENDER_UNITS } from '@/lib/message-display-budget'
import { PagedMessageText } from './PagedMessageText'

interface MarkdownTextProps {
  text: string
  /** Actively streaming text throttles Markdown re-parses to a coherent committed snapshot. */
  streaming?: boolean
  onOpenFileLink?(file: FilePreviewLink): void
}

const OpenFileLinkContext = createContext<MarkdownTextProps['onOpenFileLink']>(undefined)

function openMarkdownLink(event: MouseEvent<HTMLAnchorElement>, href?: string): void {
  if (!href) return
  event.preventDefault()
  if (href.startsWith('#')) {
    try { document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView({ block: 'start' }) } catch { /* malformed fragment */ }
    return
  }
  if (!/^(https?:|mailto:)/i.test(href)) return
  if (window.prime) {
    void openExternalUrl(window.prime.app, href).then((failure) => {
      // Transcript links have no toast surface of their own; the refusal still
      // has to leave a trace instead of looking like a dead link.
      if (failure) { console.error('Opening a transcript link failed:', failure); rendererLog.warn('opening a transcript link failed', { reason: failure }) }
    })
    return
  }
  window.open(href, '_blank', 'noopener,noreferrer')
}

const markdownPlugins = [remarkGfm]
const mathPlugins = [remarkGfm, ...chatMathRemarkPlugins]
const MarkdownLink: Components['a'] = ({ node: _node, href, children, ...props }) => {
  const { t } = useI18n()
  const openFileLink = useContext(OpenFileLinkContext)
  const file = openFileLink && href ? parseFilePreviewLink(href) : undefined
  if (file && openFileLink) {
    return <button type="button" className="markdown-file-preview" title={file.path} onClick={() => openFileLink(file)}>{children}</button>
  }
  return href && (/^(https?:|mailto:|#)/i.test(href))
    ? <a {...props} href={href} rel="noreferrer" onClick={(event) => openMarkdownLink(event, href)}>{children}</a>
    : <span className="markdown-link-unsupported" title={href ? t('transcript.projectRelativeLink', { href }) : undefined}>{children}</span>
}
const MarkdownImage: Components['img'] = ({ alt }) => {
  const { t } = useI18n()
  return <span className="markdown-image-placeholder">{t('transcript.imagePlaceholder', { alt: alt || t('transcript.imagePlaceholderDefaultAlt') })}</span>
}
const markdownComponents: Components = {
  a: MarkdownLink,
  img: MarkdownImage,
  pre({ node, children, ...props }) {
    const code = node?.children[0]
    if (code?.type === 'element' && code.tagName === 'code' &&
      isSvgCodeClassName(String(code.properties.className)) && code.children[0]?.type === 'text') {
      return <MarkdownSvg source={code.children[0].value.replace(/\n$/, '')} />
    }
    return <pre {...props}>{children}</pre>
  },
  span({ node, children, ...props }) {
    const source = node?.properties.dataMathSource
    if (typeof source === 'string' && typeof children === 'string') {
      return <MarkdownFormula source={source} tex={children} display={node?.properties.dataMathDisplay === 'true'} />
    }
    return <span {...props}>{children}</span>
  },
}

export const STREAMING_PARSE_INTERVAL_MS = 100

export interface StreamingParseState {
  /** How much of the text is committed to the Markdown parser. */
  boundary: number
  lastParseAt: number
}

/**
 * Decides how much of a streaming message to hand to the Markdown parser: the
 * boundary advances at most every STREAMING_PARSE_INTERVAL_MS, or immediately
 * when the unparsed tail crossed a newline; otherwise the caller keeps the
 * previous coherent snapshot visible and retries after `delayMs`.
 */
export function advanceStreamingParse(
  state: StreamingParseState,
  textLength: number,
  newlineInTail: boolean,
  now: number,
): { state: StreamingParseState; delayMs?: number } {
  if (state.boundary >= textLength) {
    return state.boundary === textLength ? { state } : { state: { boundary: textLength, lastParseAt: now } }
  }
  const elapsed = now - state.lastParseAt
  if (newlineInTail || elapsed >= STREAMING_PARSE_INTERVAL_MS) {
    return { state: { boundary: textLength, lastParseAt: now } }
  }
  return { state, delayMs: STREAMING_PARSE_INTERVAL_MS - elapsed }
}

/** Render model-authored Markdown without enabling raw HTML or remote images. */
export const MarkdownText = memo(function MarkdownText({ text, streaming = false, onOpenFileLink }: MarkdownTextProps) {
  const parsedText = useCommittedMarkdown(text, streaming)
  // Large standalone diagrams can bypass Markdown without increasing its parse budget.
  if (!streaming && text.length > MAX_MARKDOWN_RENDER_UNITS && text.length <= MAX_INLINE_SVG_LENGTH) {
    const trimmed = text.trim()
    const source = /^(`{3}|~{3})svg[ \t]*\r?\n([\s\S]+)\r?\n\1$/i.exec(trimmed)?.[2] ?? trimmed
    if (isRenderableSvg(source)) return <MarkdownSvg source={source} />
  }
  return parsedText.length <= MAX_MARKDOWN_RENDER_UNITS
    ? <FormattedMarkdown text={parsedText} onOpenFileLink={onOpenFileLink} />
    : <PagedMarkdown text={parsedText} streaming={streaming} onOpenFileLink={onOpenFileLink} />
})

function PagedMarkdown({ text, streaming, onOpenFileLink }: MarkdownTextProps) {
  const pages = useMemo(() => markdownPages(text), [text])
  return <PagedMessageText text={text} streaming={streaming} markdown={{
    pages,
    render: (page) => <FormattedMarkdown text={page} onOpenFileLink={onOpenFileLink} />,
  }} />
}

function useCommittedMarkdown(text: string, streaming: boolean) {
  const parseStateRef = useRef<StreamingParseState>({ boundary: text.length, lastParseAt: 0 })
  const [, setParseRevision] = useState(0)

  useEffect(() => {
    if (!streaming) {
      if (parseStateRef.current.boundary !== text.length) {
        parseStateRef.current = { boundary: text.length, lastParseAt: parseStateRef.current.lastParseAt }
        setParseRevision((revision) => revision + 1)
      }
      return
    }
    const decide = (): number | undefined => {
      const current = parseStateRef.current
      const newlineInTail = text.indexOf('\n', Math.min(current.boundary, text.length)) !== -1
      const result = advanceStreamingParse(current, text.length, newlineInTail, Date.now())
      if (result.state !== current) {
        parseStateRef.current = result.state
        setParseRevision((revision) => revision + 1)
      }
      return result.delayMs
    }
    const delayMs = decide()
    if (delayMs === undefined) return
    const timer = window.setTimeout(() => { decide() }, delayMs)
    return () => window.clearTimeout(timer)
  }, [streaming, text])

  const boundary = streaming ? Math.min(parseStateRef.current.boundary, text.length) : text.length
  return boundary === text.length ? text : text.slice(0, boundary)
}

function FormattedMarkdown({ text, onOpenFileLink }: MarkdownTextProps) {
  // Keep the committed Markdown subtree intact between parses. Rendering the
  // unparsed suffix as a sibling block makes punctuation and partial words
  // jump onto separate lines while tokens are still arriving.
  const previewEnabled = Boolean(onOpenFileLink)
  const markdown = useMemo(
    () => <ReactMarkdown remarkPlugins={/[$\\]/.test(text) ? mathPlugins : markdownPlugins} skipHtml components={markdownComponents}
      urlTransform={previewEnabled ? (url, key) => key === 'href' && parseFilePreviewLink(url) ? url : defaultUrlTransform(url) : undefined}>
      {fenceStandaloneSvg(text)}
    </ReactMarkdown>,
    [text, previewEnabled],
  )
  return <OpenFileLinkContext.Provider value={onOpenFileLink}><div className="prose">{markdown}</div></OpenFileLinkContext.Provider>
}
