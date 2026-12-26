// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import App from '../../src/App'
import { DEFAULT_SETTINGS, SAMPLE_PROJECTS } from '../../src/lib/data'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

it('opens and reopens the default Project Bot row and sends from the primary folder without a worktree', async () => {
  const project = {
    ...SAMPLE_PROJECTS[0],
    id: 'owner',
    path: '/project.code-workspace',
    folders: ['/primary', '/other'],
    primaryFolder: '/primary',
  }
  const createAgentWorktree = vi.fn()
  const run = vi.fn().mockResolvedValue({
    id: 'job',
    result: new Promise(() => {}),
    cancel: async () => true,
  })
  const subscribe = () => () => {}
  const empty = async () => []
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('__TAURI__', {
    core: { invoke: async () => ({}) },
    event: { listen: subscribe },
  })
  vi.stubGlobal('prime', {
    app: {
      getMeta: async () => ({
        platform: 'win32',
        harnesses: { omp: { path: '/omp' } },
      }),
    },
    settings: {
      get: async () => ({
        ...DEFAULT_SETTINGS,
        locale: 'en',
        headlessWorkspaceCards: false,
      }),
    },
    projects: {
      list: async () => [project],
      listWorktrees: empty,
      createAgentWorktree,
      listAgentWorktrees: async () => [{ id: 'existing', projectId: project.id, cwd: project.primaryFolder }],
    },
    headless: { run, listSessions: empty, onEvent: subscribe },
    sessions: { list: empty, onChanged: subscribe },
    agent: { list: empty, onEvent: subscribe },
    browser: {
      state: async () => ({ tabs: [] }),
      onChanged: subscribe,
      onPointer: subscribe,
      onActivity: subscribe,
    },
    longRun: {
      get: async () => null,
      onChanged: subscribe,
      listTasks: empty,
      onTasksChanged: subscribe,
    },
    skillRuns: { get: async () => null, onChanged: subscribe },
    updates: {
      getState: async () => ({ phase: 'unsupported' }),
      onChanged: subscribe,
    },
    git: { status: async () => ({ isRepo: true, files: [] }) },
    plugins: { list: async () => ({ skills: [] }) },
    providers: { catalog: async () => ({ providers: [], models: [] }) },
    terminal: {},
  })
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const botTabs = () => container.querySelectorAll('.headless-workspace-tab[data-role="bot"]')
  const clickSidebar = async (label: string) => {
    const button = [...container.querySelectorAll<HTMLButtonElement>('.sidebar button')].find(
      (item) => item.textContent?.trim() === label,
    )
    if (!button) throw new Error(`Missing Sidebar button: ${label}`)
    await act(async () => button.click())
  }
  try {
    await act(async () => root.render(<App />))
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise(requestAnimationFrame)
      })
      expect(container.querySelector('.project-row')).not.toBeNull()
    })
    const expand = container.querySelector<HTMLButtonElement>('.project-row__collapse[aria-expanded="false"]')
    if (expand) await act(async () => expand.click())
    expect(container.textContent).not.toContain('New Project Bot')
    const rows = [...container.querySelectorAll('.project-group button.session-row')]
    expect(rows.filter((row) => row.textContent?.trim() === 'Project Bot')).toHaveLength(1)
    expect(botTabs()).toHaveLength(0)
    expect(run).not.toHaveBeenCalled()
    expect(createAgentWorktree).not.toHaveBeenCalled()
    await clickSidebar('Project Bot')
    expect(botTabs()).toHaveLength(1)
    const tab = botTabs()[0]
    expect(tab.getAttribute('data-worktree-id')).toBeNull()
    await clickSidebar('Project Bot')
    expect(botTabs()).toHaveLength(1)
    expect(botTabs()[0]).toBe(tab)
    const close = tab.querySelector<HTMLButtonElement>('.headless-workspace-tab__close')
    if (!close) throw new Error('Missing Project Bot close button')
    await act(async () => close.click())
    expect(botTabs()).toHaveLength(0)
    await clickSidebar('Project Bot')
    expect(botTabs()).toHaveLength(1)
    expect(botTabs()[0].querySelector('[role="tab"]')?.getAttribute('title')).toBe(project.primaryFolder)
    const input = container.querySelector<HTMLTextAreaElement>(
      '[data-headless-tab]:not([hidden]) [data-testid="headless-bot-input"]',
    )
    if (!input?.form) throw new Error('Missing Project Bot composer')
    const form = input.form
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, 'inspect project')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => form.requestSubmit())
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][0]).toMatchObject({
      projectId: project.id,
      cwd: project.primaryFolder,
      role: 'bot',
      botConversationId: 'project-bot-owner',
      prompt: 'inspect project',
    })
    expect(run.mock.calls[0][0].worktreeId).toBeUndefined()
    expect(botTabs()[0].getAttribute('data-worktree-id')).toBeNull()
    expect(createAgentWorktree).not.toHaveBeenCalled()
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
    window.localStorage.clear()
  }
})
