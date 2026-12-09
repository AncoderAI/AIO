import { Check, KeyRound, Pencil, Plus, RefreshCw, Trash2, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { errorMessage } from '@/lib/errors'
import {
  GATEWAY_DRIVERS,
  GATEWAY_PROVIDER_PRESETS,
  type GatewayDriver,
  presetById,
  presetToUpstream,
  quickProvider,
  uniqueProviderId,
} from '@/lib/gateway-presets'
import type { MessageKey, Translate } from '@/lib/i18n'
import type { LlmGatewayConfig, LlmGatewayProbeRequest, LlmGatewayProbeResult, LlmGatewayStatus, LlmGatewayUpstream, PrimeWorkApi } from '@/types/api'

interface GatewayProvidersProps {
  gateway: NonNullable<PrimeWorkApi['gateway']>
  config: LlmGatewayConfig
  status: LlmGatewayStatus | null
  busy: boolean
  t: Translate
  onChange(next: LlmGatewayConfig): Promise<void>
  probe(request: LlmGatewayProbeRequest): Promise<LlmGatewayProbeResult>
}

interface ProviderDraft {
  presetId: string
  id: string
  label: string
  baseURL: string
  driver: GatewayDriver
  apiKey: string
  apiKeyEnv: string
  models: string[]
}

function draftFromUpstream(upstream: LlmGatewayUpstream): ProviderDraft {
  return {
    presetId: '',
    id: upstream.id,
    label: upstream.label ?? '',
    baseURL: upstream.baseURL,
    driver: upstream.driver === 'anthropic-compatible' ? 'anthropic-compatible' : 'openai-compatible',
    apiKey: upstream.apiKey ?? '',
    apiKeyEnv: upstream.apiKeyEnv ?? '',
    models: [...(upstream.models ?? [])],
  }
}

function draftFromPreset(presetId: string, upstreams: readonly LlmGatewayUpstream[]): ProviderDraft {
  const preset = presetById(presetId) ?? GATEWAY_PROVIDER_PRESETS[0]
  const id = uniqueProviderId(preset.id, upstreams)
  const upstream = presetToUpstream(preset, id)
  return {
    presetId: preset.id,
    id: upstream.id,
    label: upstream.label ?? '',
    baseURL: upstream.baseURL,
    driver: upstream.driver === 'anthropic-compatible' ? 'anthropic-compatible' : 'openai-compatible',
    apiKey: '',
    apiKeyEnv: upstream.apiKeyEnv ?? '',
    models: [...(upstream.models ?? [])],
  }
}

function credentialLabel(upstream: LlmGatewayUpstream, ready: boolean | undefined, t: Translate): { tone: string; label: string } {
  if (upstream.apiKey) return { tone: 'is-success', label: t('gateway.providers.keyStored') }
  if (upstream.apiKeyEnv) return ready ? { tone: 'is-success', label: t('gateway.providers.keyEnvReady') } : { tone: 'is-danger', label: t('gateway.providers.keyMissing') }
  return { tone: 'is-muted', label: t('gateway.providers.keyNone') }
}

export function GatewayProviders({ gateway, config, status, busy, t, onChange, probe }: GatewayProvidersProps) {
  const [editing, setEditing] = useState<{ mode: 'new' | 'edit'; draft: ProviderDraft } | null>(null)
  const [formError, setFormError] = useState('')
  const [probing, setProbing] = useState(false)
  const [probeNotice, setProbeNotice] = useState('')
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [quick, setQuick] = useState({ url: '', model: '', apiKey: '', label: '', driver: '' as GatewayDriver | '' })
  const [quickBusy, setQuickBusy] = useState(false)
  const [quickNotice, setQuickNotice] = useState('')

  const providerIds = useMemo(() => new Set(config.upstreams.map((upstream) => upstream.id)), [config.upstreams])

  const addQuick = async () => {
    setFormError('')
    setQuickNotice('')
    if (!quick.url.trim() || !quick.model.trim()) {
      setFormError(t('gateway.quick.required'))
      return
    }
    setQuickBusy(true)
    try {
      const { upstream, route } = quickProvider({
        url: quick.url,
        model: quick.model,
        apiKey: quick.apiKey,
        label: quick.label,
        driver: quick.driver || undefined,
        upstreams: config.upstreams,
        routes: config.routes,
      })
      const model = upstream.models?.[0]
      if (!model) throw new Error(t('gateway.quick.required'))
      await onChange({
        ...config,
        upstreams: [...config.upstreams, upstream],
        routes: { ...config.routes, [route]: [{ provider: upstream.id, model }] },
      })
      let status = await gateway.status()
      if (status.phase !== 'running') status = await gateway.start()
      const results = await Promise.allSettled([
        gateway.applyAgent('omp', route),
        gateway.applyAgent('claude', route),
      ])
      const failed = results.find((result) => result.status === 'rejected')
      setQuick({ url: '', model: '', apiKey: '', label: '', driver: '' })
      if (failed?.status === 'rejected') {
        setQuickNotice(t('gateway.quick.addedPartial', { route, error: errorMessage(failed.reason) }))
      } else {
        setQuickNotice(t('gateway.quick.added', { route }))
      }
    } catch (failure) {
      setFormError(errorMessage(failure))
    } finally {
      setQuickBusy(false)
    }
  }

  const openNew = () => {
    setFormError('')
    setProbeNotice('')
    setEditing({ mode: 'new', draft: draftFromPreset(GATEWAY_PROVIDER_PRESETS[0].id, config.upstreams) })
  }

  const openEdit = (upstream: LlmGatewayUpstream) => {
    setFormError('')
    setProbeNotice('')
    setEditing({ mode: 'edit', draft: draftFromUpstream(upstream) })
  }

  const choosePreset = (presetId: string) => {
    if (!editing) return
    if (!presetId) {
      setEditing({ ...editing, draft: { ...editing.draft, presetId: '', models: [] } })
      return
    }
    setFormError('')
    setEditing({ ...editing, draft: draftFromPreset(presetId, config.upstreams) })
  }

  const updateDraft = (patch: Partial<ProviderDraft>) => {
    setEditing((current) => current ? { ...current, draft: { ...current.draft, ...patch } } : current)
  }

  const save = async () => {
    if (!editing) return
    const { mode, draft } = editing
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(draft.id)) {
      setFormError(t('gateway.providers.idInvalid'))
      return
    }
    if (mode === 'new' && providerIds.has(draft.id)) {
      setFormError(t('gateway.providers.idDuplicate'))
      return
    }
    try {
      const url = new URL(draft.baseURL.trim())
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol')
    } catch {
      setFormError(t('gateway.providers.urlInvalid'))
      return
    }
    if (draft.apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(draft.apiKeyEnv)) {
      setFormError(t('gateway.providers.keyEnvInvalid'))
      return
    }
    const models = [...new Set(draft.models.map((model) => model.trim()).filter(Boolean))]
    const upstream: LlmGatewayUpstream = {
      id: draft.id,
      baseURL: draft.baseURL.trim(),
      driver: draft.driver,
      ...(draft.label.trim() ? { label: draft.label.trim() } : {}),
      ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
      ...(draft.apiKeyEnv.trim() ? { apiKeyEnv: draft.apiKeyEnv.trim() } : {}),
      ...(models.length ? { models } : {}),
    }
    const upstreams = mode === 'new'
      ? [...config.upstreams, upstream]
      : config.upstreams.map((current) => current.id === upstream.id ? upstream : current)
    try {
      setFormError('')
      await onChange({ ...config, upstreams })
      setEditing(null)
    } catch (failure) {
      setFormError(errorMessage(failure))
    }
  }

  const remove = async (id: string) => {
    const routes = Object.fromEntries(Object.entries(config.routes).flatMap(([name, candidates]) => {
      const kept = candidates.filter((candidate) => candidate.provider !== id)
      return kept.length ? [[name, kept]] : []
    }))
    try {
      setFormError('')
      await onChange({ ...config, upstreams: config.upstreams.filter((upstream) => upstream.id !== id), routes })
      setConfirmDelete(null)
      if (editing?.draft.id === id) setEditing(null)
    } catch (failure) {
      setFormError(errorMessage(failure))
    }
  }

  const fetchModels = async () => {
    if (!editing) return
    setProbing(true)
    setFormError('')
    setProbeNotice('')
    try {
      const result = await probe({
        baseURL: editing.draft.baseURL.trim(),
        driver: editing.draft.driver,
        ...(editing.draft.apiKey.trim() ? { apiKey: editing.draft.apiKey.trim() } : {}),
        ...(editing.draft.apiKeyEnv.trim() ? { apiKeyEnv: editing.draft.apiKeyEnv.trim() } : {}),
      })
      if (result.models.length) {
        updateDraft({ models: result.models })
        setProbeNotice(t('gateway.providers.probeFound', { count: result.models.length }))
      } else {
        setProbeNotice(t('gateway.providers.probeEmpty'))
      }
    } catch (failure) {
      setFormError(errorMessage(failure))
    } finally {
      setProbing(false)
    }
  }

  const routeUse = (id: string) => Object.values(config.routes).filter((candidates) => candidates.some((candidate) => candidate.provider === id)).length

  return (
    <div className="gateway-providers">
      <div className="gateway-section-heading">
        <div>
          <h3>{t('gateway.providers.heading')}</h3>
          <p>{t('gateway.providers.hint')}</p>
        </div>
        <button type="button" className="button button--primary" disabled={busy || Boolean(editing)} onClick={openNew}>
          <Plus size={12} /> {t('gateway.providers.add')}
        </button>
      </div>

      <div className="gateway-quick">
        <div>
          <h4>{t('gateway.quick.title')}</h4>
          <p>{t('gateway.quick.hint')}</p>
        </div>
        <div className="gateway-quick__fields">
          <input
            value={quick.url}
            spellCheck={false}
            placeholder={t('gateway.quick.url')}
            aria-label={t('gateway.quick.url')}
            onChange={(event) => setQuick({ ...quick, url: event.target.value })}
          />
          <input
            value={quick.model}
            spellCheck={false}
            placeholder={t('gateway.quick.model')}
            aria-label={t('gateway.quick.model')}
            onChange={(event) => setQuick({ ...quick, model: event.target.value })}
          />
          <input
            type="password"
            value={quick.apiKey}
            autoComplete="off"
            spellCheck={false}
            placeholder={t('gateway.quick.key')}
            aria-label={t('gateway.quick.key')}
            onChange={(event) => setQuick({ ...quick, apiKey: event.target.value })}
          />
          <input
            value={quick.label}
            maxLength={128}
            placeholder={t('gateway.providers.label')}
            aria-label={t('gateway.providers.label')}
            onChange={(event) => setQuick({ ...quick, label: event.target.value })}
          />
          <select
            value={quick.driver}
            aria-label={t('gateway.quick.format')}
            onChange={(event) => setQuick({ ...quick, driver: event.target.value as GatewayDriver | '' })}
          >
            <option value="">{t('gateway.quick.formatAuto')}</option>
            {GATEWAY_DRIVERS.map((driver) => <option key={driver.id} value={driver.id}>{t(`gateway.providers.driver.${driver.id}` as MessageKey)}</option>)}
          </select>
          <button type="button" className="button button--primary" disabled={busy || quickBusy || Boolean(editing)} onClick={() => void addQuick()}>
            <Plus size={12} /> {quickBusy ? t('gateway.quick.adding') : t('gateway.quick.submit')}
          </button>
        </div>
        {quickNotice ? <p className="settings-notice" role="status">{quickNotice}</p> : null}
      </div>

      {editing ? (
        <form className="gateway-provider-editor" onSubmit={(event) => { event.preventDefault(); void save() }}>
          <div className="gateway-section-heading">
            <h4>{editing.mode === 'new' ? t('gateway.providers.newTitle') : t('gateway.providers.editTitle', { name: editing.draft.label || editing.draft.id })}</h4>
            <button type="button" className="button button--icon" aria-label={t('common.cancel')} onClick={() => setEditing(null)}>
              <X size={13} />
            </button>
          </div>

          {editing.mode === 'new' ? (
            <label className="gateway-field gateway-field--wide">
              <span>{t('gateway.providers.preset')}</span>
              <select value={editing.draft.presetId} onChange={(event) => choosePreset(event.target.value)}>
                <option value="">{t('gateway.providers.custom')}</option>
                {GATEWAY_PROVIDER_PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
              </select>
            </label>
          ) : null}

          <div className="gateway-field-grid">
            <label className="gateway-field">
              <span>{t('gateway.providers.id')}</span>
              <input value={editing.draft.id} readOnly={editing.mode === 'edit'} spellCheck={false} onChange={(event) => updateDraft({ id: event.target.value })} />
            </label>
            <label className="gateway-field">
              <span>{t('gateway.providers.label')}</span>
              <input value={editing.draft.label} maxLength={128} onChange={(event) => updateDraft({ label: event.target.value })} />
            </label>
            <label className="gateway-field gateway-field--wide">
              <span>{t('gateway.providers.baseURL')}</span>
              <input value={editing.draft.baseURL} spellCheck={false} onChange={(event) => updateDraft({ baseURL: event.target.value })} />
            </label>
            <label className="gateway-field">
              <span>{t('gateway.providers.driver')}</span>
              <select value={editing.draft.driver} onChange={(event) => updateDraft({ driver: event.target.value as GatewayDriver })}>
                {GATEWAY_DRIVERS.map((driver) => <option key={driver.id} value={driver.id}>{t(`gateway.providers.driver.${driver.id}` as MessageKey)}</option>)}
              </select>
            </label>
            <label className="gateway-field">
              <span>{t('gateway.providers.apiKeyEnv')}</span>
              <input value={editing.draft.apiKeyEnv} spellCheck={false} placeholder="DEEPSEEK_API_KEY" onChange={(event) => updateDraft({ apiKeyEnv: event.target.value })} />
            </label>
            <label className="gateway-field gateway-field--wide">
              <span><KeyRound size={11} /> {t('gateway.providers.apiKey')}</span>
              <input type="password" value={editing.draft.apiKey} autoComplete="off" spellCheck={false} placeholder={t('gateway.providers.apiKeyPlaceholder')} onChange={(event) => updateDraft({ apiKey: event.target.value })} />
            </label>
          </div>
          <p className="gateway-hint">{t('gateway.providers.apiKeyHint')}</p>

          <div className="gateway-models-heading">
            <span>{t('gateway.providers.models')}</span>
            <button type="button" className="button" disabled={probing || busy || !editing.draft.baseURL.trim()} onClick={() => void fetchModels()}>
              <RefreshCw size={12} className={probing ? 'is-spinning' : undefined} /> {probing ? t('gateway.providers.probing') : t('gateway.providers.probe')}
            </button>
          </div>
          <div className="gateway-model-list">
            {editing.draft.models.map((model, index) => (
              <div className="gateway-model-row" key={index}>
                <input
                  value={model}
                  spellCheck={false}
                  placeholder={t('gateway.providers.modelPlaceholder')}
                  aria-label={t('gateway.providers.modelPlaceholder')}
                  onChange={(event) => {
                    const models = [...editing.draft.models]
                    models[index] = event.target.value
                    updateDraft({ models })
                  }}
                />
                <button
                  type="button"
                  className="button button--icon"
                  aria-label={t('gateway.providers.removeModel')}
                  onClick={() => updateDraft({ models: editing.draft.models.filter((_model, current) => current !== index) })}
                >
                  <X size={12} />
                </button>
              </div>
            ))}
            <button type="button" className="button gateway-model-add" onClick={() => updateDraft({ models: [...editing.draft.models, ''] })}>
              <Plus size={12} /> {t('gateway.providers.addModel')}
            </button>
          </div>
          <p className="gateway-hint">{t('gateway.providers.modelsHint')}</p>
          {probeNotice ? <p className="settings-notice" role="status">{probeNotice}</p> : null}
          {formError ? <p className="settings-error" role="alert">{formError}</p> : null}

          <div className="gateway-form-actions">
            <button type="button" className="button" disabled={busy} onClick={() => setEditing(null)}>{t('common.cancel')}</button>
            <button type="submit" className="button button--primary" disabled={busy}>
              <Check size={12} /> {t('common.save')}
            </button>
          </div>
        </form>
      ) : null}

      {formError && !editing ? <p className="settings-error" role="alert">{formError}</p> : null}

      {config.upstreams.length ? config.upstreams.map((upstream) => {
        const credential = credentialLabel(upstream, status?.credentials?.[upstream.id], t)
        const usedBy = routeUse(upstream.id)
        return (
          <article className="gateway-provider" key={upstream.id}>
            <header>
              <strong>{upstream.label ?? upstream.id}</strong>
              <span className="gateway-hint">{upstream.id}</span>
              <span className="gateway-hint">{t(`gateway.providers.driver.${upstream.driver ?? 'openai-compatible'}` as MessageKey)}</span>
              <span className={`gateway-credential ${credential.tone}`}>{credential.label}</span>
              <span className="gateway-provider__actions">
                <button type="button" className="button button--icon" aria-label={t('gateway.providers.edit')} disabled={busy} onClick={() => openEdit(upstream)}>
                  <Pencil size={12} />
                </button>
                <button type="button" className="button button--icon" aria-label={t('common.delete')} disabled={busy} onClick={() => setConfirmDelete(upstream.id)}>
                  <Trash2 size={12} />
                </button>
              </span>
            </header>
            <code>{upstream.baseURL}</code>
            {upstream.apiKeyEnv ? <small>{t('gateway.providers.keyEnv', { name: upstream.apiKeyEnv })}</small> : null}
            {upstream.models?.length ? (
              <div className="gateway-provider__models">
                {upstream.models.map((model) => <span className="gateway-chip" key={model}>{model}</span>)}
              </div>
            ) : (
              <small className="gateway-hint">{t('gateway.providers.noModels')}</small>
            )}
            {confirmDelete === upstream.id ? (
              <div className="gateway-confirm">
                <span>{usedBy ? t('gateway.providers.deleteUsed', { count: usedBy }) : t('gateway.providers.deleteConfirm')}</span>
                <button type="button" className="button" onClick={() => setConfirmDelete(null)}>{t('common.cancel')}</button>
                <button type="button" className="button button--danger" disabled={busy} onClick={() => void remove(upstream.id)}>{t('common.delete')}</button>
              </div>
            ) : null}
          </article>
        )
      }) : (
        <p className="settings-empty">{t('gateway.providers.empty')}</p>
      )}
    </div>
  )
}
