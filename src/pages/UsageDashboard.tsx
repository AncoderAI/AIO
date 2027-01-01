import { ChartColumn, ChevronLeft, ChevronRight, CircleDollarSign, Database, Hash, Layers, RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { errorMessage } from '@/lib/errors'
import { useI18n } from '@/lib/i18n'
import type { PrimeWorkApi } from '@/types/api'
import type { UsageQuery, UsageRequest, UsageResult, UsageSummary } from '@/types/usage'
import '@/styles/usage.css'

const ranges = ['24h', '7d', '30d', 'all'] as const
const metrics = ['costUsd', 'requests', 'totalTokens', 'cacheHitRate'] as const
const icons = { costUsd: CircleDollarSign, requests: Hash, totalTokens: Layers, cacheHitRate: Database }
const tokens = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens'] as const
const tabs = ['details', 'provider', 'model'] as const
const initialQuery = { range: '24h', page: 1, pageSize: 25, refresh: true } satisfies UsageQuery
type Metric = typeof metrics[number]
type Range = typeof ranges[number]
type Tab = typeof tabs[number]

function useFormats() {
  const { locale, t } = useI18n()
  return useMemo(() => createFormats(locale, t), [locale, t])
}

function createFormats(locale: string, t: ReturnType<typeof useI18n>['t']) {
  const number = new Intl.NumberFormat(locale)
  const dollars = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol', maximumFractionDigits: 6 })
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 })
  const date = new Intl.DateTimeFormat(locale, { month: '2-digit', day: '2-digit' })
  const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const full = new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' })
  function cost(value: number | null, missing = 0) {
    if (value === null) return t('usage.unknown')
    return missing ? `${dollars.format(value)} · ${t('usage.partial')}` : dollars.format(value)
  }
  function value(row: UsageSummary | undefined, metric: Metric) {
    if (metric === 'costUsd') return row ? cost(row.costUsd, row.unpricedRequests) : cost(0)
    if (metric === 'cacheHitRate') return percent.format(row?.cacheHitRate ?? 0)
    return number.format(row?.[metric] ?? 0)
  }
  return { number, date, time, full, cost, value }
}

const maxBars = 180
const validTime = (stamp: number) => Number.isFinite(stamp) && Math.abs(stamp) <= 8.64e15

function buildTrend({ trend, intervalMs }: UsageResult, range: Range, now: number) {
  const step = Number.isSafeInteger(intervalMs) && intervalMs > 0 ? intervalMs : 3600000
  const end = Math.floor(now / step)
  const windowSize = range === 'all' ? 1 : { '24h': 24, '7d': 168, '30d': 30 }[range]
  let start = end - windowSize + 1
  // Rolling windows can include one extra partial interval at the left edge.
  const earliest = range === 'all' ? Math.ceil(-8.64e15 / step) : end - windowSize
  for (const { timestamp } of trend) {
    const slot = Math.floor(timestamp / step)
    if (validTime(timestamp) && slot >= earliest && slot < start) start = slot
  }
  const stride = Math.ceil((end - start + 1) / maxBars)
  const count = Math.ceil((end - start + 1) / stride)
  const buckets = new Map<number, UsageSummary>()
  for (const row of trend) {
    if (!validTime(row.timestamp) || row.timestamp > now) continue
    const slot = Math.floor(row.timestamp / step)
    if (slot < start) continue
    const index = Math.floor((slot - start) / stride)
    const sum = buckets.get(index)
    if (!sum) {
      buckets.set(index, { ...row })
      continue
    }
    for (const key of tokens) sum[key] += row[key]
    sum.requests += row.requests
    sum.estimatedRequests += row.estimatedRequests
    sum.unpricedRequests += row.unpricedRequests
    if (row.costUsd !== null) sum.costUsd = (sum.costUsd ?? 0) + row.costUsd
    sum.cacheHitRate = sum.cacheReadTokens / (sum.inputTokens + sum.cacheReadTokens + sum.cacheWriteTokens || 1)
  }
  return { buckets, count, start: start * step, interval: stride * step, end: end * step, grouped: stride > 1 }
}

