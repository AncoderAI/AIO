// @vitest-environment jsdom

import { act, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HeadlessWorkspaceTabs, type HeadlessWorkspaceTabsHandle } from '../../src/components/HeadlessWorkspaceTabs'
import { Sidebar } from '../../src/components/Sidebar'
import { SAMPLE_PROJECTS, SAMPLE_SESSIONS } from '../../src/lib/data'
import { I18nProvider } from '../../src/lib/i18n'
import { projectBotConversationId } from '../../src/lib/project-bot'
import type { HeadlessSession, HeadlessStartOptions } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const owner = { ...SAMPLE_PROJECTS[0], primaryFolder: '/primary' }
const id = projectBotConversationId(owner.id)
const storageKey = 'aio.headless-workspace-tabs.v1'
const tabs = createRef<HeadlessWorkspaceTabsHandle>()
const claim = vi.fn(async () => {})
const run = vi.fn(async (options: HeadlessStartOptions) => ({
  id: 'task', cancel: async () => true,
  result: Promise.resolve({ ...options, id: 'task', status: 'idle', text: 'Done' }),
}))
let root: Root
let container: HTMLDivElement

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  vi.stubGlobal('prime', { projects: { claimAgentWorktree: claim }, headless: { run } })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  localStorage.clear()
})

async function renderTabs(unavailable = false) {
  await act(async () => root.render(<I18nProvider preference="en">
    <HeadlessWorkspaceTabs ref={tabs} projectId={owner.id} projects={[owner]} cwd="/secondary"
      defaultProvider="omp" cliPlugins={unavailable ? [] : undefined} legacy={() => null} />
  </I18nProvider>))
}

