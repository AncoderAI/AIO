// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sessionShowsCompanionNotification } from '../../src/app/session-attention'
import { createWorkspaceActions, type WorkspaceActionsDeps } from '../../src/hooks/useWorkspaceActions'
import { translate } from '../../src/lib/i18n'
import { ActivityPage } from '../../src/pages/ActivityPage'
import type { ProjectRecord, SessionRecord } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const project: ProjectRecord = {
  id: 'project', harness: 'omp', name: 'Project', path: '/project', folders: ['/project'], primaryFolder: '/project',
  pinned: false, createdAt: '2026-01-01T00:00:00.000Z', lastOpenedAt: '2026-01-01T00:00:00.000Z', sessionCount: 2,
}
const activeSession: SessionRecord = {
  id: 'active', harness: 'omp', filePath: '/sessions/active.jsonl', projectPath: '/project', title: 'Active chat',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', status: 'complete', depth: 0, unread: true,
}
const archivedSession: SessionRecord = {
  ...activeSession,
  id: 'archived',
  filePath: '/sessions/archived.jsonl',
  title: 'Archived chat',
  archived: true,
  status: 'failed',
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  vi.useRealTimers()
  await act(async () => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

describe('AI coding CLI activity', () => {
  it('lists running processes and refreshes without overlapping requests', async () => {
    vi.useFakeTimers()
    let resolveSecond: ((value: Array<{ agent: 'omp' | 'claude' | 'codex'; pid: number; taskSummary?: string }>) => void) | undefined
    const listCodingCliProcesses = vi.fn()
      .mockResolvedValueOnce([
        { agent: 'omp', pid: 101, taskSummary: 'Repair the terminal lifecycle' },
        { agent: 'omp', pid: 102, taskSummary: 'Review the release package' },
        { agent: 'claude', pid: 202 },
      ])
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve }))
    window.prime = { app: { listCodingCliProcesses } } as unknown as typeof window.prime

    await act(async () => root.render(<ActivityPage />))
    expect(container.textContent).toContain('OMP')
    expect(container.textContent).toContain('PID 101')
    expect(container.textContent).toContain('Last known task: Repair the terminal lifecycle')
    expect(container.textContent).toContain('PID 102')
    expect(container.textContent).toContain('Last known task: Review the release package')
    expect(container.textContent).toContain('Claude Code')
    expect(container.textContent).toContain('Task description unavailable')
    const rowForPid = (pid: number) => [...container.querySelectorAll<HTMLElement>('.activity-row')]
      .find((row) => row.querySelector('small')?.textContent === `PID ${pid}`)
    expect(rowForPid(101)?.querySelector('.activity-task')?.textContent).toBe('Last known task: Repair the terminal lifecycle')
    expect(rowForPid(102)?.querySelector('.activity-task')?.textContent).toBe('Last known task: Review the release package')
    expect(rowForPid(202)?.querySelector('.activity-task')?.textContent).toBe('Task description unavailable')

    await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
    expect(listCodingCliProcesses).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
    expect(listCodingCliProcesses).toHaveBeenCalledTimes(2)

    await act(async () => {
      resolveSecond?.([
        { agent: 'omp', pid: 101, taskSummary: 'Verify the updated terminal lifecycle' },
        { agent: 'codex', pid: 303, taskSummary: 'Add task summaries to Activity' },
      ])
      await Promise.resolve()
    })
    expect(container.textContent).toContain('Codex')
    expect(container.textContent).toContain('PID 303')
    expect(container.textContent).toContain('Last known task: Add task summaries to Activity')
    expect(container.textContent).toContain('Last known task: Verify the updated terminal lifecycle')
    expect(container.textContent).not.toContain('Repair the terminal lifecycle')
    expect(container.textContent).not.toContain('PID 102')
    expect(rowForPid(101)?.querySelector('.activity-task')?.textContent).toBe('Last known task: Verify the updated terminal lifecycle')
    expect(rowForPid(303)?.querySelector('.activity-task')?.textContent).toBe('Last known task: Add task summaries to Activity')
  })

  it('shows an unavailable state without stale or empty results after a scan fails', async () => {
    window.prime = { app: { listCodingCliProcesses: vi.fn().mockRejectedValue(new Error('scan failed')) } } as unknown as typeof window.prime
    await act(async () => root.render(<ActivityPage />))

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('could not read')
    expect(container.textContent).not.toContain('No AI coding CLI processes running')
    expect(container.querySelector('.activity-row')).toBeNull()
  })

  it('shows the empty state when no supported CLI process is running', async () => {
    window.prime = { app: { listCodingCliProcesses: vi.fn().mockResolvedValue([]) } } as unknown as typeof window.prime
    await act(async () => root.render(<ActivityPage />))
    expect(container.textContent).toContain('No AI coding CLI processes running')
  })

  it('waits to scan while the page is hidden and refreshes when it becomes visible', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    const listCodingCliProcesses = vi.fn().mockResolvedValue([{ agent: 'omp', pid: 404 }])
    window.prime = { app: { listCodingCliProcesses } } as unknown as typeof window.prime
    await act(async () => root.render(<ActivityPage />))
    expect(listCodingCliProcesses).not.toHaveBeenCalled()

    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await Promise.resolve() })
    expect(listCodingCliProcesses).toHaveBeenCalledOnce()
    expect(container.textContent).toContain('PID 404')
  })

  it('suppresses notifications from sessions that are already archived', () => {
    expect(sessionShowsCompanionNotification(archivedSession)).toBe(false)
  })

  it('acknowledges and clears unread state when archiving succeeds', async () => {
    const archive = vi.fn(async () => true)
    const clearSessionAttention = vi.fn()
    const setToast = vi.fn()
    let sessions = [activeSession]
    const setSessions = vi.fn((update: (items: SessionRecord[]) => SessionRecord[]) => { sessions = update(sessions) })
    const actions = createWorkspaceActions(() => ({
      bridge: { sessions: { archive } },
      workspace: { workspaceRef: { current: { session: undefined } } },
      setSessions,
      setToast,
      clearSessionAttention,
      reportError: vi.fn(),
      t: (key: string, values?: Record<string, string | number>) => translate('en', key as never, values),
    } as unknown as WorkspaceActionsDeps))

    await actions.setSessionArchived(activeSession, true)

    expect(archive).toHaveBeenCalledWith(activeSession.filePath, true)
    expect(clearSessionAttention).toHaveBeenCalledWith(activeSession)
    expect(sessions[0]).toMatchObject({ id: activeSession.id, archived: true, unread: false })
    expect(setToast).toHaveBeenCalledWith('Session archived.')
  })

  it('recreates the browser host when archiving the open session', async () => {
    const archive = vi.fn(async () => true)
    const resetBrowserView = vi.fn()
    const activateWorkspace = vi.fn()
    const actions = createWorkspaceActions(() => ({
      bridge: { sessions: { archive } },
      initialized: true,
      activeProject: project,
      layout: { compactLayout: false },
      settingsState: {},
      workspace: { workspaceRef: { current: { project, session: activeSession } }, activateWorkspace },
      setSessions: vi.fn(),
      setView: vi.fn(),
      setPaletteOpen: vi.fn(),
      setToast: vi.fn(),
      resetBrowserView,
      clearSessionAttention: vi.fn(),
      reportError: vi.fn(),
      t: (key: string, values?: Record<string, string | number>) => translate('en', key as never, values),
    } as unknown as WorkspaceActionsDeps))

    await actions.setSessionArchived(activeSession, true)

    expect(resetBrowserView).toHaveBeenCalledOnce()
    expect(activateWorkspace).toHaveBeenCalledWith(project)
  })
})
