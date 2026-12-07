import { Bot, Check, PlugZap, RotateCcw, Terminal } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { errorMessage } from '@/lib/errors'
import { gatewayAutoGroups } from '@/lib/gateway-auto-groups'
import { gatewayRouteCandidatesForAgent } from '@/lib/gateway-agent-routes'
import type { Translate } from '@/lib/i18n'
import type { CodingCliPluginStatus, GatewayAgentId, GatewayAgentWiringState, LlmGatewayConfig, LlmGatewayStatus, PrimeWorkApi } from '@/types/api'

interface GatewayAgentsProps {
  gateway: NonNullable<PrimeWorkApi['gateway']>
  config: LlmGatewayConfig
  status: LlmGatewayStatus | null
  busy: boolean
  t: Translate
  plugins: readonly CodingCliPluginStatus[]
}

const AGENTS: Array<{ id: GatewayAgentId; icon: typeof Bot }> = [
  { id: 'omp', icon: Terminal },
  { id: 'claude', icon: Bot },
  { id: 'pi', icon: Terminal },
]

export function GatewayAgents({ gateway, config, status, busy, t, plugins }: GatewayAgentsProps) {
  const [wiring, setWiring] = useState<GatewayAgentWiringState | null>(null)
  const [models, setModels] = useState<Record<GatewayAgentId, string>>({ omp: '', claude: '', pi: '' })
  const [working, setWorking] = useState<GatewayAgentId | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const routes = useMemo(() => {
    const names = new Set(Object.keys(config.routes))
    for (const group of gatewayAutoGroups(config)) names.add(group.name)
    return [...names].sort((left, right) => left.localeCompare(right))
  }, [config])
  const routesByAgent = useMemo<Record<GatewayAgentId, string[]>>(() => {
    const configured = new Map(Object.entries(config.routes))
    for (const group of gatewayAutoGroups(config)) configured.set(group.name, group.candidates)
    const forAgent = (agent: GatewayAgentId) => [...configured.entries()]
      .filter(([, candidates]) => !candidates.length || gatewayRouteCandidatesForAgent(config, candidates, agent).length > 0)
      .map(([name]) => name)
      .sort((left, right) => left.localeCompare(right))
    return { omp: forAgent('omp'), claude: forAgent('claude'), pi: forAgent('pi') }
  }, [config])

  const agents = useMemo(
    () => plugins.length
      ? AGENTS.filter(({ id }) => plugins.some((plugin) => plugin.id === id && plugin.installed) || wiring?.[id]?.applied)
      : AGENTS,
    [plugins, wiring],
  )

  const load = useCallback(async () => {
    try {
      const next = await gateway.agents()
      setWiring(next)
      setModels({
        omp: next.omp.model && routesByAgent.omp.includes(next.omp.model) ? next.omp.model : routesByAgent.omp[0] || '',
        claude: next.claude.model && routesByAgent.claude.includes(next.claude.model) ? next.claude.model : routesByAgent.claude[0] || '',
        pi: next.pi?.model && routesByAgent.pi.includes(next.pi.model) ? next.pi.model : routesByAgent.pi[0] || '',
      })
    } catch (failure) {
      setError(errorMessage(failure))
    }
  }, [gateway, routesByAgent])

  useEffect(() => { void load() }, [load])
  useEffect(() => gateway.onAgentsChanged?.((next) => {
    setWiring(next)
    setModels({
      omp: next.omp.model && routesByAgent.omp.includes(next.omp.model) ? next.omp.model : routesByAgent.omp[0] || '',
      claude: next.claude.model && routesByAgent.claude.includes(next.claude.model) ? next.claude.model : routesByAgent.claude[0] || '',
      pi: next.pi?.model && routesByAgent.pi.includes(next.pi.model) ? next.pi.model : routesByAgent.pi[0] || '',
    })
  }), [gateway, routesByAgent])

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

  const ready = status?.phase === 'running' && Boolean(status.url) && routes.length > 0
  const blocked = status?.phase !== 'running'
    ? t('gateway.agents.startFirst')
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
      {blocked ? <p className="gateway-warning">{blocked}</p> : null}
      {error ? <p className="settings-error" role="alert">{error}</p> : null}
      {notice ? <p className="settings-notice" role="status">{notice}</p> : null}

      {!agents.length ? <p className="gateway-hint">{t('gateway.agents.noneInstalled')}</p> : null}
      {agents.map(({ id, icon: Icon }) => {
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
                  disabled={busyAgent || !routesByAgent[id].length}
                  onChange={(event) => setModels((current) => ({ ...current, [id]: event.target.value }))}
                >
                  {routesByAgent[id].map((route) => <option key={route} value={route}>{route}</option>)}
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
