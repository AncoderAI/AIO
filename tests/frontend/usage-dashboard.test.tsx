// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import UsageDashboard from '../../src/pages/UsageDashboard'
import { I18nProvider } from '../../src/lib/i18n'
import type { UsageQuery, UsageResult } from '../../src/types/usage'

const hour = 3600000
const now = Math.floor(Date.now() / hour) * hour
const tokens = { inputTokens: 20, outputTokens: 10, cacheReadTokens: 30, cacheWriteTokens: 10, totalTokens: 70 }
const summary = { ...tokens, costUsd: 1.25, requests: 26, unpricedRequests: 1, estimatedRequests: 3, cacheHitRate: 0.5 }
const data: UsageResult = {
  overview: summary, intervalMs: hour, skippedFiles: 2,
  trend: [{ ...summary, timestamp: now - 2 * hour }, { ...summary, timestamp: now, costUsd: null }],
  options: { apps: ['pi'], models: ['m1'], providers: ['p1'] },
  models: [{ ...summary, model: 'm1' }],
  providers: [{ ...summary, provider: 'p1', costUsd: null }],
  requests: { page: 1, pageSize: 25, total: 26, items: [
    ...(['session', 'gateway', 'grok-sdk'] as const).map(source => ({
      ...tokens, id: source, source, timestamp: now, app: source === 'grok-sdk' ? 'grok-build' as const : 'pi' as const,
      provider: 'p1', model: 'm1', costUsd: null, costSource: 'unknown' as const,
    })),
  ] },
}

let root: Root
let container: HTMLDivElement
const query = vi.fn<(q?: UsageQuery) => Promise<UsageResult>>()
const snapshot = vi.fn<() => Promise<UsageResult | null>>()
const find = (selector: string) => container.querySelector<HTMLElement>(selector)!
const click = async (selector: string) => act(async () => find(selector).click())
const render = async (withSnapshot = false) => act(async () => root.render(<UsageDashboard api={withSnapshot ? { query, snapshot } : { query }} />))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  root = createRoot(container)
  query.mockReset().mockResolvedValue(data)
  snapshot.mockReset().mockResolvedValue(null)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})

it('refreshes on open, fills hourly gaps and distinguishes missing prices from zero usage', async () => {
  await render()
  expect(query).toHaveBeenCalledWith(expect.objectContaining({ refresh: true, range: '24h' }))
  expect(find('.usage-cards').textContent).toContain('$1.25 · Partial')
  expect(find('.usage-cards').textContent).toContain('50%')
  expect(find('.usage-notes').textContent).toContain('Files skipped: 2')
  expect(container.querySelectorAll('.usage-slot')).toHaveLength(24)
  await click('.usage-trend button:first-child')
  await act(async () => find('.usage-slot:nth-child(23)').dispatchEvent(new MouseEvent('mouseover', { bubbles: true })))
  expect(find('[role=tooltip]').textContent).toContain('$0.00')
  expect(find('.usage-slot:nth-child(24)').getAttribute('aria-label')).toContain('Unknown')
  expect(find('tbody').textContent).toContain('Unknown')
  expect(query).toHaveBeenCalledTimes(1)
})

it('bounds sparse history and combines costs, counts and input-weighted hit rates before scaling', async () => {
  await render()
  const day = 24 * hour
  const end = Math.floor(now / day) * day
  query.mockResolvedValueOnce({
    ...data, intervalMs: day,
    trend: [
      { ...summary, timestamp: end, costUsd: null },
      { ...summary, timestamp: day, inputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0,
        totalTokens: 50, cacheHitRate: 0, costUsd: null, unpricedRequests: 26 },
      { ...summary, timestamp: 0, unpricedRequests: 0 },
      { ...summary, timestamp: Number.MAX_SAFE_INTEGER },
      { ...summary, timestamp: NaN },
    ],
    requests: { ...data.requests, items: [{ ...data.requests.items[0], timestamp: -Number.MAX_SAFE_INTEGER }] },
  })
  await click('.usage-switch button:last-child')
  const bars = container.querySelectorAll<HTMLElement>('.usage-slot')
  expect(bars.length).toBeLessThanOrEqual(180)
  expect(bars[0].getAttribute('aria-label')).toContain('120')
  expect(find('.usage-slot i').style.height).toBe('100%')
  expect(find('tbody td').textContent).toBe('Unknown')
  await act(async () => bars[0].dispatchEvent(new MouseEvent('mouseover', { bubbles: true })))
  expect(Array.from(container.querySelectorAll('[role=tooltip] b'), cell => cell.textContent))
    .toEqual(['$1.25 · Partial', '52', '120', '30%'])
  await click('.usage-trend button:first-child')
  expect(bars[bars.length - 1].getAttribute('aria-label')).toContain('Unknown')
  expect(query).toHaveBeenCalledTimes(2)
})

