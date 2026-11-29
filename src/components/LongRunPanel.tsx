import { Clock3, Hourglass } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { NightTaskCreateOptions, NightTaskMode, NightTaskWorkflow, PrimeModelDescriptor, PrimeProviderDescriptor } from '@/types/api'
import { findPromptPath, looksLikeSkillAudit, resolveProjectPath, type NightTaskCommandIntent } from '@/lib/long-run-intent'
import { useI18n } from '@/lib/i18n'
import { IconButton } from './ui'

type StartDelayPreset = 'now' | '1h' | '2h' | '4h' | 'custom'
type IntervalUnit = 'm' | 'h' | 'd'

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
const DEFAULT_ITERATIONS = '20'
const MIN_INTERVAL = 1
const MAX_INTERVAL = 10_000

function splitInterval(intervalMs: number): { amount: string; unit: IntervalUnit } {
  if (intervalMs % INTERVAL_UNIT_MS.d === 0) return { amount: String(intervalMs / INTERVAL_UNIT_MS.d), unit: 'd' }
  if (intervalMs % INTERVAL_UNIT_MS.h === 0) return { amount: String(intervalMs / INTERVAL_UNIT_MS.h), unit: 'h' }
  return { amount: String(Math.max(1, Math.round(intervalMs / INTERVAL_UNIT_MS.m))), unit: 'm' }
}

interface LongRunPanelProps {
  /** Current composer draft, used as the default when opening the normal control. */
  prompt: string
  /** The project checkout the task runs in, on its current branch. */
  cwd?: string
  branch?: string
  disabled?: boolean
  /** True while the legacy single long-run is active; queued tasks are never blocked by it. */
  active?: boolean
  model?: string
  modelsByProvider?: ReadonlyMap<string, PrimeModelDescriptor[]>
  providers?: readonly PrimeProviderDescriptor[]
  onCreateTask?(input: NightTaskCreateOptions): Promise<void>
  /** Consumes a slash-command draft after its durable task was created. */
  onQueued?(): void
  /** Increment to open the panel from a recognized `/goal` or `/loop` command. */
  openRequestId?: number
  commandIntent?: NightTaskCommandIntent | null
  placement?: 'composer' | 'rail'
}

type DetectedVerify = string | null | undefined

