// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitWorkspace } from '../../src/components/GitWorkspace'
import { layoutGitGraph } from '../../src/lib/git-graph-layout'
import { I18nProvider } from '../../src/lib/i18n'
import type { GitHistory, GitHistoryCommit } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const commits: GitHistoryCommit[] = [
  { hash: 'dddddddd', parents: ['cccccccc', 'bbbbbbbb'], subject: 'Merge topic', author: 'Ada', date: '2026-01-04T00:00:00Z', refs: ['refs/heads/main'] },
  { hash: 'cccccccc', parents: ['aaaaaaaa'], subject: 'Main work', author: 'Ada', date: '2026-01-03T00:00:00Z', refs: [] },
  { hash: 'bbbbbbbb', parents: ['aaaaaaaa'], subject: 'Topic work', author: 'Lin', date: '2026-01-02T00:00:00Z', refs: ['refs/heads/topic'] },
  { hash: 'aaaaaaaa', parents: [], subject: 'Initial commit', author: 'Ada', date: '2026-01-01T00:00:00Z', refs: [] },
]

describe('Git graph layout', () => {
  it('keeps a first-parent lane and allocates a bounded merge lane', () => {
    const rows = layoutGitGraph(commits)
    expect(rows.map(({ hash, lane }) => [hash, lane])).toEqual([
      ['dddddddd', 0], ['cccccccc', 0], ['bbbbbbbb', 1], ['aaaaaaaa', 0],
    ])
    expect(rows[0].edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ from: 0, to: 0 }),
      expect.objectContaining({ from: 0, to: 1 }),
    ]))
    expect(rows[1].incoming).toEqual([0, 1])
    expect(Math.max(...rows.map(({ laneCount }) => laneCount))).toBeLessThanOrEqual(8)
  })
})

