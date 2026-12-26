// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HeadlessBotWorkspace } from '../../src/components/HeadlessBotWorkspace'
import { HeadlessWorkspaceTabs } from '../../src/components/HeadlessWorkspaceTabs'
import { I18nProvider } from '../../src/lib/i18n'
import { setInputPredictionEnabled, setPredictionEnabled } from '../../src/lib/prediction'
import type { HeadlessSession, HeadlessStartOptions } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
const predictInput = vi.fn(async () => ' next')
const session: HeadlessSession = {
  id: 'history-a', projectId: 'project', cwd: '/repo', pluginId: 'claude', title: 'Chat',
  updatedAt: '2026-01-01', resume: 'resume-a', messages: [{ role: 'user', text: 'hello' }],
}

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  setPredictionEnabled(true)
  setInputPredictionEnabled(true)
  predictInput.mockClear()
  const run = async ({ predictionId }: HeadlessStartOptions) => ({
    id: 'job', cancel: async () => true,
    result: Promise.resolve({
      id: 'job', status: 'completed', projectId: 'project', cwd: '/repo', pluginId: 'claude',
      resume: 'resume-a', text: 'done', predictionId, inputPredictionAvailable: true, prediction: { type: 'git' },
    }),
  })
  Object.defineProperty(window, 'prime', { configurable: true, value: { headless: { run, predictInput } } })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
  Reflect.deleteProperty(window, 'prime')
  window.localStorage.clear()
})

async function render(initialSession?: HeadlessSession, botConversationId?: string) {
  await act(async () => root.render(<I18nProvider preference="en">
    <HeadlessBotWorkspace tabId="tab" projectId="project" cwd="/repo" choice="claude"
      role={botConversationId ? 'bot' : 'ordinary'} botConversationId={botConversationId}
      initialSession={initialSession} botPicker={null} onPredictionAction={() => Promise.resolve(true)}
      skills={[{ id: 'review', name: 'Review', description: '', kind: 'skill', location: 'project', path: '/review', enabled: true }]} />
  </I18nProvider>))
}

function edit(value: string) {
  const input = host.querySelector('textarea')
  if (!input) throw new Error('Missing draft input')
  act(() => {
    input.focus()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  return input
}

async function completeTurn(botConversationId?: string) {
  await render(undefined, botConversationId)
  const input = edit('hello')
  await act(async () => input.form?.requestSubmit())
  expect(host.querySelector('.prediction-card')).toBeTruthy()
}

it('keeps a candidate on first matching hydration and clears it on a different history row', async () => {
  await completeTurn()
  await render(session)
  expect(host.querySelector('.prediction-card')).toBeTruthy()
  await render({ ...session, id: 'history-b' })
  expect(host.querySelector('.prediction-card')).toBeNull()
})

it('keeps a matching Bot conversation and rejects another Bot with the same resume token', async () => {
  await completeTurn('bot-a')
  await render({ ...session, role: 'bot', botConversationId: 'bot-a' }, 'bot-a')
  expect(host.querySelector('.prediction-card')).toBeTruthy()
  await render({ ...session, role: 'bot', botConversationId: 'bot-b' }, 'bot-b')
  expect(host.querySelector('.prediction-card')).toBeNull()
})

it('drops the hydrated candidate when the history is removed', async () => {
  await completeTurn()
  await render(session)
  await render()
  expect(host.querySelector('.prediction-card')).toBeNull()
})

it('rejects first hydration with a different resume token', async () => {
  await completeTurn()
  await render({ ...session, resume: 'resume-b' })
  expect(host.querySelector('.prediction-card')).toBeNull()
})

it('stops draft completion while Tab belongs to the skill picker', async () => {
  await completeTurn()
  vi.useFakeTimers()
  edit('Please')
  await act(async () => { await vi.advanceTimersByTimeAsync(450) })
  expect(predictInput).toHaveBeenCalledTimes(1)
  const input = edit('Please /rev')
  expect(host.querySelector('[role="listbox"]')).toBeTruthy()
  await act(async () => { await vi.advanceTimersByTimeAsync(450) })
  expect(predictInput).toHaveBeenCalledTimes(1)
  expect(host.querySelector('.prediction-ghost')).toBeNull()
  act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })) })
  expect(host.querySelector('.slash-skill-chip')?.textContent).toContain('Review')
})

it('changes the prediction target when switching between two tabs without history', async () => {
  const tabs = ['a', 'b'].map((id, i) => ({
    id, projectId: id, cwd: `/repo/${id}`, ownerProjectId: 'project', sourceCwd: '/repo',
    provider: 'claude', ordinal: i + 1, branch: id,
  }))
  window.localStorage.setItem('aio.headless-workspace-tabs.v1', JSON.stringify({
    version: 1, scopes: { 'project\0/repo': { activeId: 'a', tabs } },
  }))
  const changed = vi.fn()
  await act(async () => root.render(<I18nProvider preference="en">
    <HeadlessWorkspaceTabs projectId="project" cwd="/repo" legacy={() => null} onPredictionScopeChange={changed} />
  </I18nProvider>))
  expect(host.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.title).toContain('/repo/a')
  const first = changed.mock.lastCall?.[0]
  expect(first).toBeTruthy()
  const other = host.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="false"]')
  if (!other) throw new Error('Missing second tab')
  await act(async () => other.click())
  expect(changed.mock.lastCall?.[0]).not.toBe(first)
})
