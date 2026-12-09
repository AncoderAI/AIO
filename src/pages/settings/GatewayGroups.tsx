import { ArrowDown, ArrowUp, Info, Layers, Plus, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { errorMessage } from '@/lib/errors'
import { gatewayAutoGroups } from '@/lib/gateway-auto-groups'
import { gatewayProviderName } from '@/lib/gateway-provider-name'
import type { MessageKey, Translate } from '@/lib/i18n'
import type { LlmGatewayCandidate, LlmGatewayConfig, LlmGatewayDefaults, LlmGatewayGroupNameMode, LlmGatewayStrategy, LlmGatewayUpstream } from '@/types/api'

interface GatewayGroupsProps {
  config: LlmGatewayConfig
  busy: boolean
  t: Translate
  onChange(next: LlmGatewayConfig): Promise<void>
}

interface GroupCardProps {
  name: string
  candidates: LlmGatewayCandidate[]
  config: LlmGatewayConfig
  providers: LlmGatewayUpstream[]
  busy: boolean
  focusName: string | null
  t: Translate
  onChange(next: LlmGatewayConfig): Promise<void>
  onFocused(): void
}

type TemplateKind = 'smart' | 'thrifty' | 'steady' | 'plan' | 'fast' | 'even'

interface TemplateView {
  kind: TemplateKind
  title: string
  description: string
  members: string[]
  reason?: string
  name?: string
  candidates?: LlmGatewayCandidate[]
}

function uniqueGroupName(base: string, routes: Record<string, LlmGatewayCandidate[]>): string {
  if (!Object.hasOwn(routes, base)) return base
  let index = 2
  while (Object.hasOwn(routes, `${base}-${index}`)) index += 1
  return `${base}-${index}`
}

function templateViews(config: LlmGatewayConfig, t: Translate): TemplateView[] {
  const withModels = config.upstreams.filter((provider) => (provider.models?.length ?? 0) > 0)
  const steadyCandidates = withModels.length >= 2
    ? withModels.map((provider) => ({ provider: provider.id, model: provider.models![0] }))
    : undefined
  const served = new Map<string, LlmGatewayUpstream[]>()
  for (const provider of config.upstreams) {
    for (const model of provider.models ?? []) {
      const rows = served.get(model)
      if (rows) rows.push(provider)
      else served.set(model, [provider])
    }
  }
  const shared = [...served.entries()].sort(([left], [right]) => left.localeCompare(right)).find(([, providers]) => providers.length >= 2)
  const evenCandidates = shared ? shared[1].map((provider) => ({ provider: provider.id, model: shared[0] })) : undefined
  const view = (kind: TemplateKind, titleKey: MessageKey, descriptionKey: MessageKey, extra: Partial<TemplateView>): TemplateView => ({
    kind,
    title: t(titleKey),
    description: t(descriptionKey),
    members: [],
    ...extra,
  })
  return [
    view('smart', 'gateway.templates.smart.title', 'gateway.templates.smart.description', {
      reason: t('gateway.templates.reason.classifier'),
    }),
    view('thrifty', 'gateway.templates.thrifty.title', 'gateway.templates.thrifty.description', {
      reason: t('gateway.templates.reason.cheap'),
    }),
    view('steady', 'gateway.templates.steady.title', 'gateway.templates.steady.description', steadyCandidates
      ? {
        name: uniqueGroupName('steady', config.routes),
        candidates: steadyCandidates,
        members: steadyCandidates.map((row) => `${gatewayProviderName(config.upstreams, row.provider)}/${row.model}`),
      }
      : { reason: t('gateway.templates.reason.providers') }),
    view('plan', 'gateway.templates.plan.title', 'gateway.templates.plan.description', {
      reason: t('gateway.templates.reason.plan'),
    }),
    view('fast', 'gateway.templates.fast.title', 'gateway.templates.fast.description', {
      reason: t('gateway.templates.reason.fast'),
    }),
    view('even', 'gateway.templates.even.title', 'gateway.templates.even.description', evenCandidates && shared
      ? {
        name: uniqueGroupName(shared[0], config.routes),
        candidates: evenCandidates,
        members: evenCandidates.map((row) => `${gatewayProviderName(config.upstreams, row.provider)}/${row.model}`),
      }
      : { reason: t('gateway.templates.reason.sameModel') }),
  ]
}

function GroupCard({ name, candidates, config, providers, busy, focusName, t, onChange, onFocused }: GroupCardProps) {
  const [rename, setRename] = useState(name)
  const [addProvider, setAddProvider] = useState(providers[0]?.id ?? '')
  const [addModel, setAddModel] = useState(providers[0]?.models?.[0] ?? '')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState('')
  const nameRef = useRef<HTMLInputElement>(null)

  useEffect(() => setRename(name), [name])
  useEffect(() => {
    if (!addProvider && providers[0]) setAddProvider(providers[0].id)
  }, [addProvider, providers])
  useEffect(() => {
    if (focusName !== name) return
    nameRef.current?.focus()
    nameRef.current?.select()
    onFocused()
  }, [focusName, name, onFocused])

  const selectedProvider = providers.find((provider) => provider.id === addProvider)
  const datalistId = `gateway-models-${name.replace(/[^a-z0-9_-]/gi, '-')}-${addProvider.replace(/[^a-z0-9_-]/gi, '-')}`

  const apply = async (routes: LlmGatewayConfig['routes']) => {
    setError('')
    try {
      await onChange({ ...config, routes })
    } catch (failure) {
      setError(errorMessage(failure))
    }
  }

  const commitRename = async () => {
    const nextName = rename.trim()
    if (!nextName || nextName === name) {
      setRename(name)
      return
    }
    if (config.routes[nextName]) {
      setError(t('gateway.groups.duplicate'))
      setRename(name)
      return
    }
    const routes = Object.fromEntries(Object.entries(config.routes).map(([key, value]) => [key === name ? nextName : key, value]))
    await apply(routes)
  }

  const removeGroup = async () => {
    const routes = { ...config.routes }
    delete routes[name]
    await apply(routes)
    setConfirmDelete(false)
  }

  const move = (index: number, direction: -1 | 1) => {
    const target = index + direction
    if (target < 0 || target >= candidates.length) return
    const next = [...candidates]
    const [row] = next.splice(index, 1)
    next.splice(target, 0, row)
    void apply({ ...config.routes, [name]: next })
  }

  const removeMember = (index: number) => {
    if (candidates.length <= 1) return
    void apply({ ...config.routes, [name]: candidates.filter((_candidate, current) => current !== index) })
  }

  const addMember = () => {
    if (!addProvider || !addModel.trim()) return
    if (candidates.some((candidate) => candidate.provider === addProvider && candidate.model === addModel.trim())) {
      setError(t('gateway.groups.memberDuplicate'))
      return
    }
    void apply({ ...config.routes, [name]: [...candidates, { provider: addProvider, model: addModel.trim() }] })
  }

  return (
    <article className="gateway-group">
      <header>
        <input
          ref={nameRef}
          className="gateway-group__name"
          value={rename}
          disabled={busy}
          aria-label={t('gateway.groups.rename')}
          title={t('gateway.groups.rename')}
          onChange={(event) => setRename(event.target.value)}
          onBlur={() => void commitRename()}
          onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }}
        />
        <span className="gateway-hint">{t('gateway.groups.members', { count: candidates.length })}</span>
        <span className="gateway-hint">{t(`gateway.groups.strategy.${config.strategy ?? 'order'}` as MessageKey)}</span>
        <span className="gateway-group__actions">
          <button type="button" className="button button--icon" aria-label={t('common.delete')} disabled={busy} onClick={() => setConfirmDelete(true)}>
            <Trash2 size={12} />
          </button>
        </span>
      </header>

      <ol className="gateway-group__members">
        {candidates.map((candidate, index) => (
          <li key={`${candidate.provider}/${candidate.model}/${index}`}>
            <span className="gateway-chip__index">{index + 1}</span>
            <span className="gateway-group__member-name" title={candidate.provider}>{gatewayProviderName(providers, candidate.provider)}/{candidate.model}</span>
            <button type="button" className="button button--icon" aria-label={t('gateway.groups.moveUp')} disabled={busy || index === 0} onClick={() => move(index, -1)}>
              <ArrowUp size={11} />
            </button>
            <button type="button" className="button button--icon" aria-label={t('gateway.groups.moveDown')} disabled={busy || index === candidates.length - 1} onClick={() => move(index, 1)}>
              <ArrowDown size={11} />
            </button>
            <button type="button" className="button button--icon" aria-label={t('gateway.groups.removeMember')} disabled={busy || candidates.length <= 1} onClick={() => removeMember(index)}>
              <Trash2 size={11} />
            </button>
          </li>
        ))}
      </ol>

      <div className="gateway-member-add">
        <select
          value={addProvider}
          disabled={busy}
          aria-label={t('gateway.groups.memberProvider')}
          onChange={(event) => {
            const provider = event.target.value
            setAddProvider(provider)
            setAddModel(providers.find((row) => row.id === provider)?.models?.[0] ?? '')
          }}
        >
          {providers.map((provider) => <option key={provider.id} value={provider.id}>{provider.label ?? provider.id}</option>)}
        </select>
        <input
          value={addModel}
          list={datalistId}
          disabled={busy}
          spellCheck={false}
          placeholder={t('gateway.groups.modelPlaceholder')}
          aria-label={t('gateway.groups.memberModel')}
          onChange={(event) => setAddModel(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addMember() } }}
        />
        <datalist id={datalistId}>
          {selectedProvider?.models?.map((model) => <option key={model} value={model} />)}
        </datalist>
        <button type="button" className="button" disabled={busy || !addProvider || !addModel.trim()} onClick={addMember}>
          <Plus size={12} /> {t('gateway.groups.addMember')}
        </button>
      </div>

      {confirmDelete ? (
        <div className="gateway-confirm">
          <span>{t('gateway.groups.deleteConfirm', { name })}</span>
          <button type="button" className="button" onClick={() => setConfirmDelete(false)}>{t('common.cancel')}</button>
          <button type="button" className="button button--danger" disabled={busy} onClick={() => void removeGroup()}>{t('common.delete')}</button>
        </div>
      ) : null}
      {error ? <p className="settings-error" role="alert">{error}</p> : null}
    </article>
  )
}

