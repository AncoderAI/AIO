import { ChevronDown, FolderOpen, GitBranch, Play, RefreshCw, ShieldCheck } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import type { WorkflowIssue, WorkflowRun, WorkflowStage } from '@/types/workflow'
import './WorkflowPanel.css'

type WorkflowAgent = WorkflowRun['agent']
type ResumeAction = 'continue' | 'retry' | 'confirm'

interface WorkflowPanelProps {
  runs: readonly WorkflowRun[]
  initialQuery?: 'loading' | 'failed' | 'ready'
  starting?: boolean
  disabled?: boolean
  issues?: readonly WorkflowIssue[]
  onLoadMore?(): Promise<void>
  onResolveIssue?(id: string, action: 'retry' | 'acknowledge'): Promise<void>
  onReport?(attemptId: string): Promise<string>
  onStart(input: { prompt: string; agent: WorkflowAgent }): Promise<void> | void
  onResume(id: string, input: { action: ResumeAction; attemptId: string; summary?: string; verified?: boolean }): Promise<void> | void
  onRevealWorkspace?(path: string): void
}

const STAGE_LABELS: Record<WorkflowStage['name'], { zh: string; en: string }> = {
  plan: { zh: '规划', en: 'Plan' },
  develop: { zh: '开发', en: 'Develop' },
  test: { zh: '测试', en: 'Test' },
  review: { zh: '评审', en: 'Review' },
}

const STATUS_LABELS: Record<WorkflowRun['status'], { zh: string; en: string }> = {
  ready: { zh: '待执行', en: 'Ready' },
  running: { zh: '执行中', en: 'Running' },
  blocked: { zh: '待核实', en: 'Needs verification' },
  failed: { zh: '失败', en: 'Failed' },
  completed: { zh: '已完成', en: 'Completed' },
}

function actionableStage(run: WorkflowRun): WorkflowStage | undefined {
  if (run.status === 'blocked' || run.status === 'failed') {
    return run.stages.find((stage) => stage.status === run.status)
  }
  const completed = [...run.stages].reverse().find((stage) => stage.status === 'completed')
  return completed && run.stages.some((stage) => stage.status === 'pending') ? completed : undefined
}

