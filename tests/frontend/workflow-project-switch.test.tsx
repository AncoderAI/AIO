// @vitest-environment jsdom

import { act, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import App from '../../src/App'
import { DEFAULT_SETTINGS, SAMPLE_PROJECTS, SAMPLE_SESSIONS } from '../../src/lib/data'
import type { ProjectRecord, SessionRecord } from '../../src/types/api'
import type { WorkflowRun } from '../../src/types/workflow'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

type ActivateProject = (project: ProjectRecord, session?: SessionRecord) => void
let activateProject: ActivateProject | undefined
let bootstrapProjects = SAMPLE_PROJECTS
let replaceProjects: ((projects: ProjectRecord[]) => void) | undefined

vi.mock('@/hooks/useAgentEvents', () => ({ useAgentEvents: vi.fn() }))
vi.mock('@/hooks/useBootstrap', () => ({
  useBootstrap({ setProjects, activateWorkspace }: { setProjects(projects: ProjectRecord[]): void; activateWorkspace: ActivateProject }) {
    activateProject = activateWorkspace
    useLayoutEffect(() => {
      replaceProjects = setProjects
      setProjects(bootstrapProjects)
      activateWorkspace(bootstrapProjects[0])
      return () => { replaceProjects = undefined }
    }, [setProjects, activateWorkspace])
    return { initialized: true, workspaceReady: true }
  },
}))

it.each([
  ...['reopen success', 'reopen failure', 'hidden failure', 'offline'].map((outcome) => ({ outcome, page: '', open: false })),
  ...['toggle', 'success', 'failure', 'normal restart', 'crash recovery', 'consecutive restarts', 'worktree recovery']
    .map((outcome) => ({ outcome, page: '', open: false })),
  ...['gateway', 'usage', 'settings', 'memory'].flatMap((page) =>
    [false, true].map((open) => ({ outcome: `enter ${page} with tools ${open ? 'open' : 'closed'}`, page, open })),
  ),
])('handles project tools ($outcome)', async ({ outcome, page, open }) => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  const subscribe = () => () => undefined
  const empty = async () => []
  const list = vi.fn(empty)
  let rejectStart: (error: Error) => void
  let resolveStart: ((run: WorkflowRun) => void) | undefined
  const start = vi.fn(
    () =>
      new Promise<WorkflowRun>((resolve, reject) => {
        rejectStart = reject
        resolveStart = resolve
      }),
  )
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
    browser: { state: async () => ({ tabs: [] }), onChanged: subscribe, onPointer: subscribe, onActivity: subscribe },
    longRun: { get: async () => null, onChanged: subscribe, listTasks: empty, onTasksChanged: subscribe },
    skillRuns: { get: async () => null, onChanged: subscribe },
    updates: { getState: async () => ({ phase: 'unsupported' }), onChanged: subscribe },
    plugins: { list: async () => ({ skills: [] }) },
    providers: { catalog: async () => ({ providers: [], models: [] }) },
    subscriptions: { list: empty },
    terminal: {},
    git: { status: async () => ({ isRepo: true, files: [] }) },
    projectTools: { request: vi.fn() },
    workflows: { list, start, resume: vi.fn() },
  })
  const host = document.body.appendChild(document.createElement('div'))
  let root = createRoot(host)
  try {
    if (outcome === 'worktree recovery') {
      const project = SAMPLE_PROJECTS[0]
      const cwd = `${project.primaryFolder}/.worktrees/restored`
      bootstrapProjects = [{ ...project, primaryFolder: cwd, folders: [...project.folders, cwd] }]
    }
    await act(async () => root.render(<App />))
    const click = async (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click())
    const toggleTools = () => click('.sidebar-rail #workbench-project-tools-button')
    const expectTools = (open: boolean) => {
      const toggle = host.querySelector<HTMLButtonElement>('#workbench-project-tools-button')!
      expect(host.querySelectorAll('#workbench-project-tools-button')).toHaveLength(1)
      expect(toggle.title).toBeTruthy()
      expect(toggle.querySelector('.lucide-monitor-cloud')).not.toBeNull()
      expect(toggle.getAttribute('aria-expanded')).toBe(String(open))
      expect(toggle.classList.contains('is-active')).toBe(open)
      expect(host.querySelectorAll('#workbench-project-tools')).toHaveLength(open ? 1 : 0)
      expect(Array.from(host.querySelectorAll('.project-tools > button'), (button) => button.textContent))
        .toEqual(open ? ['ACP Agent', '远程工作台'] : [])
      expect(host.querySelectorAll('.workflow-panel')).toHaveLength(open ? 1 : 0)
    }
    const expectFreshMount = () => {
      expectTools(false)
      expect(host.querySelector('.project-tools')).toBeNull()
      expect(list).not.toHaveBeenCalled()
    }
    expectFreshMount()
    if (page) {
      const button = `.sidebar-rail #workbench-${page}-button`
      const expectNoPanels = () => {
        expect(document.querySelectorAll('.project-tools, .workflow-panel, #workbench-project-tools')).toHaveLength(0)
        // No night tasks in this fixture, so even an empty tool wrapper would be a leftover.
        expect(document.querySelectorAll('.night-task-global-entry > *')).toHaveLength(0)
      }
      if (open) await toggleTools()
      expectTools(open)
      await click(button)
      expect(document.querySelector(button)?.getAttribute('aria-current')).toBe('page')
      expect(document.querySelectorAll('#workbench-project-tools-button, [aria-controls="workbench-project-tools"]')).toHaveLength(0)
      expectNoPanels()
      await click('.title-toolbar__close-page')
      expectTools(false)
      expectNoPanels()
      return
    }
    if (outcome === 'offline') list.mockRejectedValueOnce(new Error('Offline query'))
    await toggleTools()
    expectTools(true)
    if (outcome === 'offline') {
      expect(host.textContent).toContain('Offline query')
      expect(host.querySelector('.workflow-panel__empty')).toBeNull()
      await toggleTools()
      await toggleTools()
      expect(host.querySelector('.workflow-panel__empty')).not.toBeNull()
      return
    }
    if (['normal restart', 'crash recovery', 'consecutive restarts', 'worktree recovery'].includes(outcome)) {
      const project = bootstrapProjects[0]
      expect(list).toHaveBeenCalledWith(project.id, project.primaryFolder)
      const restart = async (crashed: boolean) => {
        // A crashed renderer cannot persist changes from React's unmount cleanup.
        const snapshot = crashed ? Object.entries(window.localStorage) : undefined
        if (!crashed) window.dispatchEvent(new Event('beforeunload'))
        act(() => root.unmount())
        if (snapshot) {
          window.localStorage.clear()
          for (const [key, value] of snapshot) window.localStorage.setItem(key, value)
        }
        list.mockClear()
        root = createRoot(host)
        await act(async () => root.render(<App />))
        expectFreshMount()
        await toggleTools()
        expectTools(true)
        expect(list).toHaveBeenCalledWith(project.id, project.primaryFolder)
      }
      await restart(outcome !== 'normal restart')
      if (outcome === 'consecutive restarts') await restart(false)
      return
    }
    if (outcome === 'toggle') {
      const panel = host.querySelector('#workbench-project-tools')
      if (!panel) throw new Error('Missing tools panel')
      expect(panel.parentElement?.classList.contains('workbench-content')).toBe(true)
      expect(panel.querySelector('.workflow-panel')).not.toBeNull()
      expect(host.querySelector('.night-task-global-entry .project-tools')).toBeNull()
      const handle = panel.querySelector('[data-testid="project-tools-resize"]')
      if (!handle) throw new Error('Missing resize handle')
      expect(handle.getAttribute('aria-valuenow')).toBe('320')
      await act(async () => { handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })) })
      expect(Number(handle.getAttribute('aria-valuenow'))).toBeLessThan(320)
      await act(async () => { handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
      expect(handle.getAttribute('aria-valuenow')).toBe('320')
      await click('#workbench-project-tools > header button')
      expectTools(false)
      await toggleTools()
      expectTools(true)
      await act(async () => activateProject?.(SAMPLE_PROJECTS[1]))
      expectTools(false)
      await act(async () => activateProject?.(SAMPLE_PROJECTS[0]))
      expectTools(false)
      await toggleTools()
      expectTools(true)
      const project = SAMPLE_PROJECTS[0]
      const folder = `${project.primaryFolder}/other`
      await act(async () => replaceProjects?.([{ ...project, primaryFolder: folder, folders: [...project.folders, folder] }]))
      expectTools(false)
      await act(async () => replaceProjects?.(SAMPLE_PROJECTS))
      expectTools(false)
      await toggleTools()
      expectTools(true)
      const draft = host.querySelector<HTMLTextAreaElement>('[data-testid="workflow-goal"]')
      if (!draft) throw new Error('Missing workflow goal')
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(draft, 'Keep my workflow draft')
        draft.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => activateProject?.(SAMPLE_PROJECTS[0], SAMPLE_SESSIONS[0]))
      expectTools(true)
      await act(async () => activateProject?.(SAMPLE_PROJECTS[0]))
      expectTools(true)
      expect(host.querySelector('[data-testid="workflow-goal"]')).toBe(draft)
      expect(draft.value).toBe('Keep my workflow draft')
      await click('#workbench-subscriptions-button')
      expectTools(false)
      await click('#workbench-subscriptions-button')
      expectTools(false)
      await toggleTools()
      expectTools(true)
      return
    }
    const input = host.querySelector<HTMLTextAreaElement>('[data-testid="workflow-goal"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, 'Old project workflow')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => host.querySelector<HTMLFormElement>('.workflow-panel__create')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect(start).toHaveBeenCalledWith(SAMPLE_PROJECTS[0].id, SAMPLE_PROJECTS[0].primaryFolder, expect.anything())
    const reopen = outcome.startsWith('reopen') || outcome === 'hidden failure'
    if (reopen) await toggleTools()
    else await act(async () => activateProject?.(SAMPLE_PROJECTS[1]))
    expectTools(false)
    if (outcome === 'hidden failure') await act(async () => rejectStart(new Error('Start failed while hidden')))
    await toggleTools()
    expectTools(true)
    if (outcome === 'hidden failure') {
      expect(host.textContent).toContain('Start failed while hidden')
      return
    }
    if (reopen) {
      const next = host.querySelector<HTMLTextAreaElement>('[data-testid="workflow-goal"]')
      const button = host.querySelector<HTMLButtonElement>('[data-testid="workflow-start"]')
      if (!next?.form || !button) throw new Error('Missing workflow form')
      const form = next.form
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(next, 'Old project workflow')
        next.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(button.disabled).toBe(true)
      await act(async () => form.requestSubmit())
      expect(start).toHaveBeenCalledTimes(1)
      if (outcome === 'reopen failure') {
        await act(async () => rejectStart(new Error('Reopened start failure')))
        expect(host.textContent).toContain('Reopened start failure')
        expect(button.disabled).toBe(false)
        return
      }
    }
    if (outcome === 'failure') {
      await act(async () => rejectStart(new Error('Stale start failure')))
      expect(host.textContent).not.toContain('Stale start failure')
      return
    }
    await act(async () =>
      resolveStart?.({
        id: 'stale-run',
        projectId: SAMPLE_PROJECTS[0].id,
        cwd: SAMPLE_PROJECTS[0].primaryFolder,
        workspace: `${SAMPLE_PROJECTS[0].primaryFolder}/.worktrees/stale`,
        prompt: 'Old project workflow',
        agent: 'codex',
        status: 'ready',
        updatedAt: 1,
        stages: [],
      }),
    )
    expect(Boolean(host.querySelector('[data-workflow-id="stale-run"]'))).toBe(reopen)
  } finally {
    act(() => root.unmount())
    host.remove()
    activateProject = undefined
    bootstrapProjects = SAMPLE_PROJECTS
    vi.unstubAllGlobals()
    window.localStorage.clear()
  }
})

