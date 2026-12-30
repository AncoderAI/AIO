// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HeadlessBotWorkspace } from '../../src/components/HeadlessBotWorkspace'
import { setInputPredictionEnabled, setPredictionEnabled } from '../../src/lib/prediction'
import * as protocol from '../../src/lib/prediction-protocol'
import type { HeadlessJob, HeadlessStartOptions } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
let input: HTMLTextAreaElement
const predictInput = vi.fn()
const render = (effort = 'medium', visible = true) => act(async () => root.render(
  <HeadlessBotWorkspace visible={visible} projectId="p" cwd="/repo" choice="codex" codexReasoningEffort={effort} />,
))

beforeEach(() => {
  localStorage.clear()
  setPredictionEnabled(true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  predictInput.mockReset()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  localStorage.clear()
})

function type(text: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    if (!setter) throw new Error('Missing textarea setter')
    setter.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function press(key = 'Tab') {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  await act(async () => { input.dispatchEvent(event) })
  return event.defaultPrevented
}

async function start(overrides: Partial<HeadlessJob> = {}) {
  const run = async (options: HeadlessStartOptions) => {
    const job: HeadlessJob = {
      id: 'job', projectId: 'p', cwd: '/repo', pluginId: 'codex', status: 'completed', text: 'done',
      predictionId: options.predictionId, prediction: { type: 'text', value: 'Review' }, inputPredictionAvailable: true, ...overrides,
    }
    return { id: 'job', result: Promise.resolve(job), cancel: vi.fn() }
  }
  vi.stubGlobal('prime', { headless: { run, predictInput } })
  await render()
  const textarea = host.querySelector('textarea')
  if (!textarea?.form) throw new Error('Missing composer')
  input = textarea
  act(() => input.focus())
  type('task')
  await act(async () => { input.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
}

it('restores an in-flight draft completion once, without starting requests from an unfocused input', async () => {
  setInputPredictionEnabled(true)
  await start()
  vi.useFakeTimers()
  let resolve!: (text: string) => void
  predictInput.mockReturnValueOnce(new Promise<string>((done) => { resolve = done }))
  type('draft')
  await act(async () => { await vi.advanceTimersByTimeAsync(400) })
  expect(predictInput).toHaveBeenCalledExactlyOnceWith('job', 'draft', 5)
  await render('medium', false)
  await act(async () => resolve(' suffix'))
  await render()
  input = host.querySelector('textarea')!
  expect(document.activeElement).not.toBe(input)
  await press()
  expect(input.value).toBe('draft')
  act(() => input.focus())
  expect(host.querySelector('.prediction-ghost')?.textContent).toBe('draft suffix')
  act(() => input.blur())
  type('unfocused')
  act(() => input.focus())
  await act(async () => { await vi.advanceTimersByTimeAsync(450) })
  expect(predictInput).toHaveBeenCalledTimes(1)
  expect(host.querySelector('.prediction-ghost')).toBeNull()
})

it.each([
  { type: 'git' }, { type: 'info', value: 'Note' },
  { type: 'directory', path: 'src' }, { type: 'file', path: 'src/App.tsx' },
] as const)('rejects legacy $type even with a permissive validator', async (prediction) => {
  const legacy: { validatePrediction(item: unknown): unknown } = protocol
  const validator = vi.spyOn(legacy, 'validatePrediction').mockReturnValueOnce(prediction)
  try {
    await start({ prediction: prediction as unknown as HeadlessJob['prediction'] })
    expect(validator).toHaveReturnedWith(prediction)
    expect(host.querySelector('.prediction-card, .prediction-info, .prediction-ghost')).toBeNull()
    expect(await press()).toBe(false)
    expect(input.value).toBe('')
  } finally {
    validator.mockRestore()
  }
})

it.each([
  { id: 'other' }, { projectId: 'q' }, { pluginId: 'claude' }, { cwd: '/other' },
  { predictionId: 'other' }, { status: 'cancelled' }, { status: 'failed' }, { role: 'bot' }, { botConversationId: 'foreign' },
] satisfies Partial<HeadlessJob>[])('rejects mismatched or unsuccessful final %j for both paths', async (override) => {
  setInputPredictionEnabled(true)
  await start(override)
  expect(host.querySelector('.prediction-ghost')).toBeNull()
  expect(input.value).toBe('')
  await press()
  vi.useFakeTimers()
  type('draft')
  await act(async () => { await vi.advanceTimersByTimeAsync(450) })
  expect(predictInput).not.toHaveBeenCalled()
})

it('ignores a late reply after a scope switch even when the old effort is restored', async () => {
  setInputPredictionEnabled(true)
  await start()
  vi.useFakeTimers()
  let resolve!: (value: string) => void
  predictInput.mockReturnValueOnce(new Promise<string>((done) => { resolve = done }))
  type('draft')
  await act(async () => { await vi.advanceTimersByTimeAsync(400) })
  expect(predictInput).toHaveBeenCalledOnce()
  await render('high')
  await render()
  await act(async () => resolve(' late'))
  expect(host.querySelector('.prediction-ghost')).toBeNull()
})

it('invalidates the suggestion and draft job on effort changes', async () => {
  setInputPredictionEnabled(true)
  await start()
  expect(input.value).toBe('Review')
  await render('high')
  expect(input.value).toBe('')
  expect(host.querySelector('.prediction-ghost')).toBeNull()
  vi.useFakeTimers()
  type('draft')
  await act(async () => { await vi.advanceTimersByTimeAsync(450) })
  expect(predictInput).not.toHaveBeenCalled()
})
