import { Bot, Check, PlugZap, RotateCcw, Terminal } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { errorMessage } from '@/lib/errors'
import { gatewayAutoGroups } from '@/lib/gateway-auto-groups'
import type { Translate } from '@/lib/i18n'
import type { GatewayAgentId, GatewayAgentWiringState, LlmGatewayConfig, LlmGatewayStatus, PrimeWorkApi } from '@/types/api'

interface GatewayAgentsProps {
  gateway: NonNullable<PrimeWorkApi['gateway']>
  config: LlmGatewayConfig
  status: LlmGatewayStatus | null
  busy: boolean
  t: Translate
  onChange(next: LlmGatewayConfig): Promise<void>
}

const AGENTS: Array<{ id: GatewayAgentId; icon: typeof Bot }> = [
  { id: 'omp', icon: Terminal },
  { id: 'claude', icon: Bot },
]

export function GatewayAgents({ gateway, config, status, busy, t, onChange }: GatewayAgentsProps) {
  const [wiring, setWiring] = useState<GatewayAgentWiringState | null>(null)
  const [models, setModels] = useState<Record<GatewayAgentId, string>>({ omp: '', claude: '' })
  const [working, setWorking] = useState<GatewayAgentId | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const routes = useMemo(() => {
    const names = new Set(Object.keys(config.routes))
    for (const group of gatewayAutoGroups(config)) names.add(group.name)
    return [...names].sort((left, right) => left.localeCompare(right))
  }, [config])

  const load = useCallback(async () => {
    try {
      const next = await gateway.agents()
      setWiring(next)
      setModels((current) => ({
        omp: current.omp || next.omp.model || routes[0] || '',
        claude: current.claude || next.claude.model || routes[0] || '',
      }))
    } catch (failure) {
      setError(errorMessage(failure))
    }
  }, [gateway, routes])

  useEffect(() => { void load() }, [load])

  const run = async (agent: GatewayAgentId, action: () => Promise<GatewayAgentWiringState>) => {
    setWorking(agent)
    setError('')
    setNotice('')
    try {
      setWiring(await action())
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setWorking(null)
    }
  }

  const ready = status?.phase === 'running' && Boolean(config.port) && status.port === config.port && routes.length > 0
  const blocked = status?.phase !== 'running'
    ? t('gateway.agents.startFirst')
    : !config.port
      ? t('gateway.agents.fixedPort')
      : status.port !== config.port
        ? t('gateway.agents.restartPort')
        : !routes.length
        ? t('gateway.agents.noRoutes')
        : ''

  return (
    <div className="gateway-agents">
      <div className="gateway-section-heading">
        <div>
          <h3>{t('gateway.agents.title')}</h3>
          <p>{t('gateway.agents.description')}</p>
        </div>
      </div>
      {blocked ? (
        <p className="gateway-warning">
          {blocked}
          {!config.port ? (
            <button type="button" className="button button--compact gateway-inline-action" disabled={busy} onClick={() => void onChange({ ...config, port: 3425 })}>
              {t('gateway.agents.usePort')}
            </button>
          ) : null}
        </p>
      ) : null}
      {error ? <p className="settings-error" role="alert">{error}</p> : null}
      {notice ? <p className="settings-notice" role="status">{notice}</p> : null}

      {AGENTS.map(({ id, icon: Icon }) => {
        const entry = wiring?.[id]
        const busyAgent = busy || working === id
        return (
          <article className="gateway-agent" key={id}>
            <header>
              <span className="gateway-agent__icon"><Icon size={15} /></span>
              <strong>{t(`gateway.agents.${id}`)}</strong>
              {entry?.applied ? (
                <span className="gateway-credential is-success"><Check size={11} /> {t('gateway.agents.applied')}</span>
              ) : (
                <span className="gateway-credential is-muted">{t('gateway.agents.notApplied')}</span>
              )}
              <code>{entry?.configPath ?? ''}</code>
            </header>
            <div className="gateway-agent__body">
              <label className="gateway-field gateway-field--wide">
                <span>{t('gateway.agents.model')}</span>
                <select
                  value={models[id]}
                  disabled={busyAgent || !routes.length}
                  onChange={(event) => setModels((current) => ({ ...current, [id]: event.target.value }))}
                >
                  {routes.map((route) => <option key={route} value={route}>{route}</option>)}
                </select>
              </label>
              <div className="gateway-form-actions">
                <button
                  type="button"
                  className="button button--primary"
                  disabled={busyAgent || !ready || !models[id]}
                  onClick={() => void run(id, async () => {
                    const next = await gateway.applyAgent(id, models[id])
                    setNotice(t('gateway.agents.appliedNotice', { agent: t(`gateway.agents.${id}`) }))
                    return next
                  })}
                >
                  <PlugZap size={12} /> {entry?.applied ? t('gateway.agents.update') : t('gateway.agents.apply')}
                </button>
                {entry?.applied ? (
                  <button
                    type="button"
                    className="button"
                    disabled={busyAgent}
                    onClick={() => void run(id, async () => {
                      const next = await gateway.restoreAgent(id)
                      setNotice(t('gateway.agents.restoredNotice', { agent: t(`gateway.agents.${id}`) }))
                      return next
                    })}
                  >
                    <RotateCcw size={12} /> {t('gateway.agents.restore')}
                  </button>
                ) : null}
              </div>
            </div>
          </article>
        )
      })}
      <p className="gateway-hint">{t('gateway.agents.warning')}</p>
    </div>
  )
}
