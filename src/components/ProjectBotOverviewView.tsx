import { useState } from 'react'
import { PROVIDER_NAMES } from '@/lib/headless-provider-names'
import { projectBotOverview, type ProjectBotOverviewItem } from '@/lib/project-bot'
import type { BotRecoveryResult } from '@/types/api'

type ApprovalCheck = { revision: number; recheck(): number }

export type OverviewAction = 'continue' | 'approval' | 'pause' | 'takeover'

function BotResultCard({ item, chinese, onAction, onOpenOriginalSession, approvalCheck }: {
  approvalCheck: ApprovalCheck
  item: ProjectBotOverviewItem
  chinese: boolean
  onAction(action: OverviewAction, item: ProjectBotOverviewItem): void
  onOpenOriginalSession?(sessionId: string, cwd?: string): boolean | Promise<boolean>
}) {
  const [expanded, setExpanded] = useState(false)
  const row = item.latest
  const [decisionState, setDecisionState] = useState<{ id: string; message: string; retryAfter?: number }>()
  const currentDecision = decisionState?.id === row.approvalId ? decisionState : undefined
  const handled = !!currentDecision && (currentDecision.retryAfter === undefined || approvalCheck.revision < currentDecision.retryAfter)
  const decide = async (decision: 'approve' | 'reject') => {
    const submit = window.prime?.headless?.decideProjectApproval
    if (!row.approvalId || !row.approval || !submit || handled) return
    const id = row.approvalId
    setDecisionState({ id, message: chinese ? '提交中' : 'Submitting' })
    const finish = (message: string) => setDecisionState(current => current?.id === id ? { id, message } : current)
    try {
      await submit(row.approval.projectId, row.approvalId, decision)
      finish(chinese ? '已提交' : 'Submitted')
    } catch {
      const retryAfter = approvalCheck.recheck()
      setDecisionState(current => current?.id === id ? { id, retryAfter,
        message: chinese ? '未确认提交，正在重新读取审批' : 'Submission unconfirmed. Checking approval…' } : current)
    }
  }
  const textRow = [...item.rows].reverse().find(({ result, error }) => result || error)
  const text = textRow?.result || textRow?.error || ''
  const historyLabel = textRow && textRow !== row
    ? textRow.generation === row.generation
      ? (chinese ? '上次结果' : 'Previous result')
      : (chinese ? `第 ${textRow.generation} 代` : `Generation ${textRow.generation}`)
    : ''
  const preview = text.length > 140 ? `${text.slice(0, 140)}…` : text
  const status = item.status === 'resolved' ? (chinese ? '已解决' : 'Resolved')
    : item.status === 'review' ? (chinese ? '已完成待验收' : 'Completed, awaiting review')
      : item.status === 'running' ? (chinese ? '执行中' : 'Running')
        : item.status === 'idle' ? (chinese ? '空闲待验收' : 'Idle, awaiting review')
          : (chinese ? '需要处理' : 'Needs attention')
  const source = item.sources.map((value) => value === 'bot' ? 'Bot' : 'Agent').join(' + ')
  const activate = async (action: OverviewAction) => {
    if (action === 'approval' && row.approvalId && row.approval) {
      setExpanded(true)
      return
    }
    try {
      if ((action === 'continue' || action === 'approval') && row.sessionId && onOpenOriginalSession
        && await onOpenOriginalSession(row.sessionId, row.cwd)) return
    } catch {
      // Keep the user in the coordinator and fall back to a host-routed request.
    }
    onAction(action, item)
  }
  return <article className="headless-bot-result" data-testid="project-bot-overview-item">
    <details open={expanded} onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>
        {item.task} · {source} · {status}
        {!expanded && preview ? <small>{historyLabel && `${historyLabel} · `}{preview}</small> : null}
      </summary>
      {expanded ? <>
        <small>{PROVIDER_NAMES[row.agent]}{row.model ? ` · ${row.model}` : ''}</small>
        {row.approval && row.approvalId ? <section key={row.approvalId}>
          <strong>{row.approval.action}</strong>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{row.approval.resource}</pre>
          <p>{row.approval.risk}</p>
          <button type="button" disabled={handled} className="button button--compact" onClick={() => void decide('reject')}>{chinese ? '拒绝' : 'Reject'}</button>
          <button type="button" disabled={handled} className="button button--compact" onClick={() => void decide('approve')}>{chinese ? '批准一次' : 'Approve once'}</button>
          <small role="status">{handled ? currentDecision?.message : currentDecision
            ? (chinese ? '审批仍待处理，请重新选择' : 'Approval still pending. Choose again.') : ''}</small>
        </section> : null}
        {row.decisionReason ? <small>{chinese ? '决策依据' : 'Decision basis'}: {row.decisionReason}</small> : null}
        {row.sessionId || row.cwd ? <small>{chinese ? '原会话' : 'Original session'}: {[row.sessionId, row.cwd].filter(Boolean).join(' · ')}</small> : null}
        <small><time dateTime={row.updatedAt}>{new Date(row.updatedAt).toLocaleString(chinese ? 'zh-CN' : 'en')}</time></small>
        {row.error ? <p>{row.error}</p> : null}
        {row.result ? <p>{row.result}</p> : null}
        {item.status !== 'resolved' && item.status !== 'running' ? <small>{item.canContinue
          ? (chinese ? '可沿用原会话继续' : 'Can continue in the original session')
          : (chinese ? '无法沿用原会话继续' : 'Cannot continue in the original session')}</small> : null}
      </> : null}
    </details>
    <div className="headless-bot-result__actions">
      {item.canContinue ? <button type="button" className="button button--compact" data-testid="project-bot-overview-continue"
        onClick={() => void activate('continue')}>{chinese ? '继续任务' : 'Continue'}</button> : null}
      <button type="button" className="button button--compact" data-testid="project-bot-overview-approval"
        onClick={() => void activate('approval')}>{item.approvalId ? (chinese ? '处理审批' : 'Review approval') : (chinese ? '原会话 / 审批' : 'Session / approval')}</button>
      {item.status === 'running' ? <button type="button" className="button button--compact" data-testid="project-bot-overview-pause"
        onClick={() => onAction('pause', item)}>{chinese ? '暂停派发' : 'Pause dispatch'}</button> : null}
      {item.status !== 'resolved' ? <button type="button" className="button button--compact" data-testid="project-bot-overview-takeover"
        onClick={() => onAction('takeover', item)}>{chinese ? '接管' : 'Take over'}</button> : null}
    </div>
  </article>
}

