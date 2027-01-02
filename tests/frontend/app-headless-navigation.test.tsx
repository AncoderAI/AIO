// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import App from '../../src/App'
import { DEFAULT_SETTINGS, SAMPLE_PROJECTS } from '../../src/lib/data'
import type { AgentWorktreeRecord, AgentWorktreeTrashEntry, HeadlessJob, HeadlessSessionSummary } from '../../src/types/api'

let openHistory: (summary: HeadlessSessionSummary) => Promise<void>
let sidebarJobs: HeadlessJob[] = []
vi.mock('../../src/components/Sidebar', async (original) => ({
  ...await original<typeof import('../../src/components/Sidebar')>(),
  Sidebar: ({ onOpenHeadlessSession, pendingHeadlessSession, activeHeadlessSessionId, activeProjectId, runningHeadlessJobs }: { runningHeadlessJobs: HeadlessJob[]; activeHeadlessSessionId?: string; activeProjectId?: string; onOpenHeadlessSession: typeof openHistory; pendingHeadlessSession?: HeadlessSessionSummary }) => {
    sidebarJobs = runningHeadlessJobs
    openHistory = onOpenHeadlessSession
    return <span data-highlight={pendingHeadlessSession?.id ?? activeHeadlessSessionId} data-project={activeProjectId} data-pending={pendingHeadlessSession?.id} />
  },
}))
vi.mock('../../src/components/HeadlessBotWorkspace', async (original) => ({
  ...await original<typeof import('../../src/components/HeadlessBotWorkspace')>(),
  HeadlessBotWorkspace: (props: Record<string, unknown>) => (
    <span data-workspace data-action={typeof props.onPredictionAction}>
      {props.readOnly ? <span data-archive /> : <textarea disabled={Boolean(props.needsValidation)} />}
    </span>
  ),
}))

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const summary = {
  projectId: 'owner', id: 'previous', cwd: '/primary', pluginId: 'claude' as const,
  title: 'Previous', updatedAt: '2026-12-10T13:00:00Z',
}

function toolsButton(container: HTMLElement) {
  const button = container.querySelector<HTMLButtonElement>('#workbench-project-tools-button')
  if (!button) throw new Error('Missing project tools button')
  return button
}

async function withTabs(check: (container: HTMLElement, resolve: () => void) => Promise<void>, overrides = {}) {
  let resolve!: () => void
  const pending = new Promise<void>((done) => { resolve = done })
  const readSession = vi.fn(async (_owner: string, id: string) => {
    await pending
    if (id === 'failed') throw new Error('Read failed')
    return { ...summary, id, cwd: id === summary.id ? summary.cwd : '/tree', messages: [] }
  })
  const project = {
    ...SAMPLE_PROJECTS[0],
    id: 'owner',
    path: '/project.code-workspace',
    folders: ['/primary', '/other'],
    primaryFolder: '/primary',
  }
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
      list: async () => [project, { ...project, id: 'other', path: '/second', primaryFolder: '/second', folders: ['/second'] }],
      listWorktrees: empty,
      listAgentWorktrees: vi.fn(async () => [{ id: 'existing', projectId: project.id, cwd: project.primaryFolder }]),
      listTrashedAgentWorktrees: vi.fn(empty),
    },
    projectTools: { request: vi.fn() },
    headless: { run: vi.fn(), readSession, listSessions: empty, onEvent: subscribe, ...overrides },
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

  const tab = { projectId: 'owner', ownerProjectId: 'owner', sourceCwd: '/primary', cwd: '/primary', provider: 'claude' }
  window.localStorage.setItem('aio.prediction.enabled', 'true')
  window.localStorage.setItem('aio.headless-workspace-tabs.v1', JSON.stringify({
    version: 1,
    scopes: { 'owner\0/primary': {
      activeId: 'first', tabs: [
        { ...tab, id: 'first', ordinal: 1 },
        { ...tab, id: 'second', ordinal: 2 },
        { ...tab, id: 'history-previous', ordinal: 0 },
      ],
    } },
  }))
  try {
    await act(async () => root.render(<App />))
    await vi.waitFor(() => expect(container.querySelectorAll('.headless-workspace-tab__close')).toHaveLength(3))
    await check(container, resolve)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
    window.localStorage.clear()
  }
}

