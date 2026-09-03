import { ChevronRight, Hourglass, Square, X } from 'lucide-react'
import { useI18n, type MessageKey } from '@/lib/i18n'
import type { LongRunSessionSnapshot, LongRunStopReason } from '@/types/api'

const REASON_KEY: Record<LongRunStopReason, MessageKey> = {
  completed: 'longRun.summary.reasonCompleted',
  budget: 'longRun.summary.reasonBudget',
  'no-progress': 'longRun.summary.reasonNoProgress',
  'same-error': 'longRun.summary.reasonSameError',
  'test-only-loop': 'longRun.summary.reasonTestOnlyLoop',
  'runtime-failure': 'longRun.summary.reasonRuntimeFailure',
  'user-stopped': 'longRun.summary.reasonUserStopped',
}

function formatElapsed(ms: number): string {
  const totalMinutes = Math.max(0, Math.round(ms / 60_000))
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours === 0) return `${minutes}m`
  return `${hours}h${minutes ? `${minutes}m` : ''}`
}

interface LongRunSummaryProps {
  snapshot: LongRunSessionSnapshot
  onOpenChanges(): void
  onStop(): Promise<void> | void
  onDismiss?(): void
}

export function LongRunSummary({ snapshot, onOpenChanges, onStop, onDismiss }: LongRunSummaryProps) {
  const { t } = useI18n()
  const running = !snapshot.stopReason
  const elapsed = formatElapsed(snapshot.elapsedMs)

  return <div className={`long-run-summary ${running ? 'is-running' : ''}`}>
    <button type="button" className="long-run-summary__open" onClick={onOpenChanges}>
      <span className="long-run-summary__icon"><Hourglass size={16} /></span>
      <span className="long-run-summary__text">
        <strong>{running ? t('longRun.summary.titleRunning') : t(snapshot.stopReason === 'completed' ? 'longRun.summary.titleCompleted' : 'longRun.summary.titleStopped')}</strong>
        <small>
          {running
            ? t('longRun.summary.runningStats', { iteration: snapshot.iteration, maxIterations: snapshot.maxIterations, elapsed })
            : t('longRun.summary.stoppedStats', { iterations: snapshot.iteration, commits: snapshot.commits, elapsed })}
          {' · '}{t('longRun.summary.branch', { branch: snapshot.branch })}
        </small>
        {!running ? <small>{t(REASON_KEY[snapshot.stopReason!])}</small> : null}
      </span>
      {snapshot.lastVerifyPassed !== undefined ? (
        <span className={`diff-count ${snapshot.lastVerifyPassed ? 'diff-count--add' : 'diff-count--remove'}`}>
          {snapshot.lastVerifyPassed ? t('longRun.summary.verifyPassing') : t('longRun.summary.verifyFailing')}
        </span>
      ) : null}
      <ChevronRight size={14} />
    </button>
    {running
      ? <button type="button" className="long-run-summary__stop" aria-label={t('longRun.summary.stop')} title={t('longRun.summary.stop')} onClick={() => void onStop()}><Square size={13} /></button>
      : onDismiss ? <button type="button" className="long-run-summary__close" aria-label={t('longRun.summary.dismiss')} title={t('longRun.summary.dismiss')} onClick={onDismiss}><X size={15} /></button> : null}
  </div>
}