export function ProjectBotOverviewView({ rows, chinese, onAction, onOpenOriginalSession, approvalCheck }: {
  approvalCheck: ApprovalCheck
  rows: readonly BotRecoveryResult[]
  chinese: boolean
  onAction(action: OverviewAction, item: ProjectBotOverviewItem): void
  onOpenOriginalSession?(sessionId: string, cwd?: string): boolean | Promise<boolean>
}) {
  const overview = projectBotOverview(rows)
  return <section className="headless-bot-results" data-testid="project-bot-overview" aria-label={chinese ? '项目工作总览' : 'Project work overview'}>
    <small className="headless-bot-results__summary">{chinese
      ? `${overview.counts.resolved} 项已解决 · ${overview.counts.review} 项待验收 · ${overview.counts.attention} 项需处理 · ${overview.counts.running} 项执行中 · ${overview.counts.idle} 项空闲`
      : `${overview.counts.resolved} resolved · ${overview.counts.review} awaiting review · ${overview.counts.attention} need attention · ${overview.counts.running} running · ${overview.counts.idle} idle`}</small>
    {overview.items.map((item) => <BotResultCard approvalCheck={approvalCheck} key={item.key} item={item} chinese={chinese} onAction={onAction}
      onOpenOriginalSession={onOpenOriginalSession} />)}
  </section>
}
