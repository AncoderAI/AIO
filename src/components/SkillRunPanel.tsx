import { CheckCircle2, CircleStop, FileCheck2, LoaderCircle, Sparkles } from 'lucide-react'
import { useState } from 'react'
import { useI18n } from '@/lib/i18n'
import type { SkillRecord, SkillRunReport, SkillRunSnapshot, SkillRunStartOptions } from '@/types/api'
import { Modal } from './ui'

interface SkillRunPanelProps {
  snapshot?: SkillRunSnapshot
  sourceSkill?: SkillRecord
  onStart(options: SkillRunStartOptions): Promise<void>
  onStop(): Promise<void>
  onContinue(runId: string): Promise<void>
  onInstall(runId: string, name?: string): Promise<void>
  onReport(runId: string): Promise<SkillRunReport>
}

export function SkillRunPanel({ snapshot, sourceSkill, onStart, onStop, onContinue, onInstall, onReport }: SkillRunPanelProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [objective, setObjective] = useState(sourceSkill ? t('skillRun.improveObjective', { name: sourceSkill.name }) : '')
  const [examples, setExamples] = useState('')
  const [budget, setBudget] = useState('120')
  const [cost, setCost] = useState('10')
  const [candidates, setCandidates] = useState('20')
  const [advanced, setAdvanced] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [report, setReport] = useState<SkillRunReport | null>(null)
  const running = snapshot && !snapshot.stopReason
  const start = async () => {
    setError('')
    const parsedExamples = examples.trim() ? examples.split('\n').filter(Boolean).map((input) => ({ input })) : []
    try {
      setBusy(true)
      await onStart({
        objective,
        examples: parsedExamples,
        sourceSkillPath: sourceSkill?.path,
        budgetMs: Math.max(5, Number.parseInt(budget, 10) || 120) * 60_000,
        maxCandidates: Math.max(1, Number.parseInt(candidates, 10) || 20),
        maxCostUsd: cost.trim() ? Number.parseFloat(cost) : null,
      })
      setOpen(false)
    } catch (thrown) { setError(thrown instanceof Error ? thrown.message : t('skillRun.startError')) }
    finally { setBusy(false) }
  }
  if (snapshot) return <>
    <section className="skill-run-card" aria-live="polite">
      <div><span className="eyebrow">{t('skillRun.title')}</span><h2>{t(snapshot.stopReason ? 'skillRun.draftReady' : 'skillRun.running')}</h2>
        <p>{snapshot.message ?? t('skillRun.samplesPassed', { passed: snapshot.samplesPassed, total: snapshot.samplesTotal })} · {t('skillRun.candidateProgress', { current: snapshot.candidate, maximum: snapshot.maxCandidates })}</p>
        <small>{t('skillRun.spend', { cost: snapshot.costUsd.toFixed(2) })}{snapshot.unpricedRequests ? ` · ${t('skillRun.unpriced')}` : ''}</small>
      </div>
      <div className="skill-run-card__actions">
        {running ? <button type="button" className="button" onClick={() => void onStop()}><CircleStop size={13}/> {t('skillRun.stop')}</button> : null}
        <button type="button" className="button" onClick={() => { void onReport(snapshot.runId).then(setReport).catch((thrown) => setError(thrown instanceof Error ? thrown.message : t('skillRun.readReportError'))) }}>{t('skillRun.viewReport')}</button>
        {snapshot.stopReason === 'completed' ? <button type="button" className="button button--primary" onClick={() => void onInstall(snapshot.runId)}><CheckCircle2 size={13}/> {t('skillRun.installDraft')}</button> : null}
        {snapshot.stopReason && snapshot.stopReason !== 'completed' ? <button type="button" className="button" onClick={() => void onContinue(snapshot.runId)}><LoaderCircle size={13}/> {t('common.continue')}</button> : null}
      </div>
    </section>
    {report ? <Modal title={t('skillRun.reportTitle')} onClose={() => setReport(null)}><div className="skill-run-form"><p>{t('skillRun.candidate', { number: report.candidate })} · {t('skillRun.spend', { cost: report.costUsd.toFixed(2) })}</p><p>{report.staticCheck.passed ? t('skillRun.staticPassed') : report.staticCheck.issues.join('; ')}</p>{report.evidence.map((entry) => <p key={entry.sampleId}><strong>{entry.sampleId}: {entry.status}</strong><br/>{entry.summary}</p>)}</div></Modal> : null}
  </>
  return <>
    <button type="button" className="button button--primary" onClick={() => setOpen(true)}><Sparkles size={13}/> {t(sourceSkill ? 'skillRun.improve' : 'skillRun.generate')}</button>
    {open ? <Modal title={sourceSkill ? t('skillRun.improveTitle', { name: sourceSkill.name }) : t('skillRun.generateTitle')} onClose={() => { if (!busy) setOpen(false) }} footer={<>
      <button type="button" className="button" disabled={busy} onClick={() => setOpen(false)}>{t('common.cancel')}</button>
      <button type="button" className="button button--primary" disabled={busy || !objective.trim()} onClick={() => void start()}>{t(busy ? 'skillRun.starting' : 'skillRun.start')}</button>
    </>}>
      <div className="skill-run-form">
        <p>{t('skillRun.description')}</p>
        <label className="field"><span>{t('skillRun.objective')}</span><textarea autoFocus value={objective} onChange={(event) => setObjective(event.target.value)} rows={5} placeholder={t('skillRun.objectivePlaceholder')} /></label>
        <label className="field"><span>{t('skillRun.examples')}</span><textarea value={examples} onChange={(event) => setExamples(event.target.value)} rows={3} placeholder={t('skillRun.examplesPlaceholder')} /></label>
        <label className="field"><span>{t('skillRun.maxCost')}</span><input type="number" min="0" step="1" value={cost} onChange={(event) => setCost(event.target.value)} /><small>{t('skillRun.maxCostHint')}</small></label>
        <button type="button" className="button button--quiet" onClick={() => setAdvanced((value) => !value)}><FileCheck2 size={13}/> {t(advanced ? 'skillRun.hideAdvanced' : 'skillRun.advanced')}</button>
        {advanced ? <><label className="field"><span>{t('skillRun.maxMinutes')}</span><input type="number" min="5" max="720" value={budget} onChange={(event) => setBudget(event.target.value)} /></label><label className="field"><span>{t('skillRun.maxCandidates')}</span><input type="number" min="1" max="50" value={candidates} onChange={(event) => setCandidates(event.target.value)} /></label></> : null}
        {error ? <p className="page-inline-error" role="alert">{error}</p> : null}
      </div>
    </Modal> : null}
  </>
}
