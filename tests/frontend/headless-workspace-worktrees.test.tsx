// @vitest-environment jsdom

import { act, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, expect, it, vi } from 'vitest'
import { HeadlessWorkspaceTabs, type HeadlessWorkspaceTabsHandle } from '../../src/components/HeadlessWorkspaceTabs'
import { WORKTREE_NO_COMMITS_MESSAGE } from '../../src/lib/errors'
import { I18nProvider } from '../../src/lib/i18n'
import { headlessHistoryWorktree } from '../../src/lib/workspace'
import type { AgentWorktreeRecord, AgentWorktreeTrashEntry, AgentWorktreeTrashTab, HeadlessJob, HeadlessSession, HeadlessSessionSummary, HeadlessStartOptions } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

beforeEach(() => { window.localStorage.clear() })

it('lets the user continue a Project Bot assignment in the same ordinary Bot tab', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const listeners = new Set<(job: HeadlessJob) => void>()
  const session: HeadlessSession = { id: 'coding:thread', pluginId: 'codex', role: 'bot', resume: 'thread',
    botConversationId: 'conversation', projectId: 'source', cwd: '/tree', title: 'Migration', updatedAt: new Date().toISOString(), messages: [] }
  const run = vi.fn().mockResolvedValue({ id: 'next', result: new Promise(() => {}), cancel: async () => true })
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    headless: { run, listSessions: async () => [session], readSession: async () => session,
      onEvent: (listener: (job: HeadlessJob) => void) => { listeners.add(listener); return () => listeners.delete(listener) } },
  } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs
      projectId="source" cwd="/source" legacy={() => null} /></I18nProvider>))
    const job: HeadlessJob = { ...session, id: 'first', status: 'idle', text: 'done', projectBotCreated: true,
      projectBotName: 'Migration', projectId: 'child', ownerProjectId: 'source', worktreeId: 'tree' }
    await act(async () => { for (const listener of listeners) { listener(job); listener(job) } })
    expect(container.querySelectorAll('.headless-workspace-tab__close')).toHaveLength(1)
    await act(async () => container.querySelector<HTMLButtonElement>('.headless-workspace-tab button')!.click())
    await submitPrompt(container, 'continue migration')
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][0]).toMatchObject({ projectId: 'child', cwd: '/tree', role: 'bot', resume: 'thread',
      worktreeId: 'tree', botConversationId: 'conversation', prompt: 'continue migration' })
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

it.each(['switch', 'dirty', 'offline', 'trash-failed', 'agent'] as const)('changes a Bot base safely (%s)', async scenario => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const old = { id: 'old', cwd: '/old', projectId: 'first', branch: 'aio/session/old', createdFrom: 'origin/main',
    status: 'ready', dirty: scenario === 'dirty', changeCount: 0 }
  const target = { id: 'new', cwd: '/new', projectId: 'second', branch: 'aio/session/new', createdFrom: 'origin/release' }
  const create = vi.fn().mockResolvedValueOnce(old)
  if (scenario === 'offline') create.mockRejectedValueOnce(new Error('offline'))
  else create.mockResolvedValueOnce(target)
  const trash = vi.fn(async () => scenario !== 'trash-failed')
  const discard = vi.fn(async () => true)
  const run = vi.fn(async () => ({
    id: 'job', cancel: async () => true, result: Promise.resolve({
      id: 'job', status: 'idle', text: 'AIO_REPLACE_WORKTREE release', pluginId: 'codex', role: 'bot',
    }),
  }))
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    headless: { run }, projects: { createAgentWorktree: create, listAgentWorktrees: async () => [old],
      trashAgentWorktree: trash, discardAgentWorktree: discard },
  } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" branch="topic" legacy={() => null}
    /></I18nProvider>))
    await act(async () => ref.current?.openTab('codex', 'bot'))
    await submitPrompt(container, '/worktree main')
    expect(create).toHaveBeenCalledOnce()
    await submitPrompt(container, scenario === 'agent' ? '改为基于 release 分支创建工作树' : '/worktree release')
    const changed = scenario === 'switch' || scenario === 'agent'
    expect(container.querySelector('[data-worktree-id]')?.getAttribute('data-worktree-id')).toBe(changed ? 'new' : 'old')
    expect(create).toHaveBeenCalledTimes(scenario === 'dirty' ? 1 : 2)
    if (scenario !== 'dirty') expect(create).toHaveBeenLastCalledWith('/source', expect.objectContaining({ baseBranch: 'release' }))
    expect(trash).toHaveBeenCalledTimes(changed || scenario === 'trash-failed' ? 1 : 0)
    if (changed) expect(trash).toHaveBeenCalledWith('/source', 'old', expect.objectContaining({ cwd: '/old', worktreeId: 'old' }))
    expect(discard).toHaveBeenCalledTimes(scenario === 'trash-failed' ? 1 : 0)
    expect(run).toHaveBeenCalledTimes(scenario === 'agent' ? 1 : 0)
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

function requestRun(pluginId: HeadlessStartOptions['pluginId'], baseBranch?: string) {
  const text = baseBranch ? `AIO_REQUEST_WORKTREE ${baseBranch}` : 'AIO_REQUEST_WORKTREE'
  return vi.fn().mockResolvedValueOnce({
    id: 'root-job', cancel: async () => true,
    result: Promise.resolve({ id: 'root-job', pluginId, role: 'bot', status: 'completed', text }),
  }).mockResolvedValue({ id: 'tree-job', result: new Promise(() => {}), cancel: async () => true })
}

async function submitPrompt(container: HTMLElement, text: string) {
  const input = container.querySelector<HTMLTextAreaElement>('[data-headless-tab]:not([hidden]) textarea')
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  const form = input?.form
  if (!input || !form || !setValue) throw new Error('Missing active Bot composer')
  await act(async () => {
    setValue.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => form.requestSubmit())
  return input
}

it.each([
  ['en', 'release/current', 'Worktree created from release/current'],
  ['zh-CN', undefined, '已从 abcdef01 创建工作树'],
] as const)('shows the new Bot worktree source once in the conversation only after creation (%s)', async (locale, baseBranch, message) => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const pending = deferred<Partial<AgentWorktreeRecord>>()
  const create = vi.fn(() => pending.promise)
  const run = requestRun('codex', baseBranch)
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    headless: { run }, projects: { createAgentWorktree: create },
  } })
  try {
    await act(async () => root.render(<I18nProvider preference={locale}><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/linked" branch="linked-topic" legacy={() => null}
    /></I18nProvider>))
    await act(async () => ref.current!.openTab('codex', 'bot'))
    expect(create).not.toHaveBeenCalled()
    const prompt = baseBranch ? `make changes from ${baseBranch}` : 'make changes'
    const input = await submitPrompt(container, prompt)
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][0]).toMatchObject({ projectId: 'source', cwd: '/linked', role: 'bot' })
    expect(create).toHaveBeenCalledExactlyOnceWith('/linked', {
      kind: 'headless', agent: 'codex', role: 'bot', ...(baseBranch ? { baseBranch } : {}),
    })
    expect(container.textContent).not.toContain(message)
    await act(async () => pending.resolve({
      id: 'tree', projectId: 'grant', cwd: '/tree', branch: 'aio/session/codex-bot-12345678',
      baseCommit: '98765432'.repeat(5), targetBranch: 'main', createdFrom: baseBranch ?? 'abcdef01',
    }))
    expect(container.querySelector('textarea')).toBe(input)
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[1][0]).toMatchObject({
      projectId: 'grant', cwd: '/tree', worktreeId: 'tree', prompt,
      botConversationId: run.mock.calls[0][0].botConversationId,
    })
    expect(run.mock.calls[1][0].botHandoffFrom).toBeUndefined()
    expect(run.mock.calls[1][0].resume).toBeUndefined()
    const statuses = container.querySelectorAll('.headless-bot-workspace__messages.scroll-area [role="status"]')
    expect([...statuses].filter((status) => status.textContent === message)).toHaveLength(1)
    const composer = container.querySelector('.headless-bot-workspace__composer')
    expect(composer).not.toBeNull()
    expect(composer?.textContent).not.toContain(message)
    expect(container.textContent?.split(message)).toHaveLength(2)
    expect(container.textContent).not.toContain('linked-topic')
    await act(async () => root.render(<I18nProvider preference={locale}><HeadlessWorkspaceTabs key="restored"
      projectId="source" cwd="/linked" branch="linked-topic" legacy={() => null}
    /></I18nProvider>))
    expect(container.querySelector('[data-worktree-id="tree"]')).toBeTruthy()
    expect(container.textContent).not.toContain(message)
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

