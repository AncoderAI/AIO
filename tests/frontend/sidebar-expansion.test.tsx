// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import App from '../../src/App'
import { writeSidebarHistoryState } from '../../src/components/Sidebar'
import { DEFAULT_SETTINGS, SAMPLE_PROJECTS } from '../../src/lib/data'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

it('hydrates expanded projects, preserves pending reads and refreshes only on reopen or change', async () => {
  const projects = ['owner', 'second', 'third', 'fourth'].map((id) => ({
    ...SAMPLE_PROJECTS[0],
    id,
    name: id,
    path: `/${id}`,
    primaryFolder: `/${id}`,
    folders: [`/${id}`],
  }))
  const listeners = new Set<() => void>()
  const list = vi.fn(async (_path: string) => [])
  const listSessions = vi.fn(async (id: string) =>
    id === 'third'
      ? [
          {
            projectId: id,
            id: 'history',
            title: 'Third history',
            cwd: '/third',
            pluginId: 'claude',
            updatedAt: '2026-12-10T13:00:00Z',
          },
        ]
      : [],
  )
  const readSession = vi.fn()
  let finish!: () => void
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  const listRestorable = vi.fn(async (ids: string[]) => {
    if (ids.includes('second')) await pending
    return { second: [{ id: 'terminal', cwd: '/second', agent: 'omp' }] }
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
    event: { listen: async () => subscribe() },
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
      list: async () => projects,
      listWorktrees: empty,
      listAgentWorktrees: empty,
    },
    headless: { run: vi.fn(), readSession, listSessions, onEvent: subscribe },
    sessions: {
      list,
      onChanged: (callback: () => void) => {
        listeners.add(callback)
        return () => listeners.delete(callback)
      },
    },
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
    terminal: { listRestorable },
  })
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)

  window.localStorage.setItem(
    'aio.headless-workspace-tabs.v1',
    JSON.stringify({
      version: 1,
      scopes: {
        'third\0/third': {
          activeId: 'history-history',
          tabs: [
            {
              id: 'history-history',
              projectId: 'third',
              ownerProjectId: 'third',
              sourceCwd: '/third',
              cwd: '/third',
              provider: 'claude',
              ordinal: 1,
            },
          ],
        },
      },
    }),
  )
  writeSidebarHistoryState({ expandedProjectIds: ['second'] })
  try {
    await act(async () => root.render(<App />))
    const row = (id: string) => {
      const project = container.querySelector(`button[title="/${id}"]`)?.closest('.project-row')
      if (!project) throw new Error(`Missing project ${id}`)
      return project
    }
    const toggle = async (id: string) =>
      act(async () => row(id).querySelector<HTMLButtonElement>('.project-row__collapse')?.click())
    await vi.waitFor(
      async () => {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10))
        })
        expect(listRestorable).toHaveBeenCalledWith(['second'])
      },
      { interval: 1 },
    )
    expect(listSessions).toHaveBeenCalledWith('second')
    expect(list).toHaveBeenCalledWith('/second', true, projects[1].harness)
    await act(async () => row('third').querySelector<HTMLButtonElement>('.project-row__main')?.focus())
    expect(listSessions).toHaveBeenCalledWith('third')
    expect(readSession).not.toHaveBeenCalled()
    list.mockClear()
    listSessions.mockClear()
    listRestorable.mockClear()
    await toggle('third')
    expect(row('third').querySelector('.project-row__collapse')?.getAttribute('aria-expanded')).toBe('true')
    expect(row('third').parentElement?.textContent).toContain('Third history')
    expect(listRestorable.mock.calls).toEqual([[['third']]])
    expect(listSessions).not.toHaveBeenCalled()
    expect(list.mock.calls.map(([path]) => path)).toEqual(['/third'])
    await act(async () => finish())
    expect(row('second').parentElement?.textContent).toContain('OMP')
    await toggle('third')
    await toggle('third')
    expect(listRestorable.mock.calls).toEqual([[['third']], [['third']]])
    expect(listSessions.mock.calls).toEqual([['third']])

    // A hover read that completes after expansion must not suppress the next reopen.
    let release!: () => void
    listSessions.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve([]) }))
    await act(async () => row('fourth').querySelector<HTMLButtonElement>('.project-row__main')?.focus())
    await toggle('fourth')
    await act(async () => release())
    await toggle('fourth')
    await toggle('fourth')
    expect(listSessions.mock.calls.filter(([id]) => id === 'fourth')).toHaveLength(2)
    list.mockClear()
    await act(async () => {
      for (const notify of listeners) notify()
    })
    await toggle('third')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120))
    })
    expect(list.mock.calls.some(([path]) => path === '/second')).toBe(true)
    expect(readSession).not.toHaveBeenCalled()
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
    window.localStorage.clear()
  }
})
