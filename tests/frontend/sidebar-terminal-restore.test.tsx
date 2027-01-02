// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readSidebarHistoryState, SIDEBAR_HISTORY_STATE_KEY, Sidebar, writeSidebarHistoryState } from '../../src/components/Sidebar'
import { createWorkspaceActions, type WorkspaceActionsDeps } from '../../src/hooks/useWorkspaceActions'
import type { AgentWorktreeTrashEntry, CodingCliPluginStatus, HeadlessJob, HeadlessSessionSummary, ProjectRecord, SessionRecord, TerminalRestoreEntry } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const firstProject: ProjectRecord = {
  id: 'first-project', harness: 'omp', name: 'First project', path: '/first', folders: ['/first'], primaryFolder: '/first',
  pinned: false, createdAt: '2026-01-01T00:00:00.000Z', lastOpenedAt: '2026-01-02T00:00:00.000Z', sessionCount: 0,
}
const secondProject: ProjectRecord = {
  ...firstProject, id: 'second-project', name: 'Second project', path: '/second', folders: ['/second'], primaryFolder: '/second',
}
const omp: TerminalRestoreEntry = { id: 'omp-terminal', agent: 'omp', cwd: firstProject.primaryFolder }
const claude: TerminalRestoreEntry = { id: 'claude-terminal', agent: 'claude', cwd: firstProject.primaryFolder }
const codex: TerminalRestoreEntry = { id: 'codex-terminal', agent: 'codex', cwd: secondProject.primaryFolder, selectionRequired: true }
const readyPlugins: CodingCliPluginStatus[] = [
  { id: 'omp', name: 'OMP Registry', version: '1', installed: true, enabled: true, compatible: true, available: true, ready: true },
  { id: 'claude', name: 'Claude Registry', version: '1', installed: true, enabled: true, compatible: true, available: true, ready: true },
  { id: 'codex', name: 'Codex Registry', version: '1', installed: true, enabled: true, compatible: true, available: true, ready: true },
]
const oldSession: SessionRecord = {
  id: 'old-session', harness: 'omp', filePath: '/sessions/old.jsonl', projectPath: firstProject.primaryFolder, title: 'Old conversation',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', status: 'complete', depth: 0,
}
const noop = () => undefined

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  window.localStorage.clear()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