it.each(['legacy', 'paged', 'changed cursor', 'late resume', 'late report'])('handles workflow requests with %s', async (mode) => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  const subscribe = () => () => undefined
  const empty = async () => []
  const readyRun: WorkflowRun = {
    id: 'run-1',
    projectId: SAMPLE_PROJECTS[0].id,
    cwd: SAMPLE_PROJECTS[0].primaryFolder,
    workspace: `${SAMPLE_PROJECTS[0].primaryFolder}/.worktrees/run-1`,
    prompt: 'Ship',
    agent: 'codex',
    status: 'ready',
    updatedAt: 1,
    stages: [
      { name: 'plan', status: 'completed', attemptId: 'attempt-plan' },
      { name: 'develop', status: 'pending' },
      { name: 'test', status: 'pending' },
      { name: 'review', status: 'pending' },
    ],
  }
  let resolveOlderPoll: ((runs: WorkflowRun[]) => void) | undefined
  const list = vi
    .fn()
    .mockResolvedValueOnce([readyRun])
    .mockImplementation(
      () =>
        new Promise<WorkflowRun[]>((resolve) => {
          resolveOlderPoll = resolve
        }),
    )
  const resumedRun: WorkflowRun = {
    ...readyRun,
    status: 'failed',
    reason: 'Newer resume result',
    updatedAt: 2,
    stages: [
      { name: 'plan', status: 'completed', attemptId: 'attempt-plan' },
      { name: 'develop', status: 'failed', attemptId: 'attempt-develop' },
      { name: 'test', status: 'pending' },
      { name: 'review', status: 'pending' },
    ],
  }
  let rejectPending: (error: Error) => void
  const pending = <T,>() => new Promise<T>((_, reject) => { rejectPending = reject })
  const resume = vi.fn(() => mode === 'late resume' ? pending<WorkflowRun>() : Promise.resolve(resumedRun))
  const issue = { id: 'leftover', workspace: 'C:/leftover', reason: 'Check leftover' }
  const first = { runs: [readyRun], revision: 'v1', nextCursor: 'older', issues: [issue] }
  const history = { ...readyRun, id: 'old', stages: [{ name: 'plan', status: 'completed', attempts: [
    { id: 'old-attempt', startedAt: 1, status: 'completed', truncated: true, summary: 'Preview' },
  ] }] }
  const page = vi.fn()
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ runs: [history], revision: mode === 'changed cursor' ? 'v2' : 'v1', issues: [] })
    .mockResolvedValueOnce(mode === 'changed cursor'
      ? { ...first, revision: 'v2', runs: [resumedRun] }
      : { runs: [], revision: 'v1', unchanged: true, issues: [] })
    .mockResolvedValueOnce({ ...first, revision: 'v2' })
    .mockResolvedValue({ runs: [readyRun], revision: 'v3', issues: [] })
  const report = vi.fn(() => mode === 'late report' ? pending<string>() : Promise.resolve('Full report content'))
  const resolveIssue = vi.fn(async () => undefined)
  let poll: (() => void) | undefined
  let scheduledPolls = 0
  vi.spyOn(window, 'setTimeout').mockImplementation(((handler: TimerHandler, timeout?: number) => {
    if (timeout === 2_000 && typeof handler === 'function') {
      scheduledPolls += 1
      poll = handler as () => void
    }
    return 1
  }) as typeof window.setTimeout)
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
    browser: { state: async () => ({ tabs: [] }), onChanged: subscribe, onPointer: subscribe, onActivity: subscribe },
    longRun: { get: async () => null, onChanged: subscribe, listTasks: empty, onTasksChanged: subscribe },
    skillRuns: { get: async () => null, onChanged: subscribe },
    updates: { getState: async () => ({ phase: 'unsupported' }), onChanged: subscribe },
    plugins: { list: async () => ({ skills: [] }) },
    providers: { catalog: async () => ({ providers: [], models: [] }) },
    subscriptions: { list: empty },
    terminal: {},
    git: { status: async () => ({ isRepo: true, files: [] }) },
    workflows: { list, start: vi.fn(), resume, ...(mode !== 'legacy' ? { page, report, resolveIssue } : {}) },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(async () => root.render(<App />))
    await act(async () => host.querySelector<HTMLButtonElement>('#workbench-project-tools-button')!.click())
    expect(host.querySelector('[data-workflow-id="run-1"]')).not.toBeNull()
    if (mode !== 'legacy') {
      const project = SAMPLE_PROJECTS[0]
      const click = async (id: string) => act(async () => host.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')!.click())
      expect(list).not.toHaveBeenCalled()
      expect(page).toHaveBeenCalledWith(project.id, project.primaryFolder, {})
      if (mode === 'late resume' || mode === 'late report') {
        if (mode === 'late report') await click('workflow-load-more')
        await click(mode === 'late resume' ? 'workflow-continue' : 'workflow-report')
        await act(async () => activateProject?.(SAMPLE_PROJECTS[1]))
        await act(async () => activateProject?.(SAMPLE_PROJECTS[0]))
        expect(host.querySelector('.workflow-panel')).toBeNull()
        await act(async () => host.querySelector<HTMLButtonElement>('#workbench-project-tools-button')!.click())
        expect(host.querySelector('.workflow-panel')).not.toBeNull()
        await act(async () => rejectPending(new Error('Stale operation failure')))
        expect(host.textContent).not.toContain('Stale operation failure')
        return
      }
      await click('workflow-load-more')
      if (mode === 'changed cursor') {
        expect(page).toHaveBeenLastCalledWith(project.id, project.primaryFolder, {})
        expect(host.querySelector('[data-workflow-id="old"]')).toBeNull()
        expect(host.textContent).toContain('Newer resume result')
        return
      }
      expect(page).toHaveBeenLastCalledWith(project.id, project.primaryFolder, { cursor: 'older' })
      expect(report).not.toHaveBeenCalled()
      await click('workflow-report')
      expect(report).toHaveBeenCalledWith(project.id, project.primaryFolder, 'old-attempt')
      expect(host.textContent).toContain('Full report content')
      await act(async () => poll?.())
      expect(page).toHaveBeenLastCalledWith(project.id, project.primaryFolder, { revision: 'v1' })
      expect(host.querySelector('[data-workflow-id="old"]')).not.toBeNull()
      expect(host.textContent).toContain(issue.reason)
      await act(async () => poll?.())
      expect(host.querySelector('[data-workflow-id="old"]')).toBeNull()
      await click('workflow-issue-retry')
      expect(resolveIssue).toHaveBeenCalledWith(project.id, project.primaryFolder, issue.id, 'retry')
      expect(host.textContent).not.toContain(issue.reason)
      return
    }
    expect(scheduledPolls).toBe(1)
    await act(async () => poll?.())
    expect(list).toHaveBeenCalledTimes(2)
    expect(scheduledPolls).toBe(1)
    const slowRun = { ...readyRun, reason: 'Slow response accepted', updatedAt: 2 }
    await act(async () => resolveOlderPoll?.([slowRun]))
    expect(host.textContent).toContain('Slow response accepted')
    expect(scheduledPolls).toBe(2)
    await act(async () => poll?.())
    expect(list).toHaveBeenCalledTimes(3)
    expect(scheduledPolls).toBe(2)
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="workflow-continue"]')!.click())
    expect(host.textContent).toContain('Newer resume result')
    await act(async () => resolveOlderPoll?.([readyRun]))
    expect(host.textContent).toContain('Newer resume result')
    expect(scheduledPolls).toBe(3)
    expect(resume).toHaveBeenCalledWith(SAMPLE_PROJECTS[0].id, SAMPLE_PROJECTS[0].primaryFolder, 'run-1', { action: 'continue', attemptId: 'attempt-plan' })
  } finally {
    act(() => root.unmount())
    host.remove()
    activateProject = undefined
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    window.localStorage.clear()
  }
})
