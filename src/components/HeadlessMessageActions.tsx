import { Check, Copy, Ellipsis, Pencil } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { writeClipboardText } from '@/lib/clipboard'
import { MAX_MARKDOWN_RENDER_UNITS } from '@/lib/message-display-budget'
import { useI18n } from '@/lib/i18n'
import { IconButton } from './ui'

export function HeadlessMessageActions({ role, text, timestamp, onEdit, onError }: {
  role: 'user' | 'assistant'
  text: string
  timestamp?: number
  onEdit?(): void
  onError(error: unknown): void
}) {
  const { locale, t } = useI18n()
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<number>(undefined)
  const more = useRef<HTMLDetailsElement>(null)
  useEffect(() => () => {
    window.clearTimeout(copyTimer.current)
  }, [])

  const copy = async (value: string) => {
    try {
      await writeClipboardText(value)
      setCopied(true)
      window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => setCopied(false), 1_500)
    } catch (error) { onError(error) }
  }
  const plainText = (element: HTMLElement) => Array.from(element.closest('article')?.querySelectorAll<HTMLElement>('.prose') ?? [])
    .map((block) => block.innerText).filter(Boolean).join('\n\n') || text
  const time = timestamp !== undefined && Number.isFinite(new Date(timestamp).getTime())
    ? new Date(timestamp) : undefined
  const timeLabel = time?.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })
  const timestampView = time ? <time dateTime={time.toISOString()}>{timeLabel}</time> : null
  const copyLabel = t(role === 'user' ? 'transcript.copyMessageAria.user' : 'transcript.copyMessageAria.assistant',
    { action: t(copied ? 'common.copied' : 'common.copy') })

  if (!text && !onEdit && !time) return null
  return <div className="headless-message-actions">
    {role === 'user' ? timestampView : null}
    {text ? <IconButton size="small" label={copyLabel} onClick={() => void copy(text)}>{copied ? <Check size={14} /> : <Copy size={14} />}</IconButton> : null}
    {onEdit ? <IconButton size="small" label={t('headlessBot.editMessage')} onClick={onEdit}><Pencil size={14} /></IconButton> : null}
    {role === 'assistant' && text && text.length <= MAX_MARKDOWN_RENDER_UNITS ?
      <details ref={more} className="headless-message-actions__more">
        <summary aria-label={t('headlessBot.moreActions')} title={t('headlessBot.moreActions')}><Ellipsis size={14} /></summary>
        <button type="button" onClick={(event) => {
          if (more.current) more.current.open = false
          void copy(plainText(event.currentTarget))
        }}>{t('headlessBot.copyPlainText')}</button>
      </details>
    : null}
    {role === 'assistant' ? timestampView : null}
  </div>
}
