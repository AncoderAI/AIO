import { Play, RefreshCw, Square, Trash2, Waypoints } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { errorMessage } from '@/lib/errors'
import { type MessageKey, useI18n } from '@/lib/i18n'
import type { CodingCliPluginStatus, LlmGatewayConfig, LlmGatewayStatus, LlmGatewayToken, LlmGatewayTraceEntry, PrimeWorkApi } from '@/types/api'
import { GatewayAgents } from './GatewayAgents'
import { GatewayConfigPanel } from './GatewayConfigPanel'
import { GatewayGroups } from './GatewayGroups'
import { gatewayProviderName } from '@/lib/gateway-provider-name'
import { GatewayProviders } from './GatewayProviders'
import '@/styles/gateway-settings.css'

interface GatewaySettingsProps {
  bridge: PrimeWorkApi | null
  plugins?: readonly CodingCliPluginStatus[]
}

type GatewayTab = 'routing' | 'groups' | 'providers' | 'agents' | 'settings'

function outcomeTone(outcome: string): string {
  if (outcome === 'success') return 'is-success'
  if (outcome === 'retry' || outcome === 'next') return 'is-warning'
  if (outcome === 'exhausted' || outcome === 'fatal' || outcome === 'stream-error') return 'is-danger'
  return 'is-muted'
}

function timeLabel(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleTimeString()
}