function Trend({ data, range, now, metric, setMetric }: {
  data: UsageResult; range: Range; now: number; metric: Metric; setMetric(metric: Metric): void
}) {
  const { t } = useI18n()
  const [hover, setHover] = useState<number>()
  const { value, date, time, full } = useFormats()
  const { buckets, count, start, interval, end, grouped } = useMemo(() => buildTrend(data, range, now), [data, range, now])
  const titles = useMemo(() => Array.from({ length: count }, (_, i) => {
    const stamp = start + i * interval
    return grouped ? `${full.format(stamp)} – ${full.format(Math.min(now, stamp + interval - 1))}` : full.format(stamp)
  }), [count, start, interval, grouped, full, now])
  const bars = useMemo(() => {
    const max = Math.max(0, ...Array.from(buckets.values(), row => row[metric] ?? 0))
    return Array.from({ length: count }, (_, i) => {
      const stamp = start + i * interval
      const row = buckets.get(i)
      const amount = row?.[metric] ?? 0
      return <div className="usage-slot" key={stamp} onMouseEnter={() => setHover(i)}
        aria-label={`${titles[i]} · ${value(row, metric)}`} role="img">
        <i className={metric === 'costUsd' && row?.costUsd === null ? 'is-unknown' : undefined}
          style={{ height: `${(amount / (max || 1)) * 100}%`, minHeight: amount ? 2 : 0 }} />
      </div>
    })
  }, [buckets, count, start, interval, metric, titles, value])
  const label = (stamp: number) => range === '24h' ? time.format(stamp) : date.format(stamp)
  return <section className="usage-panel usage-trend">
    <div className="usage-line">
      <h2><ChartColumn size={15} />{t('usage.trend')}</h2>
      <div className="usage-switch">
        {metrics.map(key => <button type="button" key={key} aria-pressed={metric === key} onClick={() => setMetric(key)}>{t(`usage.${key}`)}</button>)}
      </div>
    </div>
    <div className="usage-plot" role="img" aria-label={t('usage.trend')} onMouseLeave={() => setHover(undefined)}>
      {bars}
      {hover !== undefined && hover < count && <div className="usage-tooltip" role="tooltip"
        style={{ left: `clamp(100px, ${(hover + 0.5) / count * 100}%, 100% - 100px)` }}>
        <strong>{titles[hover]}</strong>
        {metrics.map(key => <div key={key}>{t(`usage.${key}`)} <b>{value(buckets.get(hover), key)}</b></div>)}
      </div>}
    </div>
    <div className="usage-axis">{Array.from({ length: Math.min(count, 7) }, (_, i) => {
      const index = Math.round(i * (count - 1) / Math.min(6, count - 1 || 1))
      return <span key={index}>{label(index === count - 1 ? end : start + index * interval)}</span>
    })}</div>
  </section>
}

function UsageTable({ data, recent, onPage, tab, setTab }: {
  data?: UsageResult; recent?: UsageRequest[]; onPage(page: number): void; tab: Tab; setTab(tab: Tab): void
}) {
  const { t } = useI18n()
  const { cost, number, value, full } = useFormats()
  const { requests, providers = [], models = [] } = data ?? {}
  const counts = { details: requests?.total ?? 0, provider: providers.length, model: models.length }
  const pages = requests ? Math.ceil(requests.total / requests.pageSize) : 0
  const rows = tab === 'details' ? recent ?? requests?.items ?? [] : tab === 'provider' ? providers : models
  const columns = tab === 'details' ? ['time', 'app', 'measurementSource', 'provider', 'model'] as const : [tab, 'requests'] as const
  const headers = [...columns, ...tokens, 'costUsd', tab === 'details' ? 'source' : 'cacheHitRate'] as const
  return <section className="usage-panel">
    <div className="usage-tabs">
      {tabs.map(key => <button type="button" key={key} onClick={() => setTab(key)} aria-pressed={tab === key}>
        {t(`usage.${key}`)} {data && <span>{number.format(counts[key])}</span>}
      </button>)}
    </div>
    <div className="usage-scroll">
      <table>
        <thead><tr>{headers.map(key => <th key={key}>{t(`usage.${key}`)}</th>)}</tr></thead>
        <tbody>{rows.map(row => {
          const name = 'id' in row ? row.id : 'provider' in row ? row.provider : row.model
          return <tr key={name}>
            {'id' in row ? <>
              <td>{validTime(row.timestamp) ? full.format(row.timestamp) : t('usage.unknown')}</td><td>{row.app}</td><td>{t(`usage.${row.source}`)}</td>
              <td title={row.provider}>{row.provider}</td><td title={row.model}>{row.model}</td>
            </> : <><td title={name}>{name}</td><td>{number.format(row.requests)}</td></>}
            {tokens.map(key => <td key={key}>{number.format(row[key])}</td>)}
            <td>{cost(row.costUsd, 'unpricedRequests' in row ? row.unpricedRequests : 0)}</td>
            <td>{'costSource' in row ? <span className={`usage-source ${row.costSource}`}>{t(`usage.${row.costSource}`)}</span> : value(row, 'cacheHitRate')}</td>
          </tr>
        })}</tbody>
      </table>
    </div>
    {tab === 'details' && requests && pages > 1 && <div className="usage-pages">
      <button type="button" aria-label={t('usage.previous')} disabled={requests.page <= 1} onClick={() => onPage(requests.page - 1)}><ChevronLeft size={14} /></button>
      {requests.page} / {pages}
      <button type="button" aria-label={t('usage.next')} disabled={requests.page >= pages} onClick={() => onPage(requests.page + 1)}><ChevronRight size={14} /></button>
    </div>}
  </section>
}