it('keeps the partial first hour of a week without extending it for stray timestamps', async () => {
  await render()
  query.mockResolvedValueOnce({ ...data, trend: [
    { ...summary, timestamp: 0 },
    { ...summary, timestamp: now - 168 * hour },
    { ...summary, timestamp: now },
  ] })
  await click('.usage-switch button:nth-child(2)')
  expect(container.querySelectorAll('.usage-slot')).toHaveLength(169)
  expect(find('.usage-slot').getAttribute('aria-label')).toContain('70')
})

it('shows usage origin separately from cost source in both languages', async () => {
  await render()
  const sources = () => Array.from(container.querySelectorAll('tbody td:nth-child(3)'), cell => cell.textContent)
  expect(sources()).toEqual(['Session', 'Gateway', 'Grok SDK'])
  expect(find('thead').textContent).toContain('Cost source')
  await act(async () => root.render(<I18nProvider preference="zh-CN"><UsageDashboard api={{ query }} /></I18nProvider>))
  expect(sources()).toEqual(['会话', '网关', 'Grok SDK'])
  expect(find('thead').textContent).toContain('用量来源')
  expect(find('thead').textContent).toContain('成本来源')
})

it('switches groups locally and resets pagination when filtering', async () => {
  query.mockResolvedValueOnce({ ...data, snapshot: 'version-1' })
  await render()
  await click('.usage-tabs button:nth-child(2)')
  expect(find('tbody').textContent).toContain('p1')
  await click('.usage-tabs button:last-child')
  expect(find('tbody').textContent).toContain('m1')
  expect(query).toHaveBeenCalledTimes(1)
  await click('.usage-tabs button:first-child')
  await click('[aria-label="Next page"]')
  expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2, refresh: false, snapshot: 'version-1' }))
  for (const select of container.querySelectorAll('select')) {
    select.selectedIndex = 1
    await act(async () => select.dispatchEvent(new Event('change', { bubbles: true })))
  }
  expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1, app: 'pi', model: 'm1', provider: 'p1' }))
  expect(query.mock.calls.at(-1)?.[0]?.snapshot).toBeUndefined()
  await click('.usage-refresh')
  expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ refresh: true, model: 'm1' }))
})

it('ignores stale responses and retries a failed query', async () => {
  let finish!: (result: UsageResult) => void
  query.mockReturnValueOnce(new Promise(resolve => { finish = resolve })).mockRejectedValueOnce(new Error('offline'))
  await render()
  expect(find('[role=status]').textContent).toContain('Loading')
  await click('.usage-switch button:nth-child(2)')
  expect(find('[role=alert]').textContent).toContain('offline')
  query.mockResolvedValueOnce({ ...data, overview: { ...summary, requests: 0, unpricedRequests: 0, estimatedRequests: 0 } })
  await click('[role=alert] button')
  expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ range: '7d', refresh: true }))
  await act(async () => finish(data))
  expect(find('[role=status]').textContent).toContain('No requests')
})

it('reads a dated snapshot in parallel with the refresh and preserves results through refresh failures', async () => {
  const cached = deferred<UsageResult | null>()
  const fresh = deferred<UsageResult>()
  const asOf = now - 48 * hour
  snapshot.mockReturnValueOnce(cached.promise)
  query.mockReturnValueOnce(fresh.promise)
  await render(true)
  expect(snapshot).toHaveBeenCalledTimes(1)
  expect(query).toHaveBeenCalledWith({ range: '24h', page: 1, pageSize: 25, refresh: true })
  expect(container.querySelector('.usage-cards')).toBeNull()

  await act(async () => cached.resolve({ ...data, asOf, trend: [{ ...summary, timestamp: asOf }] }))
  expect(find('time').getAttribute('datetime')).toBe(new Date(asOf).toISOString())
  expect(find('.usage-slot:last-child').getAttribute('aria-label')).toContain('70')
  expect(find('[role=status]').textContent).toContain('Refreshing')

  await act(async () => fresh.reject(new Error('offline')))
  expect(find('[role=alert]').textContent).toContain('offline')
  expect(find('.usage-cards strong').textContent).toContain('$1.25')

  const retry = deferred<UsageResult>()
  query.mockReturnValueOnce(retry.promise)
  await click('[role=alert] button')
  expect(find('time').getAttribute('datetime')).toBe(new Date(asOf).toISOString())
  await act(async () => retry.resolve({ ...data, asOf: now, overview: { ...summary, costUsd: 2.5 } }))
  expect(find('.usage-cards strong').textContent).toContain('$2.50')
  expect(find('time').getAttribute('datetime')).toBe(new Date(now).toISOString())

  const manual = deferred<UsageResult>()
  query.mockReturnValueOnce(manual.promise)
  await click('.usage-refresh')
  expect(find('.usage-cards strong').textContent).toContain('$2.50')
  await act(async () => manual.reject(new Error('offline again')))
  expect(find('[role=alert]').textContent).toContain('offline again')
  expect(find('.usage-cards strong').textContent).toContain('$2.50')
  expect(snapshot).toHaveBeenCalledTimes(1)
})

