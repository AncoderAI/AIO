// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SubscriptionPanel } from '../../src/components/SubscriptionPanel'
import { I18nProvider } from '../../src/lib/i18n'
import { prewarmSubscriptionUsage } from '../../src/lib/subscription-usage'
import type { SubscriptionUsage } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
const list = vi.fn()
const reset = Date.UTC(2026, 11, 24, 12)

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  list.mockReset().mockResolvedValue([])
  vi.stubGlobal('prime', { subscriptions: { list } })
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function renderPanel(chinese = false) {
  await act(async () => root.render(<I18nProvider preference={chinese ? 'zh-CN' : 'en'}><SubscriptionPanel /></I18nProvider>))
}

async function click(element: Element) {
  await act(async () => element.dispatchEvent(new MouseEvent('click', { bubbles: true })))
}

const refreshButton = () => container.querySelector<HTMLButtonElement>('.subscriptions-page__header button')!
const serviceCards = () => [...document.querySelectorAll<HTMLElement>('.subscriptions__service')]
const codexUsage = (remainingPercent: number): SubscriptionUsage[] => [
  { provider: 'Codex', limits: [{ label: '5 hours', remainingPercent }] },
]

describe('subscription snapshot performance', () => {
  it('renders a prewarmed snapshot on open and reopen without another bridge call', async () => {
    list.mockResolvedValue(codexUsage(64))
    await prewarmSubscriptionUsage()

    await renderPanel()
    expect(document.body.textContent).toContain('64%')
    expect(refreshButton().disabled).toBe(false)
    await act(async () => root.render(null))
    await renderPanel()
    expect(document.body.textContent).toContain('64%')
    expect(list).toHaveBeenCalledOnce()
  })

  it('shares an in-flight prewarm with a panel opened before the data is ready', async () => {
    let resolve!: (usage: SubscriptionUsage[]) => void
    list.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    const warming = prewarmSubscriptionUsage()
    await renderPanel()
    expect(list).toHaveBeenCalledOnce()
    expect(document.querySelector('.subscriptions')?.getAttribute('aria-busy')).toBe('true')

    await act(async () => {
      resolve(codexUsage(55))
      await warming
    })
    expect(document.body.textContent).toContain('55%')
    expect(list).toHaveBeenCalledOnce()
  })

  it('shows expired balances and their original timestamp while revalidating on reopen', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(reset)
    list.mockResolvedValueOnce(codexUsage(31))
    await renderPanel()
    await act(async () => root.render(null))
    now.mockReturnValue(reset + 30_000)
    let resolve!: (usage: SubscriptionUsage[]) => void
    list.mockImplementationOnce(() => new Promise(done => { resolve = done }))

    await renderPanel()
    expect(list).toHaveBeenCalledTimes(2)
    expect(document.body.textContent).toContain('31%')
    expect(document.querySelector('[role="status"]')?.textContent).toContain(new Date(reset).toLocaleString('en'))
    expect(document.querySelector('.subscriptions')?.getAttribute('aria-busy')).toBe('false')
    expect(refreshButton().disabled).toBe(true)

    await act(async () => resolve(codexUsage(72)))
    expect(document.body.textContent).toContain('72%')
    expect(document.querySelector('[role="status"]')?.textContent).toContain(new Date(reset + 30_000).toLocaleString('en'))
  })

  it('picks up an in-progress manual refresh after reopening with a fresh snapshot', async () => {
    list.mockResolvedValueOnce(codexUsage(31))
    await renderPanel()
    let resolve!: (usage: SubscriptionUsage[]) => void
    list.mockImplementationOnce(() => new Promise(done => { resolve = done }))

    await click(refreshButton())
    await act(async () => root.render(null))
    await renderPanel()
    expect(document.body.textContent).toContain('31%')
    expect(list).toHaveBeenCalledTimes(2)

    await act(async () => resolve(codexUsage(72)))
    expect(document.body.textContent).toContain('72%')
  })
})

