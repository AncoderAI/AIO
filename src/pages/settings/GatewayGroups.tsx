import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { errorMessage } from '@/lib/errors'
import type { MessageKey, Translate } from '@/lib/i18n'
import type { LlmGatewayCandidate, LlmGatewayConfig, LlmGatewayStrategy, LlmGatewayUpstream } from '@/types/api'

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
  t: Translate
  onChange(next: LlmGatewayConfig): Promise<void>
}

function modelOptions(provider: LlmGatewayUpstream | undefined): string[] {
  return provider?.models ?? []
}

function GroupCard({ name, candidates, config, providers, busy, t, onChange }: GroupCardProps) {
  const [rename, setRename] = useState(name)
  const [addProvider, setAddProvider] = useState(providers[0]?.id ?? '')
  const [addModel, setAddModel] = useState(modelOptions(providers[0])[0] ?? '')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => setRename(name), [name])
  useEffect(() => {
    if (!addProvider && providers[0]) setAddProvider(providers[0].id)
  }, [addProvider, providers])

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
            <span className="gateway-group__member-name">{candidate.provider}/{candidate.model}</span>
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
            setAddModel(modelOptions(providers.find((row) => row.id === provider)).at(0) ?? '')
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
          {modelOptions(selectedProvider).map((model) => <option key={model} value={model} />)}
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

export function GatewayGroups({ config, busy, t, onChange }: GatewayGroupsProps) {
  const providers = config.upstreams
  const groups = useMemo(() => Object.entries(config.routes), [config.routes])
  const [createName, setCreateName] = useState('')
  const [createProvider, setCreateProvider] = useState(providers[0]?.id ?? '')
  const [createModel, setCreateModel] = useState(modelOptions(providers[0])[0] ?? '')
  const [createError, setCreateError] = useState('')

  useEffect(() => {
    if (!createProvider && providers[0]) {
      setCreateProvider(providers[0].id)
      setCreateModel(modelOptions(providers[0]).at(0) ?? '')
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
              setCreateModel(modelOptions(providers.find((row) => row.id === provider)).at(0) ?? '')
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
        <GroupCard key={name} name={name} candidates={candidates} config={config} providers={providers} busy={busy} t={t} onChange={onChange} />
      )) : (
        <p className="settings-empty">{t('gateway.groups.empty')}</p>
      )}
    </div>
  )
}