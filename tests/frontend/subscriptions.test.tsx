// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Sidebar } from '../../src/components/Sidebar'
import { SubscriptionPanel } from '../../src/components/SubscriptionPanel'
import { I18nProvider } from '../../src/lib/i18n'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
const list = vi.fn()
const noop = () => undefined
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
  await act(async () => root.render(<I18nProvider preference={chinese ? 'zh-CN' : 'en'}><SubscriptionPanel onClose={noop} /></I18nProvider>))
}

async function click(element: Element) {
  await act(async () => element.dispatchEvent(new MouseEvent('click', { bubbles: true })))
}

const refreshButton = () => document.querySelector<HTMLButtonElement>('.modal__footer button')!
const serviceCards = () => [...document.querySelectorAll<HTMLElement>('.subscriptions__service')]

describe('subscription balances', () => {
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
    for (const name of ['Codex', 'Cursor']) expect(serviceCards().find((card) => card.querySelector('h3')?.textContent === name)?.textContent).toContain('No data available')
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

  it('opens from the sidebar icon and closes with Escape', async () => {
    await act(async () => root.render(<Sidebar projects={[]} sessions={[]} activeView="projects"
      onSelectProject={noop} onSelectSession={noop} onNavigate={noop} onNewSession={noop}
      onAddProject={noop} onRemoveProject={noop} onOpenPalette={noop}
      onRenameSession={async () => undefined} onArchiveSession={async () => undefined} />))
    const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Subscription balances"]')!
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog')
    trigger.focus()
    await click(trigger)
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    dialog.focus()
    await act(async () => dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })
})
