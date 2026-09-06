import { CheckCircle2, CircleStop, FileCheck2, LoaderCircle, Sparkles } from 'lucide-react'
import { useState } from 'react'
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
  const [open, setOpen] = useState(false)
  const [objective, setObjective] = useState(sourceSkill ? `Improve the ${sourceSkill.name} skill.` : '')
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
    } catch (thrown) { setError(thrown instanceof Error ? thrown.message : 'Could not start the skill run.') }
    finally { setBusy(false) }
  }
  if (snapshot) return <>
    <section className="skill-run-card" aria-live="polite">
      <div><span className="eyebrow">Skill run</span><h2>{snapshot.stopReason ? 'Skill draft ready for review' : 'Generating and verifying a skill'}</h2>
        <p>{snapshot.message ?? `${snapshot.samplesPassed}/${snapshot.samplesTotal} acceptance samples passed`} · candidate {snapshot.candidate}/{snapshot.maxCandidates}</p>
        <small>Known spend ${snapshot.costUsd.toFixed(2)}{snapshot.unpricedRequests ? ' · some usage is unpriced' : ''}</small>
      </div>
      <div className="skill-run-card__actions">
        {running ? <button type="button" className="button" onClick={() => void onStop()}><CircleStop size={13}/> Stop</button> : null}
        <button type="button" className="button" onClick={() => { void onReport(snapshot.runId).then(setReport).catch((thrown) => setError(thrown instanceof Error ? thrown.message : 'Could not read the verification report.')) }}>View report</button>
        {snapshot.stopReason === 'completed' ? <button type="button" className="button button--primary" onClick={() => void onInstall(snapshot.runId)}><CheckCircle2 size={13}/> Install draft</button> : null}
        {snapshot.stopReason && snapshot.stopReason !== 'completed' ? <button type="button" className="button" onClick={() => void onContinue(snapshot.runId)}><LoaderCircle size={13}/> Continue</button> : null}
      </div>
    </section>
    {report ? <Modal title="Skill verification report" onClose={() => setReport(null)}><div className="skill-run-form"><p>Candidate {report.candidate} · ${report.costUsd.toFixed(2)} known spend</p><p>{report.staticCheck.passed ? 'Static checks passed.' : report.staticCheck.issues.join('; ')}</p>{report.evidence.map((entry) => <p key={entry.sampleId}><strong>{entry.sampleId}: {entry.status}</strong><br/>{entry.summary}</p>)}</div></Modal> : null}
  </>
  return <>
    <button type="button" className="button button--primary" onClick={() => setOpen(true)}><Sparkles size={13}/> {sourceSkill ? 'Improve this skill' : 'Generate skill'}</button>
    {open ? <Modal title={sourceSkill ? `Improve ${sourceSkill.name}` : 'Generate a skill'} onClose={() => { if (!busy) setOpen(false) }} footer={<>
      <button type="button" className="button" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
      <button type="button" className="button button--primary" disabled={busy || !objective.trim()} onClick={() => void start()}>{busy ? 'Starting…' : 'Start skill run'}</button>
    </>}>
      <div className="skill-run-form">
        <p>AncoderWork will create a draft, test it against fixed acceptance samples, and keep the original skill unchanged.</p>
        <label className="field"><span>What should this skill do?</span><textarea autoFocus value={objective} onChange={(event) => setObjective(event.target.value)} rows={5} placeholder="Describe the users, outcomes, constraints, and tools the skill needs." /></label>
        <label className="field"><span>Real examples (optional, one per line)</span><textarea value={examples} onChange={(event) => setExamples(event.target.value)} rows={3} placeholder="Add an input the skill must handle" /></label>
        <label className="field"><span>Maximum spend (USD)</span><input type="number" min="0" step="1" value={cost} onChange={(event) => setCost(event.target.value)} /><small>Default $10. Unpriced model usage is shown but does not stop the task.</small></label>
        <button type="button" className="button button--quiet" onClick={() => setAdvanced((value) => !value)}><FileCheck2 size={13}/> {advanced ? 'Hide advanced settings' : 'Advanced settings'}</button>
        {advanced ? <><label className="field"><span>Maximum running time (minutes)</span><input type="number" min="5" max="720" value={budget} onChange={(event) => setBudget(event.target.value)} /></label><label className="field"><span>Maximum candidate versions</span><input type="number" min="1" max="50" value={candidates} onChange={(event) => setCandidates(event.target.value)} /></label></> : null}
        {error ? <p className="page-inline-error" role="alert">{error}</p> : null}
      </div>
    </Modal> : null}
  </>
}