export function WorkflowPanel({
  runs, disabled, initialQuery = 'ready', starting, onStart, onResume, onRevealWorkspace, issues = [], onLoadMore, onResolveIssue, onReport,
}: WorkflowPanelProps) {
  const { locale } = useI18n()
  const zh = locale === 'zh-CN'
  const [open, setOpen] = useState(true)
  const [draft, setDraft] = useState({ prompt: '' })
  const { prompt } = draft
  const [agent, setAgent] = useState<WorkflowAgent>('codex')
  const [busy, setBusy] = useState<string>()
  const startDisabled = disabled || starting || Boolean(busy) || initialQuery !== 'ready' || !prompt.trim()
  const [report, setReport] = useState<{ id: string; text: string }>()
  const [summaries, setSummaries] = useState<Record<string, string>>({})
  const [authorizations, setAuthorizations] = useState<Record<string, boolean>>({})
  const orderedRuns = useMemo(() => [...runs].sort((a, b) => b.updatedAt - a.updatedAt), [runs])

  const invoke = async (key: string, action: () => Promise<void> | void) => {
    if (busy) return false
    setBusy(key)
    try {
      await action()
      return true
    } catch {
      return false
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <section className="workflow-panel" data-testid="workflow-panel" aria-label={zh ? '多阶段工作流' : 'Multi-stage workflows'}>
      <button type="button" className="workflow-panel__header" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span className="workflow-panel__heading">
          <GitBranch size={14} /> {zh ? '多阶段工作流' : 'Multi-stage workflows'} <strong>{runs.length}</strong>
        </span>
        <ChevronDown size={15} className={open ? 'is-open' : ''} />
      </button>
      {open ? (
        <div className="workflow-panel__body">
          <form
            className="workflow-panel__create"
            onSubmit={(event) => {
              event.preventDefault()
              const value = prompt.trim()
              if (startDisabled) return
              void invoke('start', () => onStart({ prompt: value, agent })).then((succeeded) => {
                if (succeeded) setDraft((current) => (current === draft ? { prompt: '' } : current))
              })
            }}
          >
            <textarea
              rows={2}
              data-testid="workflow-goal"
              aria-label={zh ? '工作流目标' : 'Workflow goal'}
              value={prompt}
              onChange={(event) => setDraft({ prompt: event.target.value })}
              placeholder={zh ? '输入需要分阶段完成的目标' : 'Describe the goal to run in stages'}
            />
            <select aria-label={zh ? '执行代理' : 'Agent'} value={agent} onChange={(event) => setAgent(event.target.value as WorkflowAgent)}>
              <option value="codex">Codex</option>
              <option value="omp">OMP</option>
              <option value="claude">Claude</option>
              <option value="grok-build">Grok Build</option>
            </select>
            <button type="submit" data-testid="workflow-start" className="button button--primary" disabled={startDisabled}>
              {starting || busy === 'start' ? (zh ? '启动中…' : 'Starting…') : zh ? '启动' : 'Start'}
            </button>
          </form>
          {issues.length > 0 && (
            <div className="workflow-panel__issues">
              {issues.map((issue) => (
                <article className="workflow-run is-blocked" key={issue.id}>
                  <strong>{zh ? '异常工作树' : 'Worktree needs attention'} · {issue.workspace}</strong>
                  <p className="workflow-run__reason">{issue.reason}</p>
                  {onResolveIssue && (
                    <div className="workflow-run__actions">
                      <button
                        type="button"
                        className="button"
                        data-testid="workflow-issue-retry"
                        disabled={disabled || Boolean(busy)}
                        onClick={() => void invoke(issue.id, () => onResolveIssue(issue.id, 'retry'))}
                      >
                        {zh ? '安全重试' : 'Retry safely'}
                      </button>
                      <button
                        type="button"
                        className="button"
                        disabled={disabled || Boolean(busy)}
                        onClick={() => {
                          const message = zh
                            ? '确认保留此工作树并由你手动处理？此操作不会删除工作树。'
                            : 'Keep this worktree for manual handling? It will not be deleted.'
                          if (window.confirm(message + '\n' + issue.workspace)) {
                            void invoke(issue.id, () => onResolveIssue(issue.id, 'acknowledge'))
                          }
                        }}
                      >
                        {zh ? '确认保留' : 'Acknowledge and keep'}
                      </button>
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}
          {orderedRuns.length ? (
            <div className="workflow-panel__runs">
              {orderedRuns.map((run) => {
                const stage = actionableStage(run)
                const attemptId = stage?.attemptId
                const verificationKey = attemptId ? `${run.id}\0${attemptId}` : run.id
                const summary = summaries[verificationKey] ?? ''
                const authorized = authorizations[verificationKey] ?? false
                return (
                  <article className={`workflow-run is-${run.status}`} data-workflow-id={run.id} key={run.id}>
                    <div className="workflow-run__top">
                      <strong title={run.prompt}>{run.prompt}</strong>
                      <span>{zh ? STATUS_LABELS[run.status].zh : STATUS_LABELS[run.status].en}</span>
                    </div>
                    <div className="workflow-run__meta">
                      <span>{run.agent}</span>
                      <span title={run.workspace}>{run.workspace}</span>
                      {onRevealWorkspace ? (
                        <button type="button" aria-label={zh ? '打开工作树' : 'Open workspace'} title={zh ? '打开工作树' : 'Open workspace'} onClick={() => onRevealWorkspace(run.workspace)}>
                          <FolderOpen size={12} />
                        </button>
                      ) : null}
                    </div>
                    <ol className="workflow-run__stages">
                      {run.stages.map((item) => (
                        <li
                          className={`is-${item.status}`}
                          data-stage-name={item.name}
                          data-stage-status={item.status}
                          key={item.name}
                          title={item.attemptId ? `attemptId: ${item.attemptId}` : undefined}
                        >
                          <span>{zh ? STAGE_LABELS[item.name].zh : STAGE_LABELS[item.name].en}</span>
                          <small>{item.status}</small>
                        </li>
                      ))}
                    </ol>
                    {run.reason ? (
                      <p className="workflow-run__reason" role="alert">
                        {run.reason}
                      </p>
                    ) : null}
                    <div className="workflow-run__history">
                      {run.stages.map((item) =>
                        item.summary || item.attempts?.length ? (
                          <details key={item.name} open={run.status === 'completed' && item.name === 'review'}>
                            <summary>
                              {zh ? STAGE_LABELS[item.name].zh : STAGE_LABELS[item.name].en}
                              {item.summary ? ` · ${item.summary}` : ''}
                            </summary>
                            {item.attempts?.length ? (
                              <ol>
                                {item.attempts.map((attempt) => (
                                  <li key={attempt.id}>
                                    <span>{attempt.status}</span>
                                    {attempt.summary ? <p>{attempt.summary}</p> : null}
                                    {attempt.truncated && onReport && (
                                      report?.id === attempt.id ? (
                                        <>
                                          <button type="button" className="button" onClick={() => setReport(undefined)}>
                                            {zh ? '收起完整报告' : 'Hide full report'}
                                          </button>
                                          <pre className="workflow-run__report">{report.text}</pre>
                                        </>
                                      ) : (
                                        <button
                                          type="button"
                                          className="button"
                                          data-testid="workflow-report"
                                          disabled={disabled || Boolean(busy)}
                                          onClick={() => void invoke('report', async () => {
                                            setReport({ id: attempt.id, text: await onReport(attempt.id) })
                                          })}
                                        >
                                          {zh ? '查看完整报告' : 'View full report'}
                                        </button>
                                      )
                                    )}
                                    {attempt.verification ? (
                                      <p>
                                        {zh ? '核实记录' : 'Verification'} · {attempt.verification}
                                      </p>
                                    ) : null}
                                  </li>
                                ))}
                              </ol>
                            ) : null}
                          </details>
                        ) : null,
                      )}
                    </div>
                    {run.status === 'blocked' && attemptId ? (
                      <div className="workflow-run__verify">
                        <input
                          aria-label={zh ? '人工核实摘要' : 'Verification summary'}
                          value={summary}
                          onChange={(event) => setSummaries((current) => ({ ...current, [verificationKey]: event.target.value }))}
                          placeholder={zh ? '填写核实依据或完成结果' : 'Describe the verification or completed result'}
                        />
                        <label className="workflow-run__authorization">
                          <input type="checkbox" checked={authorized} onChange={(event) => setAuthorizations((current) => ({ ...current, [verificationKey]: event.target.checked }))} />
                          {zh ? '我已人工核实' : 'I verified this manually'}
                        </label>
                        <button
                          type="button"
                          className="button"
                          disabled={Boolean(busy) || !summary.trim() || !authorized}
                          onClick={() =>
                            void invoke(`${run.id}:retry`, () => onResume(run.id, { action: 'retry', attemptId, summary: summary.trim(), verified: true })).then((succeeded) => {
                              if (succeeded) {
                                setSummaries((current) => ({ ...current, [verificationKey]: '' }))
                                setAuthorizations((current) => ({ ...current, [verificationKey]: false }))
                              }
                            })
                          }
                        >
                          <RefreshCw size={13} />
                          {zh ? '核实后重试' : 'Retry after check'}
                        </button>
                        <button
                          type="button"
                          className="button button--primary"
                          disabled={Boolean(busy) || !summary.trim() || !authorized}
                          onClick={() =>
                            void invoke(`${run.id}:confirm`, () => onResume(run.id, { action: 'confirm', attemptId, summary: summary.trim(), verified: true })).then((succeeded) => {
                              if (succeeded) {
                                setSummaries((current) => ({ ...current, [verificationKey]: '' }))
                                setAuthorizations((current) => ({ ...current, [verificationKey]: false }))
                              }
                            })
                          }
                        >
                          <ShieldCheck size={13} />
                          {zh ? '确认已完成' : 'Confirm completed'}
                        </button>
                      </div>
                    ) : null}
                    {run.status === 'failed' && attemptId ? (
                      <div className="workflow-run__actions">
                        <button type="button" className="button" disabled={Boolean(busy)} onClick={() => void invoke(`${run.id}:retry`, () => onResume(run.id, { action: 'retry', attemptId }))}>
                          <RefreshCw size={13} />
                          {zh ? '重试此阶段' : 'Retry stage'}
                        </button>
                      </div>
                    ) : null}
                    {run.status === 'ready' ? (
                      <div className="workflow-run__actions">
                        {attemptId ? (
                          <button
                            type="button"
                            data-testid="workflow-continue"
                            className="button button--primary"
                            disabled={Boolean(busy)}
                            onClick={() => void invoke(`${run.id}:continue`, () => onResume(run.id, { action: 'continue', attemptId }))}
                          >
                            <Play size={13} />
                            {zh ? '继续下一阶段' : 'Continue'}
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </article>
                )
              })}
            </div>
          ) : (
            initialQuery === 'ready' ? (
              <p className="workflow-panel__empty">{zh ? '尚无工作流。启动后每次只执行一个阶段，结果会持久保存。' : 'No workflows yet. Each action runs one stage and saves its result.'}</p>
            ) : (
              <p role="status">{initialQuery === 'failed'
                ? zh ? '工作流加载失败，正在重试…' : 'Could not load workflows. Retrying…'
                : zh ? '正在加载工作流…' : 'Loading workflows…'}</p>
            )
          )}
          {onLoadMore && (
            <button
              type="button"
              className="button workflow-panel__more"
              data-testid="workflow-load-more"
              disabled={disabled || Boolean(busy)}
              onClick={() => void invoke('history', onLoadMore)}
            >
              {busy === 'history' ? (zh ? '加载中…' : 'Loading…') : zh ? '加载历史' : 'Load older workflows'}
            </button>
          )}
        </div>
      ) : null}
    </section>
  )
}