export function GatewaySettings({ bridge, plugins = [] }: GatewaySettingsProps) {
  const { t } = useI18n()
  const gateway = bridge?.gateway
  const [tab, setTab] = useState<GatewayTab>('routing')
  const [status, setStatus] = useState<LlmGatewayStatus | null>(null)
  const [config, setConfig] = useState<LlmGatewayConfig | null>(null)
  const [draft, setDraft] = useState('')
  const [entries, setEntries] = useState<LlmGatewayTraceEntry[]>([])
  const [token, setToken] = useState<LlmGatewayToken | null>(null)
  const [showToken, setShowToken] = useState(false)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const cursor = useRef(0)

  const pullTrace = useCallback(async () => {
    if (!gateway) return
    const next = await gateway.trace(cursor.current)
    if (!next.entries.length) return
    cursor.current = next.cursor
    setEntries((current) => [...current, ...next.entries].slice(-500))
  }, [gateway])

  const load = useCallback(async () => {
    if (!gateway) return
    setError('')
    try {
      const [nextStatus, nextConfig] = await Promise.all([gateway.status(), gateway.config()])
      setStatus(nextStatus)
      setConfig(nextConfig)
      setDraft(JSON.stringify(nextConfig, null, 2))
      setToken(null)
      cursor.current = 0
      setEntries([])
      await pullTrace()
    } catch (failure) {
      setError(errorMessage(failure))
    }
  }, [gateway, pullTrace])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!gateway) return
    return gateway.onChanged((next) => {
      setStatus(next)
      setToken(null)
    })
  }, [gateway])

  const autoChangeAt = status?.autoSwitch?.lastChangeAt
  useEffect(() => {
    if (!gateway || !autoChangeAt) return
    void gateway.config().then((next) => {
      setConfig(next)
      setDraft(JSON.stringify(next, null, 2))
    }).catch((failure) => setError(errorMessage(failure)))
  }, [gateway, autoChangeAt])

  useEffect(() => {
    if (!gateway || status?.phase !== 'running') return
    const timer = window.setInterval(() => {
      void pullTrace().catch((failure) => setError(errorMessage(failure)))
    }, 1_000)
    return () => window.clearInterval(timer)
  }, [gateway, pullTrace, status?.phase])

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await action()
    } catch (failure) {
      const message = errorMessage(failure)
      if (/add at least one routing group/i.test(message)) {
        setTab('groups')
        setError(t('gateway.error.noGroups'))
      } else if (/add at least one provider/i.test(message)) {
        setTab('providers')
        setError(t('gateway.error.noProviders'))
      } else {
        setError(message)
      }
    } finally {
      setBusy(false)
    }
  }

  const applyConfig = async (next: LlmGatewayConfig) => {
    if (!gateway) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const saved = await gateway.saveConfig(next)
      setConfig(saved)
      setDraft(JSON.stringify(saved, null, 2))
      let nextStatus = await gateway.status()
      if (nextStatus.phase === 'running' && nextStatus.restartRequired) {
        await gateway.stop()
        nextStatus = await gateway.start()
      }
      setStatus(nextStatus)
      setNotice(t('gateway.settings.saved'))
    } catch (failure) {
      setError(errorMessage(failure))
      throw failure
    } finally {
      setBusy(false)
    }
  }

  const start = () =>
    run(async () => {
      if (!gateway) return
      setStatus(await gateway.start())
      await pullTrace()
    })

  const stop = () =>
    run(async () => {
      if (!gateway) return
      setStatus(await gateway.stop())
    })

  const restart = () =>
    run(async () => {
      if (!gateway) return
      await gateway.stop()
      setStatus(await gateway.start())
      cursor.current = 0
      setEntries([])
      await pullTrace()
    })

  const saveDraft = () =>
    run(async () => {
      if (!gateway) return
      let parsed: unknown
      try {
        parsed = JSON.parse(draft)
      } catch {
        throw new Error(t('gateway.settings.invalidJson'))
      }
      const saved = await gateway.saveConfig(parsed as LlmGatewayConfig)
      setConfig(saved)
      setDraft(JSON.stringify(saved, null, 2))
      setStatus(await gateway.status())
      setNotice(t('gateway.settings.saved'))
    })

  const toggleToken = () =>
    run(async () => {
      if (!gateway) return
      if (showToken) {
        setShowToken(false)
        return
      }
      const next = token ?? await gateway.token()
      setToken(next)
      setShowToken(true)
    })

  const copyToken = async () => {
    if (!token?.value) return
    try {
      await navigator.clipboard.writeText(token.value)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1_500)
    } catch (failure) {
      setError(errorMessage(failure))
    }
  }

  const clearTrace = () =>
    run(async () => {
      if (!gateway) return
      await gateway.clearTrace()
      cursor.current = 0
      setEntries([])
      setNotice(t('gateway.routing.cleared'))
    })

  const groups = useMemo(() => Object.entries(config?.routes ?? {}), [config])
  const attempts = useMemo(() => {
    const byRoute = new Map<number, LlmGatewayTraceEntry[]>()
    for (const entry of entries) {
      const rows = byRoute.get(entry.routeId)
      if (rows) rows.push(entry)
      else byRoute.set(entry.routeId, [entry])
    }
    return [...byRoute.entries()].sort((left, right) => right[0] - left[0])
  }, [entries])
  const summary = useMemo(() => ({
    requests: attempts.length,
    attempts: entries.length,
    failures: attempts.filter(([, rows]) => rows[rows.length - 1]?.outcome !== 'success').length,
    switches: entries.filter((entry) => entry.outcome === 'next' || entry.outcome === 'retry').length,
  }), [attempts, entries])

  if (!gateway) {
    return (
      <section className="settings-group gateway-settings">
        <header>
          <h1>{t('gateway.title')}</h1>
          <p>{t('gateway.desktopOnly')}</p>
        </header>
      </section>
    )
  }

  return (
    <section className="settings-group gateway-settings">
      <header className="gateway-heading">
        <div>
          <h1>{t('gateway.title')}</h1>
          <p>{t('gateway.description')}</p>
        </div>
        <div className="gateway-heading__actions">
          <button type="button" className="button button--icon" aria-label={t('gateway.reload')} disabled={busy} onClick={() => void load()}>
            <RefreshCw size={13} />
          </button>
          {status?.phase === 'running' && status.restartRequired ? (
            <button type="button" className="button" disabled={busy} onClick={() => void restart()}>
              <RefreshCw size={12} /> {t('gateway.restart')}
            </button>
          ) : null}
          {status?.phase === 'running' ? (
            <button type="button" className="button button--danger" disabled={busy} onClick={() => void stop()}>
              <Square size={12} /> {t('gateway.stop')}
            </button>
          ) : (
            <button type="button" className="button button--primary" disabled={busy || status?.phase === 'starting'} onClick={() => void start()}>
              <Play size={12} /> {status?.phase === 'starting' ? t('gateway.starting') : t('gateway.start')}
            </button>
          )}
        </div>
      </header>

      <div className="gateway-statusbar">
        <span className={`gateway-phase gateway-phase--${status?.phase ?? 'stopped'}`}>{status ? t(`gateway.status.${status.phase}` as MessageKey) : t('gateway.loading')}</span>
        {status?.url ? <code className="gateway-address">{status.url}</code> : <span className="gateway-hint">{t('gateway.stoppedHint')}</span>}
        {status?.portFallbackFrom ? <span className="gateway-warning">{t('gateway.portFallback', { from: status.portFallbackFrom, to: status.port ?? '' })}</span> : null}
        {status?.restartRequired ? <span className="gateway-warning">{t('gateway.settings.restartRequired')}</span> : null}
        {status ? <span className="gateway-hint">{t('gateway.tokenEnv', { name: status.tokenEnv })}</span> : null}
        {status ? (
          <span className={status.sdkAvailable ? 'gateway-hint' : 'gateway-warning'}>
            {status.sdkAvailable ? t('gateway.sdkReady') : t('gateway.sdkMissing')}
          </span>
        ) : null}
      </div>

      {status?.sdkAvailable === false ? <p className="gateway-warning gateway-sdk-hint">{t('gateway.sdkMissingHint')}</p> : null}
      {error ? (
        <p className="settings-error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="settings-notice" role="status">
          {notice}
        </p>
      ) : null}

      <div className="gateway-tabs" role="tablist" aria-label={t('gateway.tabsAria')}>
        {(['providers', 'routing', 'groups', 'agents', 'settings'] as const).map((value) => (
          <button key={value} type="button" role="tab" aria-selected={tab === value} className={tab === value ? 'is-active' : ''} onClick={() => setTab(value)}>
            {t(`gateway.tab.${value}`)}
            {value === 'groups' ? <span>{groups.length}</span> : null}
            {value === 'providers' ? <span>{config?.upstreams.length ?? 0}</span> : null}
          </button>
        ))}
      </div>

      {tab === 'routing' && config ? (
        <div className="gateway-routing">
          <div className="gateway-summary">
            <div><strong>{summary.requests}</strong><span>{t('gateway.routing.requests')}</span></div>
            <div><strong>{summary.attempts}</strong><span>{t('gateway.routing.attempts')}</span></div>
            <div><strong className={summary.failures ? 'is-danger' : undefined}>{summary.failures}</strong><span>{t('gateway.routing.failures')}</span></div>
            <div><strong>{summary.switches}</strong><span>{t('gateway.routing.switches')}</span></div>
            <button type="button" className="button" disabled={busy || !entries.length} onClick={() => void clearTrace()}>
              <Trash2 size={12} /> {t('gateway.routing.clear')}
            </button>
          </div>

          {attempts.length ? (
            <div className="gateway-attempts">
              {attempts.map(([routeId, rows]) => {
                const model = rows.find((row) => row.model)?.model ?? ''
                const last = rows[rows.length - 1]
                return (
                  <article className="gateway-attempt" key={routeId}>
                    <header>
                      <Waypoints size={14} aria-hidden="true" />
                      <strong>{model || t('gateway.routing.unknownModel')}</strong>
                      <span className="gateway-hint">{rows[0]?.dialect}</span>
                      <span className={`gateway-outcome ${outcomeTone(last?.outcome ?? '')}`}>{last?.outcome}</span>
                      <span className="gateway-hint">{timeLabel(rows[0]?.at ?? '')}</span>
                    </header>
                    <ol>
                      {rows.map((row) => (
                        <li key={row.seq} className={outcomeTone(row.outcome)}>
                          <span className="gateway-attempt__candidate" title={row.provider}>{gatewayProviderName(config?.upstreams ?? [], row.provider)}/{row.candidateModel}</span>
                          <span className="gateway-attempt__meta">{row.attempt >= 0 ? `#${row.attempt + 1}` : '—'} · {row.outcome}</span>
                          {row.error ? <span className="gateway-attempt__error" title={row.error}>{row.error}</span> : null}
                        </li>
                      ))}
                    </ol>
                  </article>
                )
              })}
            </div>
          ) : (
            <div className="gateway-empty">
              <h3>{t('gateway.routing.emptyTitle')}</h3>
              <p>{t('gateway.routing.emptyBody')}</p>
              {groups.length ? (
                <div className="gateway-preview">
                  {groups.map(([name, candidates]) => (
                    <div className="gateway-preview__group" key={name}>
                      <strong>{name}</strong>
                      <div>
                        {candidates.map((candidate) => (
                          <span className="gateway-chip" key={`${candidate.provider}/${candidate.model}`} title={candidate.provider}>
                            {gatewayProviderName(config?.upstreams ?? [], candidate.provider)}/{candidate.model}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p>{t('gateway.groups.empty')}</p>
              )}
            </div>
          )}
        </div>
      ) : null}

      {tab === 'groups' && config ? (
        <GatewayGroups config={config} busy={busy} t={t} onChange={applyConfig} />
      ) : null}

      {tab === 'providers' && config ? (
        <GatewayProviders
          gateway={gateway}
          config={config}
          status={status}
          busy={busy}
          t={t}
          onChange={applyConfig}
          probe={(request) => gateway.probeModels(request)}
        />
      ) : null}

      {tab === 'agents' && config ? (
        <GatewayAgents gateway={gateway} config={config} status={status} busy={busy} t={t} plugins={plugins} />
      ) : null}

      {tab === 'settings' && config ? (
        <GatewayConfigPanel
          config={config}
          status={status}
          draft={draft}
          busy={busy}
          t={t}
          token={token}
          showToken={showToken}
          copied={copied}
          onDraftChange={setDraft}
          onSaveDraft={saveDraft}
          onReload={load}
          onChange={applyConfig}
          onToggleToken={() => void toggleToken()}
          onCopyToken={() => void copyToken()}
        />
      ) : null}
    </section>
  )
}
