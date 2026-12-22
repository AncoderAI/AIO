import { ChevronRight, Hammer } from 'lucide-react'
import { Fragment, useState } from 'react'
import type { CodingActivity, CodingActivityStatus } from '@/types/coding'
import type { FilePreviewLink } from '@/lib/file-preview-link'
import { useI18n, type MessageKey } from '@/lib/i18n'
import { MAX_MARKDOWN_RENDER_UNITS } from '@/lib/message-display-budget'
import { PagedMessageText } from './PagedMessageText'
import { MarkdownText } from './MarkdownText'
import './CodingActivityList.css'

const STATUS_KEYS: Record<CodingActivityStatus, MessageKey> = {
  running: 'coding.activity.running',
  completed: 'coding.activity.completed',
  failed: 'coding.activity.failed',
  interrupted: 'coding.activity.interrupted',
}

export function CodingActivityList({ activities }: { activities: CodingActivity[] }) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const paths = new Set<string>()
  let commands = 0
  let other = 0
  for (const activity of activities) {
    if (activity.kind === 'command') commands += 1
    else if (activity.kind === 'tool' && /^(fileChange|edit|write|notebookEdit)$/i.test(activity.name)
      && activity.status === 'completed' && activity.filePaths?.length) {
      for (const path of activity.filePaths) paths.add(path)
    } else other += 1
  }
  const summary = [
    commands ? t('coding.activity.summary.commands', { count: commands }) : '',
    paths.size ? t('coding.activity.summary.files', { count: paths.size }) : '',
    other ? t('coding.activity.summary.other', { count: other }) : '',
  ].filter(Boolean).join(' · ')
  return <div className="coding-activities">
    <button type="button" className="coding-activity__header coding-activities__summary" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}>
      <ChevronRight size={13} aria-hidden="true" /><Hammer size={14} aria-hidden="true" />{summary}
    </button>
    {expanded ? activities.map((activity) => <CodingActivityItem key={activity.id} activity={activity} />) : null}
  </div>
}

function CodingActivityItem({ activity }: { activity: CodingActivity }) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const reason = activity.kind === 'reasoning'
  const hasDetails = reason ? Boolean(activity.text.trim())
    : activity.kind === 'command' ? Boolean(activity.command.trim() || activity.output.trim())
      : Boolean(activity.filePaths?.length || activity.pattern?.trim())
  const label = <>
      <span className="coding-activity__title">{activity.kind === 'tool' ? (activity.name === 'fileChange' ? t('coding.activity.fileChange') : activity.name) : t(reason ? 'coding.activity.thinking' : 'coding.activity.command')}</span>
      {reason && activity.status === 'running' ? <span className="coding-activity__pulse" aria-hidden="true" /> : null}
      <span className="coding-activity__status">{activity.kind === 'command' && activity.exitCode !== undefined
        ? t('coding.activity.exit', { code: activity.exitCode })
        : t(STATUS_KEYS[activity.status])}</span>
  </>
  return <section className={`coding-activity coding-activity--${activity.kind} is-${activity.status}`}>
    {hasDetails ? <button type="button" className="coding-activity__header" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}>
      <ChevronRight size={13} aria-hidden="true" />{label}
    </button> : <div className="coding-activity__header">{label}</div>}
    {hasDetails && expanded && (reason
      ? (activity.text ? <p className="coding-activity__text">{activity.text}</p> : null)
      : activity.kind === 'command' ? <>
        {activity.command ? <code className="coding-activity__command">{activity.command}</code> : null}
        {activity.output ? (activity.output.length > MAX_MARKDOWN_RENDER_UNITS ? <PagedMessageText text={activity.output} /> : <pre className="coding-activity__output">{activity.output}</pre>) : null}
      </> : <>
        {activity.pattern ? <code className="coding-activity__command">{activity.pattern}</code> : null}
        {activity.filePaths?.length ? <ul className="coding-activity__text">{activity.filePaths.map((path, index) => <li key={`${index}:${path}`}>{path}</li>)}</ul> : null}
      </>)}
  </section>
}


export function AssistantReply({ message, streaming, onOpenFileLink }: {
  message: { text: string; activities?: CodingActivity[] }
  streaming: boolean
  onOpenFileLink?(file: FilePreviewLink): void
}) {
  if (message.text.length > MAX_MARKDOWN_RENDER_UNITS) {
    return <>
      <MarkdownText text={message.text} streaming={streaming} onOpenFileLink={onOpenFileLink} />
      {message.activities?.length ? <CodingActivityList activities={message.activities} /> : null}
    </>
  }
  const groups = new Map<number, CodingActivity[]>()
  for (const activity of message.activities ?? []) {
    const offset = Math.min(activity.textOffset ?? 0, message.text.length)
    const group = groups.get(offset)
    if (group) group.push(activity)
    else groups.set(offset, [activity])
  }
  let consumed = 0
  const parts = [...groups].sort(([left], [right]) => left - right).map(([offset, activities]) => {
    const text = message.text.slice(consumed, offset)
    consumed = offset
    return <Fragment key={activities[0].id}>
      {text.trim() ? <MarkdownText text={text} onOpenFileLink={onOpenFileLink} /> : null}
      <CodingActivityList activities={activities} />
    </Fragment>
  })
  return <>{parts}<MarkdownText text={message.text.slice(consumed)} streaming={streaming} onOpenFileLink={onOpenFileLink} /></>
}
