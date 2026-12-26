import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { openExternalUrl } from '@/lib/desktop-actions'
import { loadSubscriptionUsage, peekSubscriptionUsage } from '@/lib/subscription-usage'
import '../styles/subscriptions.css'

const finite = (value: number | undefined): value is number => typeof value === 'number' && Number.isFinite(value)

export function SubscriptionPanel() {
  const { t, locale } = useI18n()
  const [snapshot, setSnapshot] = useState(peekSubscriptionUsage)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [linkFailed, setLinkFailed] = useState(false)
  const request = useRef(0)
  const refresh = useCallback(async (force = false) => {
    const current = ++request.current
    setLoading(true)
    setFailed(false)
    try {
      const result = await loadSubscriptionUsage(force)
      if (current === request.current) setSnapshot(result)
    } catch {
      if (current === request.current) setFailed(true)
    } finally {
      if (current === request.current) setLoading(false)
    }
  }, [])
  useEffect(() => {
    void refresh()
    return () => { request.current += 1 }
  }, [refresh])

  const updatedAt = snapshot?.fetchedAt
  const services = [...(snapshot?.usage ?? [])]
  for (const provider of ['Codex', 'Cursor']) {
    if (!services.some((entry) => entry.provider.toLowerCase() === provider.toLowerCase())) services.push({ provider, limits: [] })
  }
  const number = (value: number) => value.toLocaleString(locale, { maximumFractionDigits: 2 })
  const date = (value: number | undefined) => finite(value) && !Number.isNaN(new Date(value).getTime())
    ? new Date(value).toLocaleString(locale) : t('subscriptions.unknown')

  return <div className="subscriptions-page">
    <header className="subscriptions-page__header">
      <h1>{t('subscriptions.title')}</h1>
      <button type="button" className="button" disabled={loading} onClick={() => void refresh(true)}>
        <RefreshCw size={14} aria-hidden="true" />{t(loading ? 'subscriptions.loading' : 'subscriptions.refresh')}
      </button>
    </header>
    <div className="subscriptions" aria-busy={loading && !snapshot}>
      <p className="subscriptions__status" role="status">{snapshot ? t('subscriptions.updated', { time: date(updatedAt) }) : loading ? t('subscriptions.loading') : ''}</p>
      {failed ? <p className="subscriptions__error" role="alert">{t(snapshot ? 'subscriptions.refreshFailed' : 'subscriptions.failed')}</p> : null}
      {services.map(service => <section className="subscriptions__service" key={`${service.provider}-${service.accountIndex ?? ''}`}>
        <h2>{service.provider}{service.accountIndex !== undefined ? <span>{t('subscriptions.account', { index: service.accountIndex })}</span> : null}</h2>
        {!service.limits.length ? <p className="subscriptions__empty">{t(loading && !snapshot ? 'subscriptions.loading' : 'subscriptions.noData')}</p> : service.limits.map((limit, index) => {
          const percent = finite(limit.remainingPercent) ? Math.max(0, Math.min(100, limit.remainingPercent))
            : finite(limit.remaining) && finite(limit.total) && limit.total > 0 ? Math.max(0, Math.min(100, limit.remaining / limit.total * 100)) : undefined
          const balance = finite(limit.remaining) && limit.unit !== 'percent' ? `${number(limit.remaining)}${finite(limit.total) ? ` / ${number(limit.total)}` : ''}${limit.unit ? ` ${limit.unit}` : ''}` : undefined
          return <div className="subscriptions__limit" key={JSON.stringify([limit.label, limit.unit, limit.resetsAt, limit.total, index])}>
            <div className="subscriptions__balance"><h3>{limit.label}</h3><span>{t('subscriptions.remaining')}: {balance ?? (percent === undefined ? t('subscriptions.noData') : '')}{percent !== undefined ? `${balance ? ' · ' : ''}${number(percent)}%` : ''}</span></div>
            {percent !== undefined ? <progress max={100} value={percent} aria-label={`${service.provider} ${limit.label} ${t('subscriptions.remaining')}`} /> : null}
            <p className="subscriptions__reset">{t('subscriptions.resets', { time: date(limit.resetsAt) })}</p>
          </div>
        })}
        {service.provider.toLowerCase() === 'cursor' && (snapshot || !loading) && !service.limits.length ? <>
          <button type="button" className="button" onClick={async () => {
            setLinkFailed(Boolean(await openExternalUrl(window.prime.app, 'https://cursor.com/dashboard')))
          }}>{t('subscriptions.cursorDashboard')}</button>
          {linkFailed ? <p role="alert">https://cursor.com/dashboard</p> : null}
        </> : null}
      </section>)}
    </div>
  </div>
}