it('reconciles background jobs without reviving a completion that raced the snapshot', async () => {
  const job: HeadlessJob = { id: 'background', pluginId: 'codex', projectId: 'grant', ownerProjectId: 'other', status: 'running', text: '' }
  let finish!: (jobs: HeadlessJob[]) => void
  const snapshot = new Promise<HeadlessJob[]>(resolve => { finish = resolve })
  const listRunningJobs = vi.fn(async (): Promise<HeadlessJob[]> => []).mockReturnValueOnce(snapshot)
  const listeners = new Set<(job: HeadlessJob) => void>()
  const onEvent = (listener: (job: HeadlessJob) => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  await withTabs(async () => {
    expect(listRunningJobs).toHaveBeenCalledWith('sidebar')
    await act(async () => {
      for (const listener of listeners) listener({ ...job, status: 'completed' })
      finish([job])
      await frame()
    })
    expect(sidebarJobs).toEqual([])
    listRunningJobs.mockResolvedValueOnce([job])
    const focus = () => act(async () => {
      window.dispatchEvent(new Event('focus'))
      await Promise.resolve()
      await frame()
    })
    await focus()
    expect(sidebarJobs).toEqual([job])
    await focus()
    expect(sidebarJobs).toEqual([])
  }, { listRunningJobs, onEvent })
})

it.each([['unrelated', 1], ['same', 2]] as const)('handles closing the %s tab during a history read', async (_, index) => {
  await withTabs(async (container, resolve) => {
    let opening!: Promise<void>
    act(() => { opening = openHistory(summary) })
    await act(async () => container.querySelectorAll<HTMLButtonElement>('.headless-workspace-tab__close')[index].click())
    await act(async () => {
      resolve()
      await opening
    })
    expect(container.querySelector('[data-headless-tab]:not([hidden])')?.getAttribute('data-headless-tab'))
      .toBe(index === 1 ? 'history-previous' : 'first')
  })
})

it('keeps manual history navigation independent of prediction actions', async () => {
  await withTabs(async (container, resolve) => {
    let opening!: Promise<void>
    act(() => { opening = openHistory(summary) })
    expect(container.querySelector('[data-headless-tab="first"] [data-workspace]')?.getAttribute('data-action')).toBe('undefined')
    await act(async () => {
      resolve()
      await opening
    })
    expect(container.querySelector('[data-headless-tab="history-previous"]:not([hidden])')).not.toBeNull()
    expect(container.querySelector('#workbench-git-pane, #inspector-panel-files')).toBeNull()
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const visibleTab = (container: HTMLElement) => container.querySelector('[data-headless-tab]:not([hidden])')
const highlighted = (container: HTMLElement) => container.querySelector('[data-highlight]')?.getAttribute('data-highlight')

it.each(['resolve', 'reject'])('highlights immediately and ignores a stale %s while the latest read is pending', async (result) => {
  await withTabs(async (container, resolve) => {
    const stale = deferred<typeof summary & { messages: [] }>()
    vi.mocked(window.prime!.headless!.readSession!).mockReturnValueOnce(stale.promise)
    let first!: Promise<void>
    let second!: Promise<void>
    act(() => { first = openHistory({ ...summary, id: 'slow' }) })
    expect(highlighted(container)).toBe('slow')
    expect(visibleTab(container)?.getAttribute('data-headless-tab')).toBe('first')
    act(() => { second = openHistory(summary) })
    expect(highlighted(container)).toBe(summary.id)
    await act(async () => {
      if (result === 'reject') stale.reject(new Error('stale failure'))
      else stale.resolve({ ...summary, id: 'slow', messages: [] })
      await first
    })
    expect(highlighted(container)).toBe(summary.id)
    expect(container.textContent).not.toContain('stale failure')
    expect(visibleTab(container)?.getAttribute('data-headless-tab')).toBe('first')
    await act(async () => { resolve(); await second })
    expect(visibleTab(container)?.getAttribute('data-headless-tab')).toBe('history-previous')
    expect(highlighted(container)).toBe(summary.id)
  })
})

it('clears the pending highlight on failure and leaves the current tab intact', async () => {
  await withTabs(async (container) => {
    vi.mocked(window.prime!.headless!.readSession!).mockRejectedValueOnce(new Error('read failed'))
    await act(async () => openHistory(summary))
    expect(highlighted(container)).toBeUndefined()
    expect(visibleTab(container)?.getAttribute('data-headless-tab')).toBe('first')
  })
})

it.each(['writable', 'archived', 'failure', 'navigate'])('previews a loaded worktree during validation and handles %s', async (outcome) => {
  const archived = outcome === 'archived'
  await withTabs(async (container) => {
    const entry = { ...summary, id: 'tree-session', cwd: '/isolated' }
    const tree = { id: 'tree', projectId: 'isolated', cwd: entry.cwd }
    const read = vi.mocked(window.prime!.headless!.readSession!)
    read.mockResolvedValueOnce({ ...entry, messages: [] })
    const list = vi.fn(async () => [tree])
    const trash = vi.fn(async (): Promise<{ ownerProjectId: string; cwd: string }[]> => [])
    Object.assign(window.prime!.projects, { listAgentWorktrees: list, listTrashedAgentWorktrees: trash })
    await act(async () => openHistory(entry))
    const editor = visibleTab(container)?.querySelector('textarea')
    expect(editor).toBeTruthy()
    await act(async () => container.querySelector<HTMLButtonElement>('.headless-workspace-tab [role="tab"]')!.click())
    const pending = deferred<{ ownerProjectId: string; cwd: string }[]>()
    trash.mockReturnValueOnce(pending.promise)
    const toolsToggle = toolsButton(container)
    await act(async () => toolsToggle.click())
    expect(container.querySelector('.project-tools')).not.toBeNull()
    list.mockClear()
    read.mockClear()
    let opening!: Promise<void>
    act(() => { opening = openHistory(entry) })
    expect(highlighted(container)).toBe(entry.id)
    expect(container.querySelector('.headless-history-loading, .headless-history-content[inert]')).toBeNull()
    expect(container.querySelector('#workbench-project-tools-button')).toBe(toolsToggle)
    expect(toolsToggle.disabled).toBe(false)
    expect(toolsToggle.getAttribute('aria-expanded')).toBe('true')
    await act(async () => toolsToggle.click())
    expect(container.querySelector('.project-tools')).toBeNull()
    const preview = visibleTab(container)
    expect(preview?.getAttribute('data-headless-tab')).toBe('history-tree-session')
    expect(preview?.hasAttribute('inert')).toBe(true)
    expect(preview?.getAttribute('aria-busy')).toBe('true')
    expect(preview?.querySelector('textarea')).toBe(editor)
    expect(container.querySelector('.headless-workspace-tab [role="tab"]')?.getAttribute('aria-selected')).toBe('true')
    expect(list).toHaveBeenCalledWith('/primary', false)
    expect(read).not.toHaveBeenCalled()
    if (outcome === 'navigate') {
      await act(async () => container.querySelectorAll<HTMLButtonElement>('.headless-workspace-tab [role="tab"]')[1].click())
      expect(visibleTab(container)?.getAttribute('data-headless-tab')).toBe('second')
    }
    await act(async () => {
      if (outcome === 'failure') pending.reject(new Error('trash check failed'))
      else pending.resolve(archived ? [{ ownerProjectId: 'owner', cwd: entry.cwd }] : [])
      await opening
    })
    expect(container.querySelector('.project-tools')).toBeNull()
    expect(toolsToggle.disabled).toBe(false)
    expect(container.querySelector('[data-headless-tab][inert], [data-headless-tab][aria-busy]')).toBeNull()
    if (outcome === 'navigate' || outcome === 'failure') {
      expect(visibleTab(container)?.getAttribute('data-headless-tab')).toBe(outcome === 'navigate' ? 'second' : 'first')
      expect(highlighted(container)).toBeUndefined()
      expect(editor?.disabled).toBe(true)
      await act(async () => openHistory(entry))
      expect(editor?.disabled).toBe(false)
      expect(read).not.toHaveBeenCalled()
      return
    }
    expect(visibleTab(container)?.getAttribute('data-headless-tab')).toBe('history-tree-session')
    expect(visibleTab(container)?.querySelector('textarea')).toBe(archived ? null : editor)
    expect(Boolean(visibleTab(container)?.querySelector('[data-archive]'))).toBe(archived)
    expect(read).not.toHaveBeenCalled()
  })
})

const tree = { ...summary, id: 'tree', cwd: '/tree', title: 'Tree conversation' }

it('keeps the rail in place and allows project tools during same-project history switches', async () => {
  await withTabs(async (container, resolve) => {
    const toolsToggle = toolsButton(container)
    const clock = toolsToggle.previousElementSibling
    const ide = clock?.previousElementSibling
    expect(ide?.matches('.desktop-ide-menu')).toBe(true)
    expect(clock?.matches('.long-run-panel--rail')).toBe(true)
    await act(async () => toolsToggle.click())
    const panel = container.querySelector('#workbench-project-tools')
    expect(panel).not.toBeNull()
    const openings: Promise<void>[] = []
    for (const target of [tree, summary]) {
      act(() => { openings.push(openHistory(target)) })
      expect(container.querySelector('#workbench-project-tools-button')).toBe(toolsToggle)
      expect(toolsToggle.previousElementSibling).toBe(clock)
      expect(clock?.previousElementSibling).toBe(ide)
      expect(toolsToggle.disabled).toBe(false)
      expect(container.querySelector('#workbench-project-tools')).toBe(panel)
    }
    await act(async () => { resolve(); await Promise.all(openings) })
    expect(highlighted(container)).toBe(summary.id)
    expect(toolsToggle.disabled).toBe(false)
    expect(container.querySelector('#workbench-project-tools')).toBe(panel)
    await act(async () => toolsToggle.click())
    expect(container.querySelector('.project-tools')).toBeNull()
  })
})

it('shows only the latest target while sharing pending checks and blocking old input', async () => {
  await withTabs(async (container, resolve) => {
    const projects = window.prime!.projects
    vi.mocked(projects.listAgentWorktrees!).mockClear()
    vi.mocked(projects.listTrashedAgentWorktrees!).mockClear()
    let openings!: Promise<void>[]
    await act(async () => {
      openings = [openHistory(tree), openHistory({ ...tree, id: 'latest', title: 'Latest' })]
    })
    expect(container.querySelector('[data-pending="latest"]')).not.toBeNull()
    expect(container.querySelectorAll('.headless-history-loading')).toHaveLength(1)
    expect(container.querySelector('.headless-history-loading')?.textContent).toContain('Latest')
    expect(container.querySelector('.headless-history-content[hidden][inert] textarea')).not.toBeNull()
    expect(projects.listAgentWorktrees).toHaveBeenCalledTimes(1)
    expect(projects.listTrashedAgentWorktrees).toHaveBeenCalledTimes(1)
    await act(async () => { resolve(); await Promise.all(openings) })
    expect(container.querySelector('.headless-history-loading, [data-pending], [data-headless-tab="history-tree"]')).toBeNull()
    expect(container.querySelector('[data-headless-tab="history-latest"]:not([hidden])')).not.toBeNull()
  })
})

it.each(['cancel', 'navigate', 'failed'])('clears pending worktree history on %s', async (action) => {
  await withTabs(async (container, resolve) => {
    let opening!: Promise<void>
    await act(async () => { opening = openHistory({ ...tree, id: action }) })
    const toolsToggle = toolsButton(container)
    expect(toolsToggle.disabled).toBe(false)
    expect(container.querySelector('.headless-history-loading')).not.toBeNull()
    if (action !== 'failed') {
      await act(async () => container.querySelector<HTMLButtonElement>(action === 'cancel'
        ? '.headless-history-loading button' : '#workbench-worktree-trash-button')!.click())
      expect(container.querySelector('.headless-history-loading')).toBeNull()
    }
    await act(async () => { resolve(); await opening })
    expect(toolsToggle.disabled).toBe(false)
    expect(container.querySelector('#workbench-project-tools')).toBeNull()
    expect(window.prime?.projectTools?.request).not.toHaveBeenCalled()
    expect(container.querySelector('.headless-history-loading, [data-pending], .headless-history-content[inert]')).toBeNull()
    expect(container.querySelector('[data-headless-tab="first"]:not([hidden])')).not.toBeNull()
  })
})

it.each(['trash', 'released'])('keeps %s history read-only', async (reason) => {
  await withTabs(async (container, resolve) => {
    const projects = window.prime!.projects
    vi.mocked(projects.listAgentWorktrees!).mockResolvedValueOnce([
      { id: 'isolated', projectId: 'isolated', cwd: tree.cwd, released: reason === 'released' } as AgentWorktreeRecord,
    ])
    if (reason === 'trash') vi.mocked(projects.listTrashedAgentWorktrees!).mockResolvedValueOnce([
      { ownerProjectId: tree.projectId, cwd: tree.cwd } as AgentWorktreeTrashEntry,
    ])
    await act(async () => { resolve(); await openHistory(tree) })
    expect(container.querySelector('[data-headless-tab="history-tree"]:not([hidden]) [data-archive]')).not.toBeNull()
  })
})

it('blocks input for uncached primary history and reuses the loaded session', async () => {
  await withTabs(async (container, resolve) => {
    let opening!: Promise<void>
    await act(async () => { opening = openHistory(summary) })
    expect(container.querySelector('.headless-history-loading')?.textContent).toContain(summary.title)
    expect(container.querySelector('.headless-history-content[hidden][inert] textarea')).not.toBeNull()
    await act(async () => { resolve(); await opening })
    const read = vi.mocked(window.prime!.headless!.readSession!)
    read.mockClear()
    await act(async () => openHistory(summary))
    expect(read).not.toHaveBeenCalled()
    expect(container.querySelector('.headless-history-loading, .headless-history-content[inert]')).toBeNull()
  })
})

it('cancels a cross-project history open when Bot collapses', async () => {
  await withTabs(async (container, resolve) => {
    let opening!: Promise<void>
    await act(async () => { opening = openHistory({ ...tree, projectId: 'other' }) })
    expect(container.querySelector('[data-pending="tree"]')).not.toBeNull()
    expect(toolsButton(container).disabled).toBe(true)
    const toggle = container.querySelector<HTMLButtonElement>('[data-testid="toggle-headless-workspace"]')!
    await act(async () => toggle.click())
    expect(container.querySelector('[data-pending]')).toBeNull()
    await act(async () => { resolve(); await opening })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[data-project="owner"]')).not.toBeNull()
  })
})

it.each(['trash', 'released'])('rechecks %s protection after a delayed session read', async (reason) => {
  await withTabs(async (container, resolve) => {
    const projects = window.prime!.projects
    const record = { id: 'isolated', projectId: 'isolated', cwd: tree.cwd } as AgentWorktreeRecord
    vi.mocked(projects.listAgentWorktrees!).mockResolvedValue([record])
    let opening!: Promise<void>
    await act(async () => { opening = openHistory(tree) })
    if (reason === 'trash') {
      vi.mocked(projects.listTrashedAgentWorktrees!).mockResolvedValue([
        { ownerProjectId: tree.projectId, cwd: tree.cwd } as AgentWorktreeTrashEntry,
      ])
    } else {
      vi.mocked(projects.listAgentWorktrees!).mockResolvedValue([{ ...record, released: true }])
    }
    await act(async () => { resolve(); await opening })
    expect(container.querySelector('[data-headless-tab="history-tree"]:not([hidden]) [data-archive]')).not.toBeNull()
  })
})

it('shows a cold transcript before the second worktree check and never enables input early', async () => {
  await withTabs(async container => {
    const item = { ...summary, id: 'tree-session', cwd: '/isolated' }
    const wait = deferred<AgentWorktreeTrashEntry[]>()
    const trash = vi.fn().mockResolvedValueOnce([]).mockReturnValueOnce(wait.promise)
    Object.assign(window.prime!.projects, {
      listTrashedAgentWorktrees: trash,
      listAgentWorktrees: async () => [{ id: 'tree', projectId: 'grant', cwd: item.cwd }],
    })
    vi.mocked(window.prime!.headless!.readSession!).mockResolvedValueOnce({
      ...item, messages: [{ role: 'assistant', text: 'Readable while checking' }],
    })
    let opening!: Promise<void>
    await act(async () => { opening = openHistory(item) })
    expect(trash).toHaveBeenCalledTimes(2)
    expect(container.querySelector('.headless-history-preview')?.textContent).toContain('Readable while checking')
    expect(container.querySelector('.headless-history-loading')).toBeNull()
    expect(container.querySelector('.headless-history-content')?.hasAttribute('inert')).toBe(true)
    await act(async () => { wait.resolve([]); await opening })
    expect(container.querySelector('.headless-history-preview')).toBeNull()
    expect(visibleTab(container)?.querySelector('textarea')?.disabled).toBe(false)
  })
})

it('expires a stuck history check, retries and ignores the late first reply', async () => {
  await withTabs(async container => {
    const first = deferred<import('../../src/types/api').HeadlessSession>()
    const read = vi.mocked(window.prime!.headless!.readSession!)
    read.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ ...summary, messages: [] })
    vi.useFakeTimers()
    try {
      let opening!: Promise<void>
      await act(async () => { opening = openHistory(summary) })
      await act(async () => { vi.advanceTimersByTime(15_000) })
      const retry = container.querySelector<HTMLButtonElement>('.headless-history-preview button')
      expect(retry?.textContent).toBe('Retry')
      await act(async () => { retry!.click() })
      expect(read).toHaveBeenCalledTimes(2)
      expect(container.querySelector('.headless-history-preview')).toBeNull()
      await act(async () => {
        first.resolve({ ...summary, messages: [{ role: 'assistant', text: 'Late reply' }] })
        await opening
      })
      expect(container.querySelector('.headless-history-preview')).toBeNull()
      expect(highlighted(container)).toBe(summary.id)
    } finally { vi.useRealTimers() }
  })
})
