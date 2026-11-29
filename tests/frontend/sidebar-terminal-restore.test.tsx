// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Sidebar } from '../../src/components/Sidebar'
import { createWorkspaceActions, type WorkspaceActionsDeps } from '../../src/hooks/useWorkspaceActions'
import type { CodingCliPluginStatus, HeadlessSessionSummary, ProjectRecord, SessionRecord, TerminalRestoreEntry } from '../../src/types/api'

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

    await act(async () => { root.render(<Sidebar {...props} sessionHistoryExpanded={false} />) })
    expect(container.textContent).not.toContain('Conversation 9')
    await act(async () => container.querySelector<HTMLButtonElement>('.project-row__collapse')?.click())
    expect(onToggleSessionHistory).toHaveBeenCalledOnce()

    await act(async () => { root.render(<Sidebar {...props} sessionHistoryExpanded catalogLoading />) })
    expect(container.textContent).toContain('OMP')
    expect(container.textContent).toContain('Loading conversation titles')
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
          projects={[firstProject]} sessions={conversations} activeProjectId={firstProject.id} activeView="session" sessionHistoryExpanded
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
  expect(projects).toEqual([firstProject, revisited])
  expect(activateWorkspace).toHaveBeenCalledWith(revisited)
  expect(touch).toHaveBeenCalledWith(secondProject.id, 'omp')

  const thirdProject = { ...secondProject, id: 'third-project', name: 'Third project', path: '/third', folders: ['/third'], primaryFolder: '/third' }
  await actions.selectProject(thirdProject)
  await actions.selectProject(firstProject)
  expect(projects).toEqual([firstProject, revisited, thirdProject])
})