describe('GitWorkspace', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
    vi.restoreAllMocks()
  })

  it('distinguishes a partial change list from a complete list of the same length', async () => {
    const files = [{ path: 'copy.txt', status: 'C', staged: true, additions: 0, deletions: 0 }]
    Object.defineProperty(window, 'prime', { configurable: true, value: { git: {} } })
    for (const truncated of [true, false]) {
      await act(async () => {
        root.render(<I18nProvider preference="en"><GitWorkspace projectRoot="/repo" status={{ isRepo: true, files, truncated }} onRefreshStatus={vi.fn()} /></I18nProvider>)
      })
      expect(container.querySelector('.git-workspace__change-heading span')?.textContent).toBe(truncated ? 'Showing first 1' : '1')
    }
  })

  it('shows local commits before remote refs and status finish loading', async () => {
    const local = { commits, branches: [], truncated: false }
    let finishRemote!: (value: GitHistory) => void
    const remote = new Promise<GitHistory>((resolve) => { finishRemote = resolve })
    const history = vi.fn(async (_cwd: string, options: { includeRemotes: boolean }) => options.includeRemotes ? remote : local)
    Object.defineProperty(window, 'prime', { configurable: true, value: { git: { history } } })
    await act(async () => {
      root.render(<I18nProvider preference="en"><GitWorkspace projectRoot="/repo" statusPending status={{ isRepo: false, files: [] }} onRefreshStatus={vi.fn()} /></I18nProvider>)
    })
    expect(container.querySelectorAll('[data-testid="git-history-row"]')).toHaveLength(commits.length)
    expect(container.querySelector('.git-workspace__history')?.getAttribute('aria-busy')).toBe('true')
    await act(async () => finishRemote({ ...local, refsIncomplete: true }))
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Commit history is still available')
    expect(container.querySelectorAll('[data-testid="git-history-row"]')).toHaveLength(commits.length)
  })

  it('renders working changes, commit lanes and selected commit details', async () => {
    const projectRoot = String.raw`C:\repo`
    const history = vi.fn(async () => ({ commits, branches: [{ name: 'main', ref: 'refs/heads/main', remote: false }], head: 'dddddddd', truncated: true }))
    const commitDetails = vi.fn(async (_cwd: string, hash: string) => ({ hash, subject: commits.find((commit) => commit.hash === hash)?.subject ?? 'Commit', body: 'Merge body', author: 'Ada', date: '2026-01-04T00:00:00Z', files: [{ path: 'src/main.ts', status: 'M' }] }))
    const diff = vi.fn(async () => ({ path: 'src/new.ts', staged: false, text: '+new line', truncated: false }))
    const compareCommits = vi.fn(async () => [{ path: 'src/compared.ts', status: 'M' }])
    const commitDiff = vi.fn(async () => ({ path: 'src/main.ts', staged: false, text: '+historical line', truncated: false }))
    Object.defineProperty(window, 'prime', { configurable: true, value: { git: { history, commitDetails, diff, compareCommits, commitDiff } } })

    await act(async () => {
      root.render(<I18nProvider preference="en"><GitWorkspace projectRoot={projectRoot} projectName="Example" status={{ isRepo: true, branch: 'main', files: [{ path: 'src/main.ts', status: 'M', staged: true, additions: 2, deletions: 1 }, { path: 'src/new.ts', status: '??', staged: false, additions: 1, deletions: 0 }] }} onRefreshStatus={vi.fn()} /></I18nProvider>)
      await Promise.resolve()
    })
    await vi.waitFor(() => expect(container.querySelectorAll('[data-testid="git-history-row"]')).toHaveLength(4))
    expect(history).toHaveBeenCalledWith(projectRoot, { limit: 200, branch: undefined, includeRemotes: true })
    expect(history).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain('Uncommitted changes (2)')
    expect(container.textContent).toContain('Merge topic')
    expect(commitDetails).not.toHaveBeenCalled()
    const selectedRow = container.querySelector<HTMLButtonElement>('[data-testid="git-history-row"][data-hash="dddddddd"]')!
    await act(async () => selectedRow.click())
    await vi.waitFor(() => expect(container.querySelector('[data-testid="git-commit-details"]')?.textContent).toContain('main.ts'))
    expect(container.querySelector('.git-workspace__file-folder')?.textContent).toBe('src')
    expect(commitDetails).toHaveBeenCalledWith(projectRoot, 'dddddddd')
    expect(commitDetails).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Show more commits')
    expect(container.querySelector('.git-history-row__graph path[d$="V17"]')).not.toBeNull()
    expect(new Set([...container.querySelectorAll('[data-testid="git-history-row"] .git-history-row__graph')].map((svg) => svg.getAttribute('width'))).size).toBe(1)
    expect(selectedRow.querySelector('.git-history-row__description')?.firstElementChild?.classList.contains('git-history-row__refs')).toBe(true)
    expect(selectedRow.querySelector('.git-history-row__refs .is-head')?.textContent).toBe('HEAD')
    expect(selectedRow.nextElementSibling?.getAttribute('data-testid')).toBe('git-commit-details')
    expect(selectedRow.nextElementSibling?.querySelectorAll('.git-workspace__detail-graph span')).toHaveLength(2)

    await act(async () => selectedRow.click())
    expect(selectedRow.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[data-testid="git-commit-details"]')).toBeNull()
    await act(async () => selectedRow.click())
    await vi.waitFor(() => expect(container.querySelector('[data-testid="git-commit-details"]')).not.toBeNull())

    await act(async () => {
      container.querySelector<HTMLButtonElement>('.git-workspace__detail-files button')!.click()
      await Promise.resolve()
    })
    await vi.waitFor(() => expect(container.querySelector('[data-testid="git-commit-diff"]')?.textContent).toContain('+historical line'))
    expect(commitDiff).toHaveBeenCalledWith(projectRoot, 'dddddddd', { path: 'src/main.ts', status: 'M' }, undefined)

    const targetRow = container.querySelector<HTMLButtonElement>('[data-testid="git-history-row"][data-hash="cccccccc"]')!
    await act(async () => targetRow.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })))
    await vi.waitFor(() => expect(container.querySelector('[data-testid="git-commit-details"]')?.textContent).toContain('Commit comparison'))
    expect(compareCommits).toHaveBeenCalledWith(projectRoot, 'dddddddd', 'cccccccc')
    expect(container.querySelector('[data-testid="git-commit-details"]')?.textContent).toContain('compared.ts')
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.git-workspace__detail-files button')!.click()
      await Promise.resolve()
    })
    await vi.waitFor(() => expect(commitDiff).toHaveBeenLastCalledWith(projectRoot, 'cccccccc', { path: 'src/compared.ts', status: 'M' }, 'dddddddd'))
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Swap comparison direction"]')).not.toBeNull()
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Close comparison"]')).not.toBeNull()

    await act(async () => {
      container.querySelector<HTMLButtonElement>('.git-workspace__change[data-status="??"]')!.click()
      await Promise.resolve()
    })
    await vi.waitFor(() => expect(container.querySelector('.git-workspace__working-diff')?.textContent).toContain('+new line'))
    expect(diff).toHaveBeenCalledWith(projectRoot, 'src/new.ts', false)

    await act(async () => {
      const search = container.querySelector<HTMLInputElement>('.git-workspace__search input')!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'topic')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelectorAll('[data-testid="git-history-row"]')).toHaveLength(2)
  })

  it('handles a missing repository without requesting history', async () => {
    const history = vi.fn()
    Object.defineProperty(window, 'prime', { configurable: true, value: { git: { history } } })
    await act(async () => root.render(<I18nProvider preference="en"><GitWorkspace status={{ isRepo: false, files: [] }} onRefreshStatus={vi.fn()} /></I18nProvider>))
    expect(container.textContent).toContain('No Git repository')
    expect(history).not.toHaveBeenCalled()
  })

  it('defers history while inactive and refreshes when reopened', async () => {
    const history = vi.fn(async () => ({ commits, branches: [], head: 'dddddddd', truncated: false }))
    Object.defineProperty(window, 'prime', { configurable: true, value: { git: { history } } })
    const view = (active: boolean) => <I18nProvider preference="en"><GitWorkspace projectRoot="/repo" active={active} status={{ isRepo: true, branch: 'main', files: [] }} onRefreshStatus={vi.fn()} /></I18nProvider>
    await act(async () => root.render(view(false)))
    expect(history).not.toHaveBeenCalled()
    await act(async () => root.render(view(true)))
    await vi.waitFor(() => expect(history).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(container.querySelectorAll('[data-testid="git-history-row"]')).toHaveLength(4))
    await act(async () => root.render(view(false)))
    expect(container.querySelectorAll('[data-testid="git-history-row"]')).toHaveLength(4)
    await act(async () => root.render(view(true)))
    await vi.waitFor(() => expect(history).toHaveBeenCalledTimes(3))
  })
})
