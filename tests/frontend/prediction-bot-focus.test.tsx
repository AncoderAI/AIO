// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HeadlessBotWorkspace } from '../../src/components/HeadlessBotWorkspace'
import { setPredictionEnabled } from '../../src/lib/prediction'
import type { HeadlessJob, HeadlessStartOptions } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
let outside: HTMLButtonElement
let finish: (job: HeadlessJob) => void
const role = 'bot'
const suggestion = 'Review the changes in A'
const run = vi.fn(async (_options: HeadlessStartOptions) => ({
  id: `job-${run.mock.calls.length}`,
  result: new Promise<HeadlessJob>((resolve) => {
    finish = resolve
  }),
  cancel: vi.fn(),
}))
const predictInput = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('prime', {
    headless: { run, predictInput },
  })
  setPredictionEnabled(true)
  outside = document.body.appendChild(document.createElement('button'))
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  outside.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  localStorage.clear()
})

async function show(active: string) {
  await act(async () =>
    root.render(
      ['a', 'b'].map((id) => <HeadlessBotWorkspace key={id} tabId={id} projectId="p" cwd="/repo" choice="claude" role={role} botConversationId={id} visible={active === id} botPicker={null} />),
    ),
  )
}

function input() {
  const field = host.querySelector('textarea')
  if (!field) throw new Error('Missing visible Bot composer')
  return field
}

function edit(value: string) {
  const field = input()
  act(() => {
    field.focus()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function start() {
  await show('a')
  edit('task')
  await act(async () => input().form?.requestSubmit())
  expect(run).toHaveBeenCalledOnce()
  expect(run.mock.calls[0][0].predictionId).toBeTruthy()
}

async function complete(botConversationId = 'a') {
  await act(async () =>
    finish({
      id: `job-${run.mock.calls.length}`,
      projectId: 'p',
      cwd: '/repo',
      pluginId: 'claude',
      role,
      botConversationId,
      status: 'idle',
      text: 'done',
      predictionId: run.mock.lastCall?.[0].predictionId,
      prediction: { type: 'text', value: suggestion },
      inputPredictionAvailable: true,
    }),
  )
}

function press(key: string) {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
  })
  act(() => {
    input().dispatchEvent(event)
  })
  return event.defaultPrevented
}

function ghost() {
  return document.querySelector('.prediction-ghost')?.textContent
}

function expectNoReplay() {
  expect(run).toHaveBeenCalledOnce()
  expect(predictInput).not.toHaveBeenCalled()
}

it('restores a background result only in its original Bot without stealing focus or replaying it', async () => {
  await start()
  act(() => outside.focus())
  await show('b')
  act(() => input().focus())
  const other = input()
  await complete()
  expect(document.activeElement).toBe(other)
  expect(ghost()).toBeUndefined()
  expect(press('Tab')).toBe(false)
  expect(other.value).toBe('')

  vi.useFakeTimers()
  act(() => outside.focus())
  await show('a')
  expect(document.activeElement).toBe(outside)
  expect(press('Tab')).toBe(false)
  expect(input().value).toBe(suggestion)
  act(() => input().focus())
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500)
  })
  vi.useRealTimers()
  expectNoReplay()
  expect(input().value).toBe(suggestion)
  expect(press('Tab')).toBe(false)
  expect(ghost()).toBeUndefined()
  await show('b')
  await show('a')
  act(() => input().focus())
  expect(ghost()).toBeUndefined()
  expect(press('Tab')).toBe(false)
  expectNoReplay()
})

it('retains a turn across window blur and permanently dismisses the restored candidate on Escape', async () => {
  await start()
  act(() => {
    window.dispatchEvent(new Event('blur'))
  })
  await complete()
  act(() => {
    window.dispatchEvent(new Event('focus'))
  })
  expect(input().value).toBe(suggestion)
  expect(press('Escape')).toBe(true)
  await show('b')
  await show('a')
  act(() => input().focus())
  expect(ghost()).toBeUndefined()
  expect(press('Tab')).toBe(false)
  expect(input().value).toBe('')
  expectNoReplay()
})

