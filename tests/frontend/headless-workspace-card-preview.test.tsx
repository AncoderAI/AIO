// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HeadlessWorkspaceOverview, type HeadlessWorkspaceOverviewEntry } from '../../src/components/HeadlessWorkspaceOverview'

describe('headless workspace card preview', () => {
  let container: HTMLDivElement
  let root: Root
  const entry: HeadlessWorkspaceOverviewEntry = {
    id: 'one', title: 'Last user input', preview: 'User: Last user input\n\nAssistant: A sufficiently long recent response', onOpen: vi.fn(),
  }

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    vi.useFakeTimers()
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  })

  const render = (entries = [entry]) => act(() => root.render(
    <HeadlessWorkspaceOverview entries={entries} locale="en" visible />,
  ))

  function point(target: Element, type: 'pointerover' | 'pointerout') {
    const event = new MouseEvent(type, { bubbles: true })
    Object.defineProperty(event, 'pointerType', { value: 'mouse' })
    target.dispatchEvent(event)
  }

  it('shows the latest exchange after one second, scrolls it, and resets on exit', () => {
    render()
    const card = container.querySelector('.headless-workspace-card')!
    const text = container.querySelector<HTMLElement>('.headless-workspace-card__title')!
    Object.defineProperties(text, { scrollHeight: { value: 100 }, clientHeight: { value: 20 } })
    act(() => point(card, 'pointerover'))
    act(() => vi.advanceTimersByTime(999))
    expect(text.textContent).toBe(entry.title)
    act(() => vi.advanceTimersByTime(1))
    expect(text.textContent).toBe(entry.preview)
    expect(text.scrollTop).toBeGreaterThan(0)
    act(() => point(card, 'pointerout'))
    expect(text.textContent).toBe(entry.title)
    expect(text.scrollTop).toBe(0)
  })

  it('scrolls a long user-only input even when the preview equals the card title', () => {
    const input = 'A long user input that is also used as the card title'
    render([{ ...entry, title: input, preview: input }])
    const card = container.querySelector('.headless-workspace-card')!
    const text = container.querySelector<HTMLElement>('.headless-workspace-card__title')!
    Object.defineProperties(text, { scrollHeight: { value: 100 }, clientHeight: { value: 20 } })
    act(() => point(card, 'pointerover'))
    act(() => vi.advanceTimersByTime(1_000))
    expect(text.textContent).toBe(input)
    expect(text.classList).toContain('is-preview')
    expect(text.scrollTop).toBeGreaterThan(0)
  })

  it('uses preview data that arrives after the hover delay and respects reduced motion', () => {
    vi.mocked(window.matchMedia).mockReturnValue({ matches: true } as MediaQueryList)
    render([{ ...entry, preview: undefined }])
    const card = container.querySelector('.headless-workspace-card')!
    act(() => point(card, 'pointerover'))
    act(() => vi.advanceTimersByTime(1_000))
    expect(container.querySelector('.headless-workspace-card__title')?.textContent).toBe(entry.title)
    render()
    const text = container.querySelector<HTMLElement>('.headless-workspace-card__title')!
    Object.defineProperties(text, { scrollHeight: { value: 100 }, clientHeight: { value: 20 } })
    expect(text.textContent).toBe(entry.preview)
    act(() => vi.advanceTimersByTime(2_000))
    expect(text.scrollTop).toBe(0)
  })

  it('cancels the delayed preview when the overview becomes hidden', () => {
    render()
    act(() => point(container.querySelector('.headless-workspace-card')!, 'pointerover'))
    act(() => root.render(<HeadlessWorkspaceOverview entries={[entry]} locale="en" visible={false} />))
    act(() => vi.advanceTimersByTime(1_000))
    expect(container.querySelector('.headless-workspace-card__title')?.textContent).toBe(entry.title)
  })
})
