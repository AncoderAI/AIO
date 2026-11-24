// @vitest-environment jsdom

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyCodingDelta, CodingCliPanel, type CodingChoice } from '../../src/components/CodingCliPanel'
import { I18nProvider } from '../../src/lib/i18n'
import type { CodingSession } from '../../src/types/coding'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('CodingCliPanel', () => {
  let container: HTMLDivElement
  let root: Root
  let eventHandler: ((event: { payload: unknown }) => void) | undefined

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    delete (window as typeof window & { __TAURI__?: unknown }).__TAURI__
    vi.restoreAllMocks()
  })

  it('selects an installed CLI and keeps a newer streaming revision', async () => {
    let resolveSend!: (session: CodingSession) => void
    let sendCount = 0
    const sendResult = new Promise<CodingSession>((resolve) => { resolveSend = resolve })
    const launch = vi.fn()
    const invoke = vi.fn(async (_command: string, input?: Record<string, unknown>) => {
      const channel = input?.channel
      if (channel === 'coding:status') return { claude: { available: true }, codex: { available: false } }
      if (channel === 'coding:list') return [{ id: 'previous', provider: 'claude', cwd: 'C:\\Project', status: 'idle', revision: 4, messages: [{ role: 'assistant', text: 'previous result' }] }]
      if (channel === 'coding:send') {
        if (++sendCount > 1) throw new Error('Project authorization failed')
        return sendResult
      }
      throw new Error('Unexpected channel ' + channel)
    })
    ;(window as typeof window & { __TAURI__?: unknown }).__TAURI__ = {
      core: { invoke },
      event: { listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
        expect(name).toBe('coding-event')
        eventHandler = handler
        return () => undefined
      }) },
    }

    function Harness() {
      const [choice, setChoice] = useState<CodingChoice>('omp')
      return <I18nProvider preference="en"><CodingCliPanel cwd="C:/project" selected={choice} onSelect={setChoice} onLaunch={launch} renderOmp={(picker, visible) => <div hidden={!visible}><p>OMP view</p><button type="button">+</button>{picker}</div>} onError={vi.fn()} /></I18nProvider>
    }

    await act(async () => root.render(<Harness />))
    await act(async () => undefined)
    const runtime = document.querySelector('[data-testid="coding-runtime-select"]')!
    expect(runtime.previousElementSibling?.textContent).toBe('+')
    const trigger = runtime.querySelector<HTMLButtonElement>('button')!
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    await act(async () => trigger.click())
    const options = [...runtime.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
    expect(options).toHaveLength(3)
    expect(options[0].textContent).toContain('OMP')
    expect(options[1].textContent).toContain('Claude Code')
    expect(options[2].textContent).toContain('Codex')
    expect(options.map((option) => option.disabled)).toEqual([false, false, true])
    await act(async () => options[1].click())
    expect(launch).toHaveBeenLastCalledWith('claude')
    expect(document.querySelector('.coding-cli-composer [data-testid="coding-runtime-select"]')?.previousElementSibling?.getAttribute('aria-label')).toBe('New conversation')
    expect(container.textContent).toContain('Start a new conversation')
    expect(container.textContent).not.toContain('previous result')
    const sessionPicker = document.querySelector<HTMLSelectElement>('.coding-cli-panel__header select')!
    await act(async () => { sessionPicker.value = 'previous'; sessionPicker.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(container.textContent).toContain('previous result')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="New conversation"]')!.click())
    expect(launch).toHaveBeenLastCalledWith('claude', true)
    expect(sessionPicker.value).toBe('')
    expect(container.textContent).not.toContain('previous result')
    const textarea = document.querySelector<HTMLTextAreaElement>('.coding-cli-composer textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, 'Review this')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const sendCalls = () => invoke.mock.calls.filter((call) => call[1]?.channel === 'coding:send')
    const enter = (options: KeyboardEventInit = {}) => new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options })
    const newline = enter({ shiftKey: true })
    const composing = enter({ isComposing: true })
    await act(async () => { textarea.dispatchEvent(newline); textarea.dispatchEvent(composing) })
    expect(newline.defaultPrevented).toBe(false)
    expect(composing.defaultPrevented).toBe(false)
    expect(sendCalls()).toHaveLength(0)
    await act(async () => { textarea.dispatchEvent(enter()); textarea.dispatchEvent(enter()) })
    expect(sendCalls()).toHaveLength(1)
    expect(container.textContent).toContain('Sending…')
    expect(sendCalls()[0][1]?.args).toEqual([{ cwd: 'C:/project', provider: 'claude', sessionId: undefined, prompt: 'Review this' }])
    expect(container.textContent).toContain('Review this')
    expect(container.querySelector('.coding-cli-message.is-assistant.is-streaming p')?.textContent).toBe('')

    const unrelatedProvider: CodingSession = { id: 'codex-other', provider: 'codex', cwd: 'C:\\Project', status: 'running', revision: 2, messages: [{ role: 'user', text: 'Review this' }, { role: 'assistant', text: 'wrong provider' }] }
    const unrelatedProject: CodingSession = { id: 'claude-other', provider: 'claude', cwd: 'D:\\Elsewhere', status: 'running', revision: 2, messages: [{ role: 'user', text: 'Review this' }, { role: 'assistant', text: 'wrong project' }] }
    await act(async () => {
      eventHandler?.({ payload: { event: 'coding:changed', payload: unrelatedProvider } })
      eventHandler?.({ payload: { event: 'coding:changed', payload: unrelatedProject } })
    })
    expect(container.textContent).not.toContain('wrong provider')
    expect(container.textContent).not.toContain('wrong project')

    const connecting: CodingSession = { id: 'claude-1', provider: 'claude', cwd: 'C:\\Project', status: 'running', progress: 'connecting', revision: 2, messages: [{ role: 'user', text: 'Review this' }, { role: 'assistant', text: '' }] }
    await act(async () => eventHandler?.({ payload: { event: 'coding:changed', payload: connecting } }))
    expect(container.textContent).toContain('Connecting to Claude Code')
    const newer: CodingSession = { ...connecting, progress: undefined, revision: 3, messages: [{ role: 'user', text: 'Review this' }, { role: 'assistant', text: 'first ' }] }
    const firstDelta = { id: newer.id, provider: newer.provider, cwd: newer.cwd, revision: 3, messageIndex: 1, offset: 0, chunk: 'first ' }
    await act(async () => eventHandler?.({ payload: { event: 'coding:delta', payload: firstDelta } }))
    expect(container.textContent).toContain('first ')
    expect(container.textContent).toContain('Claude Code is responding')
    expect(container.querySelector('.coding-cli-message.is-assistant.is-streaming p')?.textContent).toBe('first ')
    const secondDelta: CodingSession = { ...newer, revision: 4, messages: [{ role: 'user', text: 'Review this' }, { role: 'assistant', text: 'first second' }] }
    await act(async () => {
      eventHandler?.({ payload: { event: 'coding:delta', payload: firstDelta } })
      eventHandler?.({ payload: { event: 'coding:delta', payload: { ...firstDelta, revision: 4, offset: 6, chunk: 'second' } } })
    })
    expect(container.textContent).toContain('first second')
    expect(invoke.mock.calls.some((call) => (call[1] as { channel?: string })?.channel === 'coding:send')).toBe(true)
    await act(async () => resolveSend({ ...newer, revision: 1, messages: [{ role: 'assistant', text: 'stale result' }] }))
    expect(container.textContent).toContain('first second')
    expect(container.textContent).not.toContain('stale result')
    const completed: CodingSession = { ...secondDelta, status: 'idle', revision: 5, messages: [{ role: 'user', text: 'Review this' }, { role: 'assistant', text: 'first second done' }] }
    await act(async () => eventHandler?.({ payload: { event: 'coding:changed', payload: completed } }))
    expect(container.textContent).toContain('first second done')
    expect(container.querySelector('.coding-cli-message.is-streaming')).toBeNull()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, 'Retry')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => document.querySelector<HTMLButtonElement>('.coding-cli-composer button[type="submit"]')!.click())
    expect(sendCalls()).toHaveLength(2)
    expect(container.querySelector('.coding-cli-composer [role="alert"]')?.textContent).toBe('Project authorization failed')
    expect(textarea.value).toBe('Retry')
  })
})

describe('applyCodingDelta', () => {
  const session: CodingSession = { id: 'id', provider: 'claude', cwd: 'C:\\project', status: 'running', revision: 1,
    messages: [{ role: 'user', text: 'prompt' }, { role: 'assistant', text: 'hello' }] }

  it('ignores duplicate deltas and requests catch-up for a gap', () => {
    const duplicate = applyCodingDelta([session], { id: 'id', provider: 'claude', cwd: 'c:/PROJECT', revision: 2,
      messageIndex: 1, offset: 0, chunk: 'hello' })
    expect(duplicate.needsRefresh).toBe(false)
    expect(duplicate.sessions[0].messages[1].text).toBe('hello')
    const gap = applyCodingDelta(duplicate.sessions, { id: 'id', provider: 'claude', cwd: 'C:/project', revision: 3,
      messageIndex: 1, offset: 9, chunk: 'later' })
    expect(gap.needsRefresh).toBe(true)
    expect(gap.sessions).toBe(duplicate.sessions)
  })
})
