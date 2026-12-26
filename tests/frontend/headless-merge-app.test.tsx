// @vitest-environment jsdom

import { act, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import App from '../../src/App'
import { DEFAULT_SETTINGS, SAMPLE_PROJECTS } from '../../src/lib/data'
import { setPredictionEnabled } from '../../src/lib/prediction'
import type { ProjectRecord } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const events = vi.fn()
vi.mock('@/hooks/useAgentEvents', () => ({ useAgentEvents: (options: unknown) => events(options) }))
vi.mock('@/hooks/useBootstrap', () => ({
  useBootstrap({ setProjects, activateWorkspace }: {
    setProjects(projects: ProjectRecord[]): void
    activateWorkspace(project: ProjectRecord): void
  }) {
    useLayoutEffect(() => {
      setProjects(SAMPLE_PROJECTS)
      activateWorkspace(SAMPLE_PROJECTS[0])
    }, [setProjects, activateWorkspace])
    return { initialized: true, workspaceReady: true }
  },
}))
vi.mock('@/components/GitWorkspace', () => ({
  GitWorkspace: ({ projectRoot }: { projectRoot: string }) => <span data-git-root={projectRoot} />,
}))
vi.mock('@/components/HeadlessWorkspaceTabs', () => ({
  HeadlessWorkspaceTabs: (props: Record<string, unknown>) => (
    <span data-tabs data-action={typeof props.onPredictionAction} />
  ),
}))
vi.mock('@/components/inspector/FilesPanel', () => ({
  FilesPanel: ({ project }: { project: ProjectRecord }) => <span data-files-root={project.primaryFolder} />,
}))

it('exposes no prediction actions and opens project panels only through manual navigation', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const empty = async () => []
  const subscribe = () => () => undefined
  vi.stubGlobal('__TAURI__', {
    core: { invoke: async () => ({ claude: { available: false }, codex: { available: false } }) },
    event: { listen: async () => () => undefined },
  })
  vi.stubGlobal('prime', {
    app: { getMeta: async () => ({ platform: 'win32', harnesses: { omp: { path: '/omp' } } }) },
    settings: { get: async () => ({ ...DEFAULT_SETTINGS, locale: 'en', onboardingCompleted: true }) },
    projects: { list: empty, listTrashedAgentWorktrees: empty },
    headless: { run: vi.fn(), listSessions: empty, onEvent: subscribe },
    sessions: { list: empty, onChanged: subscribe },
    agent: { list: empty, onEvent: subscribe },
    browser: {
      state: async () => ({ tabs: [] }),
      onChanged: subscribe,
      onPointer: subscribe,
      onActivity: subscribe,
    },
    longRun: { get: async () => null, onChanged: subscribe, listTasks: empty, onTasksChanged: subscribe },
    skillRuns: { get: async () => null, onChanged: subscribe },
    updates: { getState: async () => ({ phase: 'unsupported' }), onChanged: subscribe },
    plugins: { list: async () => ({ skills: [] }) },
    providers: { catalog: async () => ({ providers: [], models: [] }) },
    subscriptions: { list: empty },
    terminal: {},
    git: { status: async () => ({ isRepo: true, files: [] }) },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const click = async (selector: string) => {
    const button = host.querySelector<HTMLButtonElement>(selector)
    if (!button) throw new Error(selector)
    await act(async () => button.click())
  }
  try {
    setPredictionEnabled(true)
    await act(async () => root.render(<App />))
    expect(host.querySelector('[data-tabs]')?.getAttribute('data-action')).toBe('undefined')
    expect(host.querySelector('#workbench-git-pane, #inspector-panel-files')).toBeNull()
    expect(host.querySelector('.session-workspace')?.closest('[hidden]')).toBeNull()
    expect(events.mock.lastCall?.[0].activeSessionVisible).toBe(true)
    await click('#workbench-git-button')
    expect(host.querySelector('[data-git-root]')?.getAttribute('data-git-root')).toBe(SAMPLE_PROJECTS[0].primaryFolder)
    expect(events.mock.lastCall?.[0].activeSessionVisible).toBe(false)
    await click('#workbench-files-button')
    expect(host.querySelector('#workbench-git-pane')?.hasAttribute('hidden')).toBe(true)
    expect(host.querySelector('[data-files-root]')?.getAttribute('data-files-root')).toBe(SAMPLE_PROJECTS[0].primaryFolder)
    expect(events.mock.lastCall?.[0].activeSessionVisible).toBe(true)
  } finally {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
    window.localStorage.clear()
  }
})