it.each([undefined, 'bot'] as const)('opens PI from the %s headless menu and routes submissions to the initial workspace', async (role) => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const run = vi.fn().mockResolvedValue({ id: 'job', result: new Promise(() => {}), cancel: async () => true })
  const create = vi.fn().mockResolvedValue({ id: 'pi-tree', projectId: 'pi-project', cwd: '/pi-tree', branch: 'pi-bot' })
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    headless: { run }, projects: { createAgentWorktree: create },
  } })
  try {
    const installedPath = 'C:/Users/Example User/.aio/skills/review/SKILL.md'
    const enable = vi.fn(async () => installedPath)
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" legacy={(_visible, controls) => controls}
      skills={[
        { id: 'review', name: 'Review', description: 'Review code', kind: 'skill', location: 'user', enabled: false, path: '/external/review/SKILL.md' },
        { id: 'docs', name: 'Docs', description: 'Update docs', kind: 'skill', location: 'user', enabled: true, path: '/library/docs/SKILL.md' },
      ]}
      onEnableSkill={enable}
      cliPlugins={[{ id: 'pi', name: 'PI', version: '1.0.0', installed: true, enabled: true, compatible: true, available: true, ready: true }]}
    /></I18nProvider>))
    const menu = container.querySelector<HTMLButtonElement>(`[data-testid="headless-new-${role ? 'bot' : 'runtime'}"] button`)!
    await act(async () => menu.click())
    const option = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      .find((button) => button.textContent?.trim() === (role ? 'PI Bot' : 'PI'))!
    await act(async () => option.click())
    const input = container.querySelector<HTMLTextAreaElement>('[data-headless-tab]:not([hidden]) textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'PI prompt /')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const options = input.form!.querySelectorAll<HTMLButtonElement>('.slash-skill-picker [role="option"]')
    expect(options).toHaveLength(2)
    await act(async () => options[0].click())
    expect(enable).toHaveBeenCalledWith('/external/review/SKILL.md')
    expect(input.value.trim()).toBe('PI prompt')
    expect(input.form!.querySelector('.slash-skill-chip')?.textContent).toContain('Review')
    await act(async () => input.form!.requestSubmit())
    if (role) expect(create).not.toHaveBeenCalled()
    else expect(create).toHaveBeenCalledExactlyOnceWith('/source', { kind: 'headless', agent: 'pi' })
    expect(run.mock.calls[0][0]).toMatchObject({ pluginId: 'pi', projectId: role ? 'source' : 'pi-project', cwd: role ? '/source' : '/pi-tree', prompt: expect.stringContaining('PI prompt') })
    expect(run.mock.calls[0][0].prompt).toContain(installedPath)
    expect(run.mock.calls[0][0].role).toBe(role)
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

it('moves a tab worktree to the recycle bin whether or not it was submitted', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  let created = 0
  const create = vi.fn(async () => {
    created += 1
    return { id: `tree-${created}`, projectId: `project-${created}`, cwd: `/tree/${created}`, branch: `branch-${created}` }
  })
  const trashUsed = vi.fn().mockResolvedValue(true)
  const run = vi.fn().mockResolvedValue({ id: 'job', result: new Promise(() => {}), cancel: async () => true })
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    projects: { createAgentWorktree: create, trashAgentWorktree: trashUsed },
    headless: { run },
  } })
  const input = () => container.querySelector<HTMLTextAreaElement>('[data-headless-tab]:not([hidden]) textarea')!
  const close = async () => act(async () => container.querySelector<HTMLButtonElement>('.headless-workspace-tab__close')!.click())
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" legacy={() => null} /></I18nProvider>))
    await act(async () => ref.current!.openTab('claude'))
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(input().disabled).toBe(false))
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), 'first prompt')
      input().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input().form!.requestSubmit())
    await close()
    expect(trashUsed).toHaveBeenCalledExactlyOnceWith('/source', 'tree-1', expect.objectContaining({ worktreeId: 'tree-1' }))

    await act(async () => ref.current!.openTab('claude'))
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(input().disabled).toBe(false))
    await close()
    expect(trashUsed).toHaveBeenCalledTimes(2)
    expect(trashUsed).toHaveBeenLastCalledWith('/source', 'tree-2', expect.objectContaining({ worktreeId: 'tree-2' }))
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

