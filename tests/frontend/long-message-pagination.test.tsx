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

  const render = (element: ReactNode, preference: 'en' | 'zh-CN' = 'en') => act(() => root.render(
    <I18nProvider preference={preference}>{element}</I18nProvider>,
  ))
  const nextPage = () => container.querySelector<HTMLButtonElement>('[role="group"] button:nth-of-type(2)')!
  const bottomNextPage = () => container.querySelector<HTMLButtonElement>('[data-testid="paged-message-text"] > button')

  it('keeps short Markdown formatted at the render budget boundary', () => {
    const markdown = `**formatted**${'x'.repeat(MAX_MARKDOWN_RENDER_UNITS - 13)}`
    expect(markdown).toHaveLength(MAX_MARKDOWN_RENDER_UNITS)

    render(<MarkdownText text={markdown} />)

    expect(container.querySelector('[data-testid="paged-message-text"]')).toBeNull()
    expect(container.querySelector('.prose strong')?.textContent).toBe('formatted')
  })

  it('pages a reply without splitting math at an activity offset', async () => {
    const prefix = '**Beginning**\n\n' + '段'.repeat(MAX_MARKDOWN_RENDER_UNITS - 20)
    const text = prefix + '\n\n\\[x^2+y^2=z^2\\]\n\n**Ending**'
    const activity: CodingActivity = {
      id: 'command', kind: 'command', command: 'echo', output: '', status: 'completed',
      textOffset: text.indexOf('y^2'),
    }

    render(<AssistantReply message={{ text, activities: [activity] }} streaming={false} />)

    expect(container.textContent).toContain('Reply 1 / 2')
    expect(container.querySelector('strong')?.textContent).toBe('Beginning')
    act(() => bottomNextPage()!.click())
    expect(container.querySelector('strong')?.textContent).toBe('Ending')
    await vi.waitFor(() => expect(container.querySelector('.katex-display annotation')?.textContent).toBe('x^2+y^2=z^2'))
  })

  it('keeps multiline display math and fenced code intact at page boundaries', async () => {
    const opening = '**Beginning**\r\n\r\n' + 'a'.repeat(MAX_MARKDOWN_RENDER_UNITS - 30)
    const formula = '$$\r\nx^2+\r\n\r\ny^2\r\n$$'
    const code = ['```js', 'const x = "$code$"', '', '$$literal$$', '```'].join('\r\n')
    const tail = ('b'.repeat(1_000) + '\r\n\r\n').repeat(20)
    render(<MarkdownText text={[opening, formula, code, tail].join('\r\n\r\n')} />)

    expect(container.querySelector('strong')?.textContent).toBe('Beginning')
    expect(container.querySelector('.markdown-formula')).toBeNull()
    act(() => nextPage().click())

    await vi.waitFor(() => expect(container.querySelector('.katex-display annotation')?.textContent).toMatch(/x\^2\+\s+y\^2/))
    expect(container.querySelectorAll('.markdown-formula')).toHaveLength(1)
    expect(container.querySelector('pre code')?.textContent).toContain('$$literal$$')
  })

  it('keeps oversized code slices literal and resumes Markdown after the fence', async () => {
    const code = '~~~text\n' + 'x'.repeat(MAX_MARKDOWN_RENDER_UNITS) + '\n\n$$literal$$\n~~~'
    render(<MarkdownText text={code + '\n\n$$x^2$$'} />)

    const literalPages: string[] = []
    for (let page = 0; page < 2; page += 1) {
      literalPages.push(container.querySelector('pre')?.textContent ?? '')
      expect(container.querySelector('.markdown-formula')).toBeNull()
      act(() => nextPage().click())
    }
    expect(literalPages.join('')).toBe(code + '\n\n')
    await vi.waitFor(() => expect(container.querySelector('.katex-display annotation')?.textContent).toBe('x^2'))
  })

  it('keeps formula-like command output literal on paged output', () => {
    const activity: CodingActivity = {
      id: 'command', kind: 'command', command: 'echo', output: '$$literal$$\n' + 'a'.repeat(MAX_MARKDOWN_RENDER_UNITS),
      status: 'completed',
    }
    render(<AssistantReply message={{ text: 'Done', activities: [activity] }} streaming={false} />)

    act(() => container.querySelector<HTMLButtonElement>('.coding-activities__summary')!.click())
    act(() => container.querySelector<HTMLButtonElement>('.coding-activity__header:not(.coding-activities__summary)')!.click())
    expect(container.querySelector('[data-testid="paged-message-text"] pre')?.textContent).toContain('$$literal$$')
    expect(container.querySelector('.markdown-formula')).toBeNull()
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

  it.each([
    { preference: 'en', label: 'Next page' },
    { preference: 'zh-CN', label: '下一页' },
  ] as const)('reveals the next source page from the bottom button ($preference)', ({ preference, label }) => {
    render(<PagedMessageText text={'a'.repeat(MAX_MARKDOWN_RENDER_UNITS) + 'Next page content'} />, preference)

    const source = container.querySelector('pre')!
    const content = source.parentElement!
    const scrollIntoView = vi.fn(() => {
      expect(source.textContent).toBe('Next page content')
      expect(source.scrollTop).toBe(0)
    })
    content.scrollIntoView = scrollIntoView
    source.scrollTop = 150

    const button = bottomNextPage()!
    expect(button).toBe(content.nextElementSibling)
    expect(button.textContent).toBe(label)
    expect(nextPage().disabled).toBe(false)
    button.focus()
    act(() => button.click())

    expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: 'start', inline: 'nearest' })
    expect(document.activeElement).toBe(content)
    expect(bottomNextPage()).toBeNull()
    expect(nextPage().disabled).toBe(true)
  })

  it('follows a new streaming page without moving focus or resetting the source scroll', () => {
    const firstPage = 'a'.repeat(MAX_MARKDOWN_RENDER_UNITS)
    render(<PagedMessageText text={firstPage + 'Second page'} streaming />)

    const source = container.querySelector('pre')!
    const content = source.parentElement!
    const focus = vi.spyOn(content, 'focus')
    const scrollIntoView = vi.fn()
    content.scrollIntoView = scrollIntoView
    source.scrollTop = 75
    expect(source.textContent).toBe('Second page')
    expect(bottomNextPage()).toBeNull()

    render(<PagedMessageText text={firstPage + 'b'.repeat(MAX_MARKDOWN_RENDER_UNITS) + 'Third page'} streaming />)

    expect(source.textContent).toBe('Third page')
    expect(source.scrollTop).toBe(75)
    expect(focus).not.toHaveBeenCalled()
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(bottomNextPage()).toBeNull()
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
