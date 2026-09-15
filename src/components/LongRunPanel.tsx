import { Hourglass } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { LongRunStartOptions, NightTaskCreateOptions, NightTaskMode, NightTaskWorkflow, PrimeModelDescriptor, PrimeProviderDescriptor, ProjectRecord } from '@/types/api'
import type { NightTaskCommandIntent } from '@/lib/long-run-intent'
import { useI18n } from '@/lib/i18n'
import { IconButton, Modal } from './ui'

type DurationPreset = '30m' | '2h' | '5h' | 'custom'
type StartDelayPreset = 'now' | '1h' | '2h' | '4h' | 'custom'
type IntervalUnit = 'm' | 'h' | 'd'

const PRESET_BUDGET_MS: Record<Exclude<DurationPreset, 'custom'>, number> = {
  '30m': 30 * 60_000,
  '2h': 2 * 60 * 60_000,
  '5h': 5 * 60 * 60_000,
}
const START_DELAY_MS: Record<Exclude<StartDelayPreset, 'custom'>, number> = {
  now: 0,
  '1h': 60 * 60_000,
  '2h': 2 * 60 * 60_000,
  '4h': 4 * 60 * 60_000,
}
const INTERVAL_UNIT_MS: Record<IntervalUnit, number> = {
  m: 60_000,
  h: 60 * 60_000,
  d: 24 * 60 * 60_000,
}
const MIN_CUSTOM_MINUTES = 1
const MAX_CUSTOM_MINUTES = 10_080
const MIN_ITERATIONS = 1
const MAX_ITERATIONS = 200
const MIN_INTERVAL = 1
const MAX_INTERVAL = 10_000
const DEFAULT_MAX_COST = '10'

