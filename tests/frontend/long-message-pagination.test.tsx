// @vitest-environment jsdom

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AssistantReply } from '../../src/components/CodingActivityList'
import { HeadlessMessageActions } from '../../src/components/HeadlessMessageActions'
import { MarkdownText } from '../../src/components/MarkdownText'
import { PagedMessageText } from '../../src/components/PagedMessageText'
import { I18nProvider } from '../../src/lib/i18n'
import { MAX_MARKDOWN_RENDER_UNITS, messageDisplayOffset } from '../../src/lib/message-display-budget'
import type { CodingActivity } from '../../src/types/coding'

describe('long message pagination', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  })

  const render = (element: ReactNode) => act(() => root.render(
    <I18nProvider preference="en">{element}</I18nProvider>,
  ))

  it('keeps short Markdown formatted at the render budget boundary', () => {
    const markdown = `**formatted**${'x'.repeat(MAX_MARKDOWN_RENDER_UNITS - 13)}`
    expect(markdown).toHaveLength(MAX_MARKDOWN_RENDER_UNITS)

    render(<MarkdownText text={markdown} />)

    expect(container.querySelector('[data-testid="paged-message-text"]')).toBeNull()
    expect(container.querySelector('.prose strong')?.textContent).toBe('formatted')
  })

  it('pages oversized text and keeps UTF-16 pairs intact', () => {
    const emoji = '😀'
    const firstPage = 'a'.repeat(MAX_MARKDOWN_RENDER_UNITS - 1) + emoji
    const text = firstPage + 'TAIL'
    expect(messageDisplayOffset(text, MAX_MARKDOWN_RENDER_UNITS)).toBe(MAX_MARKDOWN_RENDER_UNITS - 1)

    render(<PagedMessageText text={text} />)

    const page = () => container.querySelector('pre')?.textContent ?? ''
    expect(page()).toBe('a'.repeat(MAX_MARKDOWN_RENDER_UNITS - 1))
    expect(page()).not.toContain(emoji)

    act(() => container.querySelectorAll<HTMLButtonElement>('button')[1].click())

    expect(page()).toBe(emoji + 'TAIL')
    expect(container.textContent).toContain('Source text 2 / 2')
  })

  it('uses one bounded page for a six-worker reply split by tool activities', () => {
    const lines = Array.from({ length: 2_400 }, (_, index) => `worker-${index % 6} result-${index}\n`)
    const text = `FIRST-MARKER\n${lines.join('')}LAST-MARKER`
    const activities: CodingActivity[] = Array.from({ length: 6 }, (_, index) => ({
      id: `worker-${index}`,
      kind: 'command',
      command: `worker ${index}`,
      output: `worker ${index} complete`,
      status: 'completed',
      textOffset: Math.floor(text.length * (index + 1) / 7),
    }))

    render(<AssistantReply message={{ text, activities }} streaming={false} />)

    expect(container.querySelectorAll('[data-testid="paged-message-text"]')).toHaveLength(1)
    expect(container.querySelector('pre')?.textContent).toContain('FIRST-MARKER')
    expect(container.querySelectorAll('.prose')).toHaveLength(0)
    expect(container.querySelectorAll('*').length).toBeLessThan(100)
    expect(container.querySelector('.coding-activities__summary')?.textContent).toContain('Commands (6)')

    const next = container.querySelectorAll<HTMLButtonElement>('[data-testid="paged-message-text"] button')[1]
    while (!next.disabled) act(() => next.click())

    expect(container.querySelector('[data-testid="paged-message-text"] pre')?.textContent).toContain('LAST-MARKER')
    expect(container.querySelectorAll('*').length).toBeLessThan(100)
  })
  it('copies the entire oversized reply while the visible page shows only a prefix', async () => {
    const original = '**BEGIN**' + 'x'.repeat(MAX_MARKDOWN_RENDER_UNITS) + 'END'
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      render(<article>
        <AssistantReply message={{ text: original }} streaming={false} />
        <HeadlessMessageActions {...{ role: 'assistant', text: original }} onError={(error) => { throw error }} />
      </article>)
      expect(container.querySelector('pre')?.textContent).not.toContain('END')
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Copy assistant message"]')!.click())
      expect(writeText).toHaveBeenCalledWith(original)
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  })
})
