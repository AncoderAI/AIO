import { useState, type ReactNode } from 'react'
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
  const total = markdown?.pages.length ?? Math.max(1, Math.ceil(text.length / MAX_MARKDOWN_RENDER_UNITS))
  const page = Math.min(selectedPage ?? (openedWhileStreaming || streaming ? total - 1 : 0), total - 1)
  const range = markdown?.pages[page]
  const start = range?.start ?? messageDisplayOffset(text, page * MAX_MARKDOWN_RENDER_UNITS)
  const end = range?.end ?? messageDisplayOffset(text, Math.min(text.length, (page + 1) * MAX_MARKDOWN_RENDER_UNITS))
  const content = text.slice(start, end)
  const chinese = locale === 'zh-CN'
  const label = markdown ? (chinese ? '回复' : 'Reply') : (chinese ? '原文' : 'Source text')

  return <div data-testid="paged-message-text">
    <div role="group" aria-label={chinese ? `${label}分页` : `${label} pages`}>
      <button type="button" disabled={page === 0} onClick={() => setSelectedPage(page - 1)}>{chinese ? '上一页' : 'Previous page'}</button>
      <span>{label} {page + 1} / {total}</span>
      <button type="button" disabled={page + 1 === total} onClick={() => setSelectedPage(page + 1)}>{chinese ? '下一页' : 'Next page'}</button>
      {streaming && selectedPage !== undefined ? <button type="button" onClick={() => setSelectedPage(undefined)}>{chinese ? '最新输出' : 'Latest output'}</button> : null}
    </div>
    {range?.formatted && markdown ? markdown.render(content)
      : <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '24rem', overflow: 'auto' }}>{content}</pre>}
  </div>
}