describe('sidebar terminal restoration', () => {
  it('validates and persists expanded projects and visible history limits', async () => {
    window.localStorage.setItem(SIDEBAR_HISTORY_STATE_KEY, JSON.stringify({
      expandedProjectIds: [firstProject.id, firstProject.id, '', 42],
      visibleSessionLimits: { [firstProject.id]: 14, invalid: 2, huge: 100_000 },
    }))
    expect(readSidebarHistoryState()).toEqual({
      expandedProjectIds: [firstProject.id],
      visibleSessionLimits: { [firstProject.id]: 14 },
    })

    writeSidebarHistoryState({ expandedProjectIds: [secondProject.id] })
    expect(readSidebarHistoryState()).toEqual({
      expandedProjectIds: [secondProject.id],
      visibleSessionLimits: { [firstProject.id]: 14 },
    })

    window.localStorage.setItem(SIDEBAR_HISTORY_STATE_KEY, '{broken')
    expect(readSidebarHistoryState()).toEqual({ expandedProjectIds: [], visibleSessionLimits: {} })
  })

  it('restores the number of visible conversations after remounting', async () => {
    const history = Array.from({ length: 16 }, (_, index): HeadlessSessionSummary => ({
      id: `persisted-${index}`, projectId: firstProject.id, cwd: firstProject.path, pluginId: 'codex',
      title: `Persisted conversation ${index}`, updatedAt: firstProject.lastOpenedAt, resume: `resume-${index}`,
    }))
    const props = {
      projects: [firstProject], sessions: [], activeView: 'session' as const,
      headlessSessions: { [firstProject.id]: history }, onSelectProject: noop, onSelectSession: noop,
      onNavigate: noop, onNewSession: noop, onAddProject: noop, onRemoveProject: noop, onOpenPalette: noop,
      onRenameSession: async () => undefined, onArchiveSession: async () => undefined,
    }
    await act(async () => root.render(<Sidebar {...props} />))
    expect(container.querySelectorAll('[data-headless-session-id]')).toHaveLength(7)
    await act(async () => container.querySelector<HTMLButtonElement>('.session-list__show-more')?.click())
    expect(container.querySelectorAll('[data-headless-session-id]')).toHaveLength(14)
    expect(readSidebarHistoryState().visibleSessionLimits[firstProject.id]).toBe(14)

    await act(async () => root.unmount())
    root = createRoot(container)
    await act(async () => root.render(<Sidebar {...props} />))
    expect(container.querySelectorAll('[data-headless-session-id]')).toHaveLength(14)
  })

  it('restores expanded project history from persisted state', async () => {
    writeSidebarHistoryState({ expandedProjectIds: [secondProject.id] })
    await act(async () => root.render(<Sidebar
      projects={[firstProject, secondProject]} sessions={[]} activeView="session"
      expandedHistoryProjects={new Set(readSidebarHistoryState().expandedProjectIds)}
      onToggleSessionHistory={noop} onSelectProject={noop} onSelectSession={noop} onNavigate={noop}
      onNewSession={noop} onAddProject={noop} onRemoveProject={noop} onOpenPalette={noop}
      onRenameSession={async () => undefined} onArchiveSession={async () => undefined}
    />))

    const groups = container.querySelectorAll('.project-group')
    expect(groups[0].querySelector('.project-row__collapse')?.getAttribute('aria-expanded')).toBe('false')
    expect(groups[1].querySelector('.project-row__collapse')?.getAttribute('aria-expanded')).toBe('true')
  })

  it('opens the folder for the clicked project without selecting or expanding it', async () => {
    const onOpenProjectFolder = vi.fn()
    const onSelectProject = vi.fn()
    const onToggleSessionHistory = vi.fn()
    await act(async () => root.render(<Sidebar
      projects={[firstProject, secondProject]} sessions={[]} activeView="session"
      expandedHistoryProjects={new Set()} onToggleSessionHistory={onToggleSessionHistory}
      onOpenProjectFolder={onOpenProjectFolder} onSelectProject={onSelectProject}
      onSelectSession={noop} onNavigate={noop} onNewSession={noop} onAddProject={noop} onRemoveProject={noop}
      onOpenPalette={noop} onRenameSession={async () => undefined} onArchiveSession={async () => undefined}
    />))

    const folder = container.querySelector<HTMLButtonElement>('[aria-label="Open Second project folder"]')
    expect(folder?.nextElementSibling?.classList.contains('project-row__new-session')).toBe(true)
    await act(async () => folder?.click())
    expect(onOpenProjectFolder).toHaveBeenCalledExactlyOnceWith(secondProject)
    expect(onSelectProject).not.toHaveBeenCalled()
    expect(onToggleSessionHistory).not.toHaveBeenCalled()
  })

  it('lists project-scoped headless history with CLI names, opens the exact record, and reveals older entries', async () => {
    const onOpenHeadlessSession = vi.fn()
    const providers = ['omp', 'claude', 'codex'] as const
    const history = Array.from({ length: 9 }, (_, index): HeadlessSessionSummary => ({
      id: `headless-${index}`,
      projectId: firstProject.id,
      cwd: firstProject.primaryFolder,
      pluginId: providers[index % providers.length],
      ...(index === 1 ? { role: 'bot' } : {}),
      title: `Saved conversation ${index}`,
      updatedAt: firstProject.lastOpenedAt,
      resume: `resume-${index}`,
    }))
    const otherProjectEntry = { ...history[0], id: 'foreign-record', projectId: secondProject.id }
    await act(async () => {
      root.render(<Sidebar
        projects={[firstProject, secondProject]} sessions={[oldSession]} activeView="session"
        headlessSessions={{ [firstProject.id]: [...history, otherProjectEntry], [secondProject.id]: [otherProjectEntry] }}
        activeHeadlessSessionId={history[1].id} onOpenHeadlessSession={onOpenHeadlessSession}
        terminalSessions={{ [firstProject.id]: [omp] }}
        onSelectProject={noop} onSelectSession={noop} onNavigate={noop} onNewSession={noop} onAddProject={noop} onRemoveProject={noop}
        onClose={noop} onOpenPalette={noop} onRenameSession={async () => undefined} onArchiveSession={async () => undefined}
      />)
    })

    const groups = container.querySelectorAll('.project-group')
    expect(groups[0].querySelectorAll('[data-headless-session-id]')).toHaveLength(7)
    expect(groups[0].querySelector('[data-headless-session-id="foreign-record"]')).toBeNull()
    expect(groups[1].querySelector('[data-headless-session-id="foreign-record"]')).not.toBeNull()
    const active = groups[0].querySelector<HTMLButtonElement>('button[data-headless-session-id][aria-current="true"]')
    expect(active?.textContent).toContain('Claude Code Bot')
    await act(async () => active?.click())
    expect(onOpenHeadlessSession).toHaveBeenCalledExactlyOnceWith(history[1])
    const showMore = groups[0].querySelector<HTMLButtonElement>('.session-list__show-more')
    expect(showMore?.textContent).toBe('Show 2 more conversations')
    await act(async () => showMore?.click())
    expect(groups[0].querySelectorAll('[data-headless-session-id]')).toHaveLength(9)
    expect(groups[0].querySelector('[data-headless-session-id="headless-8"]')?.textContent).toContain('Codex')
    expect(groups[0].textContent).toContain('Old conversation')
    expect(groups[0].textContent).toContain('Restore')

    await act(async () => container.querySelector<HTMLButtonElement>('button[title="Search"]')?.click())
    const search = container.querySelector<HTMLInputElement>('#session-search')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'claude code bot')
      search?.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelectorAll('.project-group')).toHaveLength(1)
    expect(container.querySelectorAll('[data-headless-session-id]')).toHaveLength(1)
    expect(container.querySelector('[data-headless-session-id]')?.getAttribute('data-headless-session-id')).toBe(history[1].id)
  })

  it('shows the in-trash badge for matching project session rows, including Codex Bot, and removes it after restore', async () => {
    const sessions: HeadlessSessionSummary[] = [
      { id: 'trashed-codex', projectId: firstProject.id, cwd: 'C:\\first\\.aio-worktrees\\codex', pluginId: 'codex', title: 'Codex session', updatedAt: firstProject.lastOpenedAt },
      { id: 'trashed-codex-bot', projectId: firstProject.id, cwd: 'C:\\first\\.aio-worktrees\\codex', pluginId: 'codex', role: 'bot', title: 'Codex Bot session', updatedAt: firstProject.lastOpenedAt },
      { id: 'normal-codex', projectId: firstProject.id, cwd: 'C:\\first\\other-worktree', pluginId: 'codex', title: 'Normal session', updatedAt: firstProject.lastOpenedAt },
    ]
    const trash: AgentWorktreeTrashEntry[] = [{
      id: 'trash-codex', ownerProjectId: firstProject.id, branch: 'aio/codex',
      cwd: 'c:/first/.aio-worktrees/codex/', trashedAt: firstProject.lastOpenedAt,
      tab: {
        id: 'codex-tab', projectId: firstProject.id, cwd: 'C:\\first\\.aio-worktrees\\codex', ownerProjectId: firstProject.id,
        sourceCwd: firstProject.primaryFolder, provider: 'codex', ordinal: 0, worktreeId: 'codex-worktree',
      },
    }]
    const props = {
      projects: [firstProject], sessions: [], activeView: 'session' as const, headlessSessions: { [firstProject.id]: sessions },
      onSelectProject: noop, onSelectSession: noop, onNavigate: noop, onNewSession: noop, onAddProject: noop, onRemoveProject: noop,
      onOpenPalette: noop, onRenameSession: async () => undefined, onArchiveSession: async () => undefined,
    }

    await act(async () => root.render(<Sidebar {...props} trashedWorktrees={trash} platform="win32" />))

    const row = (id: string) => container.querySelector(`[data-headless-session-id="${id}"]`)
    expect(row('trashed-codex')?.querySelector('.session-row__trash-badge')?.textContent).toContain('In trash')
    expect(row('trashed-codex-bot')?.textContent).toContain('Codex Bot')
    expect(row('trashed-codex-bot')?.querySelector('.session-row__trash-badge')?.textContent).toContain('In trash')
    expect(row('normal-codex')?.querySelector('.session-row__trash-badge')).toBeNull()

    await act(async () => root.render(<Sidebar {...props} activeHeadlessSessionId="normal-codex" pendingHeadlessSession={sessions[0]} />))
    expect(row('trashed-codex')?.getAttribute('aria-busy')).toBe('true')
    expect(row('trashed-codex')?.getAttribute('aria-current')).toBe('true')
    expect(row('normal-codex')?.hasAttribute('aria-current')).toBe(false)

    await act(async () => root.render(<Sidebar {...props} trashedWorktrees={[]} platform="win32" />))
    expect(container.querySelectorAll('.session-row__trash-badge')).toHaveLength(0)
  })

  it('shows each project terminal CLI and restores the selected entry', async () => {
    const onRestoreTerminal = vi.fn()
    await act(async () => {
      root.render(
        <Sidebar
          projects={[firstProject, secondProject]} sessions={[oldSession]} activeView="session"
          terminalSessions={{ [firstProject.id]: [omp, claude], [secondProject.id]: [codex] }}
          pendingTerminalRestores={new Set([claude.id])} onRestoreTerminal={onRestoreTerminal}
          onSelectProject={noop} onSelectSession={noop} onNavigate={noop} onNewSession={noop} onAddProject={noop} onRemoveProject={noop}
          onClose={noop} onOpenPalette={noop} onRenameSession={async () => undefined} onArchiveSession={async () => undefined}
        />,
      )
    })

    expect(container.querySelectorAll('.session-row-wrap')).toHaveLength(4)
    expect(container.textContent).toContain('OMP')
    expect(container.textContent).toContain('Claude Code')
    expect(container.textContent).toContain('Codex')
    expect(container.textContent).toContain('Old conversation')
    expect(container.textContent).not.toContain('New session in')

    const resume = [...container.querySelectorAll<HTMLButtonElement>('.session-row-wrap button')]
      .find((button) => button.textContent === 'Restore')
    const resuming = [...container.querySelectorAll<HTMLButtonElement>('.session-row-wrap button')]
      .find((button) => button.textContent === 'Resuming…')
    expect(resume).toBeDefined()
    expect(resuming?.disabled).toBe(true)
    expect(container.textContent).toContain('Choose session')
    await act(async () => resume?.click())
    expect(onRestoreTerminal).toHaveBeenCalledWith(firstProject, omp)

    const searchButton = container.querySelector<HTMLButtonElement>('button[title="Search"]')
    await act(async () => searchButton?.click())
    const search = container.querySelector<HTMLInputElement>('#session-search')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'codex')
      search?.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelectorAll('.project-group')).toHaveLength(1)
    expect(container.querySelector('.project-group')?.textContent).toContain('Second project')
    expect(container.querySelectorAll('.session-row__title')).toHaveLength(1)
    expect(container.querySelector('.session-row__title')?.textContent).toBe('Codex')
  })

  it('keeps history visible and routes unavailable plugins to management', async () => {
    const onManageCliPlugin = vi.fn()
    const onRestoreTerminal = vi.fn()
    const unavailable = readyPlugins.map((plugin) => plugin.id === 'claude'
      ? { ...plugin, installed: false, enabled: false, available: false, ready: false }
      : plugin)
    await act(async () => {
      root.render(
        <Sidebar
          projects={[firstProject]} sessions={[]} activeView="session" cliPlugins={unavailable}
          terminalSessions={{ [firstProject.id]: [omp, claude] }} onManageCliPlugin={onManageCliPlugin} onRestoreTerminal={onRestoreTerminal}
          onSelectProject={noop} onSelectSession={noop} onNavigate={noop} onNewSession={noop} onAddProject={noop} onRemoveProject={noop}
          onClose={noop} onOpenPalette={noop} onRenameSession={async () => undefined} onArchiveSession={async () => undefined}
        />,
      )
    })

    expect(container.textContent).toContain('OMP Registry')
    expect(container.textContent).toContain('Claude Registry')
    expect(container.textContent).toContain('Plugin unavailable')
    expect(container.querySelector('.sidebar__brand')?.textContent).toContain('AIO')
    expect(container.querySelector('.sidebar__brand')?.textContent).not.toContain('Work')
    expect(container.querySelector('.sidebar__brand [role="img"]')?.getAttribute('aria-label')).toBe('AIO')
    const manage = [...container.querySelectorAll<HTMLButtonElement>('.session-row-wrap button')]
      .find((button) => button.textContent === 'Manage plugin')
    await act(async () => manage?.click())
    expect(onManageCliPlugin).toHaveBeenCalledWith('claude')
    expect(onRestoreTerminal).not.toHaveBeenCalled()
  })

  it('controls current-project history expansion, loads titles in batches, and keeps restore rows visible', async () => {
    const onToggleSessionHistory = vi.fn()
    const conversations = Array.from({ length: 10 }, (_, index): SessionRecord => ({
      ...oldSession,
      id: `conversation-${index}`,
      filePath: `/sessions/conversation-${index}.jsonl`,
      title: `Conversation ${index}`,
      createdAt: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
      updatedAt: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
    }))
    const props = {
      projects: [firstProject],
      sessions: conversations,
      activeProjectId: firstProject.id,
      activeView: 'session' as const,
      terminalSessions: { [firstProject.id]: [omp] },
      onToggleSessionHistory,
      onSelectProject: noop,
      onSelectSession: noop,
      onNavigate: noop,
      onNewSession: noop,
      onAddProject: noop,
      onRemoveProject: noop,
      onClose: noop,
      onOpenPalette: noop,
      onRenameSession: async () => undefined,
      onArchiveSession: async () => undefined,
    }

    await act(async () => { root.render(<Sidebar {...props} expandedHistoryProjects={new Set()} />) })
    expect(container.textContent).not.toContain('Conversation 9')
    await act(async () => container.querySelector<HTMLButtonElement>('.project-row__collapse')?.click())
    expect(onToggleSessionHistory).toHaveBeenCalledOnce()

    await act(async () => { root.render(<Sidebar {...props}
      expandedHistoryProjects={new Set([firstProject.id])} pendingHistoryProjects={new Set([firstProject.id])}
    />) })
    expect(container.textContent).toContain('OMP')
    expect(container.querySelector('.project-row [role="status"]')?.textContent).toContain('Loading conversation titles')
    expect(container.querySelector('.session-list [role="status"]')).toBeNull()
    expect(container.querySelectorAll('.session-row-wrap')).toHaveLength(8)
    expect(container.textContent).toContain('Conversation 9')
    expect(container.textContent).not.toContain('Finished')
    expect(container.textContent).not.toContain('ago')

    const showMore = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === 'Show 3 more conversations')
    expect(showMore).toBeDefined()
    await act(async () => showMore?.click())
    expect(container.querySelectorAll('.session-row-wrap')).toHaveLength(11)
    expect(container.textContent).not.toContain('Show 3 more conversations')
  })

  it('keeps more than one project history expanded until its own collapse is toggled', async () => {
    const onToggleSessionHistory = vi.fn()
    const secondSession: SessionRecord = {
      ...oldSession,
      id: 'second-session',
      filePath: '/sessions/second.jsonl',
      projectPath: secondProject.primaryFolder,
      title: 'Second conversation',
    }
    const props = {
      projects: [firstProject, secondProject],
      sessions: [oldSession, secondSession],
      activeView: 'session' as const,
      onToggleSessionHistory,
      onSelectProject: noop,
      onSelectSession: noop,
      onNavigate: noop,
      onNewSession: noop,
      onAddProject: noop,
      onRemoveProject: noop,
      onClose: noop,
      onOpenPalette: noop,
      onRenameSession: async () => undefined,
      onArchiveSession: async () => undefined,
    }

    await act(async () => root.render(<Sidebar {...props} expandedHistoryProjects={new Set([firstProject.id, secondProject.id])} />))
    let groups = container.querySelectorAll('.project-group')
    expect(groups[0].textContent).toContain('Old conversation')
    expect(groups[1].textContent).toContain('Second conversation')

    await act(async () => groups[0].querySelector<HTMLButtonElement>('.project-row__collapse')!.click())
    expect(onToggleSessionHistory).toHaveBeenCalledExactlyOnceWith(firstProject.id)

    await act(async () => root.render(<Sidebar {...props} expandedHistoryProjects={new Set([secondProject.id])} />))
    groups = container.querySelectorAll('.project-group')
    expect(groups[0].textContent).not.toContain('Old conversation')
    expect(groups[1].textContent).toContain('Second conversation')
  })

  it('tracks a background worktree across root replay, truncation, collapse and completion', async () => {
    const projectId = secondProject.id
    const row: HeadlessSessionSummary = {
      id: 'tree', projectId, cwd: '/tree', pluginId: 'codex', role: 'bot', title: 'Same',
      botConversationId: 'canonical', resume: 'tree', updatedAt: firstProject.lastOpenedAt,
    }
    const source = { ...row, id: 'source', resume: 'source', botConversationId: 'old', cwd: '/second' }
    const job: HeadlessJob = { ...row, id: 'job', projectId: 'grant', ownerProjectId: projectId,
      requestedBotConversationId: 'old', status: 'running', text: '' }
    const render = async (history: HeadlessSessionSummary[], jobs: HeadlessJob[], expanded = true) => {
      await act(async () => root.render(<Sidebar projects={[firstProject, secondProject]} sessions={[]}
        activeProjectId={firstProject.id} activeView="session" expandedHistoryProjects={new Set(expanded ? [projectId] : [])}
        headlessSessions={{ [projectId]: history }} runningHeadlessJobs={jobs} onSelectProject={noop}
        onSelectSession={noop} onNavigate={noop} onNewSession={noop} onAddProject={noop} onRemoveProject={noop}
        onOpenPalette={noop} onRenameSession={async () => undefined} onArchiveSession={async () => undefined} />))
    }
    const dots = () => container.querySelectorAll('.session-status-mark--running')
    await render([source, row], [job])
    expect(dots()).toHaveLength(1)
    expect(dots()[0].closest('button')?.dataset.headlessSessionId).toBe('tree')
    await render([source, { ...row, id: 'coding:tree', resume: undefined }], [job])
    expect(dots()).toHaveLength(1)
    await render([source, row, { ...row, id: 'older', resume: 'older' }], [job])
    expect(dots()).toHaveLength(1)
    expect(dots()[0].closest('button')?.dataset.headlessSessionId).toBe('tree')
    await render([source, row], [{ ...job, resume: undefined }])
    expect(dots()).toHaveLength(1)
    await render([row], [{ ...job, ownerProjectId: firstProject.id }])
    expect(dots()).toHaveLength(0)
    await render([source], [job])
    expect(dots()).toHaveLength(0)
    expect(container.querySelectorAll('.project-working')).toHaveLength(1)
    await render([...Array.from({ length: 7 }, (_, i) => ({ ...source, id: String(i) })), row], [job])
    expect(container.querySelectorAll('.project-working')).toHaveLength(1)
    await render([], [job], false)
    expect(container.querySelectorAll('.project-working')).toHaveLength(1)
    await render([source, row], [{ ...job, status: 'completed' }])
    expect(container.querySelector('.project-working, .session-status-mark--running')).toBeNull()
  })

  it('keeps the project dot visible during admission and when a running row is expanded', async () => {
    const runningSession: SessionRecord = { ...oldSession, id: 'running-session', title: 'Running conversation', status: 'running' }
    const headless: HeadlessSessionSummary = {
      id: 'headless-running', projectId: firstProject.id, cwd: firstProject.primaryFolder,
      pluginId: 'omp', title: 'Running headless conversation', updatedAt: firstProject.lastOpenedAt, resume: 'resume-running',
    }
    const job: HeadlessJob = {
      id: 'job-running', pluginId: 'omp', projectId: firstProject.id, status: 'running', text: '', resume: headless.resume,
    }
    const props = {
      projects: [firstProject],
      sessions: [runningSession],
      activeView: 'session' as const,
      headlessSessions: { [firstProject.id]: [headless] },
      runningHeadlessJobs: [job],
      onSelectProject: noop,
      onSelectSession: noop,
      onNavigate: noop,
      onNewSession: noop,
      onAddProject: noop,
      onRemoveProject: noop,
      onClose: noop,
      onOpenPalette: noop,
      onRenameSession: async () => undefined,
      onArchiveSession: async () => undefined,
    }

    await act(async () => root.render(<Sidebar {...props} sessions={[]} runningHeadlessJobs={[]}
      busyHeadlessProjects={new Set([firstProject.id])} expandedHistoryProjects={new Set([firstProject.id])} />))
    expect(container.querySelector('.project-working')).not.toBeNull()
    expect(container.querySelector('.session-status-mark--running')).toBeNull()

    await act(async () => root.render(<Sidebar {...props} expandedHistoryProjects={new Set([firstProject.id])} />))
    expect(container.querySelector('.project-working')).not.toBeNull()
    const rowDots = container.querySelectorAll('.session-status-mark--running')
    expect(rowDots).toHaveLength(2)
    expect([...rowDots].every((dot) => dot.querySelector('svg') === null)).toBe(true)
    expect(container.querySelector('[data-headless-session-id="headless-running"] .session-status-mark--running')).not.toBeNull()

    await act(async () => root.render(<Sidebar {...props} expandedHistoryProjects={new Set()} />))
    const projectDot = container.querySelector('.project-working')
    expect(projectDot).not.toBeNull()
    expect(projectDot?.querySelector('svg')).toBeNull()
    expect(container.querySelectorAll('.session-status-mark--running')).toHaveLength(0)
  })

  it('searches every loaded title before applying the visible-row limit', async () => {
    const conversations = Array.from({ length: 20 }, (_, index): SessionRecord => ({
      ...oldSession,
      id: `search-${index}`,
      filePath: `/sessions/search-${index}.jsonl`,
      title: index === 19 ? 'Needle conversation' : `Ordinary conversation ${index}`,
    }))
    await act(async () => {
      root.render(
        <Sidebar
          projects={[firstProject]} sessions={conversations} activeProjectId={firstProject.id} activeView="session"
          expandedHistoryProjects={new Set([firstProject.id])}
          onToggleSessionHistory={noop}
          onSelectProject={noop} onSelectSession={noop} onNavigate={noop} onNewSession={noop} onAddProject={noop} onRemoveProject={noop}
          onClose={noop} onOpenPalette={noop} onRenameSession={async () => undefined} onArchiveSession={async () => undefined}
        />,
      )
    })
    await act(async () => container.querySelector<HTMLButtonElement>('button[title="Search"]')?.click())
    const search = container.querySelector<HTMLInputElement>('#session-search')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'needle')
      search?.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelectorAll('.session-row-wrap')).toHaveLength(1)
    expect(container.textContent).toContain('Needle conversation')
  })
})

