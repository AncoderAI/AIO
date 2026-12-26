// @vitest-environment jsdom

import { act, createRef, Profiler } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HeadlessWorkspaceTabs, type HeadlessWorkspaceTabsHandle } from '../../src/components/HeadlessWorkspaceTabs'
import { HeadlessWorkspaceOverview, type HeadlessWorkspaceOverviewEntry } from '../../src/components/HeadlessWorkspaceOverview'
import { I18nProvider } from '../../src/lib/i18n'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

interface SeedTab {
  id: string
  projectId: string
  cwd: string
  ownerProjectId: string
  sourceCwd: string
  provider: 'omp' | 'claude' | 'codex'
  ordinal: number
  branch: string
  resume?: string
  submitted?: boolean
  lastActivityAt?: number
}

const sourceATab: SeedTab = {
  id: 'source-a-tab', projectId: 'tree-a', cwd: '/repo/a', ownerProjectId: 'project-a',
  sourceCwd: '/repo/a', provider: 'claude', ordinal: 1, branch: 'feature/a',
}
const sourceBTab: SeedTab = {
  id: 'source-b-tab', projectId: 'tree-b', cwd: '/repo/b', ownerProjectId: 'project-a',
  sourceCwd: '/repo/b', provider: 'omp', ordinal: 2, branch: 'feature/b', resume: 'resume-b',
}
const foreignTab: SeedTab = {
  id: 'foreign-tab', projectId: 'tree-c', cwd: '/repo/c', ownerProjectId: 'project-b',
  sourceCwd: '/repo/c', provider: 'codex', ordinal: 1, branch: 'feature/c',
}

function seedTabs() {
  window.localStorage.setItem('aio.headless-workspace-tabs.v1', JSON.stringify({
    version: 1,
    scopes: {
      'project-a\0/repo/a': { activeId: sourceATab.id, tabs: [sourceATab] },
      'project-a\0/repo/b': { activeId: sourceBTab.id, tabs: [sourceBTab] },
      'project-b\0/repo/c': { activeId: foreignTab.id, tabs: [foreignTab] },
    },
  }))
}

