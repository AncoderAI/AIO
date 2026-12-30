// @vitest-environment jsdom

import { act, createRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HeadlessWorkspaceTabs, type HeadlessWorkspaceTabsHandle } from '../../src/components/HeadlessWorkspaceTabs'
import { Sidebar } from '../../src/components/Sidebar'
import { I18nProvider } from '../../src/lib/i18n'
import type { HeadlessSession, HeadlessSessionSummary, HeadlessStartOptions, HeadlessTask, ProjectRecord } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const owner: ProjectRecord = {
  id: '90c06137-9c62-491a-87b9-79a4eb9942d0', harness: 'omp', name: 'Owner', path: '/owner',
  folders: ['/owner/main', '/owner/other'], primaryFolder: '/owner/main', pinned: false,
  createdAt: '2026-01-01T00:00:00Z', lastOpenedAt: '2026-01-01T00:00:00Z', sessionCount: 0,
}
const other = { ...owner, id: 'other', name: 'Other', path: '/other', folders: ['/other'], primaryFolder: '/other' }
const conversationId = 'project-bot-90c06137-9c62-491a-87b9-79a4eb9942d0'
const restored: HeadlessSession = {
  id: 'backend-history-id', projectId: owner.id, cwd: owner.primaryFolder, pluginId: 'claude',
  role: 'bot', botConversationId: conversationId, title: 'Backend history title',
  updatedAt: '2026-12-24T00:00:00Z', messages: [{ role: 'assistant', text: 'Previous project answer' }],
}
const normal: HeadlessSessionSummary = {
  ...restored, id: 'normal-bot-history', botConversationId: 'ordinary-bot-identity', title: 'Normal Bot history',
}
const noop = () => undefined

