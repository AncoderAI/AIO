// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import App from '../../src/App'
import { DEFAULT_SETTINGS, SAMPLE_PROJECTS } from '../../src/lib/data'
import type { HeadlessSessionSummary } from '../../src/types/api'
import type { Prediction } from '../../src/lib/prediction'

let openHistory: (summary: HeadlessSessionSummary) => Promise<void>
let predict: (action: Prediction) => Promise<boolean> | undefined
vi.mock('../../src/components/Sidebar', async (original) => ({
  ...await original<typeof import('../../src/components/Sidebar')>(),
  Sidebar: ({ onOpenHeadlessSession, activeHeadlessSessionId }: { onOpenHeadlessSession: typeof openHistory; activeHeadlessSessionId?: string }) => {
    openHistory = onOpenHeadlessSession
    return <span data-highlight={activeHeadlessSessionId} />
  },
}))
vi.mock('../../src/components/HeadlessBotWorkspace', async (original) => ({
  ...await original<typeof import('../../src/components/HeadlessBotWorkspace')>(),
  HeadlessBotWorkspace: ({ onPredictionAction, readOnly, needsValidation }: { onPredictionAction?: typeof predict; readOnly?: boolean; needsValidation?: boolean }) => {
    if (onPredictionAction) predict = onPredictionAction
    return readOnly ? <span data-archive /> : <textarea disabled={needsValidation} />
  },
}))
vi.mock('../../src/components/inspector/FilesPanel', () => ({
  FilesPanel: ({ predictionTarget }: { predictionTarget?: unknown }) => predictionTarget ? <span data-predicted /> : null,
}))
vi.mock('../../src/components/GitWorkspace', () => ({
  GitWorkspace: ({ onPredictionReady }: { onPredictionReady?: unknown }) => onPredictionReady ? <span data-predicted /> : null,
}))

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const summary = {
  projectId: 'owner', id: 'previous', cwd: '/primary', pluginId: 'claude' as const,
  title: 'Previous', updatedAt: '2026-12-10T13:00:00Z',
}

async function withTabs(check: (container: HTMLElement, resolve: () => void) => Promise<void>) {
  let resolve!: () => void
  const pending = new Promise<void>((done) => { resolve = done })
  const readSession = vi.fn(async () => {
    await pending
    return { ...summary, messages: [] }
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
      list: async () => [project],
      listWorktrees: empty,
      listAgentWorktrees: async () => [{ id: 'existing', projectId: project.id, cwd: project.primaryFolder }],
    },
    headless: { run: vi.fn(), readSession, listSessions: empty, onEvent: subscribe },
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

it('keeps history pending when a prediction cannot open a panel', async () => {
  await withTabs(async (container, resolve) => {
    let opening!: Promise<void>
    act(() => { opening = openHistory(summary) })
    expect(predict({ type: 'info', value: 'Note' })).toBeUndefined()
    await act(async () => {
      resolve()
      await opening
    })
    expect(container.querySelector('[data-headless-tab="history-previous"]:not([hidden])')).not.toBeNull()
  })
})

it.each([{ type: 'file', path: 'a.ts' }, { type: 'git' }] as const)('supersedes history and drops a $type prediction on fresh tab switch', async (action) => {
  await withTabs(async (container, resolve) => {
    let opening!: Promise<void>
    act(() => { opening = openHistory(summary) })
    let result: Promise<boolean> | undefined
    await act(async () => { result = predict(action) })
    expect(result).toBeInstanceOf(Promise)
    await vi.waitFor(async () => {
      await act(async () => { await new Promise(requestAnimationFrame) })
      expect(container.querySelector('[data-predicted]')).not.toBeNull()
    })
    await act(async () => {
      resolve()
      await opening
    })
    expect(container.querySelector('[data-headless-tab="first"]:not([hidden])')).not.toBeNull()
    expect(container.querySelector('[data-predicted]')).not.toBeNull()
    await act(async () => container.querySelectorAll<HTMLButtonElement>('.headless-workspace-tab [role="tab"]')[1].click())
    expect(container.querySelector('[data-predicted]')).toBeNull()
    await expect(result).resolves.toBe(false)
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
    list.mockClear()
    read.mockClear()
    let opening!: Promise<void>
    act(() => { opening = openHistory(entry) })
    expect(highlighted(container)).toBe(entry.id)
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