describe('subscription balances', () => {
  it('renders inline page content with refresh in the header and no dialog controls', async () => {
    list.mockResolvedValue([
      ...codexUsage(64),
      { provider: 'Cursor', limits: [{ label: 'Monthly', remaining: 10 }] },
    ])
    await renderPanel()

    expect(container.querySelector('header h1')?.textContent).toBe('Subscription balances')
    expect(container.textContent).toContain('64%')
    expect([...container.querySelectorAll('button')]).toEqual([refreshButton()])
    expect(refreshButton().textContent).toBe('Refresh')
    expect(document.querySelector('[role="dialog"], [aria-modal], .modal-backdrop')).toBeNull()
  })

  it('shows all providers, accounts and windows with zero balances and millisecond reset times', async () => {
    list.mockResolvedValue([
      { provider: 'Claude', accountIndex: 0, limits: [
        { label: '5 hours', remaining: 0, total: 100, remainingPercent: 0, unit: 'tokens', resetsAt: reset },
        { label: '7 days', remainingPercent: 73 },
      ] },
      { provider: 'Other provider', accountIndex: 2, limits: [{ label: 'Monthly', remaining: 25, total: 50, unit: 'credits' }] },
    ])
    await renderPanel()
    expect(list).toHaveBeenCalledOnce()
    const text = document.body.textContent
    expect(text).toContain('ClaudeAccount 0')
    expect(text).toContain('Other providerAccount 2')
    expect(text).toContain('0 / 100 tokens · 0%')
    expect(text).toContain('7 daysRemaining: 73%')
    expect(text).toContain('25 / 50 credits · 50%')
    expect(text).toContain(new Date(reset).toLocaleString('en'))
    expect(text).toContain('Resets: Unknown')
    expect([...document.querySelectorAll<HTMLProgressElement>('progress')].map((bar) => bar.value)).toEqual([0, 73, 50])
    for (const name of ['Codex', 'Cursor']) expect(serviceCards().find((card) => card.querySelector('h2')?.textContent === name)?.textContent).toContain('No data available')
  })

  it('uses Chinese copy and does not duplicate reported Codex or Cursor', async () => {
    list.mockResolvedValue([{ provider: 'codex', limits: [] }, { provider: 'Cursor', limits: [{ label: 'Monthly' }] }])
    await renderPanel(true)
    expect(serviceCards()).toHaveLength(2)
    expect(document.body.textContent).toContain('订阅余额')
    expect(document.body.textContent).toContain('暂无数据')
    expect(document.body.textContent).toContain('重置时间：未知')
    expect(refreshButton().textContent).toBe('刷新')
    expect(document.querySelector('progress')).toBeNull()
  })

  it('renders duplicate provider windows without duplicate React keys', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    list.mockResolvedValue([{ provider: 'Codex', limits: [
      { label: 'Rolling', remainingPercent: 80 },
      { label: 'Rolling', remainingPercent: 60 },
    ] }])
    await renderPanel()
    expect(document.querySelectorAll('.subscriptions__limit')).toHaveLength(2)
    expect(consoleError.mock.calls.flat().join(' ')).not.toContain('same key')
  })

  it('disables refresh while loading and allows retry after an error', async () => {
    let reject!: (reason: Error) => void
    list.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    await renderPanel()
    expect(refreshButton().disabled).toBe(true)
    expect(document.querySelector('.subscriptions')?.getAttribute('aria-busy')).toBe('true')
    await act(async () => reject(new Error('private backend details')))
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Could not load')
    expect(document.body.textContent).not.toContain('private backend details')
    expect(refreshButton().disabled).toBe(false)
    list.mockResolvedValue([{ provider: 'Codex', limits: [{ label: '5 hours', remainingPercent: 42 }] }])
    await click(refreshButton())
    expect(list).toHaveBeenCalledTimes(2)
    expect(document.querySelector('[role="alert"]')).toBeNull()
    expect(document.body.textContent).toContain('42%')
  })

  it('preserves old balances with an explicit stale warning when refresh fails', async () => {
    list.mockResolvedValueOnce([{ provider: 'Cursor', limits: [{ label: 'Monthly', remaining: 10, unit: 'requests' }] }])
    await renderPanel()
    list.mockRejectedValueOnce(new Error('offline'))
    await click(refreshButton())
    expect(document.body.textContent).toContain('10 requests')
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('may be out of date')
    list.mockResolvedValueOnce([])
    await click(refreshButton())
    expect(document.querySelector('[role="alert"]')).toBeNull()
    expect(document.body.textContent).not.toContain('10 requests')
  })

  it('handles an unavailable bridge as a recoverable error', async () => {
    vi.stubGlobal('prime', {})
    await renderPanel()
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Could not load')
    expect(refreshButton().disabled).toBe(false)
  })

})
