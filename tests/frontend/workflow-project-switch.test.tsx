// @vitest-environment jsdom

import { act, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import App from '../../src/App'
import { DEFAULT_SETTINGS, SAMPLE_PROJECTS } from '../../src/lib/data'
import type { ProjectRecord } from '../../src/types/api'
import type { WorkflowRun } from '../../src/types/workflow'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

let activateProject: ((project: ProjectRecord) => void) | undefined

vi.mock('@/hooks/useAgentEvents', () => ({ useAgentEvents: vi.fn() }))
vi.mock('@/hooks/useBootstrap', () => ({
  useBootstrap({ setProjects, activateWorkspace }: { setProjects(projects: ProjectRecord[]): void; activateWorkspace(project: ProjectRecord): void }) {
    activateProject = activateWorkspace
    useLayoutEffect(() => {
      setProjects(SAMPLE_PROJECTS)
      activateWorkspace(SAMPLE_PROJECTS[0])
    }, [setProjects, activateWorkspace])
    return { initialized: true, workspaceReady: true }
  },
}))

it.each(['success', 'failure'])('discards a late workflow start %s after switching projects', async (outcome) => {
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
    workflows: { list: empty, start, resume: vi.fn() },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(async () => root.render(<App />))
    const input = host.querySelector<HTMLTextAreaElement>('[data-testid="workflow-goal"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, 'Old project workflow')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => host.querySelector<HTMLFormElement>('.workflow-panel__create')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect(start).toHaveBeenCalledWith(SAMPLE_PROJECTS[0].id, SAMPLE_PROJECTS[0].primaryFolder, expect.anything())
    await act(async () => activateProject?.(SAMPLE_PROJECTS[1]))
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
    expect(host.querySelector('[data-workflow-id="stale-run"]')).toBeNull()
  } finally {
    act(() => root.unmount())
    host.remove()
    activateProject = undefined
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
