import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useI18n } from '@/lib/i18n'
import type { MarkdownPage } from '@/lib/markdown-pages'
import { MAX_MARKDOWN_RENDER_UNITS, messageDisplayOffset } from '@/lib/message-display-budget'

export function PagedMessageText({ text, streaming = false, markdown }: {
  text: string
  streaming?: boolean
  markdown?: { pages: MarkdownPage[]; render: (text: string) => ReactNode }
}) {
  const { locale } = useI18n()
  const [selectedPage, setSelectedPage] = useState<number>()
  const [openedWhileStreaming] = useState(streaming)
  const contentRef = useRef<HTMLDivElement>(null)
  const sourceRef = useRef<HTMLPreElement>(null)
  const pageToReveal = useRef<number | undefined>(undefined)
  const total = markdown?.pages.length ?? Math.max(1, Math.ceil(text.length / MAX_MARKDOWN_RENDER_UNITS))
  const page = Math.min(selectedPage ?? (openedWhileStreaming || streaming ? total - 1 : 0), total - 1)
  const range = markdown?.pages[page]
  const start = range?.start ?? messageDisplayOffset(text, page * MAX_MARKDOWN_RENDER_UNITS)
  const end = range?.end ?? messageDisplayOffset(text, Math.min(text.length, (page + 1) * MAX_MARKDOWN_RENDER_UNITS))
  const content = text.slice(start, end)
  const chinese = locale === 'zh-CN'
  const label = markdown ? (chinese ? '回复' : 'Reply') : (chinese ? '原文' : 'Source text')
  const nextPageLabel = chinese ? '下一页' : 'Next page'
  const hasNextPage = page + 1 < total

  useLayoutEffect(() => {
    const requestedPage = pageToReveal.current
    pageToReveal.current = undefined
    if (requestedPage !== page) return
    if (sourceRef.current) sourceRef.current.scrollTop = 0
    contentRef.current?.focus({ preventScroll: true })
    contentRef.current?.scrollIntoView?.({ block: 'start', inline: 'nearest' })
  }, [page])

  return <div data-testid="paged-message-text">
    <div role="group" aria-label={chinese ? `${label}分页` : `${label} pages`}>
      <button type="button" disabled={page === 0} onClick={() => setSelectedPage(page - 1)}>{chinese ? '上一页' : 'Previous page'}</button>
      <span>{label} {page + 1} / {total}</span>
      <button type="button" disabled={!hasNextPage} onClick={() => setSelectedPage(page + 1)}>{nextPageLabel}</button>
      {streaming && selectedPage !== undefined ? <button type="button" onClick={() => setSelectedPage(undefined)}>{chinese ? '最新输出' : 'Latest output'}</button> : null}
    </div>
    <div ref={contentRef} tabIndex={-1}>
      {range?.formatted && markdown ? markdown.render(content)
        : <pre ref={sourceRef} style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '24rem', overflow: 'auto' }}>{content}</pre>}
    </div>
    {hasNextPage ? <button type="button" className="button button--compact" style={{ marginBlockStart: '8px' }} onClick={() => {
      pageToReveal.current = page + 1
      setSelectedPage(page + 1)
    }}>{nextPageLabel}</button> : null}
  </div>
}