it('ignores a snapshot that arrives after the initial refresh result', async () => {
  const cached = deferred<UsageResult | null>()
  snapshot.mockReturnValueOnce(cached.promise)
  await render(true)
  await act(async () => cached.resolve({ ...data, asOf: now - hour, overview: { ...summary, costUsd: 9 } }))
  expect(find('.usage-cards strong').textContent).toContain('$1.25')
  expect(container.querySelector('time')).toBeNull()
})

it('shows recent rows without changing cached statistics and pages 1 → 2 → 1 during a refresh', async () => {
  const fresh = deferred<UsageResult>()
  const old = { ...data, snapshot: 'old', asOf: now - hour, overview: { ...summary, requests: 7400 },
    requests: { ...data.requests, total: 7400 } }
  snapshot.mockResolvedValue(old)
  query.mockReturnValueOnce(fresh.promise).mockImplementation(async q => ({
    ...old, requests: { ...old.requests, page: q!.page!, items: [{ ...data.requests.items[0], model: 'page-' + q!.page }] },
  }))
  let receive!: (rows: UsageResult['requests']['items']) => void
  const unsubscribe = vi.fn()
  const onRecent = (cb: typeof receive) => {
    receive = cb
    return unsubscribe
  }
  await act(async () => root.render(<UsageDashboard api={{ query, snapshot, onRecent }} />))
  await act(async () => receive([{ ...data.requests.items[0], model: 'latest', timestamp: now }]))
  expect(find('tbody').textContent).toContain('latest')
  expect(find('.usage-cards').textContent).toContain('7,400')
  expect(find('time').getAttribute('datetime')).toBe(new Date(now - hour).toISOString())
  expect(find('.usage-pages').textContent).toContain('1 / 296')
  expect(find('[aria-label="Previous page"]').hasAttribute('disabled')).toBe(true)
  await click('[aria-label="Next page"]')
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(find('.usage-pages').textContent).toContain('2 / 296')
  expect(find('tbody').textContent).toContain('page-2')
  await act(async () => {
    receive(data.requests.items)
    fresh.resolve(data)
  })
  expect(find('.usage-pages').textContent).toContain('2 / 296')
  await click('[aria-label="Previous page"]')
  expect(find('.usage-pages').textContent).toContain('1 / 296')
  expect(find('tbody').textContent).toContain('page-1')
  expect(query.mock.calls.slice(1).map(([q]) => [q?.page, q?.snapshot])).toEqual([[2, 'old'], [1, 'old']])
})

it('accepts the requested page from a newer complete dashboard view', async () => {
  query.mockResolvedValueOnce({ ...data, snapshot: 'old' })
    .mockResolvedValueOnce({ ...data, snapshot: 'new', requests: { ...data.requests, page: 2 } })
  await render()
  await click('[aria-label="Next page"]')
  expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2, refresh: false, snapshot: 'old', followLatest: true }))
  expect(find('.usage-pages').textContent).toContain('2 / 2')
  expect(find('[aria-label="Next page"]').hasAttribute('disabled')).toBe(true)
  expect(container.querySelector('[role=alert]')).toBeNull()
})

it('discards the initial snapshot and refresh when the selected range changes', async () => {
  const cached = deferred<UsageResult | null>()
  const initial = deferred<UsageResult>()
  const filtered = deferred<UsageResult>()
  snapshot.mockReturnValueOnce(cached.promise)
  query.mockReturnValueOnce(initial.promise).mockReturnValueOnce(filtered.promise)
  await render(true)
  await click('.usage-switch button:nth-child(2)')
  await act(async () => cached.resolve({ ...data, asOf: now - hour }))
  expect(container.querySelector('.usage-cards')).toBeNull()
  await act(async () => filtered.resolve({ ...data, overview: { ...summary, costUsd: 2.5 } }))
  await act(async () => initial.resolve(data))
  expect(find('.usage-cards strong').textContent).toContain('$2.50')
  expect(container.querySelector('time')).toBeNull()
})

it.each(['missing', 'rejected', 'invalid date'])('waits for real usage when the snapshot is %s', async kind => {
  const fresh = deferred<UsageResult>()
  if (kind === 'rejected') snapshot.mockRejectedValueOnce(new Error('invalid snapshot'))
  if (kind === 'invalid date') snapshot.mockResolvedValueOnce({ ...data, asOf: Infinity })
  query.mockReturnValueOnce(fresh.promise)
  await render(true)
  expect(find('[role=status]').textContent).toContain('Loading')
  expect(container.querySelector('[role=alert], .usage-cards')).toBeNull()
  await act(async () => fresh.resolve(data))
  expect(find('.usage-cards strong').textContent).toContain('$1.25')
})