it('keeps already open projects in place and appends a newly opened project', async () => {
  let projects = [firstProject, secondProject]
  const touch = vi.fn(async () => true)
  const activateWorkspace = vi.fn()
  const actions = createWorkspaceActions(() => ({
    bridge: { projects: { touch } },
    keepOpenProjects: true,
    layout: { compactLayout: false },
    workspace: { activateWorkspace },
    setProjects: (update: (current: ProjectRecord[]) => ProjectRecord[]) => { projects = update(projects) },
    setView: noop,
  } as unknown as WorkspaceActionsDeps))
  const revisited = { ...secondProject, lastOpenedAt: '2026-01-03T00:00:00.000Z' }
  await actions.selectProject(revisited)
  expect(projects.map(({ id }) => id)).toEqual([firstProject.id, secondProject.id])
  expect(activateWorkspace).toHaveBeenCalledWith(revisited)
  expect(touch).toHaveBeenCalledWith(secondProject.id, 'omp')

  const thirdProject = { ...secondProject, id: 'third-project', name: 'Third project', path: '/third', folders: ['/third'], primaryFolder: '/third' }
  await actions.selectProject(thirdProject)
  await actions.selectProject(firstProject)
  expect(projects.map(({ id }) => id)).toEqual([firstProject.id, secondProject.id, thirdProject.id])
})
