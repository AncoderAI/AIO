import { ChevronDown, ChevronRight, Clock3, RefreshCw } from 'lucide-react'
import { useCallback, useId, useRef, useState } from 'react'
import { useI18n, type Translate } from '@/lib/i18n'
import type { PrimeWorkApi } from '@/types/api'
import type { ScheduledTaskAction, ScheduledTaskRecord, ScheduledTaskTrigger } from '@/types/scheduled-tasks'

interface Props {
  api?: PrimeWorkApi['scheduledTasks']
}

type LoadState = 'idle' | 'loading' | 'ready' | 'error'

function formatTime(value: string, locale: string): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime()) || date.getFullYear() < 2001) return value
  return new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'medium' }).format(date)
}

function actionLabel(action: ScheduledTaskAction, t: Translate): string {
  const command = [action.execute, action.arguments].filter(Boolean).join(' ')
  return command || t('projectTools.scheduledTasks.noAction')
}

function triggerLabel(trigger: ScheduledTaskTrigger, t: Translate): string {
  const parts = [trigger.kind || '—', trigger.enabled ? t('projectTools.scheduledTasks.enabled') : t('projectTools.scheduledTasks.disabled')]
  if (trigger.interval) parts.push(t('projectTools.scheduledTasks.everyInterval', { interval: trigger.interval }))
  if (trigger.daysInterval > 0) parts.push(t('projectTools.scheduledTasks.everyDays', { days: trigger.daysInterval }))
  if (trigger.weeksInterval > 0) parts.push(t('projectTools.scheduledTasks.everyWeeks', { weeks: trigger.weeksInterval }))
  if (trigger.startBoundary) parts.push(t('projectTools.scheduledTasks.fromTime', { time: trigger.startBoundary }))
  return parts.join(' · ')
}

function ScheduledTaskItem({ task, locale, t }: { task: ScheduledTaskRecord; locale: string; t: Translate }) {
  const actions = task.actions.length > 0
    ? task.actions
    : [{ execute: task.execute, arguments: task.arguments, workingDirectory: task.workingDirectory }]
  return (
    <li className={task.missingWorktree ? 'scheduled-tasks__item is-danger' : 'scheduled-tasks__item'}>
      <div className="scheduled-tasks__item-head">
        <strong title={task.taskName}>{task.taskName}</strong>
        <span>{task.state || '—'}</span>
      </div>
      <span className="scheduled-tasks__path">{task.taskPath}</span>
      {(task.missingWorktree || task.hiddenLauncher || task.managed || task.hidden) && (
        <div className="scheduled-tasks__badges">
          {task.missingWorktree && <span className="is-danger">{t('projectTools.scheduledTasks.badgeMissingWorktree')}</span>}
          {task.hiddenLauncher && <span className="is-warning">{t('projectTools.scheduledTasks.badgeHiddenLauncher')}</span>}
          {task.managed && <span className="is-managed">{t('projectTools.scheduledTasks.badgeManaged')}</span>}
          {task.hidden && <span className="is-warning">{t('projectTools.scheduledTasks.badgeHidden')}</span>}
        </div>
      )}
      <div className="scheduled-tasks__commands">
        {actions.map((action, index) => (
          <div key={`${action.execute}-${index}`}>
            <code title={actionLabel(action, t)}>{actionLabel(action, t)}</code>
            {action.workingDirectory && (
              <span title={action.workingDirectory}>{t('projectTools.scheduledTasks.workingDirectory', { path: action.workingDirectory })}</span>
            )}
          </div>
        ))}
      </div>
      <div className="scheduled-tasks__times">
        <span>{t('projectTools.scheduledTasks.lastRun', { time: formatTime(task.lastRunTime, locale) })}</span>
        <span>{t('projectTools.scheduledTasks.nextRun', { time: formatTime(task.nextRunTime, locale) })}</span>
        <span>{t('projectTools.scheduledTasks.lastResult', { result: task.lastTaskResult })}</span>
      </div>
      <div className="scheduled-tasks__triggers">
        {task.triggers.length > 0
          ? task.triggers.map((trigger, index) => <span key={`${trigger.kind}-${index}`}>{triggerLabel(trigger, t)}</span>)
          : <span>{t('projectTools.scheduledTasks.noTriggers')}</span>}
      </div>
    </li>
  )
}

export function ScheduledTasksSection({ api }: Props) {
  const { locale, t } = useI18n()
  const bodyId = useId()
  const requestId = useRef(0)
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<LoadState>('idle')
  const [tasks, setTasks] = useState<ScheduledTaskRecord[]>([])
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    if (!api) return
    const current = ++requestId.current
    setStatus('loading')
    setError('')
    try {
      const next = await api.list()
      if (current !== requestId.current) return
      setTasks(next)
      setStatus('ready')
    } catch (cause) {
      if (current !== requestId.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
      setStatus('error')
    }
  }, [api])

  if (!api) return null

  function toggle() {
    const next = !open
    setOpen(next)
    if (next && status === 'idle') void load()
  }

  return (
    <section className="scheduled-tasks" aria-label={t('projectTools.scheduledTasks.title')}>
      <button type="button" className="scheduled-tasks__toggle" aria-expanded={open} aria-controls={bodyId} onClick={toggle}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <Clock3 size={15} />
        <span>{t('projectTools.scheduledTasks.title')}</span>
        {status === 'ready' && <span className="scheduled-tasks__count">{t('projectTools.scheduledTasks.count', { count: tasks.length })}</span>}
      </button>
      {open && (
        <div id={bodyId} className="scheduled-tasks__body">
          <div className="scheduled-tasks__toolbar">
            <span>{t('projectTools.scheduledTasks.hint')}</span>
            <button type="button" className="scheduled-tasks__refresh" disabled={status === 'loading'} onClick={() => void load()}>
              <RefreshCw className={status === 'loading' ? 'spin' : ''} size={12} />
              {t('projectTools.scheduledTasks.refresh')}
            </button>
          </div>
          {status === 'loading' && <p className="scheduled-tasks__note">{t('projectTools.scheduledTasks.loading')}</p>}
          {status === 'error' && <p className="scheduled-tasks__error" role="alert">{t('projectTools.scheduledTasks.error', { message: error })}</p>}
          {status === 'ready' && tasks.length === 0 && <p className="scheduled-tasks__note">{t('projectTools.scheduledTasks.empty')}</p>}
          {tasks.length > 0 && (
            <ul className="scheduled-tasks__list">
              {tasks.map((task) => <ScheduledTaskItem key={`${task.taskPath}${task.taskName}`} task={task} locale={locale} t={t} />)}
            </ul>
          )}
        </div>
      )}
    </section>
  )
}