async function send() {
  const input = container.querySelector<HTMLTextAreaElement>('[data-headless-tab] textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'hello')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => input.form!.requestSubmit())
}

const picker = () => container.querySelector<HTMLButtonElement>('[data-headless-tab] [data-testid="headless-new-bot"] button')!
const saved = () => JSON.parse(localStorage.getItem(storageKey)!).scopes[id].tabs[0]

it.each(['omp', 'claude'] as const)('keeps the saved Agent when hydrating %s history without inheriting a worktree or stale resume', async (pluginId) => {
  const session: HeadlessSession = {
    id: 'history', pluginId, projectId: owner.id, role: 'bot', botConversationId: id,
    title: 'History', cwd: '/old', updatedAt: '2026-12-01T00:00:00Z', messages: [],
  }
  Object.assign(window.prime!.headless!, { listSessions: async () => [session], readSession: async () => session })
  const tab = {
    id, role: 'bot', botConversationId: id, provider: 'omp', submitted: true, resume: 'stale',
    ownerProjectId: owner.id, projectId: 'isolated', cwd: '/isolated', sourceCwd: '/old',
    worktreeId: 'wt', branch: 'feature', sourceBranch: 'main',
  }
  localStorage.setItem(storageKey, JSON.stringify({ version: 1, scopes: {
    [id]: { activeId: id, detailActive: true, tabs: [tab] },
  } }))
  await renderTabs()
  expect(saved()).toMatchObject({ projectId: owner.id, cwd: '/primary', sourceCwd: '/primary' })
  for (const field of ['worktreeId', 'branch', 'sourceBranch', 'resume']) expect(saved()).not.toHaveProperty(field)
  await act(async () => tabs.current!.openProjectBot(owner.id, owner.primaryFolder))
  await send()
  expect(claim).not.toHaveBeenCalled()
  expect(run.mock.calls[0][0]).toMatchObject({ pluginId: 'omp', cwd: '/primary', projectId: owner.id, prompt: 'hello' })
  expect(run.mock.calls[0][0]).not.toHaveProperty('botHandoffFrom')
  expect(run.mock.calls[0][0]).not.toHaveProperty('worktreeId')
  expect(run.mock.calls[0][0].resume).toBeUndefined()
})

it('keeps the active Agent and its token when another Agent history is reopened', async () => {
  await renderTabs()
  const history: HeadlessSession = {
    id: 'first', pluginId: 'omp', projectId: owner.id, role: 'bot', botConversationId: id,
    title: 'History', cwd: '/primary', updatedAt: '2026-12-01T00:00:00Z',
    messages: [{ role: 'assistant', text: 'First answer' }], resume: 'old',
  }
  await act(async () => tabs.current!.restoreSession(history, owner.primaryFolder))
  await act(async () => tabs.current!.restoreSession({
    ...history, id: 'second', pluginId: 'claude', messages: [{ role: 'user', text: 'Other task' }], resume: 'other',
  }, owner.primaryFolder))
  await send()
  expect(run.mock.calls[0][0]).toMatchObject({ pluginId: 'omp', resume: 'old', prompt: 'hello' })
  expect(run.mock.calls[0][0]).not.toHaveProperty('botHandoffFrom')
  expect(container.textContent).not.toContain('Other task')
})

it('keeps the provider editable after rejection and locks it after acceptance', async () => {
  run.mockRejectedValueOnce(new Error('Rejected'))
  await renderTabs()
  await act(async () => tabs.current!.openProjectBot(owner.id, owner.primaryFolder))
  await send()
  expect(run).toHaveBeenCalledTimes(1)
  expect(picker().disabled).toBe(false)
  expect(saved().submitted).toBe(false)
  await send()
  expect(run).toHaveBeenCalledTimes(2)
  expect(picker().disabled).toBe(true)
  expect(saved().submitted).toBe(true)
})

it('does not lock a provider while the first input waits for availability', async () => {
  await renderTabs(true)
  await act(async () => tabs.current!.openProjectBot(owner.id, owner.primaryFolder))
  await send()
  expect(run).not.toHaveBeenCalled()
  expect(picker().disabled).toBe(false)
  expect(saved().submitted).toBe(false)
})

it('highlights only the Project Bot while ordinary session IDs are still active', async () => {
  const session = { ...SAMPLE_SESSIONS[0], projectId: owner.id }
  const noop = () => undefined
  await act(async () => root.render(<I18nProvider preference="en">
    <Sidebar projects={[owner]} sessions={[session]} activeProjectId={owner.id} activeView="session"
      expandedHistoryProjects={new Set([owner.id])} activeSessionId={session.id} activeHeadlessSessionId="other"
      headlessSessions={{ [owner.id]: [{ id: 'other', projectId: owner.id, pluginId: 'omp', cwd: '/primary',
        title: 'Other', updatedAt: '2026-12-01T00:00:00Z' }] }}
      activeProjectBotOwnerId={owner.id} onOpenProjectBot={noop}
      onSelectProject={noop} onNewSession={noop} onSelectSession={noop} onNavigate={noop}
      onAddProject={noop} onRemoveProject={noop} onOpenPalette={noop}
      onRenameSession={async () => undefined} onArchiveSession={async () => undefined} />
  </I18nProvider>))
  expect(container.querySelector('.session-row-wrap')).toBeTruthy()
  expect(container.querySelector('[data-headless-session-id="other"]')).toBeTruthy()
  const selected = container.querySelectorAll('.session-row.is-selected, .session-row-wrap.is-selected')
  expect(selected).toHaveLength(1)
  expect(selected[0].textContent).toContain('Project Bot')
})

function storeBot(overrides: Record<string, unknown>) {
  const tab = {
    id, botConversationId: id, role: 'bot', provider: 'omp', ownerProjectId: owner.id,
    projectId: owner.id, sourceCwd: owner.primaryFolder, cwd: owner.primaryFolder, ...overrides,
  }
  localStorage.setItem(storageKey, JSON.stringify({ version: 1, scopes: {
    [id]: { activeId: id, detailActive: true, tabs: [tab] },
  } }))
}

it('unlocks a stored bot and drops its token when history was deleted', async () => {
  storeBot({ submitted: true, resume: 'deleted' })
  Object.assign(window.prime!.headless!, { listSessions: async () => [], readSession: vi.fn() })
  await renderTabs()
  expect(picker().disabled).toBe(false)
  await send()
  expect(run.mock.calls[0][0].resume).toBeUndefined()
})

it('rejects a mismatched history response and retries without leaking another conversation', async () => {
  const history = { id: 'history', projectId: owner.id, role: 'bot', botConversationId: id,
    pluginId: 'omp', messages: [], resume: 'valid' }
  const readSession = vi.fn().mockResolvedValueOnce({ ...history, botConversationId: 'other', resume: 'wrong' })
    .mockResolvedValue(history)
  Object.assign(window.prime!.headless!, { listSessions: async () => [history], readSession })
  await renderTabs()
  await act(async () => tabs.current!.openProjectBot(owner.id, owner.primaryFolder))
  const retry = container.querySelector<HTMLButtonElement>('[role="alert"] button')
  expect(retry).toBeTruthy()
  expect(saved().resume).toBeUndefined()
  await act(async () => retry!.click())
  await send()
  expect(run.mock.calls[0][0].resume).toBe('valid')
})

it.each([owner.id, 'different-owner'])('ignores a worktree tab for %s stored under the reserved project bot key', async (ownerProjectId) => {
  storeBot({ id: 'ordinary', ownerProjectId, role: undefined, botConversationId: undefined, worktreeId: 'wrong' })
  await renderTabs()
  expect(claim).not.toHaveBeenCalled()
  await act(async () => tabs.current!.openProjectBot(owner.id, owner.primaryFolder))
  expect(picker().disabled).toBe(false)
})

it('loads Codex models from the bot primary folder and sends the selected model', async () => {
  storeBot({ provider: 'codex' })
  const listCodexModels = vi.fn(async () => [{ model: 'chosen', displayName: 'Chosen' }])
  Object.assign(window.prime!.headless!, { listCodexModels })
  await renderTabs()
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="headless-codex-model-picker"] button')!.click())
  expect(listCodexModels).toHaveBeenCalledWith(owner.primaryFolder)
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"], button')].find((item) => item.textContent?.includes('Chosen'))
  await act(async () => option!.click())
  await send()
  expect(run.mock.calls[0][0]).toMatchObject({ pluginId: 'codex', model: 'chosen' })
})
