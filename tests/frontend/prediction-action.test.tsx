// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HeadlessBotWorkspace } from '../../src/components/HeadlessBotWorkspace'
import { setInputPredictionEnabled, setPredictionEnabled } from '../../src/lib/prediction'
import type { HeadlessJob, HeadlessStartOptions } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
let input: HTMLTextAreaElement
const action = vi.fn()
const predictInput = vi.fn()
const predictAfterAction = vi.fn()
const render = (effort = 'medium', visible = true) => act(async () => root.render(
  <HeadlessBotWorkspace visible={visible} projectId="p" cwd="/repo" choice="codex" codexReasoningEffort={effort} onPredictionAction={action} />,
))

beforeEach(() => {
  localStorage.clear()
  setPredictionEnabled(true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  action.mockReset()
  predictInput.mockReset()
  predictAfterAction.mockReset()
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

function pendingReceipt() {
  let resolve!: (success: boolean) => void
  const promise = new Promise<boolean>((done) => { resolve = done })
  return { promise, resolve }
}

async function press(key = 'Tab') {
  await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
}

async function start(overrides: Partial<HeadlessJob> = {}) {
  const run = async (options: HeadlessStartOptions) => {
    const job: HeadlessJob = {
      id: 'job', projectId: 'p', cwd: '/repo', pluginId: 'codex', status: 'completed', text: 'done',
      predictionId: options.predictionId, prediction: { type: 'git' }, inputPredictionAvailable: true, ...overrides,
    }
    return { id: 'job', result: Promise.resolve(job), cancel: vi.fn() }
  }
  vi.stubGlobal('prime', { headless: { run, predictInput, predictAfterAction } })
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

it('chains one isolated request per successful Tab without draft permission', async () => {
  const file = { type: 'file', path: 'src/App.tsx' }
  predictAfterAction.mockResolvedValueOnce(file).mockResolvedValueOnce({ type: 'text', value: 'review' })
  const receipt = pendingReceipt()
  action.mockReturnValueOnce(receipt.promise).mockResolvedValueOnce(true)
  await start()
  await press()
  expect(action).toHaveBeenCalledExactlyOnceWith({ type: 'git' })
  expect(predictAfterAction).not.toHaveBeenCalled()
  await act(async () => receipt.resolve(true))
  expect(predictAfterAction).toHaveBeenCalledExactlyOnceWith('job', { type: 'git' })
  await press()
  expect(predictAfterAction).toHaveBeenNthCalledWith(2, 'job', file)
  await press()
  expect(input.value).toBe('review')
  expect(predictAfterAction).toHaveBeenCalledTimes(2)
  expect(predictInput).not.toHaveBeenCalled()
})

it.each(['failed', 'escape', 'blur', 'effort', 'disabled', 'unsupported'])('drops %s navigation', async (reason) => {
  const receipt = pendingReceipt()
  action.mockReturnValueOnce(receipt.promise)
  await start(reason === 'unsupported' ? { inputPredictionAvailable: false } : {})
  await press()
  expect(action).toHaveBeenCalledOnce()
  if (reason === 'escape') await press('Escape')
  if (reason === 'blur') act(() => input.blur())
  if (reason === 'effort') await render('high')
  if (reason === 'disabled') act(() => setPredictionEnabled(false))
  await act(async () => receipt.resolve(reason !== 'failed'))
  expect(predictAfterAction).not.toHaveBeenCalled()
})

it.each([
  { id: 'other' }, { projectId: 'q' }, { pluginId: 'claude' }, { cwd: '/other' },
  { predictionId: 'other' }, { status: 'cancelled' }, { status: 'failed' }, { role: 'bot' }, { botConversationId: 'foreign' },
] satisfies Partial<HeadlessJob>[])('rejects mismatched or unsuccessful final %j for both paths', async (override) => {
  setInputPredictionEnabled(true)
  await start(override)
  expect(host.querySelector('.prediction-card')).toBeNull()
  await press()
  vi.useFakeTimers()
  type('draft')
  await act(async () => { await vi.advanceTimersByTimeAsync(450) })
  expect(predictInput).not.toHaveBeenCalled()
  expect(predictAfterAction).not.toHaveBeenCalled()
})

it('ignores a late reply after a scope switch even when the old effort is restored', async () => {
  let resolve!: (value: unknown) => void
  action.mockResolvedValueOnce(true)
  predictAfterAction.mockReturnValueOnce(new Promise((done) => { resolve = done }))
  await start()
  await press()
  expect(predictAfterAction).toHaveBeenCalledOnce()
  await render('high')
  await render()
  await act(async () => resolve({ type: 'git' }))
  expect(host.querySelector('.prediction-card')).toBeNull()
})

it('invalidates the suggestion and draft job on effort changes', async () => {
  setInputPredictionEnabled(true)
  await start()
  expect(host.querySelector('.prediction-card')).toBeTruthy()
  await render('high')
  expect(host.querySelector('.prediction-card')).toBeNull()
  vi.useFakeTimers()
  type('draft')
  await act(async () => { await vi.advanceTimersByTimeAsync(450) })
  expect(predictInput).not.toHaveBeenCalled()
})
