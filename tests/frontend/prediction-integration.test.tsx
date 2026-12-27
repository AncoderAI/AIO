// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/components/Composer'
import { observePrediction, type Prediction, predictionCommand, predictionSession, setPredictionEnabled } from '../../src/lib/prediction'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('Composer prediction interactions', () => {
  let host: HTMLDivElement
  let root: Root
  let input: HTMLTextAreaElement
  const send = vi.fn()
  const ghost = () => host.querySelector('.prediction-ghost')

  beforeEach(() => {
    send.mockReset()
    setPredictionEnabled(true)
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    mount()
    act(() => input.focus())
  })

  function mount(session?: string, loading = false, runtimeId?: string) {
    act(() =>
      root.render(
        <Composer
          key={session}
          predictionSessionId={session}
          predictionRuntimeId={runtimeId}
          loading={loading}
          busy={false}
          model="auto"
          effort="medium"
          modelsByProvider={new Map()}
          providers={[]}
          reasoningLevels={['medium']}
          fast={false}
          fastSupported={false}
          fastAvailable={false}
          imageInputSupported
          skills={[]}
          onModelChange={vi.fn()}
          onEffortChange={vi.fn()}
          onFastChange={vi.fn()}
          onSend={send}
          onStop={vi.fn()}
        />,
      ),
    )
    const textarea = host.querySelector('textarea')
    if (!textarea) throw new Error('Composer did not mount its textarea')
    input = textarea
  }

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    setPredictionEnabled(false)
    window.localStorage.removeItem('aio.prediction.enabled')
  })

  function begin(runtime = 'active', session?: string) {
    let id: string | undefined
    act(() => {
      id = predictionCommand(runtime, session).predictionId
    })
    expect(id).toBeTruthy()
    return { runtime, id }
  }

  function finish({ runtime, id }: ReturnType<typeof begin>, item: Prediction) {
    const content = `Done\n[AIO prediction ${id}] ${JSON.stringify(item)}`
    act(() =>
      observePrediction(runtime, {
        type: 'agent_end',
        messages: [{ role: 'assistant', content, stopReason: 'stop' }],
      }),
    )
  }

  function key(key: string) {
    const event = new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      input.dispatchEvent(event)
    })
    return event.defaultPrevented
  }

  function edit(value: string) {
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      if (!setter) throw new Error('Missing native textarea setter')
      setter.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  it('routes simultaneous background turns to their original session across remounts', () => {
    const a = predictionSession('pi', '/repo', 'a.jsonl')
    const b = predictionSession('pi', '/repo', 'b.jsonl')
    mount(a)
    const first = begin('one', a)
    mount(b)
    const second = begin('two', b)
    act(() => input.focus())
    finish(first, { type: 'text', value: 'only A' })
    expect(input.value).toBe('')
    finish(second, { type: 'text', value: 'only B' })
    expect(input.value).toBe('only B')
    mount(a, true)
    mount(a)
    expect(document.activeElement).not.toBe(input)
    expect(key('Tab')).toBe(false)
    act(() => input.focus())
    expect(input.value).toBe('only A')
    expect(key('Tab')).toBe(false)
    expect(input.value).toBe('only A')
    mount(b)
    act(() => input.focus())
    expect(input.value).toBe('')
    finish(begin('two', b), { type: 'text', value: 'only B' })
    expect(key('Escape')).toBe(true)
    for (const session of [a, b]) {
      mount(session)
      act(() => input.focus())
      expect(input.value).toBe('')
    }
    expect(send).not.toHaveBeenCalled()
  })

  it('fills an unfocused composer without moving focus or submitting', () => {
    const other = host.appendChild(document.createElement('button'))
    act(() => other.focus())
    finish(begin(), { type: 'text', value: 'Review' })
    expect(input.value).toBe('Review')
    expect(document.activeElement).toBe(other)
    expect(send).not.toHaveBeenCalled()
  })

  it('does not fill during composition or replay after composition ends', () => {
    const pending = begin()
    act(() => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    })
    finish(pending, { type: 'text', value: 'Review' })
    expect(input.value).toBe('')
    act(() => {
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    })
    expect(input.value).toBe('')
    expect(send).not.toHaveBeenCalled()
  })

  it('leaves focus at the new destination when a send finishes', async () => {
    let resolve!: () => void
    send.mockReturnValueOnce(
      new Promise<void>((done) => {
        resolve = done
      }),
    )
    edit('send this')
    await act(async () => {
      key('Enter')
    })
    const other = host.appendChild(document.createElement('button'))
    act(() => other.focus())
    await act(async () => resolve())
    expect(document.activeElement).toBe(other)
  })

  it('invalidates a cached turn if a different runtime takes over the same file', () => {
    mount('one', false, 'old')
    finish(begin('old', 'one'), { type: 'text', value: 'Review' })
    mount('one', false, 'new')
    act(() => input.focus())
    expect(input.value).toBe('')
    mount('one', false, 'old')
    expect(input.value).toBe('')
  })

  it('forgets closed background runtimes', () => {
    mount('one')
    finish(begin('r', 'one'), { type: 'text', value: 'Review' })
    mount('two')
    act(() => observePrediction('r', { type: 'runtime_exit' }))
    mount('one')
    act(() => input.focus())
    expect(input.value).toBe('')
  })

  it('keeps an editable draft behind a modal and while the window is inactive', async () => {
    const modal = document.createElement('div')
    modal.setAttribute('aria-modal', 'true')
    await act(async () => {
      document.body.append(modal)
    })
    finish(begin(), { type: 'text', value: 'Review' })
    expect(ghost()).toBeNull()
    expect(key('Tab')).toBe(false)
    await act(async () => modal.remove())
    expect(input.value).toBe('Review')
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(ghost()).toBeNull()
    expect(key('Tab')).toBe(false)
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(key('Tab')).toBe(false)
    expect(input.value).toBe('Review')
    expect(send).not.toHaveBeenCalled()
  })

  it('replaces a visible suggestion on the next turn and sends only the explicitly edited draft on Enter', async () => {
    finish(begin(), { type: 'text', value: 'Review' })
    expect(input.value).toBe('Review')
    const next = begin()
    expect(input.value).toBe('')
    expect(key('Tab')).toBe(false)
    finish(next, { type: 'text', value: 'Check changes' })
    expect(input.value).toBe('Check changes')
    expect(ghost()).toBeNull()
    expect(key('Tab')).toBe(false)
    expect(send).not.toHaveBeenCalled()
    edit('Check changes first')
    await act(async () => {
      key('Enter')
    })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0]).toBe('Check changes first')
  })

  it.each(['other', 'active'])('preserves the new turn after a late agent_end from runtime %s', (runtime) => {
    const old = begin(runtime)
    const next = begin()
    expect(next.id).not.toBe(old.id)
    finish(old, { type: 'text', value: 'Review' })
    expect(input.value).toBe('')
    finish(next, { type: 'text', value: 'New turn' })
    expect(input.value).toBe('New turn')
    expect(key('Tab')).toBe(false)
    expect(input.value).toBe('New turn')
    expect(send).not.toHaveBeenCalled()
  })

  it.each(
    [[], [{ role: 'assistant', content: 'Old answer' }]].map((messages) => ({
      messages,
    })),
  )('keeps the candidate pending across a superseded unframed end $messages', ({ messages }) => {
    begin()
    const next = begin()
    const content = `Done\n[AIO prediction ${next.id}] {"type":"text","value":"Review"}`
    act(() =>
      observePrediction(next.runtime, {
        type: 'message_end',
        message: { role: 'assistant', content },
      }),
    )
    act(() => observePrediction(next.runtime, { type: 'agent_end', messages }))
    expect(input.value).toBe('')
    act(() => observePrediction(next.runtime, { type: 'agent_end' }))
    expect(input.value).toBe('Review')
    expect(key('Tab')).toBe(false)
    expect(input.value).toBe('Review')
  })

  it.each(['window', 'textarea'])('restores visible and pending suggestions across %s blur and refocus', (target) => {
    function refocus() {
      act(() => {
        if (target === 'window') {
          window.dispatchEvent(new Event('blur'))
          window.dispatchEvent(new Event('focus'))
        } else {
          input.blur()
          input.focus()
        }
      })
    }
    finish(begin(), { type: 'text', value: 'Review' })
    expect(input.value).toBe('Review')
    refocus()
    expect(input.value).toBe('Review')
    const pending = begin()
    refocus()
    finish(pending, { type: 'text', value: 'Review' })
    expect(input.value).toBe('Review')
    expect(key('Escape')).toBe(true)
    expect(input.value).toBe('')
    expect(send).not.toHaveBeenCalled()
  })

  it('leaves Tab and Escape to the add-context menu even with an empty focused input', () => {
    finish(begin(), { type: 'text', value: 'Review' })
    expect(key('Escape')).toBe(true)
    act(() => host.querySelector<HTMLButtonElement>('[data-composer-menu-trigger]')?.click())
    expect(document.activeElement).toBe(input)
    expect(input.getAttribute('aria-expanded')).toBe('true')
    expect(input.value).toBe('')
    finish(begin(), { type: 'text', value: 'Ignored' })
    expect(ghost()).toBeNull()
    expect(key('Tab')).toBe(false)
    key('Escape')
    expect(host.querySelector('[role=listbox]')).toBeNull()
    expect(key('Tab')).toBe(false)
    expect(input.value).toBe('')
    expect(send).not.toHaveBeenCalled()
  })

  it('keeps slash command selection on Enter when a prediction arrives during filtering', () => {
    const pending = begin()
    edit('/rev')
    expect(host.querySelector('[role=option]')?.textContent).toContain('/review')
    finish(pending, { type: 'text', value: 'Review' })
    expect(ghost()).toBeNull()
    expect(key('Tab')).toBe(false)
    expect(input.value).toBe('/rev')
    expect(key('Enter')).toBe(true)
    expect(input.value).toBe('/review ')
    expect(host.querySelector('[role=listbox]')).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })
})