interface GroupSettingsProps {
  config: LlmGatewayConfig
  busy: boolean
  t: Translate
  onChange(next: LlmGatewayConfig): Promise<void>
}

function GroupSettings({ config, busy, t, onChange }: GroupSettingsProps) {
  const defaults: Required<LlmGatewayDefaults> = { sink: false, firstToken: 0, patience: 60, ...config.defaults }
  const auto = config.autoGroups ?? { enabled: true, exclude: [] }
  const excluded = new Set(auto.exclude ?? [])
  const autoGroups = gatewayAutoGroups(config)
  const setDefaults = (patch: Partial<LlmGatewayDefaults>) => {
    void onChange({ ...config, defaults: { ...defaults, ...patch } })
  }
  const setAuto = (patch: Partial<typeof auto>) => {
    void onChange({ ...config, autoGroups: { ...auto, ...patch } })
  }
  const toggleExclude = (providerId: string) => {
    const next = new Set(excluded)
    if (next.has(providerId)) next.delete(providerId)
    else next.add(providerId)
    setAuto({ exclude: [...next] })
  }

  return (
    <section className="gateway-group-settings">
      <h3>{t('gateway.settings.groupSettings')}</h3>
      <div className="gateway-setting-row">
        <div>
          <strong>{t('gateway.settings.autoGroups')}</strong>
          <small>{t('gateway.settings.autoGroupsHint')}</small>
          {auto.enabled !== false ? (
            autoGroups.length
              ? <div className="gateway-provider__models">{autoGroups.map((group) => <span className="gateway-chip" key={group.name}>{group.name}</span>)}</div>
              : <small className="gateway-hint">{t('gateway.settings.autoGroupsNone')}</small>
          ) : null}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={auto.enabled !== false}
          aria-label={t('gateway.settings.autoGroups')}
          className={`gateway-switch ${auto.enabled !== false ? 'is-on' : ''}`}
          disabled={busy}
          onClick={() => setAuto({ enabled: auto.enabled === false })}
        ><i /></button>
      </div>
      {auto.enabled !== false && config.upstreams.length ? (
        <details className="gateway-exclude">
          <summary>{t('gateway.settings.exclude')}</summary>
          <div className="gateway-exclude__list">
            {config.upstreams.map((provider) => (
              <label key={provider.id}>
                <input type="checkbox" checked={!excluded.has(provider.id)} disabled={busy} onChange={() => toggleExclude(provider.id)} />
                {provider.label ?? provider.id}
              </label>
            ))}
          </div>
        </details>
      ) : null}

      <div className="gateway-setting-row">
        <div>
          <strong>{t('gateway.settings.groupNames')}</strong>
          <small>{t('gateway.settings.groupNamesHint')}</small>
        </div>
        <div className="gateway-segmented" role="group" aria-label={t('gateway.settings.groupNames')}>
          {(['off', 'own', 'on'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              className={(config.groupNames ?? 'off') === mode ? 'is-active' : undefined}
              disabled={busy}
              aria-pressed={(config.groupNames ?? 'off') === mode}
              onClick={() => void onChange({ ...config, groupNames: mode as LlmGatewayGroupNameMode })}
            >
              {t(`gateway.settings.groupNames.${mode}` as MessageKey)}
            </button>
          ))}
        </div>
      </div>

      <div className="gateway-setting-row">
        <div>
          <strong>{t('gateway.settings.sink')}</strong>
          <small>{t('gateway.settings.sinkHint')}</small>
        </div>
        <div className="gateway-segmented" role="group" aria-label={t('gateway.settings.sink')}>
          {[false, true].map((sink) => (
            <button
              key={String(sink)}
              type="button"
              className={defaults.sink === sink ? 'is-active' : undefined}
              disabled={busy}
              aria-pressed={defaults.sink === sink}
              onClick={() => setDefaults({ sink })}
            >
              {t(sink ? 'gateway.settings.sink.back' : 'gateway.settings.sink.keep')}
            </button>
          ))}
        </div>
      </div>

      <div className="gateway-setting-row">
        <div>
          <strong>{t('gateway.settings.firstToken')}</strong>
          <small>{t('gateway.settings.firstTokenHint')}</small>
        </div>
        <div className="gateway-segmented" role="group" aria-label={t('gateway.settings.firstToken')}>
          {([0, 30, 60, 120] as const).map((seconds) => (
            <button
              key={seconds}
              type="button"
              className={defaults.firstToken === seconds ? 'is-active' : undefined}
              disabled={busy}
              aria-pressed={defaults.firstToken === seconds}
              onClick={() => setDefaults({ firstToken: seconds })}
            >
              {t(seconds === 0 ? 'gateway.settings.firstToken.wait' : seconds === 30 ? 'gateway.settings.firstToken.30s' : seconds === 60 ? 'gateway.settings.firstToken.1m' : 'gateway.settings.firstToken.2m')}
            </button>
          ))}
        </div>
      </div>

      <div className="gateway-setting-row">
        <div>
          <strong>{t('gateway.settings.patience')}</strong>
          <small>{t('gateway.settings.patienceHint')}</small>
        </div>
        <div className="gateway-segmented" role="group" aria-label={t('gateway.settings.patience')}>
          {([-1, 60, 120, 240] as const).map((seconds) => (
            <button
              key={seconds}
              type="button"
              className={defaults.patience === seconds ? 'is-active' : undefined}
              disabled={busy}
              aria-pressed={defaults.patience === seconds}
              onClick={() => setDefaults({ patience: seconds })}
            >
              {t(seconds === -1 ? 'gateway.settings.patience.off' : seconds === 60 ? 'gateway.settings.patience.1m' : seconds === 120 ? 'gateway.settings.patience.2m' : 'gateway.settings.patience.4m')}
            </button>
          ))}
        </div>
      </div>
    </section>
  )
}

