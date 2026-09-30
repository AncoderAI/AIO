import { ChevronDown, CirclePause, FileText, FolderOpen, FolderOutput, Hourglass, Play, RefreshCw, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import type { NightTaskPushState, NightTaskSnapshot, NightTaskStatus } from '@/types/api'
import { useI18n, type MessageKey } from '@/lib/i18n'

interface NightTaskListProps {
  tasks: readonly NightTaskSnapshot[]
  onPause(taskId: string): Promise<void> | void
  onResume(taskId: string): Promise<void> | void
  onCancel(taskId: string): Promise<void> | void
  onRecheckQuota(taskId: string): Promise<void> | void
  /** Forget a finished task's record. */
  onDelete?(taskId: string): Promise<void> | void
  onRevealWorktree?(path: string): void
  onRevealLog?(path: string): void
}

const STATUS_KEYS: Record<NightTaskStatus, MessageKey> = {
  scheduled: 'nightTasks.status.scheduled',
  queued: 'nightTasks.status.queued',
  running: 'nightTasks.status.running',
  waiting_interval: 'nightTasks.status.waitingInterval',
  waiting_quota: 'nightTasks.status.waitingQuota',
  waiting_retry: 'nightTasks.status.waitingRetry',
  paused: 'nightTasks.status.paused',
  interrupted: 'nightTasks.status.interrupted',
  needs_attention: 'nightTasks.status.needsAttention',
  completed: 'nightTasks.status.completed',
  budget_exhausted: 'nightTasks.status.budgetExhausted',
  cancelled: 'nightTasks.status.cancelled',
}

const PUSH_KEYS: Record<Exclude<NightTaskPushState, 'idle'>, MessageKey> = {
  off: 'nightTasks.push.off',
  pending: 'nightTasks.push.pending',
  pushed: 'nightTasks.push.pushed',
  failed: 'nightTasks.push.failed',
}

const METHOD_AUDIT_KEYS: Record<NonNullable<NightTaskSnapshot['methodAudit']>['verdict'], MessageKey> = {
  pass: 'nightTasks.methodAudit.pass',
  fail: 'nightTasks.methodAudit.fail',
  unavailable: 'nightTasks.methodAudit.unavailable',
}

const TERMINAL = new Set<NightTaskStatus>(['completed', 'budget_exhausted', 'cancelled'])
const RESUMABLE = new Set<NightTaskStatus>(['paused', 'interrupted', 'needs_attention'])
const PAUSABLE = new Set<NightTaskStatus>(['scheduled', 'queued', 'running', 'waiting_interval', 'waiting_quota', 'waiting_retry'])

function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${minutes % 60}m`
}

function formatScheduledTime(value?: string): string | undefined {
  if (!value) return undefined
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return undefined
  return date.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export function NightTaskList({ tasks, onPause, onResume, onCancel, onRecheckQuota, onDelete, onRevealWorktree, onRevealLog }: NightTaskListProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(true)
  if (!tasks.length) return null

  return (
    <section className="night-task-list" aria-label={t('nightTasks.title')}>
      <button type="button" className="night-task-list__header" aria-expanded={open} onClick={() => setOpen((current) => !current)}>
        <span className="night-task-list__heading"><Hourglass size={14} /> {t('nightTasks.title')} <strong>{tasks.length}</strong></span>
        <ChevronDown size={15} className={open ? 'is-open' : ''} />
      </button>
      {open ? <div className="night-task-list__items">
        {tasks.map((task) => {
          const nextRun = formatScheduledTime(task.nextRunAt)
          const canPause = PAUSABLE.has(task.status)
          const canResume = RESUMABLE.has(task.status)
          const canCancel = !TERMINAL.has(task.status)
          const auditCounts = task.workflow === 'skill-audit'
            ? t('nightTasks.auditCounts', { total: task.auditIssueCount ?? 0, confirmed: task.auditConfirmedCount ?? 0 })
            : undefined
          return <article className={`night-task-card is-${task.status}`} key={task.taskId}>
            <div className="night-task-card__main">
              <div className="night-task-card__title-row">
                <strong title={task.prompt}>{task.prompt}</strong>
                <span className="night-task-card__status">{t(STATUS_KEYS[task.status])}</span>
              </div>
              <div className="night-task-card__meta">
                <span>{task.mode === 'goal' ? t('nightTasks.modeGoal') : task.mode === 'loop' ? t('nightTasks.modeLoop') : t('nightTasks.modeIntervalLoop')}</span>
                <span>{task.workflow === 'skill-audit' ? t('nightTasks.workflowSkillAudit') : t('nightTasks.workflowGeneral')}</span>
                <span>{t('nightTasks.rounds', { iteration: task.iteration, max: task.maxIterations })}</span>
                {task.commits > 0 ? <span>{t('nightTasks.commits', { count: task.commits, branch: task.branch })}{task.pushState !== 'idle' ? ` · ${t(PUSH_KEYS[task.pushState])}` : ''}</span> : null}
                <span>{t('nightTasks.execution', { time: formatDuration(task.executionElapsedMs) })}</span>
                {nextRun ? <span>{t('nightTasks.nextRun', { time: nextRun })}</span> : null}
                {task.status === 'waiting_quota' && task.waitingQuotaMs > 0 ? <span>{t('nightTasks.waitingQuota', { time: formatDuration(task.waitingQuotaMs) })}</span> : null}
                {auditCounts ? <span>{auditCounts}</span> : null}
                {task.methodAudit ? <span className={task.methodAudit.verdict === 'pass' ? undefined : 'night-task-card__method-warning'}>{t(METHOD_AUDIT_KEYS[task.methodAudit.verdict], { round: task.methodAudit.round })}</span> : null}
              </div>
              {task.currentPhase ? <small className="night-task-card__phase">{task.currentPhase}</small> : null}
              {task.latestError ? <small className="night-task-card__error" title={task.latestError}>{task.latestError}</small> : null}
              {task.pushState === 'failed' && task.pushError ? <small className="night-task-card__error" title={task.pushError}>{t('nightTasks.pushError', { error: task.pushError })}</small> : null}
              {task.skippedPaths.length ? <small className="night-task-card__error" title={task.skippedPaths.join('\n')}>{t('nightTasks.skipped', { paths: task.skippedPaths.slice(0, 3).join(', ') + (task.skippedPaths.length > 3 ? ' …' : '') })}</small> : null}
            </div>
            <div className="night-task-card__actions">
              {onRevealWorktree ? <button type="button" title={t('nightTasks.openWorktree')} aria-label={t('nightTasks.openWorktree')} onClick={() => onRevealWorktree(task.worktreePath || task.cwd)}><FolderOpen size={13} /></button> : null}
              {onRevealWorktree && task.roundDirectory ? <button type="button" title={t('nightTasks.openRoundOutputs')} aria-label={t('nightTasks.openRoundOutputs')} onClick={() => onRevealWorktree(task.roundDirectory!)}><FolderOutput size={13} /></button> : null}
              {onRevealLog && task.currentSessionFile ? <button type="button" title={t('nightTasks.viewLog')} aria-label={t('nightTasks.viewLog')} onClick={() => onRevealLog(task.currentSessionFile!)}><FileText size={13} /></button> : null}
              {canPause ? <button type="button" title={t('nightTasks.pause')} aria-label={t('nightTasks.pause')} onClick={() => void onPause(task.taskId)}><CirclePause size={13} /></button> : null}
              {canResume ? <button type="button" title={t('nightTasks.resume')} aria-label={t('nightTasks.resume')} onClick={() => void onResume(task.taskId)}><Play size={13} /></button> : null}
              {task.status === 'waiting_quota' ? <button type="button" title={t('nightTasks.recheckQuota')} aria-label={t('nightTasks.recheckQuota')} onClick={() => void onRecheckQuota(task.taskId)}><RefreshCw size={13} /></button> : null}
              {onDelete && TERMINAL.has(task.status) ? <button type="button" className="night-task-card__cancel" title={t('nightTasks.delete')} aria-label={t('nightTasks.delete')} onClick={() => void onDelete(task.taskId)}><Trash2 size={13} /></button> : null}
              {canCancel ? <button type="button" className="night-task-card__cancel" title={t('nightTasks.cancel')} aria-label={t('nightTasks.cancel')} onClick={() => void onCancel(task.taskId)}><X size={14} /></button> : null}
            </div>
          </article>
        })}
      </div> : null}
    </section>
  )
}
