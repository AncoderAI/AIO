// @vitest-environment jsdom

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HeadlessBotWorkspace } from '../../src/components/HeadlessBotWorkspace'
import { I18nProvider } from '../../src/lib/i18n'
import type { HeadlessProvider, HeadlessSession, HeadlessStartOptions } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const run = vi.fn((_options: HeadlessStartOptions) => new Promise(() => {}))
let container: HTMLDivElement
let root: Root

beforeEach(() => {
  localStorage.clear()
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  Object.defineProperty(window, 'prime', { configurable: true, value: { headless: { run } } })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  Reflect.deleteProperty(window, 'prime')
  run.mockClear()
  localStorage.clear()
})

const command = '/handoff omp finish the fix'
const botTab = { role: 'bot', tabId: 'tab', projectId: 'p', cwd: '/repo', botConversationId: 'logical' } as const
const session: HeadlessSession = {
  id: 'source', projectId: 'p', cwd: '/repo', title: 'source', updatedAt: '', role: 'bot',
  pluginId: 'codex', resume: 'source-token', botConversationId: 'logical',
  messages: [
    { role: 'user', text: 'Repair login' },
    { role: 'assistant', text: 'private intermediate output' },
    { role: 'user', text: 'Check cookies' },
    { role: 'assistant', text: 'Found stale cookie' },
  ],
}

async function switchProvider(available = false, source = session) {
  function Tab() {
    const [choice, setChoice] = useState<HeadlessProvider>('codex')
    return <HeadlessBotWorkspace {...botTab} choice={choice}
      initialSession={source} available={available || choice === 'codex'}
      onBotHandoff={setChoice} handoffProviders={['omp']} />
  }
  await act(async () => root.render(<I18nProvider preference="en"><Tab /></I18nProvider>))
  const input = container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, command)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => input.form!.requestSubmit())
  act(() => root.unmount())
}

async function restart(tabId = 'tab', cwd = '/repo', projectId = 'p', botConversationId = 'logical') {
  root = createRoot(container)
  await act(async () => root.render(<I18nProvider preference="en">
    <HeadlessBotWorkspace {...botTab} tabId={tabId} projectId={projectId} cwd={cwd} choice="omp"
      botConversationId={botConversationId} onBotHandoff={vi.fn()} handoffProviders={['codex']} />
  </I18nProvider>))
}

it('keeps a pending instruction and minimal context only for its exact handoff scope', async () => {
  await switchProvider()
  expect(JSON.stringify(localStorage)).not.toContain('private intermediate output')
  for (const args of [['other'], ['tab', '/other'], ['tab', '/repo', 'other'], ['tab', '/repo', 'p', 'other']]) {
    await restart(...args)
    expect(container.textContent).not.toContain('Repair login')
    expect(run).not.toHaveBeenCalled()
    act(() => root.unmount())
  }
  await restart()
  expect(run).toHaveBeenCalledTimes(1)
  expect(run.mock.calls[0][0]).toMatchObject({
    pluginId: 'omp', botConversationId: 'logical', botHandoffFrom: 'codex',
    prompt: expect.stringMatching(/Repair login[\s\S]*Found stale cookie[\s\S]*当前请求 ---\n\/handoff omp finish the fix$/),
  })
  expect(run.mock.calls[0][0].resume).toBeUndefined()
})

it('preserves the original goal across two handoffs with a restart before the last admission', async () => {
  await switchProvider(false, { ...session, messages: [
    { role: 'user', text: '[AIO Bot handoff] 来源：pi\n> 原始目标：Repair login\n> 助手：private intermediate output\n--- 当前请求 ---\nCheck cookies' },
    { role: 'assistant', text: 'Found stale cookie' },
  ] })
  expect(JSON.stringify(localStorage)).not.toContain('private intermediate output')
  await restart()
  expect(run.mock.calls[0][0].prompt).toMatch(/Repair login[\s\S]*Check cookies[\s\S]*Found stale cookie/)
  expect(container.textContent).not.toContain('[AIO Bot handoff]')
})

it('does not replay an instruction interrupted during admission', async () => {
  await switchProvider(true)
  expect(run).toHaveBeenCalledTimes(1)
  await restart()
  expect(run).toHaveBeenCalledTimes(1)
  expect(container.textContent).toContain(command)
})

it('discards temporary history once the target binds', async () => {
  await switchProvider()
  run.mockResolvedValueOnce({
    id: 'bound',
    result: Promise.resolve({ id: 'bound', pluginId: 'omp', status: 'completed', text: 'Done', resume: 'target' }),
  })
  await restart()
  expect(run).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(localStorage)).not.toContain('Repair login')
  expect(JSON.stringify(localStorage)).not.toContain('Found stale cookie')
})

it('requires reattachment even for an image-only pending entry', async () => {
  await switchProvider()
  const key = Object.keys(localStorage).find((key) => key.endsWith(':omp'))!
  const saved = JSON.parse(localStorage.getItem(key)!)
  saved.entries = [{ id: 'image', status: 'pending', text: '', attachmentNames: ['proof.png'] }]
  localStorage.setItem(key, JSON.stringify(saved))
  await restart()
  expect(run).not.toHaveBeenCalled()
  expect(container.textContent).toContain('Reattach files')
  expect(container.textContent).toContain('proof.png')
})

it.each(['quota-low', 'quota-exhausted', 'manual'])('ignores a legacy %s handoff on restart', async (reason) => {
  await switchProvider()
  const key = Object.keys(localStorage).find((key) => key.endsWith(':omp'))!
  const saved = JSON.parse(localStorage.getItem(key)!)
  saved.handoff.reason = reason
  localStorage.setItem(key, JSON.stringify(saved))
  await restart()
  expect(run).not.toHaveBeenCalled()
  expect(container.textContent).not.toContain('Handed off')
  expect(container.textContent).not.toContain('Repair login')
})