describe('Project Bot', () => {
  const tabs = createRef<HeadlessWorkspaceTabsHandle>()
  const createWorktree = vi.fn(async () => ({ id: 'worktree', projectId: 'isolated', cwd: '/worktree', branch: 'test' }))
  const listSessions = vi.fn(async (_id: string): Promise<HeadlessSessionSummary[]> => [])
  const readSession = vi.fn(async (_id: string, _sessionId: string): Promise<HeadlessSession> => restored)
  const run = vi.fn(async (options: HeadlessStartOptions): Promise<HeadlessTask> => ({
    id: 'job', cancel: async () => true,
    result: Promise.resolve({
      id: 'job', pluginId: options.pluginId, role: options.role, botConversationId: options.botConversationId,
      status: 'idle', text: 'Done', resume: 'new-resume',
    }),
  }))
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    window.localStorage.clear()
    vi.clearAllMocks()
    listSessions.mockResolvedValue([])
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { projects: { createAgentWorktree: createWorktree }, headless: { listSessions, readSession, run } },
    })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  })

  async function render({ locale = 'en', cards = false, history = [] }:
    { locale?: 'en' | 'zh-CN'; cards?: boolean; history?: HeadlessSessionSummary[] } = {}) {
    function Harness() {
      const [project, setProject] = useState(owner)
      const [activeOwner, setActiveOwner] = useState<string>()
      return <>
        <Sidebar
          projects={[owner, other]} sessions={[]} activeProjectId={project.id} activeView="session"
          activeProjectBotOwnerId={activeOwner}
          expandedHistoryProjects={new Set([owner.id, other.id])}
          headlessSessions={{ [owner.id]: history }}
          onOpenProjectBot={(target) => {
            setProject(target)
            tabs.current?.openProjectBot(target.id, target.primaryFolder)
          }}
          onSelectProject={setProject} onNewSession={noop} onSelectSession={noop} onNavigate={noop}
          onAddProject={noop} onRemoveProject={noop} onOpenPalette={noop}
          onRenameSession={async () => undefined} onArchiveSession={async () => undefined}
        />
        <HeadlessWorkspaceTabs
          ref={tabs} projectId={project.id} cwd={project.folders.at(-1)}
          cardsLayout={cards} defaultProvider="omp" sessionWorktreeUnavailable={false}
          onActiveProjectBotChange={setActiveOwner}
          getModelRoute={(provider) => provider === 'claude' ? 'configured-model' : undefined}
          legacy={() => null}
        />
      </>
    }
    await act(async () => root.render(<I18nProvider preference={locale}><Harness /></I18nProvider>))
  }

  const button = (name: string, within: ParentNode = container) => [...within.querySelectorAll<HTMLButtonElement>('button')]
    .find((element) => element.getAttribute('aria-label') === name || element.querySelector('span')?.textContent === name)
  const projectTabs = () => container.querySelectorAll('[role="tab"][aria-label="Project Bot"]')
  const projectGroup = (name: string) => [...container.querySelectorAll('.project-group')]
    .find((element) => element.querySelector('.project-row__main')?.textContent === name)!

  async function send(prompt: string) {
    const input = container.querySelector<HTMLTextAreaElement>('.headless-workspace-tabs__page:not([hidden]) textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, prompt)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.form!.requestSubmit())
  }

  it('shows no bot controls without projects', async () => {
    const open = vi.fn()
    await act(async () => root.render(<I18nProvider preference="en">
      <Sidebar projects={[]} sessions={[]} activeView="session" onOpenProjectBot={open}
        onSelectProject={noop} onNewSession={noop} onSelectSession={noop} onNavigate={noop}
        onAddProject={noop} onRemoveProject={noop} onOpenPalette={noop}
        onRenameSession={async () => undefined} onArchiveSession={async () => undefined} />
    </I18nProvider>))
    expect(button('New Project Bot')).toBeUndefined()
    expect(button('Project Bot')).toBeUndefined()
    expect(open).not.toHaveBeenCalled()
  })

  it('shows only the decorative robot beside the Project Bot label', async () => {
    await render()
    const row = button('Project Bot', projectGroup('Owner'))!
    expect(row.classList.contains('session-row--project-bot')).toBe(true)
    expect(row.getAttribute('aria-label') ?? row.textContent).toBe('Project Bot')
    expect(row.querySelector('svg[aria-hidden="true"] .project-bot-icon__accent')).not.toBeNull()
    expect(row.querySelectorAll(':scope > svg')).toHaveLength(1)
  })

  it.each([false, true])('isolates pending sends across project switches (cards=%s)', async (cards) => {
    let finish!: () => void
    const result: HeadlessTask['result'] = new Promise((resolve) => {
      finish = () => resolve({ id: 'first', pluginId: 'omp', status: 'idle', text: 'Done', resume: 'first-token' })
    })
    run.mockResolvedValueOnce({ id: 'first', cancel: async () => true, result })
    await render({ cards })
    await act(async () => button('Project Bot', projectGroup('Owner'))!.click())
    await send('first')
    await act(async () => button('Project Bot', projectGroup('Owner'))!.click())
    await send('follow-up')
    expect(run).toHaveBeenCalledOnce()
    await act(async () => button('Project Bot', projectGroup('Other'))!.click())
    await send('other')
    expect(run.mock.calls[1][0]).toMatchObject({
      projectId: other.id, cwd: other.primaryFolder, botConversationId: 'project-bot-other', prompt: 'other',
    })
    await act(async () => finish())
    expect(run).toHaveBeenCalledTimes(3)
    expect(run.mock.calls[2][0]).toMatchObject({
      projectId: owner.id, cwd: owner.primaryFolder, botConversationId: conversationId, prompt: 'follow-up', resume: 'first-token',
    })
    expect(button('Project Bot', projectGroup('Other'))?.getAttribute('aria-current')).toBe('true')
    await act(async () => button('Project Bot', projectGroup('Owner'))!.click())
    expect(button('Project Bot', projectGroup('Owner'))?.getAttribute('aria-current')).toBe('true')
    expect(createWorktree).not.toHaveBeenCalled()
    for (const [options] of run.mock.calls) expect(options).not.toHaveProperty('worktreeId')
  })

  it('keeps late overview results in their owner page across sidebar switches', async () => {
    const receipt = (task: string) => ({
      id: 'shared', task, generation: 1, agent: 'omp', status: 'running', updatedAt: restored.updatedAt, canContinue: false,
    })
    let finish!: () => void
    const pending = new Promise<ReturnType<typeof receipt>[]>((resolve) => {
      finish = () => resolve([receipt('Owner task')])
    })
    const listBotResults = vi.fn(async (id: string) => id === owner.id ? pending : [receipt('Other task')])
    Object.assign(window.prime!.headless!, { listBotResults })
    const visible = () => container.querySelector('.headless-workspace-tabs__page:not([hidden]) [data-testid="project-bot-overview"]')?.textContent
    await render()
    await act(async () => button('Project Bot', projectGroup('Owner'))!.click())
    await act(async () => button('Project Bot', projectGroup('Other'))!.click())
    await act(async () => finish())
    expect(listBotResults).toHaveBeenCalledWith(owner.id, owner.primaryFolder, conversationId)
    expect(listBotResults).toHaveBeenCalledWith(other.id, other.primaryFolder, 'project-bot-other')
    expect(visible()).toContain('Other task')
    expect(visible()).not.toContain('Owner task')
    await act(async () => button('Project Bot', projectGroup('Owner'))!.click())
    expect(visible()).toContain('Owner task')
    expect(visible()).not.toContain('Other task')
  })

  it('rejects a direct restore with the right conversation but a different project', async () => {
    await render()
    await act(async () => {
      expect(tabs.current!.restoreSession({ ...restored, projectId: other.id }, owner.primaryFolder, owner.id)).toBe(false)
    })
    expect(projectTabs()).toHaveLength(0)
    expect(container.textContent).not.toContain('Previous project answer')
  })

  it('closes the overview without cancelling the running project turn', async () => {
    const cancel = vi.fn(async () => true)
    let finish!: () => void
    const result: HeadlessTask['result'] = new Promise((resolve) => {
      finish = () => resolve({ id: 'live', pluginId: 'omp', status: 'idle', text: 'Done' })
    })
    run.mockResolvedValueOnce({ id: 'live', cancel, result })
    await render()
    await act(async () => button('Project Bot', projectGroup('Owner'))!.click())
    await send('keep running')
    expect(run).toHaveBeenCalledOnce()
    const close = projectTabs()[0].parentElement!.querySelector<HTMLButtonElement>('.headless-workspace-tab__close')!
    await act(async () => close.click())
    expect(projectTabs()).toHaveLength(0)
    expect(cancel).not.toHaveBeenCalled()
    expect(close.getAttribute('aria-label')).toBe('Close Project Bot')
    await act(async () => finish())
    expect(run).toHaveBeenCalledOnce()
  })

  it('shows one default row per expanded project with no history or startup work', async () => {
    await render()
    expect(button('New Project Bot')).toBeUndefined()
    for (const name of ['Owner', 'Other']) {
      const rows = projectGroup(name).querySelectorAll('button.session-row')
      expect([...rows].filter((row) => row.textContent?.trim() === 'Project Bot')).toHaveLength(1)
    }
    expect(projectTabs()).toHaveLength(0)
    expect(run).not.toHaveBeenCalled()
    expect(createWorktree).not.toHaveBeenCalled()
  })

  it('opens one unsent tab from the default row and reopens it after close or reload', async () => {
    await render()
    const row = button('Project Bot', projectGroup('Owner'))!
    await act(async () => { row.click(); row.click() })
    expect(projectTabs()).toHaveLength(1)
    expect(projectTabs()[0].getAttribute('aria-selected')).toBe('true')
    expect(button('Project Bot', projectGroup('Owner'))?.getAttribute('aria-current')).toBe('true')
    expect(button('Project Bot', projectGroup('Other'))?.getAttribute('aria-current')).toBeNull()
    expect(createWorktree).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()

    await act(async () => root.render(null))
    await render()
    expect(projectTabs()[0].getAttribute('aria-selected')).toBe('true')
    await act(async () => button('Close Project Bot')!.click())
    expect(projectTabs()).toHaveLength(0)
    await act(async () => root.render(null))
    await render()
    expect(projectTabs()).toHaveLength(0)
    await act(async () => button('Project Bot', projectGroup('Owner'))!.click())
    expect(projectTabs()).toHaveLength(1)
    expect(run).not.toHaveBeenCalled()
  })

  it('restores history by conversation ID and sends as a Bot from the owner primary folder', async () => {
    listSessions.mockResolvedValue([normal, restored, { ...restored, id: 'older', updatedAt: '2026-12-23T00:00:00Z' }])
    await render({ history: [normal, restored] })
    expect(container.querySelectorAll('[data-headless-session-id]')).toHaveLength(1)
    expect(container.querySelector('[data-headless-session-id]')?.textContent).toContain('Normal Bot history')
    await act(async () => button('Project Bot', projectGroup('Owner'))!.click())
    expect(readSession).toHaveBeenCalledExactlyOnceWith(owner.id, restored.id)
    expect(container.textContent).toContain('Previous project answer')
    expect(run).not.toHaveBeenCalled()
    await act(async () => tabs.current!.restoreSession(restored, owner.primaryFolder, owner.id))
    expect(projectTabs()).toHaveLength(1)
    await send('Explicit project prompt')
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      pluginId: 'claude', model: 'configured-model', role: 'bot', botConversationId: conversationId,
      projectId: owner.id, cwd: owner.primaryFolder, prompt: 'Explicit project prompt',
    }), expect.any(Function), expect.any(AbortSignal))
    expect(run.mock.calls[0][0].worktreeId).toBeUndefined()
    await act(async () => button('Close Project Bot')!.click())
    await act(async () => button('Project Bot', projectGroup('Owner'))!.click())
    expect(container.textContent).toContain('Previous project answer')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('opens the localized cards detail and keeps normal Bot creation separate', async () => {
    await render({ locale: 'zh-CN', cards: true })
    expect(button('新建项目 Bot')).toBeUndefined()
    await act(async () => button('项目 Bot', projectGroup('Owner'))!.click())
    const workspace = container.querySelector('[data-testid="headless-workspace-tabs"]')!
    expect(workspace.querySelector('header strong')?.textContent).toBe('项目 Bot')
    expect(button('项目 Bot', projectGroup('Owner'))).toBeDefined()
    await send('项目消息')
    await act(async () => tabs.current!.openTab('omp', 'bot'))
    expect(createWorktree).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledTimes(1)
  })
})
