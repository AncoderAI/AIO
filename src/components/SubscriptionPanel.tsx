import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SubscriptionUsage } from '@/types/api'
import { useI18n } from '@/lib/i18n'
import { openExternalUrl } from '@/lib/desktop-actions'
import { Modal } from './ui'
import '../styles/subscriptions.css'

const finite = (value: number | undefined): value is number => typeof value === 'number' && Number.isFinite(value)

export function SubscriptionPanel({ onClose }: { onClose(): void }) {
  const { t, locale } = useI18n()
  const [usage, setUsage] = useState<SubscriptionUsage[]>([])
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [linkFailed, setLinkFailed] = useState(false)
  const [updatedAt, setUpdatedAt] = useState<number>()
  const request = useRef(0)
  const refresh = useCallback(async () => {
    const current = ++request.current
    setLoading(true)
    setFailed(false)
    try {
      const subscriptions = window.prime?.subscriptions
      if (!subscriptions) throw new Error('Subscriptions are unavailable')
      const result = await subscriptions.list()
      if (current !== request.current) return
      setUsage(result)
      setUpdatedAt(Date.now())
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

  const services = [...usage]
  for (const provider of ['Codex', 'Cursor']) {
    if (!services.some((entry) => entry.provider.toLowerCase() === provider.toLowerCase())) services.push({ provider, limits: [] })
  }
  const number = (value: number) => value.toLocaleString(locale, { maximumFractionDigits: 2 })
  const date = (value: number | undefined) => finite(value) && !Number.isNaN(new Date(value).getTime())
    ? new Date(value).toLocaleString(locale) : t('subscriptions.unknown')

  return <Modal title={t('subscriptions.title')} onClose={onClose} footer={
    <button type="button" className="button" disabled={loading} onClick={() => void refresh()}>
      <RefreshCw size={14} aria-hidden="true" />{t(loading ? 'subscriptions.loading' : 'subscriptions.refresh')}
    </button>
  }>
    <div className="subscriptions" aria-busy={loading}>
      <p className="subscriptions__status" role="status">{loading ? t('subscriptions.loading') : updatedAt ? t('subscriptions.updated', { time: date(updatedAt) }) : ''}</p>
      {failed ? <p className="subscriptions__error" role="alert">{t(updatedAt ? 'subscriptions.refreshFailed' : 'subscriptions.failed')}</p> : null}
      {services.map(service => <section className="subscriptions__service" key={`${service.provider}-${service.accountIndex ?? ''}`}>
        <h3>{service.provider}{service.accountIndex !== undefined ? <span>{t('subscriptions.account', { index: service.accountIndex })}</span> : null}</h3>
        {!service.limits.length ? <p className="subscriptions__empty">{t(loading && !updatedAt ? 'subscriptions.loading' : 'subscriptions.noData')}</p> : service.limits.map((limit, index) => {
          const percent = finite(limit.remainingPercent) ? Math.max(0, Math.min(100, limit.remainingPercent))
            : finite(limit.remaining) && finite(limit.total) && limit.total > 0 ? Math.max(0, Math.min(100, limit.remaining / limit.total * 100)) : undefined
          const balance = finite(limit.remaining) && limit.unit !== 'percent' ? `${number(limit.remaining)}${finite(limit.total) ? ` / ${number(limit.total)}` : ''}${limit.unit ? ` ${limit.unit}` : ''}` : undefined
          return <div className="subscriptions__limit" key={JSON.stringify([limit.label, limit.unit, limit.resetsAt, limit.total, index])}>
            <div className="subscriptions__balance"><h4>{limit.label}</h4><span>{t('subscriptions.remaining')}: {balance ?? (percent === undefined ? t('subscriptions.noData') : '')}{percent !== undefined ? `${balance ? ' · ' : ''}${number(percent)}%` : ''}</span></div>
            {percent !== undefined ? <progress max={100} value={percent} aria-label={`${service.provider} ${limit.label} ${t('subscriptions.remaining')}`} /> : null}
            <p className="subscriptions__reset">{t('subscriptions.resets', { time: date(limit.resetsAt) })}</p>
          </div>
        })}
        {service.provider.toLowerCase() === 'cursor' && !loading && !service.limits.length ? <>
          <button type="button" className="button" onClick={async () => {
            setLinkFailed(Boolean(await openExternalUrl(window.prime.app, 'https://cursor.com/dashboard')))
          }}>{t('subscriptions.cursorDashboard')}</button>
          {linkFailed ? <p role="alert">https://cursor.com/dashboard</p> : null}
        </> : null}
      </section>)}
    </div>
  </Modal>
}