export default function UsageDashboard({ api }: { api: PrimeWorkApi['usage'] }) {
  const { t } = useI18n()
  const { full, value } = useFormats()
  const [query, setQuery] = useState<UsageQuery>(initialQuery)
  const [metric, setMetric] = useState<Metric>('totalTokens')
  const [tab, setTab] = useState<Tab>('details')
  const [result, setResult] = useState<{ data: UsageResult; now: number; query: UsageQuery }>()
  const [loading, setLoading] = useState(true)
  const [recent, setRecent] = useState<UsageRequest[]>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    if (!api) return
    let current = true
    let refreshed = false
    setLoading(true)
    setError(undefined)
    setRecent(undefined)
    const unsubscribe = query.refresh && query.range === '24h' && !query.app && !query.provider && !query.model
      ? api.onRecent?.(rows => {
          if (current && !refreshed && rows.length) setRecent(rows)
        })
      : undefined
    if (query === initialQuery) {
      void api.snapshot?.().then(data => {
        if (current && !refreshed && data?.asOf !== undefined && validTime(data.asOf)) {
          setResult({ data, now: data.asOf, query })
        }
      }).catch(() => {
        // Snapshot failures leave the main query in charge of loading and errors.
      })
    }
    api.query(query.snapshot ? { ...query, followLatest: true } : query).then(data => {
      refreshed = true
      if (current) {
        const { asOf } = data
        setResult({ data, now: asOf !== undefined && validTime(asOf) ? asOf : Date.now(), query })
      }
    }).catch(reason => {
      if (current) setError(errorMessage(reason))
    }).finally(() => {
      if (current) {
        setLoading(false)
        setRecent(undefined)
      }
    })
    return () => {
      current = false
      unsubscribe?.()
    }
  }, [api, query])
  const refresh = () => setQuery(previous => ({ ...previous, snapshot: undefined, page: 1, refresh: true }))
  const change = (patch: UsageQuery) => setQuery(previous => ({ ...previous, snapshot: undefined, refresh: false, page: 1, ...patch }))
  const matchingResult = api && result && result.query.range === query.range && result.query.app === query.app
    && result.query.provider === query.provider && result.query.model === query.model ? result : undefined
  const data = matchingResult?.data
  const summary = data?.overview
  const asOf = data?.asOf
  return <div className="usage-dashboard">
    <header className="usage-line">
      <h1>{t('usage.title')}</h1>
      <button className="usage-refresh" type="button" onClick={refresh} disabled={!api || loading}><RefreshCw size={14} />{t('usage.refresh')}</button>
    </header>
    <div className="usage-line">
      <div className="usage-switch">{ranges.map(range => <button type="button" key={range} aria-pressed={query.range === range} onClick={() => change({ range })}>{t(`usage.${range}`)}</button>)}</div>
      <div className="usage-filters">
        {(['app', 'provider', 'model'] as const).map(key => {
          const plural = `${key}s` as const
          const selected = query[key]
          const options = new Set<string>(result?.data.options[plural])
          if (selected) options.add(selected)
          return <select key={key} aria-label={t(`usage.${key}`)} value={selected ?? ''}
            onChange={event => change({ [key]: event.target.value || undefined })}>
            <option value="">{t(`usage.${plural}`)}</option>
            {[...options].map(option => <option key={option}>{option}</option>)}
          </select>
        })}
      </div>
    </div>
    {!api ? <p role="alert">{t('usage.unavailable')}</p>
      : error !== undefined ? <div className={data ? 'usage-message usage-message-inline' : 'usage-message'} role="alert">
        {t('usage.failed')} · {error}<button type="button" onClick={refresh}>{t('usage.retry')}</button>
      </div> : loading && !data && <div className="usage-message" role="status">{t('usage.loading')}</div>}
    {matchingResult && data && summary && <>
        <div className="usage-freshness">
          {asOf !== undefined && validTime(asOf) && <span>
            {t('usage.asOf')} <time dateTime={new Date(asOf).toISOString()}>{full.format(asOf)}</time>
          </span>}
          {loading && <span role="status">{t('usage.refreshing')}</span>}
        </div>
        <div className="usage-cards">{metrics.map(key => {
          const Icon = icons[key]
          return <div className="usage-panel" key={key}><span><Icon size={14} />{t(`usage.${key}`)}</span>
            <strong>{value(summary, key)}</strong></div>
        })}</div>
        <div className="usage-notes">
          {summary.unpricedRequests > 0 && <span>{t('usage.unpriced', { count: summary.unpricedRequests })}</span>}
          {summary.estimatedRequests > 0 && <span>{t('usage.estimates', { count: summary.estimatedRequests })}</span>}
          {data.skippedFiles > 0 && <span>{t('usage.skipped', { count: data.skippedFiles })}</span>}
        </div>
        {summary.requests === 0 ? !recent && <div className="usage-message" role="status">{t('usage.empty')}</div>
          : <Trend data={data} now={matchingResult.now} range={query.range ?? '24h'} metric={metric} setMetric={setMetric} />}
    </>}
    {(recent || !!summary?.requests) && <UsageTable data={data} recent={recent}
      onPage={page => change({ page, snapshot: data?.snapshot })} tab={tab} setTab={setTab} />}
  </div>
}
