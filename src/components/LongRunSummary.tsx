import { ChevronRight, Hourglass, Square, X } from 'lucide-react'
import { useState } from 'react'
import { useI18n, type MessageKey } from '@/lib/i18n'
import type { LongRunSessionSnapshot, LongRunStopReason } from '@/types/api'
import { Modal } from './ui'

const REASON_KEY: Record<LongRunStopReason, MessageKey> = {
  completed: 'longRun.summary.reasonCompleted',
  budget: 'longRun.summary.reasonBudget',
  'cost-budget': 'longRun.summary.reasonCostBudget',
  'no-progress': 'longRun.summary.reasonNoProgress',
  'same-error': 'longRun.summary.reasonSameError',
  'test-only-loop': 'longRun.summary.reasonTestOnlyLoop',
  'runtime-failure': 'longRun.summary.reasonRuntimeFailure',
  'user-stopped': 'longRun.summary.reasonUserStopped',
  interrupted: 'longRun.summary.reasonInterrupted',
}

function formatElapsed(ms: number): string {
  const totalMinutes = Math.max(0, Math.round(ms / 60_000))
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours === 0) return `${minutes}m`
  return `${hours}h${minutes ? `${minutes}m` : ''}`
}

function formatCost(usd: number): string {
  if (usd > 0 && usd < 0.01) return '<$0.01'
  return `$${usd.toFixed(2)}`
}

function cacheHitPercent(snapshot: LongRunSessionSnapshot): number | undefined {
  const denom = snapshot.inputTokens + snapshot.cacheReadTokens
  if (denom <= 0) return undefined
  return Math.round(snapshot.cacheReadTokens / denom * 100)
}

interface LongRunSummaryProps {
  snapshot: LongRunSessionSnapshot
  onOpenChanges(): void
  onStop(): Promise<void> | void
  onDismiss?(): void
  onContinue?(): Promise<void> | void
  onDiscard?(): Promise<void> | void
  onOpenIteration?(): void
}

export function LongRunSummary({
  snapshot, onOpenChanges, onStop, onDismiss, onContinue, onDiscard, onOpenIteration,
}: LongRunSummaryProps) {
  const { t } = useI18n()
  const running = !snapshot.stopReason
  const elapsed = formatElapsed(snapshot.elapsedMs)
  const [discarding, setDiscarding] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const cache = cacheHitPercent(snapshot)
  const planLabel = snapshot.planExists && snapshot.planTotal
    ? t('longRun.summary.planProgress', { checked: snapshot.planChecked ?? 0, total: snapshot.planTotal })
    : undefined
  const costLabel = snapshot.unpricedRequests > 0
    ? t('longRun.summary.costUnpriced')
    : formatCost(snapshot.costUsd)
  const canContinue = Boolean(onContinue && snapshot.stopReason && snapshot.stopReason !== 'completed')
  const canDiscard = Boolean(onDiscard && snapshot.stopReason && snapshot.branch.startsWith('longrun/'))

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
        <small>
          {t('longRun.summary.spent', { cost: costLabel })}
          {cache !== undefined ? ` · ${t('longRun.summary.cacheHit', { percent: cache })}` : ''}
          {planLabel ? ` · ${planLabel}` : ''}
          {running && snapshot.projectedCostUsd !== undefined ? ` · ${t('longRun.summary.projected', { cost: formatCost(snapshot.projectedCostUsd) })}` : ''}
        </small>
        {!running ? <small>{t(REASON_KEY[snapshot.stopReason!])}</small> : null}
        {snapshot.budgetKind === 'time' ? <small>{t('longRun.summary.budgetKindTime')}</small> : null}
        {snapshot.budgetKind === 'iterations' ? <small>{t('longRun.summary.budgetKindIterations')}</small> : null}
      </span>
      {snapshot.lastVerifyPassed !== undefined ? (
        <span className={`diff-count ${snapshot.lastVerifyPassed ? 'diff-count--add' : 'diff-count--remove'}`}>
          {snapshot.lastVerifyPassed ? t('longRun.summary.verifyPassing') : t('longRun.summary.verifyFailing')}
        </span>
      ) : null}
      <ChevronRight size={14} />
    </button>
    <div className="long-run-summary__actions">
      {onOpenIteration ? (
        <button type="button" className="long-run-summary__link" onClick={onOpenIteration}>{t('longRun.summary.openIteration', { iteration: snapshot.iteration })}</button>
      ) : null}
      {canContinue ? (
        <button type="button" className="button" onClick={() => void onContinue?.()}>{t('longRun.summary.continue')}</button>
      ) : null}
      {canDiscard ? (
        <button type="button" className="button" onClick={() => setConfirmDiscard(true)}>{t('longRun.summary.discard')}</button>
      ) : null}
      {running
        ? <button type="button" className="long-run-summary__stop" aria-label={t('longRun.summary.stop')} title={t('longRun.summary.stop')} onClick={() => void onStop()}><Square size={13} /></button>
        : onDismiss ? <button type="button" className="long-run-summary__close" aria-label={t('longRun.summary.dismiss')} title={t('longRun.summary.dismiss')} onClick={onDismiss}><X size={15} /></button> : null}
    </div>
    {confirmDiscard ? (
      <Modal
        title={t('longRun.summary.discardTitle')}
        onClose={() => { if (!discarding) setConfirmDiscard(false) }}
        footer={<>
          <button type="button" className="button" onClick={() => setConfirmDiscard(false)} disabled={discarding}>{t('longRun.summary.discardCancel')}</button>
          <button
            type="button"
            className="button button--primary"
            disabled={discarding}
            onClick={() => {
              setDiscarding(true)
              void Promise.resolve(onDiscard?.()).finally(() => { setDiscarding(false); setConfirmDiscard(false) })
            }}
          >
            {discarding ? t('longRun.summary.discarding') : t('longRun.summary.discardConfirm')}
          </button>
        </>}
      >
        <p>{t('longRun.summary.discardBody', { branch: snapshot.branch })}</p>
      </Modal>
    ) : null}
  </div>
}
