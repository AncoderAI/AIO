import { useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { MAX_MARKDOWN_RENDER_UNITS, messageDisplayOffset } from '@/lib/message-display-budget'

export function PagedMessageText({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const { locale } = useI18n()
  const [selectedPage, setSelectedPage] = useState<number>()
  const [openedWhileStreaming] = useState(streaming)
  const total = Math.max(1, Math.ceil(text.length / MAX_MARKDOWN_RENDER_UNITS))
  const page = Math.min(selectedPage ?? (openedWhileStreaming || streaming ? total - 1 : 0), total - 1)
  const start = messageDisplayOffset(text, page * MAX_MARKDOWN_RENDER_UNITS)
  const end = messageDisplayOffset(text, Math.min(text.length, (page + 1) * MAX_MARKDOWN_RENDER_UNITS))
  const chinese = locale === 'zh-CN'

  return <div data-testid="paged-message-text">
    <div role="group" aria-label={chinese ? '原文分页' : 'Source text pages'}>
      <button type="button" disabled={page === 0} onClick={() => setSelectedPage(page - 1)}>{chinese ? '上一页' : 'Previous page'}</button>
      <span>{chinese ? '原文' : 'Source text'} {page + 1} / {total}</span>
      <button type="button" disabled={page + 1 === total} onClick={() => setSelectedPage(page + 1)}>{chinese ? '下一页' : 'Next page'}</button>
      {streaming && selectedPage !== undefined ? <button type="button" onClick={() => setSelectedPage(undefined)}>{chinese ? '最新输出' : 'Latest output'}</button> : null}
    </div>
    <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '24rem', overflow: 'auto' }}>{text.slice(start, end)}</pre>
  </div>
}