export function GatewayGroups({ config, busy, t, onChange }: GatewayGroupsProps) {
  const providers = config.upstreams
  const groups = useMemo(() => Object.entries(config.routes), [config.routes])
  const templates = useMemo(() => templateViews(config, t), [config, t])
  const [createName, setCreateName] = useState('')
  const [createProvider, setCreateProvider] = useState(providers[0]?.id ?? '')
  const [createModel, setCreateModel] = useState(providers[0]?.models?.[0] ?? '')
  const [createError, setCreateError] = useState('')
  const [focusName, setFocusName] = useState<string | null>(null)

  useEffect(() => {
    if (!createProvider && providers[0]) {
      setCreateProvider(providers[0].id)
      setCreateModel(providers[0].models?.[0] ?? '')
    }
  }, [createProvider, providers])

  const create = async () => {
    const name = createName.trim()
    if (!name) {
      setCreateError(t('gateway.groups.nameRequired'))
      return
    }
    if (config.routes[name]) {
      setCreateError(t('gateway.groups.duplicate'))
      return
    }
    if (!createProvider || !createModel.trim()) {
      setCreateError(t('gateway.groups.memberRequired'))
      return
    }
    setCreateError('')
    try {
      await onChange({ ...config, routes: { ...config.routes, [name]: [{ provider: createProvider, model: createModel.trim() }] } })
      setCreateName('')
    } catch (failure) {
      setCreateError(errorMessage(failure))
    }
  }

  const addTemplate = async (template: TemplateView, focus: boolean) => {
    if (!template.name || !template.candidates?.length) return
    const name = uniqueGroupName(template.name, config.routes)
    setCreateError('')
    try {
      await onChange({ ...config, routes: { ...config.routes, [name]: template.candidates } })
      if (focus) setFocusName(name)
    } catch (failure) {
      setCreateError(errorMessage(failure))
    }
  }

  const changeStrategy = async (strategy: LlmGatewayStrategy) => {
    if (strategy === (config.strategy ?? 'order')) return
    setCreateError('')
    try {
      await onChange({ ...config, strategy })
    } catch (failure) {
      setCreateError(errorMessage(failure))
    }
  }

  return (
    <div className="gateway-groups">
      <section className="gateway-templates">
        <div className="gateway-section-heading">
          <div>
            <h3>{t('gateway.templates.heading')}</h3>
            <p>{t('gateway.templates.hint')}</p>
          </div>
        </div>
        <div className="gateway-template-grid">
          {templates.map((template) => (
            <article className={`gateway-template${template.reason ? ' is-disabled' : ''}`} key={template.kind}>
              <header>
                <strong>{template.title}</strong>
                {template.reason ? <Info size={12} aria-hidden="true" /> : <Layers size={12} aria-hidden="true" />}
              </header>
              <p>{template.description}</p>
              {template.reason ? (
                <small className="gateway-template__reason">{template.reason}</small>
              ) : (
                <>
                  <div className="gateway-template__members" title={template.members.join('\n')}>{template.members.join(' → ')}</div>
                  <div className="gateway-template__actions">
                    <button type="button" className="button button--primary" disabled={busy} onClick={() => void addTemplate(template, false)}>
                      {t('gateway.templates.add')}
                    </button>
                    <button type="button" className="button" disabled={busy} onClick={() => void addTemplate(template, true)}>
                      {t('gateway.templates.edit')}
                    </button>
                  </div>
                </>
              )}
            </article>
          ))}
        </div>
      </section>

      <div className="gateway-strategy">
        <div>
          <h3>{t('gateway.groups.strategy')}</h3>
          <p>{t('gateway.groups.strategyHint')}</p>
        </div>
        <div className="gateway-segmented" role="group" aria-label={t('gateway.groups.strategy')}>
          {(['order', 'rotate'] as const).map((strategy) => (
            <button
              key={strategy}
              type="button"
              className={strategy === (config.strategy ?? 'order') ? 'is-active' : undefined}
              disabled={busy}
              aria-pressed={strategy === (config.strategy ?? 'order')}
              onClick={() => void changeStrategy(strategy)}
            >
              {t(`gateway.groups.strategy.${strategy}` as MessageKey)}
            </button>
          ))}
        </div>
      </div>
      <p className="gateway-hint">{t('gateway.groups.strategyGlobal')}</p>

      {providers.length ? (
        <div className="gateway-group-create">
          <input value={createName} disabled={busy} placeholder={t('gateway.groups.namePlaceholder')} aria-label={t('gateway.groups.name')} onChange={(event) => setCreateName(event.target.value)} />
          <select
            value={createProvider}
            disabled={busy}
            aria-label={t('gateway.groups.memberProvider')}
            onChange={(event) => {
              const provider = event.target.value
              setCreateProvider(provider)
              setCreateModel(providers.find((row) => row.id === provider)?.models?.[0] ?? '')
            }}
          >
            {providers.map((provider) => <option key={provider.id} value={provider.id}>{provider.label ?? provider.id}</option>)}
          </select>
          <input value={createModel} disabled={busy} spellCheck={false} placeholder={t('gateway.groups.modelPlaceholder')} aria-label={t('gateway.groups.memberModel')} onChange={(event) => setCreateModel(event.target.value)} />
          <button type="button" className="button button--primary" disabled={busy || !createName.trim() || !createModel.trim()} onClick={() => void create()}>
            <Plus size={12} /> {t('gateway.groups.create')}
          </button>
        </div>
      ) : (
        <p className="settings-empty">{t('gateway.groups.needProvider')}</p>
      )}
      {createError ? <p className="settings-error" role="alert">{createError}</p> : null}

      {groups.length ? groups.map(([name, candidates]) => (
        <GroupCard
          key={name}
          name={name}
          candidates={candidates}
          config={config}
          providers={providers}
          busy={busy}
          focusName={focusName}
          t={t}
          onChange={onChange}
          onFocused={() => setFocusName(null)}
        />
      )) : (
        <p className="settings-empty">{t('gateway.groups.empty')}</p>
      )}

      <GroupSettings config={config} busy={busy} t={t} onChange={onChange} />
    </div>
  )
}
