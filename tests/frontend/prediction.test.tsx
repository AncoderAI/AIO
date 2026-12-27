// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/components/Composer'
import { HeadlessBotWorkspace } from '../../src/components/HeadlessBotWorkspace'
import { observePrediction, predictionCommand, readInputPredictionEnabled, readPredictionEnabled, setInputPredictionEnabled, setPredictionEnabled } from '../../src/lib/prediction'
import type { HeadlessJob, HeadlessStartOptions } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('prediction in focused composers', () => {
  let root: Root
  let host: HTMLDivElement
  const send = vi.fn()
  const input = () => host.querySelector('textarea')!
  const key = (key: string, options: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
    act(() => { input().dispatchEvent(event) })
    return event.defaultPrevented
  }
  function type(value: string, cursor = value.length) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), value)
      input().setSelectionRange(cursor, cursor)
      input().dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  beforeEach(() => {
    window.localStorage.clear()
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    send.mockReset()
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    Reflect.deleteProperty(window, 'prime')
    window.localStorage.clear()
    vi.useRealTimers()
  })
  function ordinary() {
    act(() => root.render(<main className="conversation-pane"><div className="transcript__inner" />
      <Composer busy={false} model="auto" effort="medium" modelsByProvider={new Map()}
        providers={[]} reasoningLevels={['medium']} fast={false} fastSupported={false} fastAvailable={false}
        imageInputSupported skills={[]} onModelChange={vi.fn()} onEffortChange={vi.fn()} onFastChange={vi.fn()}
        onSend={send} onStop={vi.fn()} /></main>))
    act(() => { input().focus() })
  }
  function answer(item: unknown) {
    act(() => {
      const { predictionId } = predictionCommand('runtime')
      const content = 'answer\n[AIO prediction ' + predictionId + '] ' + JSON.stringify(item)
      observePrediction('runtime', { type: 'message_end', message: { role: 'assistant', content } })
      observePrediction('runtime', { type: 'agent_end' })
    })
  }
  it.each(['false', '', '1', 'TRUE'])('keeps stored %j off for either switch', (value) => {
    localStorage.setItem('aio.prediction.input', value)
    expect(readPredictionEnabled()).toBe(true)
    expect(readInputPredictionEnabled()).toBe(false)
    localStorage.removeItem('aio.prediction.input')
    localStorage.setItem('aio.prediction.enabled', value)
    expect(readPredictionEnabled()).toBe(false)
    expect(readInputPredictionEnabled()).toBe(false)
    expect(predictionCommand('runtime')).toEqual({})
  })

  it('keeps predictions off when storage cannot be read', () => {
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    try {
      expect(readPredictionEnabled()).toBe(false)
      expect(readInputPredictionEnabled()).toBe(false)
    } finally {
      read.mockRestore()
    }
  })

  it('updates immediately and accepts only editable text', () => {
    setPredictionEnabled(false)
    ordinary()
    expect(readPredictionEnabled()).toBe(false)
    expect(predictionCommand('runtime')).toEqual({})
    act(() => setPredictionEnabled(true))
    answer({ type: 'text', value: '请检查' })
    expect(host.querySelector('.prediction-ghost')).toBeNull()
    expect(input().value).toBe('请检查')
    expect(key('Tab', { isComposing: true })).toBe(false)
    expect(key('Tab', { shiftKey: true })).toBe(false)
    expect(key('Tab')).toBe(false)
    expect(input().value).toBe('请检查')
    expect(send).not.toHaveBeenCalled()
  })
  it('keeps Windows multiline suggestions dismissible after an IME cancellation', () => {
    setPredictionEnabled(true)
    ordinary()
    answer({ type: 'text', value: 'One.\r\nTwo.' })
    expect(input().value).toBe('One.\nTwo.')
    expect(input().selectionEnd).toBe(input().value.length)
    act(() => { input().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })) })
    type('中')
    type('One.\nTwo.')
    act(() => { input().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })) })
    expect(key('Escape')).toBe(true)
    expect(input().value).toBe('')
  })
  it('selects the suggested prompt for replacement and removes only untouched text when disabled', () => {
    setPredictionEnabled(true)
    ordinary()
    answer({ type: 'text', value: 'One.\nTwo.' })
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, input().value.length])
    act(() => setPredictionEnabled(false))
    expect(input().value).toBe('')
    act(() => setPredictionEnabled(true))
    answer({ type: 'text', value: 'Review' })
    type('My own words')
    act(() => setPredictionEnabled(false))
    expect(input().value).toBe('My own words')
    expect(send).not.toHaveBeenCalled()
  })
  it.each([
    { type: 'git' }, { type: 'info', value: 'Note' },
    { type: 'directory', path: 'src' }, { type: 'file', path: 'src/App.tsx' },
  ])('ignores legacy $type results without consuming Tab', (item) => {
    setPredictionEnabled(true)
    ordinary()
    answer({ type: 'text', value: 'Previous' })
    expect(input().value).toBe('Previous')
    answer(item)
    expect(host.querySelector('.prediction-info, .prediction-card, .prediction-ghost')).toBeNull()
    expect(key('Tab')).toBe(false)
    expect(input().value).toBe('')
    expect(send).not.toHaveBeenCalled()
  })
  it('discards failed, wrong-runtime and edited turns without reappearing on focus', () => {
    setPredictionEnabled(true)
    ordinary()
    for (const reason of ['error', 'wrong-runtime', 'draft', 'switch']) {
      act(() => {
        const { predictionId } = predictionCommand('runtime')
        const content = 'answer\n[AIO prediction ' + predictionId + '] {"type":"text","value":"Review"}'
        if (reason === 'draft') { type('修改'); type('') }
        if (reason === 'switch') { setPredictionEnabled(false); setPredictionEnabled(true) }
        observePrediction(reason === 'wrong-runtime' ? 'other' : 'runtime', {
          type: 'agent_end', messages: [{ role: 'assistant', content, stopReason: reason === 'error' ? 'error' : 'stop' }],
        })
      })
      expect(input().value, reason).toBe('')
    }
  })
  it.each(['bot', 'ordinary'] as const)('isolates %s completion, preserves suffix and ignores a late result', async (role) => {
    setPredictionEnabled(true)
    setInputPredictionEnabled(true)
    const predictInput = vi.fn().mockResolvedValueOnce('这次修改').mockResolvedValueOnce('的测试')
    const run = vi.fn(async (options: HeadlessStartOptions) => {
      const job: HeadlessJob = {
        id: 'job', projectId: 'p', cwd: '/repo', pluginId: 'claude', status: role === 'bot' ? 'idle' : 'completed',
        text: 'done', predictionId: options.predictionId, prediction: { type: 'text', value: 'Review' }, inputPredictionAvailable: true,
      }
      return { id: 'job', result: Promise.resolve(job), cancel: vi.fn() }
    })
    Object.defineProperty(window, 'prime', { configurable: true, value: { headless: { run, predictInput } } })
    const render = (visible: boolean) => act(async () => root.render(<HeadlessBotWorkspace visible={visible} projectId="p" cwd="/repo" choice="claude" role={role} />))
    await render(true)
    act(() => { input().focus() })
    type('任务')
    await act(async () => { input().closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(run.mock.calls[0][0].prompt).toBe('任务')
    expect(input().value).toBe('Review')
    expect(key('Escape')).toBe(true)
    expect(input().value).toBe('')
    vi.useFakeTimers()
    type('请检查。', 3)
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    expect(predictInput).toHaveBeenCalledWith('job', '请检查。', 3)
    expect(input().value).toBe('请检查。')
    await render(false)
    await render(true)
    expect(key('Tab')).toBe(false)
    act(() => input().focus())
    expect(input().selectionStart).toBe(3)
    expect(host.querySelector('.prediction-ghost')).toBeTruthy()
    expect(predictInput).toHaveBeenCalledTimes(1)
    expect(key('Tab')).toBe(true)
    expect(input().value).toBe('请检查这次修改。')
    expect(input().selectionStart).toBe(7)
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    expect(predictInput).toHaveBeenCalledTimes(2)
    key('Escape')
    expect(input().value).toBe('请检查这次修改。')
    let resolve!: (value: string) => void
    predictInput.mockReturnValueOnce(new Promise<string>((done) => { resolve = done }))
    type('新的')
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    key('Escape')
    await act(async () => resolve('迟到'))
    expect(host.querySelector('.prediction-ghost')).toBeNull()
    expect(run).toHaveBeenCalledTimes(1)
  })
})