describe('HeadlessWorkspaceTabs card overview', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    seedTabs()
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    vi.useRealTimers()
    vi.restoreAllMocks()
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  })

  async function render(cardsLayout = false, legacyTitle: string | undefined = 'Chat', onCardsLayoutChange?: (cards: boolean) => void) {
    await act(async () => root.render(
      <I18nProvider preference="en">
        <HeadlessWorkspaceTabs
          projectId="project-a"
          cwd="/repo/a"
          cardsLayout={cardsLayout}
          onCardsLayoutChange={onCardsLayoutChange}
          legacyTitle={legacyTitle}
          legacy={() => null}
        />
      </I18nProvider>,
    ))
  }

  async function renderOverview(entries: HeadlessWorkspaceOverviewEntry[], locale = 'en') {
    await act(async () => root.render(<HeadlessWorkspaceOverview entries={entries} locale={locale} visible />))
  }

  function pointer(target: Element, type: 'pointerover' | 'pointerout', pointerType = 'mouse') {
    const event = new MouseEvent(type, { bubbles: true })
    Object.defineProperty(event, 'pointerType', { value: pointerType })
    target.dispatchEvent(event)
  }

  function historyBridge(readSession = vi.fn()) {
    const listSessions = vi.fn().mockResolvedValue([{
      id: 'coding:b', projectId: 'project-a', cwd: '/repo/b', pluginId: 'omp',
      title: 'Restored OMP session', updatedAt: '2026-12-10T13:00:00.000Z', resume: 'resume-b',
    }])
    Object.defineProperty(window, 'prime', { configurable: true, value: { headless: { listSessions, readSession } } })
    return { listSessions, readSession }
  }

  function cardTitles() {
    return [...container.querySelectorAll('.headless-workspace-card__title')].map((element) => element.textContent)
  }

  function seedActivityOrder() {
    const tab = (id: string, provider: SeedTab['provider'], ordinal: number, lastActivityAt?: number): SeedTab => ({
      id, provider, ordinal, lastActivityAt,
      projectId: `tree-${id}`, cwd: `/repo/${id}`, ownerProjectId: 'project-a', sourceCwd: '/repo/a', branch: `feature/${id}`,
    })
    window.localStorage.setItem('aio.headless-workspace-tabs.v1', JSON.stringify({
      version: 1,
      scopes: {
        'project-a\0/repo/a': {
          activeId: 'unknown',
          tabs: [
            tab('unknown', 'claude', 1),
            tab('tie-first', 'omp', 2, 200),
            tab('newest', 'codex', 3, 300),
            tab('tie-second', 'claude', 4, 200),
            tab('oldest', 'omp', 5, 100),
          ],
        },
      },
    }))
  }

  it('reopens the exact history tab when several sessions have no resume token', async () => {
    const id = 'history-coding:target'
    window.localStorage.setItem('aio.headless-workspace-tabs.v1', JSON.stringify({
      version: 1,
      scopes: { ['project-a\0/repo/a']: {
        activeId: id, detailActive: true,
        tabs: [{ id, projectId: 'project-a', ownerProjectId: 'project-a', sourceCwd: '/repo/a', cwd: '/repo/a', provider: 'codex', ordinal: 0 }],
      } },
    }))
    const { listSessions, readSession } = historyBridge()
    const summary = { id: 'coding:target', projectId: 'project-a', cwd: '/repo/a', pluginId: 'codex', title: 'Partial reply' }
    listSessions.mockResolvedValue([{ ...summary, id: 'coding:unrelated' }, summary])
    readSession.mockResolvedValue({ ...summary, messages: [{ role: 'assistant', text: 'Recovered partial output' }] })
    await render(true)
    await vi.waitFor(() => expect(readSession).toHaveBeenCalledWith('project-a', 'coding:target'))
    expect(readSession).toHaveBeenCalledTimes(1)
  })

  it('invalidates delayed opens synchronously on conversation navigation and close', async () => {
    const ref = createRef<HeadlessWorkspaceTabsHandle>()
    const onNavigate = vi.fn()
    await act(async () => root.render(
      <HeadlessWorkspaceTabs ref={ref} projectId="project-a" cwd="/repo/a" onNavigate={onNavigate} legacy={() => null} />,
    ))
    await act(async () => {
      ref.current!.showConversation()
      expect(onNavigate).toHaveBeenCalledTimes(1)
      container.querySelector<HTMLButtonElement>('.headless-workspace-tab__close')!.click()
      expect(onNavigate).toHaveBeenCalledTimes(2)
    })
  })

  it.each([
    ['same project', 'tree-a', '/alias', false],
    ['same directory', 'other', '/tree/a', false],
    ['unrelated', 'other', '/other', true],
  ] as const)('checks writable siblings without ledger ids before recycling (%s)', async (_, projectId, cwd, recycle) => {
    const trashAgentWorktree = vi.fn().mockResolvedValue(true)
    Object.defineProperty(window, 'prime', { configurable: true, value: { projects: { trashAgentWorktree } } })
    window.localStorage.setItem('aio.headless-workspace-tabs.v1', JSON.stringify({
      version: 1,
      scopes: {
        'project-a\0/repo/a': { activeId: sourceATab.id, tabs: [{ ...sourceATab, cwd: '/tree/a', worktreeId: 'worktree' }] },
        'project-a\0/repo/b': { activeId: sourceBTab.id, tabs: [{ ...sourceBTab, projectId, cwd }] },
      },
    }))
    await render()
    const close = container.querySelector<HTMLButtonElement>('.headless-workspace-tab.is-active .headless-workspace-tab__close')
    if (!close) throw new Error('Missing active tab close button')
    await act(async () => close.click())
    expect(container.querySelector('[data-headless-tab="source-a-tab"]')).toBeNull()
    expect(trashAgentWorktree).toHaveBeenCalledTimes(recycle ? 1 : 0)
  })

  it('keeps the bottom tab bar as the default layout', async () => {
    await render()

    expect(container.querySelector('.headless-workspace-tabs__bar')).not.toBeNull()
    expect(container.querySelector('.headless-workspace-overview')).toBeNull()
    expect(container.querySelector('[role="tab"][aria-label="Claude Code 1"]')).not.toBeNull()
  })

  it('aggregates every workspace scope owned by the current project', async () => {
    await render(true)

    expect(container.querySelector('[aria-label="Open session: Claude Code 1"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Open session: OMP 2"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Open session: Codex 1"]')).toBeNull()
  })

  it('orders cards by newest activity and leaves unknown activity last', async () => {
    seedActivityOrder()

    await render(true, '')

    expect(cardTitles()).toEqual(['Codex 3', 'OMP 2', 'Claude Code 4', 'OMP 5', 'Claude Code 1'])
  })

  it('switches between the card overview and existing bottom tabs without changing the active session', async () => {
    vi.useFakeTimers({ toFake: ['performance'] })
    seedActivityOrder()
    const change = vi.fn()
    await render(true, '', change)
    const gridOrder = cardTitles()
    expect(container.querySelector('.headless-workspace-overview__header')).toBeNull()
    expect(container.querySelector('.headless-workspace-overview__actions')?.textContent).toBe('')
    expect(container.querySelector('[aria-label="List"]')).toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Tabs"]')?.click())
    expect(change).toHaveBeenCalledWith(false)
    await render(false, '', change)
    expect(container.querySelector('.headless-workspace-overview')).toBeNull()
    expect(container.querySelector('.headless-workspace-tabs > .headless-workspace-overview__actions [aria-label="Grid"]')).not.toBeNull()
    expect(container.querySelector('.headless-workspace-tabs__bar [aria-label="Grid"]')).toBeNull()
    expect(container.querySelector('.headless-workspace-tabs__bar [role="tab"][aria-selected="true"]')?.getAttribute('aria-label')).toBe('Claude Code 1')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Grid"]')?.click())
    expect(change).toHaveBeenLastCalledWith(true)
    await render(true, '', change)
    expect(cardTitles()).toEqual(gridOrder)
  })

  it.each([true, false])('hides the layout switch 30 seconds after startup, even across remounts (cards=%s)', async (cards) => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
    const change = vi.fn()
    const actions = () => container.querySelector('.headless-workspace-overview__actions')
    await render(!cards, 'Chat', change)
    expect(actions()).not.toBeNull()
    act(() => vi.advanceTimersByTime(12_000))
    act(() => root.render(null))
    await render(cards, 'Chat', change)
    act(() => vi.advanceTimersByTime(17_999))
    expect(actions()).not.toBeNull()
    act(() => vi.advanceTimersByTime(1))
    expect(actions()).toBeNull()
    expect(container.querySelector(cards ? '.headless-workspace-card' : '[role="tab"]')).not.toBeNull()
    act(() => root.render(null))
    await render(!cards, 'Chat', change)
    expect(actions()).toBeNull()
    expect(change).not.toHaveBeenCalled()
  })

  it('opens an inactive session from its branch label and keeps close separate', async () => {
    seedActivityOrder()
    await render(false, '')
    const tab = container.querySelector('[role="tab"][aria-label="Codex 3"]')
    expect(tab?.getAttribute('aria-selected')).toBe('false')
    const branch = tab?.parentElement?.querySelector('small')
    expect(branch?.textContent).toBe('newest')
    await act(async () => branch?.click())
    expect(tab?.getAttribute('aria-selected')).toBe('true')
    expect(container.querySelector('[data-headless-tab="newest"]')?.hasAttribute('hidden')).toBe(false)
    expect(tab?.nextElementSibling?.classList.contains('headless-workspace-tab__close')).toBe(true)
  })

  it('keeps cards in place while the pointer is inside the card list', async () => {
    const first = { id: 'first', title: 'First', onOpen: vi.fn() }
    const second = { id: 'second', title: 'Second', onOpen: vi.fn() }
    await renderOverview([first, second])
    const items = container.querySelector('.headless-workspace-overview__items')!
    act(() => pointer(items, 'pointerover'))

    await renderOverview([second, { ...first, title: 'First updated' }])

    expect(cardTitles()).toEqual(['First updated', 'Second'])
    act(() => pointer(items, 'pointerout'))
    expect(cardTitles()).toEqual(['Second', 'First updated'])
  })

  it('loads session timestamps for ordering without reading message pages', async () => {
    const bridge = historyBridge()

    await render(true, '')

    await vi.waitFor(() => expect(bridge.listSessions).toHaveBeenCalledOnce())
    expect(bridge.readSession).not.toHaveBeenCalled()
    expect(cardTitles()).toEqual(['OMP 2', 'Claude Code 1'])
  })

  it('uses the latest input before loading history and previews only its reply after one second', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const summary = {
      id: 'coding:b', projectId: 'project-a', cwd: '/repo/b', pluginId: 'omp',
      title: 'Original title', lastUserInput: 'Latest question', resume: 'resume-b', updatedAt: '2026-12-10T13:00:00.000Z',
    }
    const bridge = historyBridge(vi.fn().mockResolvedValue({
      ...summary, messages: [
        { role: 'user', text: 'First question' }, { role: 'assistant', text: 'First answer' },
        { role: 'user', text: 'Latest question' }, { role: 'assistant', text: 'Latest answer' },
      ],
    }))
    bridge.listSessions.mockResolvedValue([summary])
    await render(true, '')
    expect(cardTitles()[0]).toBe('Latest question')
    expect(bridge.readSession).not.toHaveBeenCalled()
    const button = container.querySelector('[aria-label="Open session: Latest question"]')
    if (!button) throw new Error('Missing latest input')
    act(() => pointer(button, 'pointerover'))
    await act(async () => { await vi.advanceTimersByTimeAsync(999) })
    expect(bridge.readSession).toHaveBeenCalledOnce()
    expect(cardTitles()[0]).toBe('Latest question')
    act(() => vi.advanceTimersByTime(1))
    expect(cardTitles()[0]).toBe('Latest question\n\nLatest answer')
    act(() => pointer(button, 'pointerout'))
    expect(cardTitles()[0]).toBe('Latest question')
  })

  it('does not label an idle card as opened', async () => {
    await renderOverview([{ id: 'idle', title: 'Idle task', agent: 'OMP', onOpen: vi.fn() }], 'zh-CN')

    expect(container.querySelector('.headless-workspace-card')?.textContent).not.toContain('已打开')
  })

  it('describes a new unsent card as ready to send', async () => {
    await renderOverview([{
      id: 'new', title: 'New task', agent: 'Codex', unsent: true, onOpen: vi.fn(),
    }])

    expect(container.querySelector('.headless-workspace-card__status')?.textContent).toBe('Ready to send')
  })

  it.each([false, true])('shows only the selected transcript on the first project commit with cards=%s', async (cardsLayout) => {
    window.localStorage.clear()
    const ref = createRef<HeadlessWorkspaceTabsHandle>()
    const commits: (string | null | undefined)[] = []
    const record = () => commits.push(container.querySelector('[data-headless-tab]:not([hidden])')?.textContent)
    const show = (projectId: string) => root.render(
      <Profiler id="tabs" onRender={record}>
        <HeadlessWorkspaceTabs ref={ref} projectId={projectId} cwd={`/${projectId}`} cardsLayout={cardsLayout} legacy={() => null} />
      </Profiler>,
    )
    const session = (projectId: string, id: string) => ({
      projectId, id, cwd: `/${projectId}`, pluginId: 'omp' as const, title: id, updatedAt: '2026-12-10T13:00:00Z',
      messages: [{ role: 'assistant' as const, text: `answer-${id}` }],
    })
    const a = session('a', 'first')
    const b = session('b', 'second')
    await act(async () => show('a'))
    await act(async () => {
      ref.current?.restoreSession(a, '/a', 'a', 'tree-a')
      ref.current?.restoreSession(b, '/b', 'b', 'tree-b')
    })
    expect(ref.current?.selectLoadedSession({ ...b, projectId: 'a' }, '/a')).toBe(false)
    for (const target of [b, a, b]) {
      commits.length = 0
      await act(async () => show(target.projectId))
      expect(commits[0]).toContain(`answer-${target.id}`)
    }
    const later = session('b', 'later')
    await act(async () => ref.current?.restoreSession(later, '/b', 'b', 'tree-b'))
    expect(commits.at(-1)).toContain('answer-later')
    await act(async () => {
      expect(ref.current?.selectLoadedSession(a, '/a')).toBe(true)
      expect(ref.current?.selectLoadedSession(b, '/b')).toBe(true)
      show('b')
    })
    expect(commits.at(-1)).toContain('answer-second')
    expect(container.querySelectorAll('[data-headless-tab]:not([hidden])')).toHaveLength(1)
    if (!cardsLayout) {
      const trashAgentWorktree = vi.fn()
      Object.defineProperty(window, 'prime', { configurable: true, value: { projects: { trashAgentWorktree } } })
      await act(async () => container.querySelector<HTMLButtonElement>('.headless-workspace-tab.is-active .headless-workspace-tab__close')?.click())
      expect(trashAgentWorktree).not.toHaveBeenCalled()
      expect(commits.at(-1)).toContain('answer-later')
    }
  })

  it.each([false, true])('renders the loaded transcript without activating its composer during preview (cards=%s)', async (cardsLayout) => {
    window.localStorage.clear()
    const ref = createRef<HeadlessWorkspaceTabsHandle>()
    const session = {
      id: 'preview', projectId: 'isolated', cwd: '/tree', pluginId: 'omp' as const, resume: 'one',
      title: 'Preview', updatedAt: '2026-12-10T13:00:00Z', messages: [{ role: 'assistant' as const, text: 'saved answer' }],
    }
    const render = (preview: boolean) => act(async () => root.render(
      <HeadlessWorkspaceTabs ref={ref} projectId="a" cwd="/a" cardsLayout={cardsLayout}
        previewSession={preview ? session : undefined} legacy={() => <span>original</span>} />,
    ))
    await render(false)
    await act(async () => ref.current?.restoreSession(session, '/a', 'a', 'tree'))
    await act(async () => ref.current?.showConversation('a', '/a'))
    const visible = () => container.querySelector('[data-headless-tab]:not([hidden])')
    expect(visible()?.textContent).toContain('original')
    await render(true)
    expect(visible()?.textContent).toContain('saved answer')
    expect(visible()?.matches('[inert][aria-busy="true"]')).toBe(true)
    expect(visible()?.querySelector('textarea')?.disabled).toBe(true)
    await render(false)
    expect(visible()?.textContent).toContain('original')
  })

  it('releases inactive cold archives and never grants writes to a replacement at the same path', async () => {
    window.localStorage.clear()
    const ref = createRef<HeadlessWorkspaceTabsHandle>()
    const session = {
      id: 'old', projectId: 'a', cwd: '/tree', pluginId: 'omp' as const, title: 'Old',
      updatedAt: '2026-12-10T13:00:00Z', messages: [{ role: 'assistant' as const, text: 'saved reply' }],
    }
    const { readSession } = historyBridge(vi.fn().mockResolvedValue(session))
    await act(async () => root.render(<HeadlessWorkspaceTabs ref={ref} projectId="a" cwd="/a" legacy={() => null} />))
    await act(async () => ref.current?.restoreSession(session, '/a', 'a', undefined, true))
    expect(ref.current?.loadedSession(session, '/a')).toBe(session)
    await act(async () => ref.current?.showConversation('a', '/a'))
    expect(ref.current?.loadedSession(session, '/a')).toBeUndefined()
    expect(container.querySelector('[data-headless-tab="history-old"] [data-testid="headless-bot-workspace"]')).toBeNull()
    expect(readSession).not.toHaveBeenCalled()
    await act(async () => container.querySelector<HTMLButtonElement>('[role="tab"]')?.click())
    expect(readSession).toHaveBeenCalledExactlyOnceWith('a', 'old')
    expect(container.textContent).toContain('saved reply')
    await act(async () => ref.current?.restoreSession({ ...session, projectId: 'replacement' }, '/a', 'a', 'new-id'))
    expect(container.querySelector('[data-headless-tab="history-old"] textarea')).toBeNull()
    expect(ref.current?.selectLoadedSession(session, '/a')).toBe(false)
  })

  it('keeps writes suspended across restart until the original worktree is verified', async () => {
    window.localStorage.clear()
    const ref = createRef<HeadlessWorkspaceTabsHandle>()
    const session = {
      id: 'pending', projectId: 'isolated', cwd: '/tree', pluginId: 'omp' as const,
      title: 'Pending', resume: 'resume-pending', updatedAt: '2026-12-10T13:00:00Z', messages: [],
    }
    const show = (key: string) => act(async () => root.render(
      <HeadlessWorkspaceTabs key={key} ref={ref} projectId="a" cwd="/a" legacy={() => null} />,
    ))
    const editor = () => container.querySelector<HTMLTextAreaElement>('[data-headless-tab]:not([hidden]) textarea')
    await show('first')
    await act(async () => ref.current?.restoreSession(session, '/a', 'a', 'tree'))
    expect(editor()?.disabled).toBe(false)
    act(() => { ref.current?.loadedSession({ ...session, projectId: 'a' }, '/a', { suspendWrites: true }) })
    expect(editor()?.disabled).toBe(true)
    await show('restart')
    expect(editor()?.disabled).toBe(true)
    await act(async () => ref.current?.restoreSession(session, '/a', 'a', 'tree'))
    expect(editor()?.disabled).toBe(false)
  })

  it('preserves a draft through archive checks and requires the original worktree to resume', async () => {
    window.localStorage.clear()
    const ref = createRef<HeadlessWorkspaceTabsHandle>()
    await act(async () => root.render(<HeadlessWorkspaceTabs ref={ref} projectId="a" cwd="/a" legacy={() => null} />))
    const session = {
      id: 'one', projectId: 'isolated', cwd: '/tree', pluginId: 'omp' as const, resume: 'one',
      title: 'One', updatedAt: '2026-12-10T13:00:00Z', messages: [{ role: 'assistant' as const, text: 'saved' }],
    }
    const restore = (tree?: string, archived = false) => act(async () =>
      ref.current?.restoreSession(session, '/a', 'a', tree, archived))
    const editor = () => container.querySelector<HTMLTextAreaElement>('[data-headless-tab]:not([hidden]) textarea')
    await restore('original')
    const input = editor()!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'unfinished')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await restore(undefined, true)
    expect(editor()).toBeNull()
    expect(ref.current?.selectLoadedSession({ ...session, projectId: 'a' }, '/a')).toBe(false)
    await act(async () => ref.current?.showConversation('a', '/a'))
    expect(ref.current?.loadedSession({ ...session, projectId: 'a' }, '/a')).toBe(session)
    await restore('replacement')
    expect(editor()).toBeNull()
    await restore('original')
    expect(editor()?.value).toBe('unfinished')
  })

  it('refreshes stale snapshots and keeps archived history out of writable fast selection', async () => {
    window.localStorage.clear()
    const ref = createRef<HeadlessWorkspaceTabsHandle>()
    await act(async () => root.render(
      <HeadlessWorkspaceTabs ref={ref} projectId="a" cwd="/a" legacy={() => null} />,
    ))
    const session = (revision: number) => ({
      id: 'coding:one', projectId: 'a', cwd: '/a', pluginId: 'omp' as const, resume: 'one',
      title: 'One', updatedAt: new Date(revision * 1000).toISOString(),
      messages: [{ role: 'assistant' as const, text: 'revision-' + revision }],
    })
    const restore = (revision: number, readOnly = false) => act(async () =>
      ref.current?.restoreSession(session(revision), '/a', 'a', undefined, readOnly))
    const visible = () => container.querySelector('[data-headless-tab]:not([hidden])')
    await restore(1)
    expect(ref.current?.selectLoadedSession(session(2), '/a')).toBe(false)
    await restore(2)
    expect(visible()?.textContent).toContain('revision-2')
    expect(visible()?.textContent).not.toContain('revision-1')
    await restore(3, true)
    expect(ref.current?.selectLoadedSession(session(3), '/a')).toBe(false)
    await restore(4, true)
    expect(visible()?.textContent).toContain('revision-4')
    expect(visible()?.querySelector('textarea')).toBeNull()
    await restore(5)
    expect(visible()?.textContent).toContain('revision-5')
    expect(container.querySelectorAll('[data-headless-tab="history-coding:one"]')).toHaveLength(1)
  })

  it.each([false, true])('shares sidebar history across project switches with cards=%s', async (cardsLayout) => {
    const ref = createRef<HeadlessWorkspaceTabsHandle>()
    const bridge = historyBridge(vi.fn(() => new Promise(() => {})))
    const show = (projectId: string, cwd: string) => act(async () => root.render(
      <HeadlessWorkspaceTabs ref={ref} projectId={projectId} cwd={cwd} cardsLayout={cardsLayout} legacy={() => null} />,
    ))
    await show('project-b', '/repo/c')
    const sidebarList = bridge.listSessions()
    await act(async () => ref.current?.prefetchProject('project-a', '/repo/b', sidebarList))
    expect(bridge.readSession).toHaveBeenCalledTimes(cardsLayout ? 0 : 1)
    expect(container.querySelector('[data-headless-tab="source-b-tab"]')?.hasAttribute('hidden')).toBe(true)
    await show('project-a', '/repo/b')
    expect(bridge.listSessions).toHaveBeenCalledOnce()
    if (cardsLayout) {
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open session: OMP 2"]')?.click())
    }
    expect(bridge.readSession).toHaveBeenCalledWith('project-a', 'coding:b')
    expect(bridge.readSession).toHaveBeenCalledOnce()
    expect(bridge.listSessions).toHaveBeenCalledOnce()
  })

  it('prefetches a hovered bottom tab without selecting it and reuses the read on click', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const readSession = vi.fn(() => new Promise(() => {}))
    const bridge = historyBridge(readSession)
    window.localStorage.setItem('aio.headless-workspace-tabs.v1', JSON.stringify({
      version: 1,
      scopes: {
        'project-a\0/repo/a': {
          activeId: sourceATab.id,
          tabs: [sourceATab, { ...sourceBTab, sourceCwd: '/repo/a' }],
        },
      },
    }))
    await render(false)
    const tab = container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="OMP 2"]')
    if (!tab) throw new Error('Missing restored tab')
    act(() => pointer(tab, 'pointerover'))
    act(() => pointer(tab, 'pointerout'))
    await vi.advanceTimersByTimeAsync(100)
    expect(bridge.listSessions).not.toHaveBeenCalled()
    act(() => pointer(tab, 'pointerover'))
    await vi.advanceTimersByTimeAsync(60)
    expect(readSession).toHaveBeenCalledWith('project-a', 'coding:b')
    expect(tab.getAttribute('aria-selected')).toBe('false')
    await act(async () => tab.click())
    expect(tab.getAttribute('aria-selected')).toBe('true')
    expect(readSession).toHaveBeenCalledOnce()
    expect(bridge.listSessions).toHaveBeenCalledOnce()
  })

  it('waits for a deliberate pointer hover before prefetching', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const onPrefetch = vi.fn()
    await renderOverview([{ id: 'one', title: 'One', onOpen: vi.fn(), onPrefetch }])
    const card = container.querySelector('.headless-workspace-card__open')!

    act(() => pointer(card, 'pointerover'))
    await vi.advanceTimersByTimeAsync(149)
    expect(onPrefetch).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(onPrefetch).toHaveBeenCalledOnce()
  })

  it('cancels prefetch when the pointer only passes over a card', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const onPrefetch = vi.fn()
    await renderOverview([{ id: 'one', title: 'One', onOpen: vi.fn(), onPrefetch }])
    const card = container.querySelector('.headless-workspace-card__open')!

    act(() => {
      pointer(card, 'pointerover')
      pointer(card, 'pointerout')
    })
    await vi.advanceTimersByTimeAsync(150)

    expect(onPrefetch).not.toHaveBeenCalled()
  })

  it('prefetches immediately when keyboard focus reaches a card', async () => {
    const onPrefetch = vi.fn()
    await renderOverview([{ id: 'one', title: 'One', onOpen: vi.fn(), onPrefetch }])
    const card = container.querySelector<HTMLButtonElement>('.headless-workspace-card__open')!
    const matches = card.matches.bind(card)
    vi.spyOn(card, 'matches').mockImplementation((selector) => selector === ':focus-visible' || matches(selector))

    act(() => card.focus())

    expect(onPrefetch).toHaveBeenCalledOnce()
  })

  it('reuses the latest-page prefetch when the card is clicked', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let resolveSession!: (session: object) => void
    const readSession = vi.fn(() => new Promise((resolve) => { resolveSession = resolve }))
    const bridge = historyBridge(readSession)
    await render(true)
    const card = container.querySelector<HTMLButtonElement>('[aria-label="Open session: OMP 2"]')!

    act(() => pointer(card, 'pointerover'))
    await vi.advanceTimersByTimeAsync(150)
    await act(async () => Promise.resolve())
    expect(bridge.readSession).toHaveBeenCalledWith('project-a', 'coding:b')

    act(() => card.click())
    expect(bridge.readSession).toHaveBeenCalledOnce()

    await act(async () => resolveSession({
      id: 'coding:b', projectId: 'project-a', cwd: '/repo/b', pluginId: 'omp',
      title: 'Restored OMP session', updatedAt: '2026-12-10T13:00:00.000Z', resume: 'resume-b', messages: [],
    }))
    expect(bridge.listSessions).toHaveBeenCalledOnce()
  })

  it('retries a failed background prefetch when the card is opened', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const readSession = vi.fn()
      .mockRejectedValueOnce(new Error('temporary read failure'))
      .mockResolvedValueOnce({
        id: 'coding:b', projectId: 'project-a', cwd: '/repo/b', pluginId: 'omp',
        title: 'Restored OMP session', updatedAt: '2026-12-10T13:00:00.000Z', resume: 'resume-b', messages: [],
      })
    historyBridge(readSession)
    await render(true)
    const card = container.querySelector<HTMLButtonElement>('[aria-label="Open session: OMP 2"]')!

    act(() => pointer(card, 'pointerover'))
    await vi.advanceTimersByTimeAsync(150)
    await act(async () => Promise.resolve())
    expect(container.querySelector('[role="alert"]')).toBeNull()

    await act(async () => card.click())
    await act(async () => Promise.resolve())
    expect(readSession).toHaveBeenCalledTimes(2)
  })

  it('opens a session from another workspace scope and returns to the overview', async () => {
    await render(true)

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open session: OMP 2"]')!.click())
    expect(container.querySelector('[data-headless-tab="source-b-tab"]')?.hasAttribute('hidden')).toBe(false)
    expect(container.querySelector('[data-cards-view="detail"]')).not.toBeNull()

    await act(async () => container.querySelector<HTMLButtonElement>('.headless-workspace-tabs__detail button')!.click())
    expect(container.querySelector('[data-cards-view="overview"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Open session: OMP 2"]')).not.toBeNull()
  })

  it('restores the last opened card but preserves an intentional return to the overview', async () => {
    const bridge = historyBridge(vi.fn().mockResolvedValue({
      id: 'coding:b', projectId: 'project-a', cwd: '/repo/b', pluginId: 'omp',
      title: 'Restored OMP session', updatedAt: '2026-12-10T13:00:00.000Z', resume: 'resume-b', messages: [],
    }))
    const onActiveHistoryChange = vi.fn()
    const view = (key: string) => <HeadlessWorkspaceTabs key={key} projectId="project-a" cwd="/repo/a"
      cardsLayout onActiveHistoryChange={onActiveHistoryChange} legacy={() => null} />

    await act(async () => root.render(view('first')))
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open session: OMP 2"]')!.click())
    await vi.waitFor(() => expect(bridge.readSession).toHaveBeenCalledWith('project-a', 'coding:b'))
    expect(container.querySelector('[data-cards-view="detail"]')).not.toBeNull()
    expect(window.localStorage.getItem('aio.headless-workspace-tabs.v1')).toContain('detailActive')

    await act(async () => root.render(view('restart')))
    expect(container.querySelector('[data-cards-view="detail"]')).not.toBeNull()
    await vi.waitFor(() => expect(onActiveHistoryChange).toHaveBeenCalledWith('coding:b'))

    await act(async () => container.querySelector<HTMLButtonElement>('.headless-workspace-tabs__detail button')!.click())
    await act(async () => root.render(view('overview-restart')))
    expect(container.querySelector('[data-cards-view="overview"]')).not.toBeNull()
    expect(window.localStorage.getItem('aio.headless-workspace-tabs.v1')).not.toContain('detailActive')
  })

  it('closes only the selected workspace card', async () => {
    await render(true)

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Close session: OMP 2"]')!.click())

    expect(container.querySelector('[aria-label="Open session: OMP 2"]')).toBeNull()
    expect(container.querySelector('[aria-label="Open session: Claude Code 1"]')).not.toBeNull()
    expect(window.localStorage.getItem('aio.headless-workspace-tabs.v1')).not.toContain('source-b-tab')
    expect(window.localStorage.getItem('aio.headless-workspace-tabs.v1')).toContain('source-a-tab')
  })
})
