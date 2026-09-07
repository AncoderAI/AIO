import { Hourglass } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { LongRunStartOptions, PrimeModelDescriptor, PrimeProviderDescriptor, ProjectRecord } from '@/types/api'
import { useI18n } from '@/lib/i18n'
import { IconButton, Modal } from './ui'

type DurationPreset = '30m' | '2h' | '5h' | 'custom'

const PRESET_BUDGET_MS: Record<Exclude<DurationPreset, 'custom'>, number> = {
  '30m': 30 * 60_000,
  '2h': 2 * 60 * 60_000,
  '5h': 5 * 60 * 60_000,
}
const MIN_CUSTOM_MINUTES = 5
const MAX_CUSTOM_MINUTES = 720
const MIN_ITERATIONS = 1
const MAX_ITERATIONS = 200
const DEFAULT_MAX_COST = '10'

function suggestBranchName(prompt: string): string {
  const now = new Date()
  const stamp = `${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
  const slug = prompt.trim().toLowerCase().split(/\s+/).slice(0, 4).join('-').replace(/[^a-z0-9-]+/g, '').slice(0, 40)
  return `longrun/${stamp}-${slug || 'task'}`
}

interface LongRunPanelProps {
  prompt: string
  cwd?: string
  disabled?: boolean
  active?: boolean
  model?: string
  modelsByProvider?: ReadonlyMap<string, PrimeModelDescriptor[]>
  providers?: readonly PrimeProviderDescriptor[]
  onCreateWorktree(branch: string): Promise<ProjectRecord | null>
  onStart(input: LongRunStartOptions): Promise<void>
  /** Increment to open the panel (for example when Send is used as a long-run request). */
  openRequestId?: number
}

type DetectedVerify = string | null | undefined

export function LongRunPanel({
  prompt, cwd, disabled, active, model, modelsByProvider, providers = [],
  onCreateWorktree, onStart, openRequestId = 0,
}: LongRunPanelProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [detectedVerify, setDetectedVerify] = useState<DetectedVerify>(undefined)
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

  useEffect(() => {
    if (!openRequestId) return
    setOpen(true)
  }, [openRequestId])

  useEffect(() => {
    if (!open) return
    setBranch(suggestBranchName(prompt))
    setError('')
  }, [open, prompt])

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
  const canSubmit = prompt.trim().length > 0 && !disabled && !active && phase === 'idle'
  const stopAt = useMemo(() => {
    const at = new Date(Date.now() + budgetMs)
    return at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  }, [budgetMs, open])
  const parsedCost = maxCost.trim() === '' ? null : Number.parseFloat(maxCost)
  const costValid = parsedCost === null || (Number.isFinite(parsedCost) && parsedCost >= 0 && parsedCost <= 10_000)

  const beginSetup = async (): Promise<void> => {
    setError('')
    setPhase('creatingWorktree')
    try {
      const project = await onCreateWorktree(branch)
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
      await onStart({
        cwd: pendingWorktree.primaryFolder,
        prompt,
        budgetMs,
        maxIterations: iterations,
        model,
        executionModel: executionModel || undefined,
        maxCostUsd: parsedCost,
      })
      setOpen(false)
      setPendingWorktree(null)
      setPhase('idle')
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : t('composer.longRun.startError'))
      setPhase('idle')
    }
  }

  const triggerTitle = active ? t('composer.longRun.disabledAlreadyRunning') : t('composer.longRun.triggerAria')
  const modelOptions = providers.filter((provider) => provider.enabled && (modelsByProvider?.get(provider.id)?.length ?? 0) > 0)

  return (
    <div className="long-run-panel" ref={rootRef}>
      <IconButton
        label={triggerTitle}
        className={`permissions-chip long-run-panel__trigger ${open ? 'is-active' : ''}`}
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={disabled || active}
        onClick={() => setOpen((value) => !value)}
      >
        <Hourglass size={12} /> <span className="long-run-panel__trigger-label">{t('composer.longRun.trigger')}</span>
      </IconButton>
      {open ? (
        <div className="long-run-panel__menu" id={menuId} role="dialog" aria-label={t('composer.longRun.heading')}>
          <div className="long-run-panel__heading">{t('composer.longRun.heading')}</div>
          <form onSubmit={(event) => { event.preventDefault(); void beginSetup() }}>
            <div className={`long-run-panel__verify ${detectedVerify === null ? 'is-absent' : ''}`}>
              {detectedVerify === undefined ? (
                <span>{t('composer.longRun.verifyDetecting')}</span>
              ) : detectedVerify === null ? (
                <span>{t('composer.longRun.verifyNone')}</span>
              ) : (
                <span>{t('composer.longRun.verifyDetected')} <code>{detectedVerify}</code></span>
              )}
            </div>
            <label className="field">
              <span>{t('composer.longRun.durationLabel')}</span>
              <select value={duration} autoFocus onChange={(event) => setDuration(event.target.value as DurationPreset)}>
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
            {error ? <p className="long-run-panel__error">{error}</p> : null}
            <button type="submit" className="button button--primary long-run-panel__submit" disabled={!canSubmit || !costValid || phase !== 'idle'}>
              {phase === 'creatingWorktree' ? t('composer.longRun.worktreeCreating') : t('composer.longRun.start')}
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
              {phase === 'starting' ? t('composer.longRun.starting') : t('composer.longRun.confirmAccept')}
            </button>
          </>}
        >
          <p>{t('composer.longRun.confirmBody')}</p>
        </Modal>
      ) : null}
    </div>
  )
}