it('rejects a result tagged with a different Bot conversation', async () => {
  await start()
  await complete('b')
  for (const id of ['a', 'b', 'a']) {
    await show(id)
    act(() => input().focus())
    expect(ghost()).toBeUndefined()
    expect(press('Tab')).toBe(false)
    expect(input().value).toBe('')
  }
  expectNoReplay()
})

it('accepts a foreground result once and never restores it after clearing the draft', async () => {
  await start()
  await complete()
  expect(input().value).toBe(suggestion)
  expect(press('Tab')).toBe(false)
  expect(ghost()).toBeUndefined()
  edit(suggestion.slice(0, -1))
  edit('')
  await show('b')
  await show('a')
  act(() => input().focus())
  expect(press('Tab')).toBe(false)
  expect(input().value).toBe('')
  expectNoReplay()
})

it('discards a candidate after typing even when the draft becomes empty again', async () => {
  await start()
  await complete()
  expect(input().value).toBe(suggestion)
  edit('my own follow-up')
  edit('')
  act(() => outside.focus())
  act(() => input().focus())
  expect(ghost()).toBeUndefined()
  expect(press('Tab')).toBe(false)
  expect(input().value).toBe('')
  expectNoReplay()
})

it.each(['Escape', 'close'])('does not restore a foreground candidate after %s', async (reason) => {
  await start()
  await complete()
  expect(input().value).toBe(suggestion)
  if (reason === 'Escape') expect(press('Escape')).toBe(true)
  else await act(async () => root.render(null))
  await show('b')
  await show('a')
  act(() => input().focus())
  expect(ghost()).toBeUndefined()
  expect(press('Tab')).toBe(false)
  expect(input().value).toBe('')
  expectNoReplay()
})

it('does not revive the previous suggestion while a new turn is pending', async () => {
  await start()
  await complete()
  expect(input().value).toBe(suggestion)
  edit('second task')
  await act(async () => input().form?.requestSubmit())
  expect(run).toHaveBeenCalledTimes(2)
  expect(run.mock.calls[1][0].predictionId).toBeTruthy()
  expect(run.mock.calls[1][0].predictionId).not.toBe(run.mock.calls[0][0].predictionId)
  await show('b')
  await show('a')
  act(() => input().focus())
  expect(ghost()).toBeUndefined()
  expect(press('Tab')).toBe(false)
  expect(input().value).toBe('')
  await complete()
  expect(run).toHaveBeenCalledTimes(2)
})

it('keeps an existing suggestion through composer blur without accepting an unfocused Tab', async () => {
  await start()
  await complete()
  expect(input().value).toBe(suggestion)
  act(() => outside.focus())
  expect(press('Tab')).toBe(false)
  expect(input().value).toBe(suggestion)
  expect(document.activeElement).toBe(outside)
  act(() => input().focus())
  expect(input().value).toBe(suggestion)
  expect(press('Tab')).toBe(false)
  expect(ghost()).toBeUndefined()
  expectNoReplay()
})

it.each(['typing', 'cleared', 'composition'])('protects user input during a pending Bot turn (%s)', async (mode) => {
  await start()
  if (mode === 'composition') {
    act(() => {
      input().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    })
  } else {
    edit('my draft')
    if (mode === 'cleared') edit('')
  }
  await complete()
  expect(input().value).toBe(mode === 'typing' ? 'my draft' : '')
  expectNoReplay()
})

it('leaves edited text alone even when the user restores the original wording', async () => {
  await start()
  await complete()
  edit(`${suggestion}!`)
  edit(suggestion)
  press('Escape')
  expect(input().value).toBe(suggestion)
  expectNoReplay()
})
it('discards the prior prediction when queued work begins', async () => {
  await start()
  edit('next task')
  await act(async () => input().form?.requestSubmit())
  await complete()
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
  expect(input().value).toBe('')
  await complete()
  expect(input().value).toBe(suggestion)
})