export function LongRunPanel({
  prompt, cwd, branch, disabled, active, model, modelsByProvider, providers = [],
  onCreateTask, onQueued, openRequestId = 0, commandIntent, placement = 'composer',
}: LongRunPanelProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [detectedVerify, setDetectedVerify] = useState<DetectedVerify>(undefined)
  const [verifyCommand, setVerifyCommand] = useState('')
  const verifyEdited = useRef(false)
  const [taskPrompt, setTaskPrompt] = useState(prompt)
  const [mode, setMode] = useState<NightTaskMode>('goal')
  const [workflow, setWorkflow] = useState<NightTaskWorkflow>('general')
  const [auditTargetPath, setAuditTargetPath] = useState('')
  const [startDelay, setStartDelay] = useState<StartDelayPreset>('now')
  const [customStartMinutes, setCustomStartMinutes] = useState('60')
  const [intervalAmount, setIntervalAmount] = useState('1')
  const [intervalUnit, setIntervalUnit] = useState<IntervalUnit>('h')
  const [maxIterations, setMaxIterations] = useState(DEFAULT_ITERATIONS)
  const [executionModel, setExecutionModel] = useState('')
  const [autoPush, setAutoPush] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const menuId = useId()
  const rootRef = useRef<HTMLDivElement>(null)

  const resetForOpen = (intent?: NightTaskCommandIntent | null): void => {
    const nextPrompt = intent?.prompt ?? prompt
    const nextMode = intent?.mode ?? 'goal'
    // The bedtime brief ("/goal 审核这个skill：D:\…") is a skill audit of the
    // path it names; preselect that instead of making the user re-enter it.
    const audit = looksLikeSkillAudit(nextPrompt)
    const mentionedPath = findPromptPath(nextPrompt)
    setTaskPrompt(nextPrompt)
    setMode(nextMode)
    setWorkflow(audit ? 'skill-audit' : 'general')
    setAuditTargetPath(audit && mentionedPath ? mentionedPath : '')
    setStartDelay('now')
    setCustomStartMinutes('60')
    setIntervalAmount('1')
    setIntervalUnit('h')
    setMaxIterations(DEFAULT_ITERATIONS)
    setAutoPush(true)
    verifyEdited.current = false
    setVerifyCommand('')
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
    setError(intent?.invalidInterval ? t('composer.nightTask.invalidInterval', { interval: intent.invalidInterval }) : '')
    setSubmitting(false)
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
      .then((command) => {
        if (cancelled) return
        setDetectedVerify(command ?? null)
        if (command && !verifyEdited.current) setVerifyCommand(command)
      })
      .catch(() => { if (!cancelled) setDetectedVerify(null) })
    return () => { cancelled = true }
  }, [open, cwd])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || rootRef.current?.contains(event.target)) return
      setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open])

  const iterations = Math.min(MAX_ITERATIONS, Math.max(MIN_ITERATIONS, Number.parseInt(maxIterations, 10) || 0))
  const customDelayMs = Math.min(MAX_CUSTOM_MINUTES, Math.max(MIN_CUSTOM_MINUTES, Number.parseInt(customStartMinutes, 10) || 0)) * 60_000
  const startDelayMs = startDelay === 'custom' ? customDelayMs : START_DELAY_MS[startDelay]
  const rawIntervalAmount = Number.parseInt(intervalAmount, 10)
  const intervalValid = Number.isFinite(rawIntervalAmount) && rawIntervalAmount >= MIN_INTERVAL && rawIntervalAmount <= MAX_INTERVAL
  const repeatIntervalMs = intervalValid ? rawIntervalAmount * INTERVAL_UNIT_MS[intervalUnit] : undefined
  const taskPromptValid = taskPrompt.trim().length > 0
  const auditTarget = workflow === 'skill-audit' ? resolveProjectPath(auditTargetPath, cwd) : {}
  // The task works in this project only; a path elsewhere in the description
  // would have the agent edit files no commit or push can cover.
  const mentionedPath = findPromptPath(taskPrompt)
  const mentionedOutside = Boolean(mentionedPath && cwd && resolveProjectPath(mentionedPath, cwd).error === 'outside-project')
  const canSubmit = taskPromptValid && !disabled && !submitting && Boolean(cwd && onCreateTask) && !auditTarget.error && (mode !== 'interval-loop' || intervalValid)
  const startsAt = useMemo(() => {
    const at = new Date(Date.now() + startDelayMs)
    return at.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  }, [startDelayMs, open])

  const submit = async (): Promise<void> => {
    if (!canSubmit || !cwd || !onCreateTask) return
    setError('')
    setSubmitting(true)
    try {
      await onCreateTask({
        cwd,
        prompt: taskPrompt.trim(),
        mode,
        workflow,
        startAt: new Date(Date.now() + startDelayMs).toISOString(),
        repeatIntervalMs: mode === 'interval-loop' ? repeatIntervalMs : undefined,
        auditTargetPath: workflow === 'skill-audit' ? auditTarget.path : undefined,
        maxIterations: iterations,
        autoPush,
        verifyCommand: verifyCommand.trim() || null,
        model,
        executionModel: executionModel || undefined,
      })
      onQueued?.()
      setOpen(false)
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : t('composer.nightTask.startError'))
    } finally {
      setSubmitting(false)
    }
  }

  const modelOptions = providers.filter((provider) => provider.enabled && (modelsByProvider?.get(provider.id)?.length ?? 0) > 0)
  const triggerTitle = active ? t('composer.nightTask.activeQueueAria') : t('composer.nightTask.triggerAria')
  const railPlacement = placement === 'rail'

  return (
    <div className={`long-run-panel${railPlacement ? ' long-run-panel--rail' : ''}`} ref={rootRef}>
      <IconButton
        label={triggerTitle}
        className={`permissions-chip long-run-panel__trigger ${railPlacement ? 'long-run-panel__trigger--rail' : ''} ${open ? 'is-active' : ''}`}
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-testid={railPlacement ? 'workbench-scheduled-task' : undefined}
        disabled={railPlacement ? false : disabled}
        onClick={() => {
          if (open) { setOpen(false); return }
          resetForOpen()
          setOpen(true)
        }}
      >
        {railPlacement ? <Clock3 size={15} /> : <Hourglass size={12} />}
        <span className="long-run-panel__trigger-label">{railPlacement ? '' : t('composer.nightTask.trigger')}</span>
      </IconButton>
      {open ? (
        <div className="long-run-panel__menu" id={menuId} role="dialog" aria-label={t('composer.nightTask.heading')}>
          <div className="long-run-panel__heading">{t('composer.nightTask.heading')}</div>
          {railPlacement && !onCreateTask ? <p className="field-help">{t('composer.nightTask.unavailable')}</p> : null}
          <form onSubmit={(event) => { event.preventDefault(); void submit() }}>
            <label className="field">
              <span>{t('composer.nightTask.descriptionLabel')}</span>
              <textarea className="long-run-panel__description" autoFocus value={taskPrompt} placeholder={t('composer.nightTask.descriptionPlaceholder')} onChange={(event) => { setTaskPrompt(event.target.value); setError('') }} />
              {!taskPromptValid ? <small className="field-help is-error">{t('composer.nightTask.descriptionRequired')}</small>
                : mentionedOutside && workflow !== 'skill-audit' ? <small className="field-help is-error">{t('composer.nightTask.promptPathOutside', { path: mentionedPath! })}</small> : null}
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
                {auditTarget.error === 'outside-project' ? <small className="field-help is-error">{t('composer.nightTask.auditTargetOutside')}</small>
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
            <label className="field">
              <span>{t('composer.nightTask.roundsLabel')}</span>
              <input type="number" min={MIN_ITERATIONS} max={MAX_ITERATIONS} value={maxIterations} onChange={(event) => setMaxIterations(event.target.value)} />
              <small className="field-help">{t('composer.nightTask.roundsHint')}</small>
            </label>
            <label className="field">
              <span>{t('composer.nightTask.verifyLabel')}</span>
              <input
                type="text"
                value={verifyCommand}
                placeholder={t('composer.nightTask.verifyPlaceholder')}
                onChange={(event) => { verifyEdited.current = true; setVerifyCommand(event.target.value) }}
              />
              <small className="field-help">
                {detectedVerify === undefined ? t('composer.nightTask.verifyDetecting')
                  : detectedVerify ? `${t('composer.nightTask.verifyDetected', { command: detectedVerify })} ${t('composer.nightTask.verifyHint')}`
                    : t('composer.nightTask.verifyHint')}
              </small>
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
            <label className="long-run-panel__checkbox">
              <input type="checkbox" checked={autoPush} onChange={(event) => setAutoPush(event.target.checked)} />
              <span>{t('composer.nightTask.autoPushLabel')}</span>
            </label>
            {cwd ? (
              <p className="long-run-panel__where">
                {t(autoPush ? 'composer.nightTask.runsHerePush' : 'composer.nightTask.runsHereLocal', { path: cwd, branch: branch ?? 'HEAD' })}
              </p>
            ) : null}
            {error ? <p className="long-run-panel__error" role="alert">{error}</p> : null}
            <button type="submit" className="button button--primary long-run-panel__submit" disabled={!canSubmit}>
              {submitting ? t('composer.nightTask.queueing') : t('composer.nightTask.queue')}
            </button>
          </form>
        </div>
      ) : null}
    </div>
  )
}