it.each(['omp', 'claude', 'codex', 'pi'] as const)('recycles a closed %s tab for both roles', async (provider) => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  let created = 0
  const create = vi.fn(async () => {
    created += 1
    return { id: `tree-${created}`, projectId: `project-${created}`, cwd: `/tree/${created}`, branch: `aio/session/${provider}-${created}` }
  })
  const trash = vi.fn().mockResolvedValue(true)
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    projects: { createAgentWorktree: create, trashAgentWorktree: trash },
    headless: { run: requestRun(provider) },
  } })
  const close = async () => act(async () => container.querySelector<HTMLButtonElement>('.headless-workspace-tab__close')!.click())
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" legacy={() => null} /></I18nProvider>))
    for (const [index, role] of ([undefined, 'bot'] as const).entries()) {
      await act(async () => ref.current!.openTab(provider, role))
      if (role) await submitPrompt(container, 'edit')
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(index + 1))
      await close()
      await vi.waitFor(() => expect(trash).toHaveBeenCalledTimes(index + 1))
      expect(trash).toHaveBeenLastCalledWith('/source', `tree-${index + 1}`, expect.objectContaining({ provider, role }))
    }
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('keeps a tab open when archiving fails and admits only one retry for repeated clicks', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const target = { id: 'tree-retry', projectId: 'child', cwd: '/tree/retry', branch: 'aio/retry' }
  const pending = deferred<boolean>()
  const trash = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(true)
  const onError = vi.fn()
  Object.defineProperty(window, 'prime', { configurable: true, value: { projects: {
    createAgentWorktree: async () => target, trashAgentWorktree: trash,
  } } })
  const clickClose = () => container.querySelector<HTMLButtonElement>('.headless-workspace-tab__close')!.click()
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" legacy={() => null} onError={onError} /></I18nProvider>))
    await act(async () => ref.current!.openTab('codex'))
    await act(async () => { clickClose(); clickClose() })
    expect(trash).toHaveBeenCalledOnce()
    expect(container.querySelector('[data-worktree-id="tree-retry"]')).not.toBeNull()
    await act(async () => pending.resolve(false))
    expect(onError).toHaveBeenCalledOnce()
    expect(window.localStorage.getItem('aio.headless-workspace-tabs.v1')).toContain('tree-retry')
    await act(async () => clickClose())
    expect(trash).toHaveBeenCalledTimes(2)
    expect(trash.mock.calls[1]).toEqual(trash.mock.calls[0])
    expect(container.querySelector('[data-worktree-id="tree-retry"]')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

it.each([undefined, 'bot'] as const)('closes a non-Git %s tab without creating or recycling a worktree', async (role) => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const create = vi.fn()
  const trash = vi.fn()
  Object.defineProperty(window, 'prime', { configurable: true, value: { headless: { run: requestRun('claude') }, projects: {
    createAgentWorktree: create, trashAgentWorktree: trash,
  } } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" sessionWorktreeUnavailable legacy={() => null} /></I18nProvider>))
    await act(async () => ref.current?.openTab('claude', role))
    if (role) await submitPrompt(container, 'edit')
    await act(async () => container.querySelector<HTMLButtonElement>('.headless-workspace-tab__close')!.click())
    expect(create).not.toHaveBeenCalled()
    expect(trash).not.toHaveBeenCalled()
    expect(container.querySelector('.headless-workspace-tab__close')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

it.each(['retry', 'close', 'unborn branch'] as const)('handles %s while a prompt is waiting for a worktree', async (action) => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const target = { id: 'tree-pending', projectId: 'isolated', cwd: '/isolated', branch: 'isolated' }
  const waiting = deferred<typeof target>()
  const create = vi.fn().mockReturnValueOnce(waiting.promise).mockResolvedValueOnce(target)
  const run = vi.fn().mockResolvedValue({ id: 'job', result: new Promise(() => {}), cancel: async () => true })
  const trash = vi.fn().mockResolvedValue(true)
  Object.defineProperty(window, 'prime', {
    configurable: true, value: { projects: { createAgentWorktree: create, trashAgentWorktree: trash }, headless: { run } },
  })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" legacy={() => null} /></I18nProvider>))
    await act(async () => ref.current!.openTab('claude'))
    const input = container.querySelector<HTMLTextAreaElement>('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'retained prompt')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.form!.requestSubmit())
    expect(run).not.toHaveBeenCalled()
    if (action === 'retry') {
      await act(async () => waiting.reject(new Error('Git unavailable')))
      expect(run).not.toHaveBeenCalled()
      const retry = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Retry session creation')!
      await act(async () => retry.click())
      expect(run).toHaveBeenCalledTimes(1)
      expect(run.mock.calls[0][0]).toMatchObject({ projectId: 'isolated', cwd: '/isolated', prompt: 'retained prompt' })
    } else if (action === 'unborn branch') {
      await act(async () => waiting.reject(WORKTREE_NO_COMMITS_MESSAGE))
      expect(input.disabled).toBe(false)
      expect(run).toHaveBeenCalledOnce()
      expect(run.mock.calls[0][0]).toMatchObject({ projectId: 'source', cwd: '/source', prompt: 'retained prompt' })
      expect(run.mock.calls[0][0].worktreeId).toBeUndefined()
    } else {
      await act(async () => container.querySelector<HTMLButtonElement>('.headless-workspace-tab__close')!.click())
      await act(async () => waiting.resolve(target))
      expect(container.querySelector('[role="tab"]')).toBeNull()
      expect(trash).toHaveBeenCalledOnce()
      expect(trash).toHaveBeenCalledWith('/source', 'tree-pending', expect.objectContaining({ projectId: 'isolated', cwd: '/isolated' }))
      expect(run).not.toHaveBeenCalled()
    }
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

it.each(['close', 'unmount'])('does not replay a Bot request after %s during creation', async (action) => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const pending = deferred<Partial<AgentWorktreeRecord>>()
  const create = vi.fn(() => pending.promise)
  const trash = vi.fn().mockResolvedValue(true)
  const discard = vi.fn().mockResolvedValue(true)
  const run = requestRun('claude')
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    projects: { createAgentWorktree: create, trashAgentWorktree: trash, discardAgentWorktree: discard }, headless: { run },
  } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" legacy={() => null} /></I18nProvider>))
    await act(async () => ref.current?.openTab('claude', 'bot'))
    await submitPrompt(container, 'edit')
    expect(create).toHaveBeenCalledOnce()
    if (action === 'close') await act(async () => container.querySelector<HTMLButtonElement>('.headless-workspace-tab__close')?.click())
    else act(() => root.unmount())
    await act(async () => pending.resolve({ id: 'tree', projectId: 'grant', cwd: '/tree', branch: 'topic', createdFrom: 'main' }))
    if (action === 'close') {
      expect(trash).toHaveBeenCalledExactlyOnceWith('/source', 'tree', expect.objectContaining({ cwd: '/tree', sourceBranch: 'main' }))
      expect(discard).not.toHaveBeenCalled()
    } else expect(discard).toHaveBeenCalledExactlyOnceWith('/source', 'tree')
    expect(run).toHaveBeenCalledOnce()
    expect(container.querySelector('[role="tab"]')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('binds concurrent ordinary and Bot sessions to separate worktrees owned by the source project', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const onError = vi.fn()
  const worktrees = [
    { projectId: 'worktree-1', cwd: '/trees/1', branch: 'aio/session/one' },
    { id: 'tree-2', projectId: 'worktree-2', cwd: '/trees/2', branch: 'aio/session/two' },
  ]
  const create = vi.fn().mockResolvedValueOnce(worktrees[0]).mockResolvedValueOnce(worktrees[1]).mockRejectedValueOnce(new Error('Git failed'))
  const run = requestRun('omp')
  Object.defineProperty(window, 'prime', { configurable: true, value: { projects: { createAgentWorktree: create }, headless: { run } } })
  const render = async (projectId: string, cwd: string) => {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref} projectId={projectId} cwd={cwd} onError={onError} legacy={() => null} /></I18nProvider>))
  }
  const send = async (text: string) => {
    const input = container.querySelector<HTMLTextAreaElement>('[data-headless-tab]:not([hidden]) textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.form!.requestSubmit())
  }
  try {
    await render('source', '/source')
    await act(async () => {
      ref.current!.openTab('omp')
      ref.current!.openTab('omp', 'bot')
    })
    expect(create).toHaveBeenCalledOnce()
    await send('bot prompt')
    expect(create.mock.calls).toEqual([
      ['/source', { kind: 'headless', agent: 'omp', role: undefined }],
      ['/source', { kind: 'headless', agent: 'omp', role: 'bot' }],
    ])
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(2)
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: 'worktree-2', cwd: '/trees/2', role: 'bot' }), expect.any(Function), expect.any(AbortSignal))
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="OMP 1"]')!.click())
    await send('ordinary prompt')
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: 'worktree-1', cwd: '/trees/1' }), expect.any(Function), expect.any(AbortSignal))
    await act(async () => ref.current!.openTab('omp'))
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Git failed' }))
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(3)
    await render('another', '/another')
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(0)
    await render('source', '/source')
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(3)
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('opens an editable composer within 400 ms and runs pending prompts in FIFO order only inside the new worktree', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const worktree = deferred<{ projectId: string; cwd: string; branch: string }>()
  const firstTurn = deferred<{ id: string; pluginId: string; status: string; text: string; resume: string }>()
  const run = vi.fn()
    .mockResolvedValueOnce({ id: 'job-1', result: firstTurn.promise, cancel: async () => true })
    .mockResolvedValueOnce({ id: 'job-2', result: new Promise(() => {}), cancel: async () => true })
  Object.defineProperty(window, 'prime', {
    configurable: true, value: { projects: { createAgentWorktree: () => worktree.promise }, headless: { run } },
  })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs projectId="source" cwd="/source"
      legacy={(_visible, controls) => controls} /></I18nProvider>))
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="headless-new-runtime"] button')!.click())
    const option = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((item) => item.textContent === 'Claude Code')!
    const before = performance.now()
    await act(async () => option.click())
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Claude Code 1')
    const input = container.querySelector<HTMLTextAreaElement>('[data-headless-tab]:not([hidden]) textarea')!
    expect(input.disabled).toBe(false)
    const elapsed = performance.now() - before
    expect(elapsed).toBeLessThan(400)
    if (process.env.AIO_MEASURE_MENU) console.info('Menu selection to editable DOM (ms)', elapsed.toFixed(1))
    for (const prompt of ['first prompt', 'next prompt']) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, prompt)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      const send = input.form!.querySelector<HTMLButtonElement>('button[type="submit"]')!
      expect(send.disabled).toBe(false)
      await act(async () => send.click())
      if (prompt === 'first prompt') {
        expect(container.querySelector('.headless-bot-message.is-user')?.textContent).toContain(prompt)
        expect(container.querySelector('.composer-queue')).toBeNull()
      }
    }
    expect(run).not.toHaveBeenCalled()
    await act(async () => worktree.resolve({ projectId: 'child', cwd: '/trees/child', branch: 'child' }))
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][0]).toMatchObject({ projectId: 'child', cwd: '/trees/child', prompt: 'first prompt' })
    await act(async () => firstTurn.resolve({ id: 'job-1', pluginId: 'claude', status: 'completed', text: 'ok', resume: 'resume-1' }))
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[1][0]).toMatchObject({ projectId: 'child', cwd: '/trees/child', prompt: 'next prompt', resume: 'resume-1' })
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('recovers a queued Bot prompt explicitly after restart while isolating project owners', async () => {
  window.localStorage.clear()
  const container = document.body.appendChild(document.createElement('div'))
  let root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const create = vi.fn()
  const run = vi.fn().mockResolvedValue({ id: 'job', result: new Promise(() => {}), cancel: async () => true })
  Object.defineProperty(window, 'prime', {
    configurable: true,
    value: { projects: { createAgentWorktree: create }, headless: { run } },
  })
  const render = async (projectId: string, cwd: string, branch: string) => act(async () => root.render(
    <I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref} projectId={projectId} cwd={cwd} branch={branch} legacy={() => null} /></I18nProvider>,
  ))
  const openBot = async () => act(async () => ref.current!.openTab('claude', 'bot'))
  const submit = async (text: string) => {
    const input = container.querySelector<HTMLTextAreaElement>('[data-headless-tab]:not([hidden]) textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.form!.requestSubmit())
  }
  try {
    await render('source-owner', '/source', 'main')
    await openBot()
    await submit('running')
    await submit('queued follow-up')
    expect(run).toHaveBeenCalledOnce()
    await act(async () => container.querySelector<HTMLButtonElement>('.headless-workspace-tab__close')!.click())
    run.mockClear()
    expect(window.localStorage.length).toBeGreaterThan(0)

    act(() => root.unmount())
    root = createRoot(container)
    await render('different-owner', '/different', 'other')
    await openBot()
    expect(container.textContent).not.toContain('Pending input from this project and agent')

    await render('source-owner', '/source', 'main')
    await openBot()
    expect(container.textContent).toContain('Pending input from this project and agent')
    expect(container.textContent).toContain('Source: main · /source')
    expect(run).not.toHaveBeenCalled()
    await act(async () => container.querySelector<HTMLButtonElement>(
      '[aria-label="Recover pending Bot input: queued follow-up"]',
    )!.click())
    expect(create).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
    expect(run.mock.calls[0][0]).toMatchObject({
      projectId: 'source-owner', cwd: '/source', prompt: 'queued follow-up', role: 'bot',
    })
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('does not expose an active Bot tab queue as recoverable until its source tab closes', async () => {
  window.localStorage.clear()
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const create = vi.fn()
  const cancel = vi.fn(async () => true)
  const run = vi.fn(async (options: HeadlessStartOptions, update?: (job: HeadlessJob) => void) => {
    update?.({
      id: 'running-job', pluginId: options.pluginId, role: 'bot', status: 'running', text: '',
      botConversationId: 'official-source-conversation',
    })
    return { id: 'running-job', result: new Promise(() => {}), cancel }
  })
  Object.defineProperty(window, 'prime', {
    configurable: true,
    value: { projects: { createAgentWorktree: create }, headless: { run } },
  })
  const typeAndSend = async (text: string) => {
    const input = container.querySelector<HTMLTextAreaElement>('[data-headless-tab]:not([hidden]) textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.form!.requestSubmit())
  }
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" branch="main" legacy={() => null} /></I18nProvider>))
    await act(async () => ref.current!.openTab('claude', 'bot'))
    expect(create).not.toHaveBeenCalled()
    await typeAndSend('active task')
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    await typeAndSend('private queued follow-up')
    expect(run).toHaveBeenCalledOnce()

    await act(async () => {
      ref.current!.openTab('claude', 'bot')
      ref.current!.openTab('claude', 'bot')
    })
    expect(create).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain('Pending input from this project and agent')

    await act(async () => container.querySelector<HTMLButtonElement>(
      '[aria-label="Cancel task and close Claude Code Bot 1"]',
    )!.click())
    expect(cancel).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(container.textContent).toContain('Pending input from this project and agent'))
    expect(container.textContent).toContain('private queued follow-up')
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('restores a worktree tab and its session after the renderer restarts', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  let root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const create = vi.fn(async () => ({ id: 'tree-1', projectId: 'tree-project', cwd: '/tree/1', branch: 'aio/session/claude-1' }))
  const trash = vi.fn().mockResolvedValue(true)
  const claim = vi.fn().mockResolvedValue(true)
  const run = vi.fn(async (options: HeadlessStartOptions) => ({
    id: 'job', cancel: async () => true,
    result: Promise.resolve({ id: 'job', pluginId: options.pluginId, status: 'completed', text: 'done', resume: 'resume-1' }),
  }))
  Object.defineProperty(window, 'prime', {
    configurable: true,
    value: { projects: { createAgentWorktree: create, trashAgentWorktree: trash, claimAgentWorktree: claim }, headless: { run } },
  })
  const render = async () => act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
    projectId="source" cwd="/source" branch="main" legacy={() => null} /></I18nProvider>))
  const typeAndSend = async (text: string) => {
    const input = container.querySelector<HTMLTextAreaElement>('[data-headless-tab]:not([hidden]) textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.form!.requestSubmit())
  }
  try {
    await render()
    await act(async () => ref.current!.openTab('claude'))
    await vi.waitFor(() => expect(container.querySelector('[role="tab"][aria-label="Claude Code 1"]')).not.toBeNull())
    await typeAndSend('first prompt')
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(window.localStorage.getItem('aio.headless-workspace-tabs.v1')).toContain('resume-1'))

    act(() => root.unmount())
    root = createRoot(container)
    await render()
    expect(container.querySelector('[role="tab"][aria-label="Claude Code 1"]')).not.toBeNull()
    await typeAndSend('second prompt')
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run.mock.calls[1][0]).toMatchObject({
      pluginId: 'claude', projectId: 'tree-project', cwd: '/tree/1', prompt: 'second prompt', resume: 'resume-1', worktreeId: 'tree-1',
    })
    expect(claim).toHaveBeenCalledWith('/source', 'tree-1')

    await act(async () => container.querySelector<HTMLButtonElement>('.headless-workspace-tab__close')!.click())
    expect(trash).toHaveBeenCalledWith('/source', 'tree-1', expect.objectContaining({ worktreeId: 'tree-1' }))
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('persists the canonical Bot conversation id reported by the host', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const run = vi.fn(async (options: HeadlessStartOptions, update?: (job: HeadlessJob) => void) => {
    update?.({
      id: 'job', pluginId: options.pluginId, projectId: options.projectId, cwd: options.cwd,
      role: 'bot', status: 'running', text: '', botConversationId: 'canonical-conversation',
    })
    return { id: 'job', result: new Promise<HeadlessJob>(() => {}), cancel: async () => true }
  })
  Object.defineProperty(window, 'prime', { configurable: true, value: { headless: { run } } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" sessionWorktreeUnavailable legacy={() => null} /></I18nProvider>))
    await act(async () => ref.current?.openTab('claude', 'bot'))
    const input = container.querySelector<HTMLTextAreaElement>('[data-headless-tab]:not([hidden]) textarea')
    if (!input) throw new Error('The Bot tab has no prompt input')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, 'start')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.form?.requestSubmit())
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(window.localStorage.getItem('aio.headless-workspace-tabs.v1')).toContain('canonical-conversation'))
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('backfills the worktree id of a persisted tab from the host ledger', async () => {
  window.localStorage.setItem('aio.headless-workspace-tabs.v1', JSON.stringify({
    version: 1,
    scopes: {
      'source\0/source': {
        activeId: 'legacy',
        tabs: [{
          id: 'legacy', projectId: 'tree-project', cwd: '/tree/1', ownerProjectId: 'source',
          sourceCwd: '/source', provider: 'claude', ordinal: 1, resume: 'resume-1',
        }],
      },
    },
  }))
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const list = vi.fn().mockResolvedValue([{ id: 'tree-1', projectId: 'tree-project', cwd: '/tree/1', branch: 'aio/session/claude-1', agent: 'claude' }])
  const trash = vi.fn().mockResolvedValue(true)
  Object.defineProperty(window, 'prime', {
    configurable: true,
    value: { projects: { listAgentWorktrees: list, trashAgentWorktree: trash } },
  })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs
      projectId="source" cwd="/source" branch="main" legacy={() => null} /></I18nProvider>))
    await vi.waitFor(() => expect(list).toHaveBeenCalledWith('/source', false))
    await vi.waitFor(() => expect(window.localStorage.getItem('aio.headless-workspace-tabs.v1')).toContain('worktreeId'))
    await act(async () => container.querySelector<HTMLButtonElement>('.headless-workspace-tab__close')!.click())
    await vi.waitFor(() => expect(trash).toHaveBeenCalledWith('/source', 'tree-1', expect.objectContaining({ worktreeId: 'tree-1' })))
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

it.each(['id', 'owner and cwd', 'failed check'])('guards stale tabs on restart by %s', async (match) => {
  const tab: AgentWorktreeTrashTab = {
    id: 'stale', projectId: 'tree-project', cwd: '/tree/1', ownerProjectId: 'source', sourceCwd: '/source',
    provider: 'claude', ordinal: 1, worktreeId: 'tree-1',
  }
  window.localStorage.setItem('aio.headless-workspace-tabs.v1', JSON.stringify({
    version: 1, scopes: { 'source\0/source': { activeId: tab.id, tabs: [tab] } },
  }))
  const list = match === 'failed check' ? vi.fn().mockRejectedValue(new Error('trash unavailable'))
    : vi.fn().mockResolvedValue([match === 'id' ? { id: 'tree-1', tab } : {
      id: 'old-tree', ownerProjectId: 'source', cwd: tab.cwd, tab: { ...tab, projectId: 'old-project' },
    }])
  const claim = vi.fn().mockResolvedValue(true)
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    projects: { listTrashedAgentWorktrees: list, claimAgentWorktree: claim },
  } })
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs
      projectId="source" cwd="/source" legacy={() => null} /></I18nProvider>))
    expect(list).toHaveBeenCalledOnce()
    expect(claim).not.toHaveBeenCalled()
    if (match === 'failed check') {
      expect(window.localStorage.getItem('aio.headless-workspace-tabs.v1')).toContain('"needsValidation":true')
      return
    }
    expect(container.querySelector('[data-headless-tab="stale"]')).toBeNull()
    expect(window.localStorage.getItem('aio.headless-workspace-tabs.v1')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

function seedRestoredTab(botConversationId?: string, ordinary = false) {
  window.localStorage.setItem('aio.headless-workspace-tabs.v1', JSON.stringify({
    version: 1,
    scopes: {
      'source\0/source': {
        activeId: 'restored',
        tabs: [{
          id: 'restored', projectId: 'tree-project', cwd: '/tree/1', ownerProjectId: 'source',
          sourceCwd: '/source', provider: 'claude', role: ordinary ? undefined : 'bot', resume: 'resume-1', ordinal: 1, botConversationId,
        }],
      },
    },
  }))
}

const restoredSummary: HeadlessSessionSummary = {
  id: 'coding:s1', projectId: 'source', cwd: '/tree/1', pluginId: 'claude', role: 'bot',
  title: 'Old session', updatedAt: new Date().toISOString(), resume: 'resume-1',
}

it('hydrates a restored tab transcript on startup', async () => {
  seedRestoredTab()
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const listSessions = vi.fn().mockResolvedValue([restoredSummary])
  const readSession = vi.fn().mockResolvedValue({
    ...restoredSummary,
    messages: [{ role: 'user', text: 'old question' }, { role: 'assistant', text: 'old answer' }],
  })
  Object.defineProperty(window, 'prime', { configurable: true, value: { headless: { listSessions, readSession } } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs
      projectId="source" cwd="/source" branch="main" legacy={() => null} /></I18nProvider>))
    await vi.waitFor(() => expect(readSession).toHaveBeenCalledWith('source', 'coding:s1'))
    await vi.waitFor(() => expect(container.textContent).toContain('old question'))
    expect(container.textContent).toContain('old answer')
    expect(container.querySelector('[role="tab"][aria-label="Claude Code Bot 1"]')).not.toBeNull()
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-provider="claude"]')).toHaveLength(1)
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

it.each([
  { ordinary: true, settled: false }, { ordinary: true, settled: true },
  { ordinary: false, settled: false }, { ordinary: false, settled: true },
])('restores earlier turns after adoption %o', async ({ ordinary, settled }) => {
  const botConversationId = ordinary ? undefined : 'bot-live'
  const role = ordinary ? undefined : 'bot' as const
  const summary = { ...restoredSummary, role, botConversationId }
  seedRestoredTab(botConversationId, ordinary)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const history = deferred<HeadlessSession>()
  const job: HeadlessJob = {
    id: 'live', pluginId: 'claude', projectId: 'tree-project', cwd: '/tree/1',
    role, status: 'running', text: 'live reply', resume: 'resume-1', botConversationId,
  }
  const listeners = new Set<(job: HeadlessJob) => void>()
  const emit = (event: HeadlessJob) => { for (const listener of listeners) listener(event) }
  const headless = {
    onEvent: (listener: typeof emit) => { listeners.add(listener); return () => listeners.delete(listener) },
    listSessions: async () => [summary],
    readSession: () => history.promise,
    active: async () => [{ projectId: job.projectId, state: 'running', jobId: job.id, pluginId: job.pluginId, job }],
  }
  Object.defineProperty(window, 'prime', { configurable: true, value: { headless } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs
      projectId="source" cwd="/source" branch="main" legacy={() => null} /></I18nProvider>))
    expect(container.textContent).toContain('live reply')
    if (settled) {
      await act(async () => emit({ ...job, status: 'idle', text: 'live reply finished' }))
      expect(container.textContent).toContain('live reply finished')
    }
    await act(async () => history.resolve({
      ...summary, messages: [
        { role: 'user', text: 'old question' }, { role: 'assistant', text: 'old answer' },
        { role: 'user', text: 'current question' },
      ],
    }))
    expect(container.textContent).toMatch(/old question.*old answer.*current question.*live reply/s)
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('hydrates matching persisted tab ids independently across workspace scopes', async () => {
  window.localStorage.setItem('aio.headless-workspace-tabs.v1', JSON.stringify({
    version: 1,
    scopes: {
      'source\0/source-a': {
        activeId: 'restored',
        tabs: [{
          id: 'restored', projectId: 'tree-a', cwd: '/tree/a', ownerProjectId: 'source',
          sourceCwd: '/source-a', provider: 'claude', resume: 'resume-a', ordinal: 1,
        }],
      },
      'source\0/source-b': {
        activeId: 'restored',
        tabs: [{
          id: 'restored', projectId: 'tree-b', cwd: '/tree/b', ownerProjectId: 'source',
          sourceCwd: '/source-b', provider: 'claude', resume: 'resume-b', ordinal: 1,
        }],
      },
    },
  }))
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const summaries: HeadlessSessionSummary[] = [
    { id: 'coding:a', projectId: 'source', cwd: '/tree/a', pluginId: 'claude', title: 'A', updatedAt: new Date().toISOString(), resume: 'resume-a' },
    { id: 'coding:b', projectId: 'source', cwd: '/tree/b', pluginId: 'claude', title: 'B', updatedAt: new Date().toISOString(), resume: 'resume-b' },
  ]
  const listSessions = vi.fn().mockResolvedValue(summaries)
  const readSession = vi.fn(async (_projectId: string, id: string) => ({
    ...summaries.find((summary) => summary.id === id)!,
    messages: [{ role: 'assistant' as const, text: id === 'coding:a' ? 'answer a' : 'answer b' }],
  }))
  Object.defineProperty(window, 'prime', { configurable: true, value: { headless: { listSessions, readSession } } })
  const render = async (cwd: string) => act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs
    projectId="source" cwd={cwd} branch="main" legacy={() => null} /></I18nProvider>))
  try {
    await render('/source-a')
    await vi.waitFor(() => expect(container.textContent).toContain('answer a'))
    await render('/source-b')
    await vi.waitFor(() => expect(container.textContent).toContain('answer b'))
    expect(readSession).toHaveBeenCalledWith('source', 'coding:a')
    expect(readSession).toHaveBeenCalledWith('source', 'coding:b')
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('shows a transcript error in the tab instead of retrying silently', async () => {
  seedRestoredTab()
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const listSessions = vi.fn().mockRejectedValue(new Error('host offline'))
  const readSession = vi.fn()
  Object.defineProperty(window, 'prime', { configurable: true, value: { headless: { listSessions, readSession } } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs
      projectId="source" cwd="/source" branch="main" legacy={() => null} /></I18nProvider>))
    await vi.waitFor(() => expect(container.textContent).toContain('host offline'))
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('host offline')
    expect(listSessions).toHaveBeenCalledTimes(1)
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('loads messages when opening history for a restored tab', async () => {
  seedRestoredTab()
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  Object.defineProperty(window, 'prime', { configurable: true, value: { headless: {} } })
  const session: HeadlessSession = {
    ...restoredSummary,
    messages: [{ role: 'user', text: 'history question' }, { role: 'assistant', text: 'history answer' }],
  }
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" branch="main" legacy={() => null} /></I18nProvider>))
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(1)
    await act(async () => ref.current!.restoreSession(session, '/source', 'source'))
    expect(container.textContent).toContain('history question')
    expect(container.textContent).toContain('history answer')
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-provider="claude"]')).toHaveLength(1)
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

it.each(['restore first', 'trash first', 'trash fails'])('coordinates last-owner close with history when %s', async (order) => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const pending = deferred<boolean>()
  const trash = vi.fn(() => pending.promise)
  Object.defineProperty(window, 'prime', { configurable: true, value: { projects: { trashAgentWorktree: trash } } })
  const restore = (id: string) => {
    ref.current!.restoreSession({
      id, projectId: 'isolated', cwd: '/tree', pluginId: 'omp', title: id, updatedAt: '', messages: [], resume: id,
    }, '/source', 'source', 'tree')
  }
  const writable = () => container.querySelector('[data-headless-tab="history-second"] textarea')
  try {
    await act(async () => root.render(<HeadlessWorkspaceTabs ref={ref} projectId="source" cwd="/source" legacy={() => null} />))
    await act(async () => restore('first'))
    const close = container.querySelector<HTMLButtonElement>('.headless-workspace-tab__close')!
    if (order === 'restore first') {
      await act(async () => {
        restore('second')
        close.click()
        await Promise.resolve()
      })
      expect(trash).not.toHaveBeenCalled()
      expect(writable()).not.toBeNull()
      expect(container.querySelector('[data-headless-tab="history-first"]')).toBeNull()
      return
    }
    await act(async () => close.click())
    expect(trash).toHaveBeenCalledOnce()
    await act(async () => restore('second'))
    expect(writable()).toBeNull()
    await act(async () => pending.resolve(order !== 'trash fails'))
    await act(async () => restore('second'))
    if (order === 'trash fails') expect(writable()).not.toBeNull()
    else expect(writable()).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('carries the worktree id when opening a previous session', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const trash = vi.fn().mockResolvedValue(true)
  Object.defineProperty(window, 'prime', { configurable: true, value: { projects: { trashAgentWorktree: trash } } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" branch="main" legacy={() => null} /></I18nProvider>))
    await act(async () => ref.current!.restoreSession({
      id: 'session-1', projectId: 'tree-project', cwd: '/tree/1', pluginId: 'claude',
      title: 'Previous session', updatedAt: new Date().toISOString(), messages: [], resume: 'resume-1',
    }, '/source', 'source', 'tree-1'))
    expect(container.querySelector('[role="tab"][aria-label="Claude Code"]')?.getAttribute('title')).toContain('tree-1')
    expect(container.querySelector('[data-worktree-id="tree-1"]')).not.toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('.headless-workspace-tab__close')!.click())
    await vi.waitFor(() => expect(trash).toHaveBeenCalledWith('/source', 'tree-1', expect.objectContaining({ worktreeId: 'tree-1' })))
    const snapshot = trash.mock.calls[0][2] as AgentWorktreeTrashTab
    expect(container.querySelector('[data-headless-tab="history-session-1"]')).toBeNull()
    await act(async () => ref.current!.restoreSession({
      id: 'session-1', projectId: 'source', cwd: snapshot.cwd, pluginId: 'claude',
      title: 'Previous session', updatedAt: new Date().toISOString(), messages: [{ role: 'assistant', text: 'Saved reply' }], resume: 'resume-1',
    }, '/source', 'source', undefined, true))
    expect(container.textContent).toContain('Saved reply')
    expect(container.querySelector('[data-headless-tab]:not([hidden]) textarea')).toBeNull()
    await act(async () => ref.current!.restoreWorktreeTab(snapshot, '/source'))
    expect(container.querySelector('[data-headless-tab="history-session-1"]:not([hidden])')).not.toBeNull()
    expect(container.querySelector('[data-headless-tab="history-session-1"] textarea')).not.toBeNull()
    expect(container.querySelector('[data-worktree-id="tree-1"]')).not.toBeNull()
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Claude Code')
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs key="restart" ref={ref}
      projectId="source" cwd="/source" branch="main" legacy={() => null} /></I18nProvider>))
    expect(container.querySelector('[data-headless-tab="history-session-1"]:not([hidden])')).not.toBeNull()
    expect(container.querySelector('[data-worktree-id="tree-1"]')).not.toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('keeps persisted history tabs unnumbered after a restart', async () => {
  window.localStorage.setItem('aio.headless-workspace-tabs.v1', JSON.stringify({
    version: 1,
    scopes: {
      'source\0/source': {
        activeId: 'history-a',
        tabs: [
          {
            id: 'history-a', projectId: 'source', cwd: '/source', ownerProjectId: 'source',
            sourceCwd: '/source', provider: 'claude', resume: 'resume-a', ordinal: 0,
          },
          {
            id: 'tab-b', projectId: 'source', cwd: '/source', ownerProjectId: 'source',
            sourceCwd: '/source', provider: 'claude', resume: 'resume-b', ordinal: 1,
          },
        ],
      },
    },
  }))
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs
      projectId="source" cwd="/source" branch="main" legacy={() => null} /></I18nProvider>))
    const labels = [...container.querySelectorAll('[role="tab"]')].map((tab) => tab.getAttribute('aria-label'))
    expect(labels).toEqual(['Claude Code', 'Claude Code 1'])
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

const historyProject = { id: 'source', path: '/source', primaryFolder: '/source', folders: ['/source', '/other-folder'] }
const removedCwd = '/source.worktrees/omp-bot-af1496dc'

it.each([
  { state: 'cleaned', resume: 'original' },
  { state: 'cleaned', resume: undefined },
  { state: 'trashed', resume: 'original' },
])('recovers a $state bot once after retry with resume $resume', async ({ state, resume }) => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const session: HeadlessSession = {
    id: 'saved', projectId: 'source', cwd: removedCwd, pluginId: 'omp', role: 'bot', resume,
    botConversationId: 'conversation', title: 'Saved session', updatedAt: new Date().toISOString(),
    messages: [{ role: 'assistant', text: 'Saved reply' }], olderCursor: 'earlier',
  }
  const pending = deferred<AgentWorktreeRecord & { mergeHistory?: string }>()
  const onTrashChange = vi.fn()
  const trash: AgentWorktreeTrashEntry[] = state === 'trashed' ? [{
    id: 'tree', ownerProjectId: 'source', cwd: removedCwd, branch: 'aio/bot', trashedAt: session.updatedAt,
    tab: { id: 'old', ownerProjectId: 'source', sourceCwd: '/source', projectId: 'isolated', cwd: removedCwd,
      provider: 'omp', role: 'bot', ordinal: 1, worktreeId: 'tree' },
  }] : []
  const recover = vi.fn().mockRejectedValueOnce(new Error('checkout busy')).mockReturnValue(pending.promise)
  const run = vi.fn().mockResolvedValue({ id: 'job', result: new Promise(() => {}), cancel: async () => true })
  const active = vi.fn().mockResolvedValue([])
  const readSession = vi.fn().mockResolvedValue({ ...session, olderCursor: undefined, messages: [{ role: 'user', text: 'Earlier prompt' }] })
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    headless: { run, active, readSession }, projects: { recoverSessionAgentWorktree: recover, listTrashedAgentWorktrees: async () => trash },
  } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" onTrashChange={onTrashChange} legacy={() => null} /></I18nProvider>))
    const { readOnly, recoverable } = headlessHistoryWorktree(historyProject, session.cwd, [], trash, 'linux')
    await act(async () => ref.current!.restoreSession(session, '/source', 'source', undefined, readOnly, recoverable))
    const page = container.querySelector('[data-headless-tab="history-saved"]')!
    const earlier = [...page.querySelectorAll('button')].find((button) => button.textContent === 'Load earlier output')!
    await act(async () => earlier.click())
    const input = page.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'continue')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(recover).not.toHaveBeenCalled()
    expect(active).not.toHaveBeenCalled()
    expect(window.localStorage.getItem('aio.headless-workspace-tabs.v1')).toBeNull()
    await act(async () => input.form!.requestSubmit())
    expect(recover).toHaveBeenCalledExactlyOnceWith('source', removedCwd)
    expect(page.querySelector('[role="alert"]')?.textContent).toContain('checkout busy')
    expect(onTrashChange).not.toHaveBeenCalled()
    expect(input.value).toBe('continue')
    await act(async () => {
      input.form!.requestSubmit()
      input.form!.requestSubmit()
    })
    expect(recover).toHaveBeenCalledTimes(2)
    expect(run).not.toHaveBeenCalled()
    await act(async () => pending.resolve({
      recoveryWarning: 'Resumed from main (abc123)',
      mergeHistory: 'ab12345 merged feature',
      id: 'tree', ownerProjectId: 'source', projectId: 'isolated', cwd: removedCwd,
      branch: 'aio/bot', baseCommit: 'base', kind: 'headless', agent: 'omp', role: 'bot', status: 'ready',
      createdAt: '', updatedAt: '', dirty: false, changeCount: 0,
    }))
    expect(onTrashChange).toHaveBeenCalledOnce()
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][0]).toMatchObject({
      pluginId: 'omp', role: 'bot', projectId: 'isolated', cwd: removedCwd, worktreeId: 'tree',
      botConversationId: 'conversation',
    })
    expect(page.textContent).toContain('Resumed from main (abc123)')
    expect(run.mock.calls[0][0]).not.toHaveProperty('botHandoffFrom')
    expect(run.mock.calls[0][0].prompt).toMatch(/^\[AIO Bot recovery\]/)
    expect(run.mock.calls[0][0].prompt).not.toContain('[AIO Bot handoff]')
    expect(run.mock.calls[0][0].prompt).toContain('ab12345 merged feature')
    expect(run.mock.calls[0][0].resume).toBeUndefined()
    expect(run.mock.calls[0][0].prompt).toContain('Saved reply')
    expect(run.mock.calls[0][0].prompt).toContain('Earlier prompt')
    expect(run.mock.calls[0][0].prompt).toMatch(/continue$/)
    expect(page.textContent).toContain('Earlier prompt')
    expect(page.textContent).toContain('Saved reply')
    expect(container.querySelector('[data-worktree-id="tree"] [role="tab"]')?.getAttribute('title')).toContain('aio/bot')
    expect(window.localStorage.getItem('aio.headless-workspace-tabs.v1')).toContain('isolated')
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

it.each(['trashed', 'removed without a resume token'] as const)('opens saved history for a %s worktree without activating it', async (state) => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const session: HeadlessSession = {
    id: 'session-2', projectId: 'source', cwd: state === 'trashed' ? '/old-location/removed-checkout' : removedCwd,
    pluginId: 'omp', role: 'bot', title: 'Saved session', updatedAt: new Date().toISOString(),
    messages: [{ role: 'assistant', text: 'Saved reply' }], resume: state === 'trashed' ? 'resume-2' : undefined, olderCursor: 'earlier',
  }
  const snapshot: AgentWorktreeTrashTab = {
    id: 'history-session-2', projectId: 'isolated', ownerProjectId: 'source', cwd: session.cwd,
    sourceCwd: '/source', provider: 'omp', role: 'bot', ordinal: 0, worktreeId: 'tree-2',
  }
  const entries: AgentWorktreeTrashEntry[] = state === 'trashed' ? [{
    id: 'tree-2', ownerProjectId: 'source', cwd: session.cwd, branch: 'aio/bot', trashedAt: session.updatedAt, tab: snapshot,
  }] : []
  const run = vi.fn()
  const active = vi.fn().mockResolvedValue([])
  const readSession = vi.fn().mockResolvedValue({ ...session, olderCursor: undefined, messages: [{ role: 'user', text: 'Earlier prompt' }] })
  const createAgentWorktree = vi.fn()
  const restoreTrashedAgentWorktree = vi.fn()
  const claimAgentWorktree = vi.fn()
  const trashAgentWorktree = vi.fn()
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    headless: { run, active, readSession },
    projects: { createAgentWorktree, restoreTrashedAgentWorktree, claimAgentWorktree, trashAgentWorktree, listTrashedAgentWorktrees: async () => entries },
  } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" branch="main" legacy={() => null} /></I18nProvider>))
    const { worktree, readOnly, recoverable } = headlessHistoryWorktree(historyProject, session.cwd, [], entries, 'linux')
    expect(readOnly).toBe(true)
    await act(async () => ref.current!.restoreSession(session, '/source', 'source', worktree?.id, readOnly, recoverable))
    const page = container.querySelector('[data-headless-tab="history-session-2"]:not([hidden])')!
    expect(page.textContent).toContain('Saved reply')
    expect(page.querySelector('[data-testid="headless-bot-input"]')).not.toBeNull()
    if (state === 'trashed') {
      const entry = entries[0]!
      expect(headlessHistoryWorktree(historyProject, removedCwd, [], [
        { ...entry, ownerProjectId: 'other', cwd: removedCwd },
      ], 'linux')).toEqual({ readOnly: true })
      expect(headlessHistoryWorktree(historyProject, session.cwd, [], [
        { ...entry, tab: { ...snapshot, role: undefined } },
      ], 'linux')).toEqual({ readOnly: true, recoverable: false })
    }
    const earlier = [...page.querySelectorAll('button')].find((button) => button.textContent === 'Load earlier output')!
    await act(async () => earlier.click())
    expect(readSession).toHaveBeenCalledExactlyOnceWith('source', 'session-2', 'earlier')
    expect(page.textContent).toContain('Earlier prompt')
    expect(window.localStorage.getItem('aio.headless-workspace-tabs.v1')).toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('.headless-workspace-tab__close')!.click())
    expect(container.querySelector('[data-headless-tab="history-session-2"]')).toBeNull()
    for (const action of [active, run, createAgentWorktree, restoreTrashedAgentWorktree, claimAgentWorktree, trashAgentWorktree]) {
      expect(action).not.toHaveBeenCalled()
    }
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('keeps project folders and active worktree history writable', () => {
  const worktree: AgentWorktreeRecord = {
    id: 'tree-2', ownerProjectId: 'source', projectId: 'isolated', cwd: removedCwd,
    branch: 'aio/bot', baseCommit: 'base', kind: 'headless', agent: 'omp', role: 'bot', status: 'ready',
    createdAt: '', updatedAt: '', dirty: false, changeCount: 0,
  }
  expect(headlessHistoryWorktree(historyProject, removedCwd, [worktree], [], 'linux')).toEqual({ worktree, readOnly: false })
  expect(headlessHistoryWorktree(historyProject, '/other-folder', [], [], 'linux')).toEqual({ readOnly: false })
  expect(headlessHistoryWorktree(historyProject, removedCwd, [{ ...worktree, status: 'missing' }], [], 'linux')).toEqual({ readOnly: true, recoverable: true })
})

it('hides a saved worktree request and reuses the restored tab for the next isolation request', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const run = requestRun('codex')
  const create = vi.fn(async () => ({ id: 'tree', projectId: 'isolated', cwd: '/tree', branch: 'topic' }))
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    headless: { run }, projects: { createAgentWorktree: create },
  } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" legacy={() => null} /></I18nProvider>))
    await act(async () => { ref.current!.restoreSession({
      id: 'coding:previous', pluginId: 'codex', projectId: 'source', cwd: '/source', role: 'bot', resume: 'previous',
      title: 'previous', updatedAt: new Date().toISOString(), botConversationId: 'old-bot',
      messages: [{ role: 'user', text: 'edit' }, { role: 'assistant', text: 'AIO_REQUEST_WORKTREE' }],
    }, '/source', 'source') })
    expect(container.textContent).not.toContain('AIO_REQUEST_WORKTREE')
    expect(create).not.toHaveBeenCalled()
    await submitPrompt(container, 'continue')
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(create).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][0]).toMatchObject({ worktreeMode: 'optional', resume: 'previous' })
    expect(run.mock.calls[1][0]).toMatchObject({ cwd: '/tree', worktreeMode: 'managed' })
    expect(run.mock.calls[1][0].resume).toBeUndefined()
    expect(container.querySelectorAll('.headless-workspace-tab__close')).toHaveLength(1)
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('opens the exact Codex and OMP histories sharing a Bot and worktree in either order', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const run = vi.fn()
  Object.defineProperty(window, 'prime', { configurable: true, value: { headless: { run } } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" legacy={() => null} /></I18nProvider>))
    for (const pluginId of ['codex', 'omp', 'codex', 'omp'] as const) {
      const session: HeadlessSession = {
        id: pluginId + ':history', pluginId, projectId: 'grant', cwd: '/tree', role: 'bot',
        resume: 'resume-' + pluginId, botConversationId: 'shared', updatedAt: new Date().toISOString(),
        title: pluginId, messages: [{ role: 'user', text: 'history for ' + pluginId }],
      }
      await act(async () => { ref.current!.restoreSession(session, '/source', 'source', 'tree') })
      const page = container.querySelector('[data-headless-tab]:not([hidden])')
      expect(page?.textContent).toContain('history for ' + pluginId)
      expect(page?.getAttribute('data-headless-tab')).toBe('history-' + session.id)
    }
    expect(run).not.toHaveBeenCalled()
    expect(container.querySelectorAll('.headless-workspace-tab__close')).toHaveLength(2)
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})

const foreignCodexCwd = 'D:\\Github\\Ancoder\\AIO.worktrees\\codex-bot-bc251f7a'
const ownerOmpCwd = '/source.worktrees/omp-bot-af1496dc'
const unnamedTreeCwd = '/tree'

function historySession(pluginId: HeadlessSession['pluginId'], cwd: string, id = `${pluginId}:history`): HeadlessSession {
  return {
    id, pluginId, projectId: 'grant', cwd, role: 'bot', resume: `resume-${pluginId}`,
    botConversationId: 'shared', updatedAt: new Date().toISOString(), title: pluginId,
    messages: [{ role: 'user', text: `${pluginId} history` }],
  }
}

function ledgerRecord(id: string, agent: HeadlessSession['pluginId'], cwd: string): AgentWorktreeRecord {
  return {
    id, ownerProjectId: 'source', projectId: 'grant', cwd, branch: `aio/session/${agent}-bot-deadbeef`,
    baseCommit: 'base', kind: 'headless', agent, role: 'bot', status: 'ready',
    createdAt: '', updatedAt: '', dirty: false, changeCount: 0,
  }
}

async function closeOverviewCard(container: HTMLElement, title: string) {
  const back = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('Back to sessions'))
  if (back) await act(async () => back.click())
  const close = container.querySelector<HTMLButtonElement>(`[aria-label="Close session: ${title}"]`)
  if (!close) throw new Error(`Missing history card close button for ${title}`)
  await act(async () => close.click())
}

it('closes an OMP history card that references a Codex Bot tree without recycling it', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const trash = vi.fn().mockRejectedValue(new TypeError('Invalid session tab for this worktree'))
  const list = vi.fn().mockResolvedValue([ledgerRecord('codex-tree', 'codex', foreignCodexCwd)])
  const onError = vi.fn()
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    projects: { listAgentWorktrees: list, trashAgentWorktree: trash },
    headless: { run: vi.fn() },
  } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" cardsLayout onError={onError} legacy={() => null} /></I18nProvider>))
    await act(async () => { ref.current!.restoreSession(historySession('omp', foreignCodexCwd), '/source', 'source', 'codex-tree') })
    expect(container.textContent).toContain('omp history')
    await closeOverviewCard(container, 'omp history')
    expect(list).toHaveBeenCalledWith('/source', false)
    expect(trash).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(container.querySelector('[data-headless-tab="history-omp:history"]')).toBeNull()
    expect(container.querySelector('.headless-workspace-card__close')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('closes a persisted non-owner history card after reopen without recycling the foreign tree', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const trash = vi.fn().mockRejectedValue(new TypeError('Invalid session tab for this worktree'))
  const list = vi.fn().mockResolvedValue([ledgerRecord('codex-tree', 'codex', foreignCodexCwd)])
  const onError = vi.fn()
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    projects: { listAgentWorktrees: list, trashAgentWorktree: trash },
    headless: { run: vi.fn() },
  } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" cardsLayout onError={onError} legacy={() => null} /></I18nProvider>))
    await act(async () => { ref.current!.restoreSession(historySession('omp', foreignCodexCwd), '/source', 'source', 'codex-tree') })
    await vi.waitFor(() => expect(window.localStorage.getItem('aio.headless-workspace-tabs.v1')).toContain('codex-tree'))
    act(() => root.unmount())
    const reopened = createRoot(container)
    try {
      await act(async () => reopened.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs
        projectId="source" cwd="/source" cardsLayout onError={onError} legacy={() => null} /></I18nProvider>))
      expect(container.querySelector('[data-headless-tab="history-omp:history"]')).not.toBeNull()
      await closeOverviewCard(container, 'OMP Bot')
      expect(list).toHaveBeenCalledWith('/source', false)
      expect(trash).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      expect(container.querySelector('[data-headless-tab="history-omp:history"]')).toBeNull()
    } finally {
      act(() => reopened.unmount())
    }
  } finally {
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('still recycles the owner history card and keeps a failed owner close open', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const trash = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const list = vi.fn().mockResolvedValue([ledgerRecord('omp-tree', 'omp', ownerOmpCwd)])
  const onError = vi.fn()
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    projects: { listAgentWorktrees: list, trashAgentWorktree: trash },
    headless: { run: vi.fn() },
  } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" cardsLayout onError={onError} legacy={() => null} /></I18nProvider>))
    await act(async () => { ref.current!.restoreSession(historySession('omp', ownerOmpCwd), '/source', 'source', 'omp-tree') })
    await closeOverviewCard(container, 'omp history')
    expect(list).toHaveBeenCalledWith('/source', false)
    expect(trash).toHaveBeenCalledExactlyOnceWith('/source', 'omp-tree', expect.objectContaining({
      provider: 'omp', role: 'bot', worktreeId: 'omp-tree', cwd: ownerOmpCwd, projectId: 'grant',
    }))
    expect(onError).toHaveBeenCalledOnce()
    expect(container.querySelector('[data-headless-tab="history-omp:history"]')).not.toBeNull()
    await closeOverviewCard(container, 'omp history')
    await vi.waitFor(() => expect(trash).toHaveBeenCalledTimes(2))
    expect(container.querySelector('[data-headless-tab="history-omp:history"]')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('lets the Codex owner recycle its tree after a foreign OMP history card is closed', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const trash = vi.fn().mockResolvedValue(true)
  const list = vi.fn().mockResolvedValue([ledgerRecord('codex-tree', 'codex', foreignCodexCwd)])
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    projects: { listAgentWorktrees: list, trashAgentWorktree: trash },
    headless: { run: vi.fn() },
  } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" cardsLayout legacy={() => null} /></I18nProvider>))
    await act(async () => { ref.current!.restoreSession(historySession('codex', foreignCodexCwd, 'codex:history'), '/source', 'source', 'codex-tree') })
    await act(async () => { ref.current!.restoreSession(historySession('omp', foreignCodexCwd), '/source', 'source', 'codex-tree') })
    await closeOverviewCard(container, 'omp history')
    expect(trash).not.toHaveBeenCalled()
    expect(container.querySelector('[data-headless-tab="history-codex:history"]')).not.toBeNull()
    await closeOverviewCard(container, 'codex history')
    expect(trash).toHaveBeenCalledExactlyOnceWith('/source', 'codex-tree', expect.objectContaining({
      provider: 'codex', role: 'bot', worktreeId: 'codex-tree', cwd: foreignCodexCwd, projectId: 'grant',
    }))
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('keeps a shared tree when the owner history card closes first', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const trash = vi.fn().mockResolvedValue(true)
  const list = vi.fn().mockResolvedValue([ledgerRecord('codex-tree', 'codex', foreignCodexCwd)])
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    projects: { listAgentWorktrees: list, trashAgentWorktree: trash },
    headless: { run: vi.fn() },
  } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" cardsLayout legacy={() => null} /></I18nProvider>))
    await act(async () => { ref.current!.restoreSession(historySession('codex', foreignCodexCwd, 'codex:history'), '/source', 'source', 'codex-tree') })
    await act(async () => { ref.current!.restoreSession(historySession('omp', foreignCodexCwd), '/source', 'source', 'codex-tree') })
    await closeOverviewCard(container, 'codex history')
    expect(trash).not.toHaveBeenCalled()
    expect(container.querySelector('[data-headless-tab="history-codex:history"]')).toBeNull()
    expect(container.querySelector('[data-headless-tab="history-omp:history"]')).not.toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})

it('closes a non-owner history card whose directory name cannot identify the tree owner', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const trash = vi.fn().mockRejectedValue(new TypeError('Invalid session tab for this worktree'))
  const list = vi.fn().mockResolvedValue([ledgerRecord('codex-tree', 'codex', unnamedTreeCwd)])
  const onError = vi.fn()
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    projects: { listAgentWorktrees: list, trashAgentWorktree: trash },
    headless: { run: vi.fn() },
  } })
  try {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref}
      projectId="source" cwd="/source" cardsLayout onError={onError} legacy={() => null} /></I18nProvider>))
    await act(async () => { ref.current!.restoreSession(historySession('omp', unnamedTreeCwd), '/source', 'source', 'codex-tree') })
    await closeOverviewCard(container, 'omp history')
    expect(list).toHaveBeenCalledWith('/source', false)
    expect(trash).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(container.querySelector('[data-headless-tab="history-omp:history"]')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  }
})