function suggestBranchName(prompt: string): string {
  const now = new Date()
  const stamp = `${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
  const slug = prompt.trim().toLowerCase().split(/\s+/).slice(0, 4).join('-').replace(/[^a-z0-9-]+/g, '').slice(0, 40)
  return `longrun/${stamp}-${slug || 'task'}`
}

function splitInterval(intervalMs: number): { amount: string; unit: IntervalUnit } {
  if (intervalMs % INTERVAL_UNIT_MS.d === 0) return { amount: String(intervalMs / INTERVAL_UNIT_MS.d), unit: 'd' }
  if (intervalMs % INTERVAL_UNIT_MS.h === 0) return { amount: String(intervalMs / INTERVAL_UNIT_MS.h), unit: 'h' }
  return { amount: String(Math.max(1, Math.round(intervalMs / INTERVAL_UNIT_MS.m))), unit: 'm' }
}

interface AuditTargetResolution {
  path?: string
  error?: 'outside-worktree' | 'parent-path'
}

/**
 * The user chooses a target in the source checkout, while the agent must run
 * in the newly created worktree. Normalize separators here instead of using
 * the host's path implementation so a Windows path can be configured from a
 * renderer running on another platform.
 */
function resolveAuditTarget(input: string, sourceCwd?: string): AuditTargetResolution {
  const value = input.trim().replace(/\\/g, '/')
  if (!value) return {}
  const isAbsolute = /^(?:[a-z]:\/|\/)/i.test(value)
  const cleanRelative = (path: string): AuditTargetResolution => {
    const segments = path.split('/').filter((segment) => segment && segment !== '.')
    if (segments.some((segment) => segment === '..')) return { error: 'parent-path' }
    return { path: segments.join('/') || undefined }
  }
  if (!isAbsolute) return cleanRelative(value)
  if (!sourceCwd) return { error: 'outside-worktree' }

  const source = sourceCwd.trim().replace(/\\/g, '/').replace(/\/+$/, '') || '/'
  const target = value.replace(/\/+$/, '') || '/'
  if (target.split('/').includes('..')) return { error: 'parent-path' }
  const caseInsensitive = /^[a-z]:\//i.test(source) || /^[a-z]:\//i.test(target)
  const comparableSource = caseInsensitive ? source.toLowerCase() : source
  const comparableTarget = caseInsensitive ? target.toLowerCase() : target
  if (comparableTarget === comparableSource) return {}
  if (!comparableTarget.startsWith(`${comparableSource}/`)) return { error: 'outside-worktree' }
  return cleanRelative(target.slice(source.length + 1))
}

interface LongRunPanelProps {
  /** Current composer draft, used as the default when opening the normal control. */
  prompt: string
  cwd?: string
  disabled?: boolean
  /** Retained for callers using the legacy long-run control; queued tasks are never blocked by it. */
  active?: boolean
  model?: string
  modelsByProvider?: ReadonlyMap<string, PrimeModelDescriptor[]>
  providers?: readonly PrimeProviderDescriptor[]
  onCreateWorktree(branch: string): Promise<ProjectRecord | null>
  /** New durable scheduler entry point. */
  onCreateTask?(input: NightTaskCreateOptions): Promise<void>
  /** Consumes a slash-command draft after its durable task was created. */
  onQueued?(): void
  /** Kept for backwards compatibility while a renderer is paired with an older main process. */
  onStart?(input: LongRunStartOptions): Promise<void>
  /** Increment to open the panel from a recognized `/goal` or `/loop` command. */
  openRequestId?: number
  commandIntent?: NightTaskCommandIntent | null
}

type DetectedVerify = string | null | undefined

export function LongRunPanel({
  prompt, cwd, disabled, active, model, modelsByProvider, providers = [],
  onCreateWorktree, onCreateTask, onQueued, onStart, openRequestId = 0, commandIntent,
}: LongRunPanelProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [detectedVerify, setDetectedVerify] = useState<DetectedVerify>(undefined)
  const [taskPrompt, setTaskPrompt] = useState(prompt)
  const [mode, setMode] = useState<NightTaskMode>('goal')
  const [workflow, setWorkflow] = useState<NightTaskWorkflow>('general')
  const [auditTargetPath, setAuditTargetPath] = useState('')
  const [startDelay, setStartDelay] = useState<StartDelayPreset>('now')
  const [customStartMinutes, setCustomStartMinutes] = useState('60')
  const [intervalAmount, setIntervalAmount] = useState('1')
  const [intervalUnit, setIntervalUnit] = useState<IntervalUnit>('h')
  const [duration, setDuration] = useState<DurationPreset>('2h')
  const [customMinutes, setCustomMinutes] = useState('120')
  const [maxIterations, setMaxIterations] = useState('20')
  const [executionModel, setExecutionModel] = useState('')
  const [maxCost, setMaxCost] = useState(DEFAULT_MAX_COST)
  const [branch, setBranch] = useState(() => suggestBranchName(prompt))
  const [pendingWorktree, setPendingWorktree] = useState<ProjectRecord | null>(null)
  const [phase, setPhase] = useState<'idle' | 'creatingWorktree' | 'starting'>('idle')
  const [error, setError] = useState('')
  const menuId = useId()
  const rootRef = useRef<HTMLDivElement>(null)

  const resetForOpen = (intent?: NightTaskCommandIntent | null): void => {
    const nextPrompt = intent?.prompt ?? prompt
    const nextMode = intent?.mode ?? 'goal'
    setTaskPrompt(nextPrompt)
    setMode(nextMode)
    setWorkflow('general')
    setAuditTargetPath('')
    setStartDelay('now')
    setCustomStartMinutes('60')
    setIntervalAmount('1')
    setIntervalUnit('h')
    if (intent?.startDelayMs) {
      setStartDelay('custom')
      setCustomStartMinutes(String(Math.max(1, Math.round(intent.startDelayMs / 60_000))))
    }
    if (intent?.repeatIntervalMs) {
      const interval = splitInterval(intent.repeatIntervalMs)
      setIntervalAmount(interval.amount)
      setIntervalUnit(interval.unit)
      // `/loop 1h` is intentionally first due in an hour, rather than now.
    }
    setBranch(suggestBranchName(nextPrompt))
    setError(intent?.invalidInterval ? t('composer.nightTask.invalidInterval', { interval: intent.invalidInterval }) : '')
    setPendingWorktree(null)
    setPhase('idle')
  }

  useEffect(() => {
    if (!openRequestId) return
    resetForOpen(commandIntent)
    setOpen(true)
  }, [openRequestId])

  useEffect(() => {
    if (!open) return
    const bridge = window.prime
    if (!bridge || !cwd) { setDetectedVerify(null); return }
    let cancelled = false
    setDetectedVerify(undefined)
    void bridge.longRun.detectVerify(cwd)
      .then((command) => { if (!cancelled) setDetectedVerify(command ?? null) })
      .catch(() => { if (!cancelled) setDetectedVerify(null) })
    return () => { cancelled = true }
  }, [open, cwd])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || rootRef.current?.contains(event.target)) return
      setOpen(false)
      setPendingWorktree(null)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])

  const budgetMs = duration === 'custom'
    ? Math.min(MAX_CUSTOM_MINUTES, Math.max(MIN_CUSTOM_MINUTES, Number.parseInt(customMinutes, 10) || 0)) * 60_000
    : PRESET_BUDGET_MS[duration]
  const iterations = Math.min(MAX_ITERATIONS, Math.max(MIN_ITERATIONS, Number.parseInt(maxIterations, 10) || 0))
  const customDelayMs = Math.min(MAX_CUSTOM_MINUTES, Math.max(MIN_CUSTOM_MINUTES, Number.parseInt(customStartMinutes, 10) || 0)) * 60_000
  const startDelayMs = startDelay === 'custom' ? customDelayMs : START_DELAY_MS[startDelay]
  const rawIntervalAmount = Number.parseInt(intervalAmount, 10)
  const intervalValid = Number.isFinite(rawIntervalAmount) && rawIntervalAmount >= MIN_INTERVAL && rawIntervalAmount <= MAX_INTERVAL
  const repeatIntervalMs = intervalValid ? rawIntervalAmount * INTERVAL_UNIT_MS[intervalUnit] : undefined
  const parsedCost = maxCost.trim() === '' ? null : Number.parseFloat(maxCost)
  const costValid = parsedCost === null || (Number.isFinite(parsedCost) && parsedCost >= 0 && parsedCost <= 10_000)
  const taskPromptValid = taskPrompt.trim().length > 0
  const auditTarget = workflow === 'skill-audit' ? resolveAuditTarget(auditTargetPath, cwd) : {}
  const canSubmit = taskPromptValid && !disabled && phase === 'idle' && !auditTarget.error && (mode !== 'interval-loop' || intervalValid)
  const startsAt = useMemo(() => {
    const at = new Date(Date.now() + startDelayMs)
    return at.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  }, [startDelayMs, open])
  const stopAt = useMemo(() => {
    const at = new Date(Date.now() + startDelayMs + budgetMs)
    return at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  }, [budgetMs, open, startDelayMs])

  const beginSetup = async (): Promise<void> => {
    if (!canSubmit) return
    setError('')
    setPhase('creatingWorktree')
    try {
      const project = await onCreateWorktree(branch.trim() || suggestBranchName(taskPrompt))
      if (!project) { setPhase('idle'); return }
      setPendingWorktree(project)
      setPhase('idle')
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : t('composer.longRun.worktreeCreateError'))
      setPhase('idle')
    }
  }

  const confirmStart = async (): Promise<void> => {
    if (!pendingWorktree) return
    setPhase('starting')
    try {
      if (onCreateTask) {
        await onCreateTask({
          cwd: pendingWorktree.primaryFolder,
          prompt: taskPrompt.trim(),
          mode,
          workflow,
          startAt: new Date(Date.now() + startDelayMs).toISOString(),
          repeatIntervalMs: mode === 'interval-loop' ? repeatIntervalMs : undefined,
          auditTargetPath: workflow === 'skill-audit' ? auditTarget.path : undefined,
          budgetMs,
          maxIterations: iterations,
          model,
          executionModel: executionModel || undefined,
          maxCostUsd: parsedCost,
        })
        onQueued?.()
      } else if (onStart) {
        // An older desktop bridge cannot queue tasks, but it can still run an
        // immediate goal form instead of making the existing control unusable.
        await onStart({
          cwd: pendingWorktree.primaryFolder,
          prompt: taskPrompt.trim(),
          budgetMs,
          maxIterations: iterations,
          model,
          executionModel: executionModel || undefined,
          maxCostUsd: parsedCost,
        })
      } else {
        throw new Error(t('composer.nightTask.unavailable'))
      }
      setOpen(false)
      setPendingWorktree(null)
      setPhase('idle')
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : t('composer.longRun.startError'))
      setPhase('idle')
    }
  }

  const modelOptions = providers.filter((provider) => provider.enabled && (modelsByProvider?.get(provider.id)?.length ?? 0) > 0)
  const triggerTitle = active ? t('composer.nightTask.activeQueueAria') : t('composer.nightTask.triggerAria')

  return (
    <div className="long-run-panel" ref={rootRef}>
      <IconButton
        label={triggerTitle}
        className={`permissions-chip long-run-panel__trigger ${open ? 'is-active' : ''}`}
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={disabled}
        onClick={() => {
          if (open) { setOpen(false); return }
          resetForOpen()
          setOpen(true)
        }}
      >
        <Hourglass size={12} /> <span className="long-run-panel__trigger-label">{t('composer.nightTask.trigger')}</span>
      </IconButton>
      {open ? (
        <div className="long-run-panel__menu" id={menuId} role="dialog" aria-label={t('composer.nightTask.heading')}>
          <div className="long-run-panel__heading">{t('composer.nightTask.heading')}</div>
          <form onSubmit={(event) => { event.preventDefault(); void beginSetup() }}>
            <label className="field">
              <span>{t('composer.nightTask.descriptionLabel')}</span>
              <textarea className="long-run-panel__description" autoFocus value={taskPrompt} placeholder={t('composer.nightTask.descriptionPlaceholder')} onChange={(event) => { setTaskPrompt(event.target.value); setError('') }} />
              {!taskPromptValid ? <small className="field-help is-error">{t('composer.nightTask.descriptionRequired')}</small> : null}
            </label>
            <label className="field">
              <span>{t('composer.nightTask.modeLabel')}</span>
              <select value={mode} onChange={(event) => setMode(event.target.value as NightTaskMode)}>
                <option value="goal">{t('composer.nightTask.modeGoal')}</option>
                <option value="loop">{t('composer.nightTask.modeLoop')}</option>
                <option value="interval-loop">{t('composer.nightTask.modeIntervalLoop')}</option>
              </select>
            </label>
            <label className="field">
              <span>{t('composer.nightTask.workflowLabel')}</span>
              <select value={workflow} onChange={(event) => setWorkflow(event.target.value as NightTaskWorkflow)}>
                <option value="general">{t('composer.nightTask.workflowGeneral')}</option>
                <option value="skill-audit">{t('composer.nightTask.workflowSkillAudit')}</option>
              </select>
            </label>
            {workflow === 'skill-audit' ? (
              <label className="field">
                <span>{t('composer.nightTask.auditTargetLabel')}</span>
                <input type="text" value={auditTargetPath} placeholder={t('composer.nightTask.auditTargetPlaceholder')} onChange={(event) => setAuditTargetPath(event.target.value)} />
                {auditTarget.error === 'outside-worktree' ? <small className="field-help is-error">{t('composer.nightTask.auditTargetOutside')}</small>
                  : auditTarget.error === 'parent-path' ? <small className="field-help is-error">{t('composer.nightTask.auditTargetParent')}</small>
                    : auditTarget.path && auditTargetPath.trim() !== auditTarget.path ? <small className="field-help">{t('composer.nightTask.auditTargetMapped', { path: auditTarget.path })}</small>
                      : <small className="field-help">{t('composer.nightTask.auditTargetHint')}</small>}
              </label>
            ) : null}
            <label className="field">
              <span>{t('composer.nightTask.startLabel')}</span>
              <select value={startDelay} onChange={(event) => setStartDelay(event.target.value as StartDelayPreset)}>
                <option value="now">{t('composer.nightTask.startNow')}</option>
                <option value="1h">{t('composer.nightTask.start1h')}</option>
                <option value="2h">{t('composer.nightTask.start2h')}</option>
                <option value="4h">{t('composer.nightTask.start4h')}</option>
                <option value="custom">{t('composer.nightTask.startCustom')}</option>
              </select>
              <small className="field-help">{t('composer.nightTask.startsAt', { time: startsAt })}</small>
            </label>
            {startDelay === 'custom' ? (
              <label className="field">
                <span>{t('composer.nightTask.startCustomMinutes')}</span>
                <input type="number" min={MIN_CUSTOM_MINUTES} max={MAX_CUSTOM_MINUTES} value={customStartMinutes} onChange={(event) => setCustomStartMinutes(event.target.value)} />
              </label>
            ) : null}
            {mode === 'interval-loop' ? (
              <label className="field">
                <span>{t('composer.nightTask.intervalLabel')}</span>
                <div className="long-run-panel__interval">
                  <input type="number" min={MIN_INTERVAL} max={MAX_INTERVAL} value={intervalAmount} onChange={(event) => setIntervalAmount(event.target.value)} />
                  <select value={intervalUnit} onChange={(event) => setIntervalUnit(event.target.value as IntervalUnit)}>
                    <option value="m">{t('composer.nightTask.intervalMinutes')}</option>
                    <option value="h">{t('composer.nightTask.intervalHours')}</option>
                    <option value="d">{t('composer.nightTask.intervalDays')}</option>
                  </select>
                </div>
                {!intervalValid ? <small className="field-help is-error">{t('composer.nightTask.intervalInvalid')}</small> : <small className="field-help">{t('composer.nightTask.intervalHint')}</small>}
              </label>
            ) : null}
            <div className={`long-run-panel__verify ${detectedVerify === null ? 'is-absent' : ''}`}>
              {detectedVerify === undefined ? <span>{t('composer.longRun.verifyDetecting')}</span>
                : detectedVerify === null ? <span>{t('composer.longRun.verifyNone')}</span>
                  : <span>{t('composer.longRun.verifyDetected')} <code>{detectedVerify}</code></span>}
            </div>
            <label className="field">
              <span>{t('composer.longRun.durationLabel')}</span>
              <select value={duration} onChange={(event) => setDuration(event.target.value as DurationPreset)}>
                <option value="30m">{t('composer.longRun.duration30m')}</option>
                <option value="2h">{t('composer.longRun.duration2h')}</option>
                <option value="5h">{t('composer.longRun.duration5h')}</option>
                <option value="custom">{t('composer.longRun.durationCustomLabel')}</option>
              </select>
              <small className="field-help">{t('composer.longRun.stopAt', { time: stopAt })}</small>
            </label>
            {duration === 'custom' ? (
              <label className="field">
                <span>{t('composer.longRun.durationCustomLabel')}</span>
                <input type="number" min={MIN_CUSTOM_MINUTES} max={MAX_CUSTOM_MINUTES} value={customMinutes} onChange={(event) => setCustomMinutes(event.target.value)} />
              </label>
            ) : null}
            <label className="field">
              <span>{t('composer.longRun.iterationsLabel')}</span>
              <input type="number" min={MIN_ITERATIONS} max={MAX_ITERATIONS} value={maxIterations} onChange={(event) => setMaxIterations(event.target.value)} />
            </label>
            <label className="field">
              <span>{t('composer.longRun.costLabel')}</span>
              <input type="number" min={0} max={10_000} step={1} value={maxCost} placeholder={t('composer.longRun.costUnlimited')} onChange={(event) => setMaxCost(event.target.value)} />
              <small className="field-help">{t('composer.longRun.costHint')}</small>
            </label>
            <label className="field">
              <span>{t('composer.longRun.executionModelLabel')}</span>
              <select value={executionModel} onChange={(event) => setExecutionModel(event.target.value)}>
                <option value="">{t('composer.longRun.executionModelSame')}</option>
                {modelOptions.map((provider) => (
                  <optgroup key={provider.id} label={provider.name}>
                    {(modelsByProvider?.get(provider.id) ?? []).map((candidate) => (
                      <option key={candidate.key} value={candidate.key} disabled={!candidate.available}>{candidate.name}</option>
                    ))}
                  </optgroup>
                ))}
              </select>
              <small className="field-help">{t('composer.longRun.executionModelHint')}</small>
            </label>
            <label className="field">
              <span>{t('composer.longRun.worktreeLabel')}</span>
              <input type="text" value={branch} placeholder={t('composer.longRun.branchPlaceholder')} onChange={(event) => setBranch(event.target.value)} />
              <small className="field-help">{t('composer.longRun.worktreeHint')}</small>
            </label>
            {error ? <p className="long-run-panel__error" role="alert">{error}</p> : null}
            <button type="submit" className="button button--primary long-run-panel__submit" disabled={!canSubmit || !costValid || phase !== 'idle'}>
              {phase === 'creatingWorktree' ? t('composer.longRun.worktreeCreating') : t('composer.nightTask.queue')}
            </button>
          </form>
        </div>
      ) : null}
      {pendingWorktree ? (
        <Modal
          title={t('composer.longRun.confirmTitle')}
          onClose={() => { if (phase !== 'starting') setPendingWorktree(null) }}
          footer={<>
            <button type="button" className="button" onClick={() => setPendingWorktree(null)} disabled={phase === 'starting'}>{t('composer.longRun.confirmCancel')}</button>
            <button type="button" className="button button--primary" onClick={() => void confirmStart()} disabled={phase === 'starting'}>
              {phase === 'starting' ? t('composer.nightTask.queueing') : t('composer.nightTask.queue')}
            </button>
          </>}
        >
          <p>{t('composer.longRun.confirmBody')}</p>
        </Modal>
      ) : null}
    </div>
  )
}
