// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { WorktreeTrash } from '../../src/components/WorktreeTrash'
import type { AgentWorktreeTrashEntry, UnassignedIntegration } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

function entry(id: string, project: string): AgentWorktreeTrashEntry {
  const cwd = `C:\\repos\\${project}\\${id}`
  const sourceCwd = `C:\\repos\\${project}`
  return {
    id, ownerProjectId: project, cwd, branch: `aio/${id}`, trashedAt: '2026-12-10T01:00:00.000Z',
    tab: { id: `tab-${id}`, worktreeId: id, cwd, projectId: `wt-${id}`, ownerProjectId: project, sourceCwd, provider: 'codex', ordinal: 1 },
  }
}

function button(name: string, parent: ParentNode = document): HTMLButtonElement {
  const match = [...parent.querySelectorAll<HTMLButtonElement>('button')].find((candidate) =>
    (candidate.getAttribute('aria-label') ?? candidate.textContent?.trim()) === name)
  if (!match) throw new Error(`Button not found: ${name}`)
  return match
}

function element<T extends Element>(selector: string, parent: ParentNode = document): T {
  const match = parent.querySelector<T>(selector)
  if (!match) throw new Error(`Element not found: ${selector}`)
  return match
}

it('groups worktrees by project and shows why skipped worktrees were retained', async () => {
  const first = entry('first', 'alpha')
  const second = entry('second', 'alpha')
  second.released = true
  const third = entry('third', 'beta')
  const onRestore = vi.fn(async () => undefined)
  const clear = vi.fn(async () => ({ removed: [first.id], retained: [{ id: third.id, reason: 'busy' }] }))
  const previous = Object.getOwnPropertyDescriptor(window, 'prime')
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    projects: { listTrashedAgentWorktrees: async () => [first, second, third], clearAgentWorktreeTrash: clear },
  } })
  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  const noop = () => undefined
  try {
    await act(async () => root.render(<WorktreeTrash onClose={noop} onRestore={onRestore}
      projectNames={new Map([['alpha', 'Alpha'], ['beta', 'Beta']])} />))
    const dialog = element('#workbench-worktree-trash')
    const alpha = element('section[aria-label="Alpha"]', dialog)
    const beta = element('section[aria-label="Beta"]', dialog)
    expect(dialog.textContent).toContain('After an hour in the recycle bin')
    expect(alpha.textContent).toContain('Disk space released')
    expect(beta.textContent).toContain('Checkout retained')
    expect(alpha.querySelectorAll('li')).toHaveLength(2)
    expect(beta.querySelectorAll('li')).toHaveLength(1)
    await act(async () => button('Alpha', alpha).click())
    expect(alpha.querySelectorAll('li')).toHaveLength(0)
    await act(async () => button('Alpha', alpha).click())
    await act(async () => button('Restore aio/second', alpha).click())
    expect(onRestore).toHaveBeenCalledExactlyOnceWith(second)
    expect(alpha.querySelectorAll('li')).toHaveLength(1)

    await act(async () => button('Clean up all', dialog).click())
    expect(clear).toHaveBeenCalledOnce()
    expect(dialog.querySelector('section[aria-label="Alpha"]')).toBeNull()
    expect(beta.textContent).toContain('The worktree is still in use.')
    expect(dialog.querySelector('[role="status"]')?.textContent).toContain('Cleaned up 1. Kept 1.')
  } finally {
    await act(async () => root.unmount())
    node.remove()
    if (previous) Object.defineProperty(window, 'prime', previous)
    else Reflect.deleteProperty(window, 'prime')
  }
})

it('keeps failed cleanup and restore actions retryable and disables cleanup when empty', async () => {
  const row = entry('retry', 'alpha')
  const clear = vi.fn(async () => { throw new Error('Cleanup unavailable') })
  const onRestore = vi.fn<(entry: AgentWorktreeTrashEntry) => Promise<void>>()
    .mockRejectedValueOnce(new Error('Restore unavailable')).mockResolvedValueOnce(undefined)
  const previous = Object.getOwnPropertyDescriptor(window, 'prime')
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    projects: { listTrashedAgentWorktrees: async () => [row], clearAgentWorktreeTrash: clear },
  } })
  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  try {
    await act(async () => root.render(<WorktreeTrash onClose={() => undefined} onRestore={onRestore} />))
    const dialog = element('#workbench-worktree-trash')
    const cleanup = button('Clean up all', dialog)
    const restore = button('Restore aio/retry', dialog)
    await act(async () => cleanup.click())
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('Cleanup unavailable')
    expect(cleanup.disabled).toBe(false)
    await act(async () => restore.click())
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('Restore unavailable')
    expect(restore.disabled).toBe(false)
    await act(async () => restore.click())
    expect(onRestore).toHaveBeenCalledTimes(2)
    expect(dialog.querySelector('[role="alert"]')).toBeNull()
    expect(dialog.textContent).toContain('The recycle bin is empty.')
    expect(cleanup.disabled).toBe(true)
  } finally {
    await act(async () => root.unmount())
    node.remove()
    if (previous) Object.defineProperty(window, 'prime', previous)
    else Reflect.deleteProperty(window, 'prime')
  }
})

it('keeps ordinary trash available if historical scanning fails', async () => {
  const previous = Object.getOwnPropertyDescriptor(window, 'prime')
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    projects: {
      listTrashedAgentWorktrees: async () => [entry('kept', 'alpha')],
      listUnassignedIntegrations: async () => { throw new Error('Scan unavailable') },
    },
  } })
  const node = document.createElement('div')
  const root = createRoot(node)
  try {
    await act(async () => root.render(<WorktreeTrash onClose={() => undefined} onRestore={async () => undefined} />))
    expect(element('#workbench-worktree-trash').textContent).toContain('Scan unavailable')
    expect(element('#workbench-worktree-trash').textContent).toContain('aio/kept')
    expect(button('Clean up all', element('#workbench-worktree-trash')).disabled).toBe(false)
  } finally {
    await act(async () => root.unmount())
    if (previous) Object.defineProperty(window, 'prime', previous)
    else Reflect.deleteProperty(window, 'prime')
  }
})

it('lists historical integrations separately and releases only the selected folder', async () => {
  const historical: UnassignedIntegration = {
    ownerProjectId: 'alpha',
    cwd: 'C:\\repos\\alpha.worktrees\\integration-one',
    branch: 'aio/integration/integration-one',
    head: 'a'.repeat(40),
  }
  const release = vi.fn(async () => false)
  const clear = vi.fn(async () => ({ removed: [], retained: [] }))
  const previous = Object.getOwnPropertyDescriptor(window, 'prime')
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    projects: {
      listTrashedAgentWorktrees: async () => [],
      listUnassignedIntegrations: async () => [historical],
      releaseUnassignedIntegration: release,
      clearAgentWorktreeTrash: clear,
    },
  } })
  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  try {
    await act(async () => root.render(<WorktreeTrash onClose={() => undefined} onRestore={async () => undefined} />))
    const dialog = element('#workbench-worktree-trash')
    expect(dialog.textContent).toContain('Historical integration worktrees')
    expect(dialog.textContent).toContain('Git branch and commits are kept')
    expect(button('Clean up all', dialog).disabled).toBe(false)
    const releaseButton = button('Release folder for aio/integration/integration-one', dialog)
    await act(async () => releaseButton.click())
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('It was kept')
    const refusedRow = [...dialog.querySelectorAll('li')].find(row => row.textContent?.includes(historical.branch))
    expect(refusedRow?.textContent).toContain('The folder contains local data')
    expect(releaseButton.disabled).toBe(false)

    release.mockResolvedValueOnce(true)
    await act(async () => releaseButton.click())
    expect(dialog.querySelector('[role="alert"]')).toBeNull()
    expect(dialog.textContent).not.toContain(historical.branch)
    expect(clear).not.toHaveBeenCalled()
  } finally {
    await act(async () => root.unmount())
    node.remove()
    if (previous) Object.defineProperty(window, 'prime', previous)
    else Reflect.deleteProperty(window, 'prime')
  }
})

it('cleans archived worktrees and releases clean historical folders together', async () => {
  const row = entry('bulk', 'alpha')
  const released: UnassignedIntegration = {
    ownerProjectId: 'alpha', cwd: 'C:\\repos\\alpha.worktrees\\integration-clean',
    branch: 'aio/integration/integration-clean', head: 'c'.repeat(40),
  }
  const kept: UnassignedIntegration = {
    ownerProjectId: 'alpha', cwd: 'C:\\repos\\alpha.worktrees\\integration-kept',
    branch: 'aio/integration/integration-kept', head: 'd'.repeat(40),
  }
  const clear = vi.fn(async () => ({ removed: [row.id], retained: [] }))
  const release = vi.fn(async (candidate: UnassignedIntegration) =>
    candidate.branch === released.branch ? { status: 'released' as const } : { status: 'refused' as const })
  const previous = Object.getOwnPropertyDescriptor(window, 'prime')
  Object.defineProperty(window, 'prime', { configurable: true, value: { projects: {
    listTrashedAgentWorktrees: async () => [row],
    listUnassignedIntegrations: async () => [released, kept],
    releaseUnassignedIntegration: release,
    clearAgentWorktreeTrash: clear,
  } } })
  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  try {
    await act(async () => root.render(<WorktreeTrash onClose={() => undefined} onRestore={async () => undefined} />))
    await act(async () => button('Clean up all', element('#workbench-worktree-trash')).click())
    expect(clear).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledTimes(2)
    expect(element('#workbench-worktree-trash').textContent).not.toContain(row.branch)
    expect(element('#workbench-worktree-trash').textContent).not.toContain(released.branch)
    expect(element('#workbench-worktree-trash').textContent).toContain(kept.branch)
    expect(element('#workbench-worktree-trash').textContent).toContain('The folder contains local data')
    expect(element('#workbench-worktree-trash').textContent).toContain('Released 1 historical folders. Kept 1.')
    expect(element('#workbench-worktree-trash').querySelector('[role="alert"]')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    node.remove()
    if (previous) Object.defineProperty(window, 'prime', previous)
    else Reflect.deleteProperty(window, 'prime')
  }
})

it('releases a historical folder while the trash list is still loading', async () => {
  const historical: UnassignedIntegration = {
    ownerProjectId: 'alpha', cwd: 'C:\\repos\\alpha.worktrees\\integration-loading',
    branch: 'aio/integration/integration-loading', head: '3'.repeat(40),
  }
  const release = vi.fn(async () => ({ status: 'released' as const }))
  const previous = Object.getOwnPropertyDescriptor(window, 'prime')
  Object.defineProperty(window, 'prime', { configurable: true, value: { projects: {
    listTrashedAgentWorktrees: () => new Promise(() => undefined),
    listUnassignedIntegrations: async () => [historical],
    releaseUnassignedIntegration: release,
  } } })
  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  try {
    await act(async () => root.render(<WorktreeTrash onClose={() => undefined} onRestore={async () => undefined} />))
    await act(async () => { await Promise.resolve() })
    const releaseButton = button(`Release folder for ${historical.branch}`, element('#workbench-worktree-trash'))
    expect(releaseButton.disabled).toBe(false)
    await act(async () => {
      releaseButton.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(release).toHaveBeenCalledOnce()
    expect(element('#workbench-worktree-trash').textContent).not.toContain(historical.branch)
  } finally {
    await act(async () => root.unmount())
    node.remove()
    if (previous) Object.defineProperty(window, 'prime', previous)
    else Reflect.deleteProperty(window, 'prime')
  }
})

it('releases every historical folder from the page header', async () => {
  const rows: UnassignedIntegration[] = [
    {
      ownerProjectId: 'alpha', cwd: 'C:\\repos\\alpha.worktrees\\integration-many-a',
      branch: 'aio/integration/integration-many-a', head: '1'.repeat(40),
    },
    {
      ownerProjectId: 'alpha', cwd: 'C:\\repos\\alpha.worktrees\\integration-many-b',
      branch: 'aio/integration/integration-many-b', head: '2'.repeat(40),
    },
  ]
  const release = vi.fn(async () => ({ status: 'released' as const }))
  const previous = Object.getOwnPropertyDescriptor(window, 'prime')
  Object.defineProperty(window, 'prime', { configurable: true, value: { projects: {
    listTrashedAgentWorktrees: async () => [],
    listUnassignedIntegrations: async () => rows,
    releaseUnassignedIntegration: release,
  } } })
  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  try {
    await act(async () => root.render(<WorktreeTrash onClose={() => undefined} onRestore={async () => undefined} />))
    const releaseAll = button('Release all', element('#workbench-worktree-trash'))
    expect(releaseAll.closest('header')).not.toBeNull()
    await act(async () => releaseAll.click())
    expect(release).toHaveBeenCalledTimes(2)
    expect(element('#workbench-worktree-trash').textContent).not.toContain(rows[0].branch)
    expect(element('#workbench-worktree-trash').textContent).not.toContain(rows[1].branch)
    expect(element('#workbench-worktree-trash').querySelector('[role="status"]')?.textContent).toContain('Released 2 historical folders. Kept 0.')
    expect(element('#workbench-worktree-trash').querySelector('[role="alert"]')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    node.remove()
    if (previous) Object.defineProperty(window, 'prime', previous)
    else Reflect.deleteProperty(window, 'prime')
  }
})

it('releases one historical folder without disabling the others', async () => {
  const first: UnassignedIntegration = {
    ownerProjectId: 'alpha', cwd: 'C:\\repos\\alpha.worktrees\\integration-first',
    branch: 'aio/integration/integration-first', head: 'e'.repeat(40),
  }
  const second: UnassignedIntegration = {
    ownerProjectId: 'alpha', cwd: 'C:\\repos\\alpha.worktrees\\integration-second',
    branch: 'aio/integration/integration-second', head: 'f'.repeat(40),
  }
  let finish!: (value: { status: 'released' }) => void
  const release = vi.fn(() => new Promise<{ status: 'released' }>((resolve) => { finish = resolve }))
  const previous = Object.getOwnPropertyDescriptor(window, 'prime')
  Object.defineProperty(window, 'prime', { configurable: true, value: { projects: {
    listTrashedAgentWorktrees: async () => [],
    listUnassignedIntegrations: async () => [first, second],
    releaseUnassignedIntegration: release,
  } } })
  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  try {
    await act(async () => root.render(<WorktreeTrash onClose={() => undefined} onRestore={async () => undefined} />))
    const firstButton = button(`Release folder for ${first.branch}`, element('#workbench-worktree-trash'))
    const secondButton = button(`Release folder for ${second.branch}`, element('#workbench-worktree-trash'))
    act(() => { firstButton.click() })
    expect(firstButton.disabled).toBe(true)
    expect(secondButton.disabled).toBe(false)

    await act(async () => {
      finish({ status: 'released' })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(element('#workbench-worktree-trash').textContent).not.toContain(first.branch)
    expect(element('#workbench-worktree-trash').textContent).toContain(second.branch)
    expect(secondButton.disabled).toBe(false)
  } finally {
    await act(async () => root.unmount())
    node.remove()
    if (previous) Object.defineProperty(window, 'prime', previous)
    else Reflect.deleteProperty(window, 'prime')
  }
})

it.each([false, true])('reports an unverified release even if refresh fails (%s)', async refreshFails => {
  const historical: UnassignedIntegration = {
    ownerProjectId: 'alpha', cwd: 'C:\\repos\\alpha.worktrees\\integration-two',
    branch: 'aio/integration/integration-two', head: 'b'.repeat(40),
  }
  const scan = vi.fn()
    .mockResolvedValueOnce([historical])
  if (refreshFails) scan.mockRejectedValueOnce(new Error('Refresh failed'))
  else scan.mockResolvedValueOnce([])
  const previous = Object.getOwnPropertyDescriptor(window, 'prime')
  Object.defineProperty(window, 'prime', { configurable: true, value: { projects: {
    listTrashedAgentWorktrees: async () => [],
    listUnassignedIntegrations: scan,
    releaseUnassignedIntegration: async () => ({ status: 'released-unverified' as const }),
  } } })
  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  try {
    await act(async () => root.render(<WorktreeTrash onClose={() => undefined} onRestore={async () => undefined} />))
    await act(async () => button('Release folder for aio/integration/integration-two', element('#workbench-worktree-trash')).click())
    expect(scan).toHaveBeenCalledTimes(2)
    expect(element('#workbench-worktree-trash').textContent).not.toContain(historical.branch)
    expect(element('#workbench-worktree-trash').querySelector('[role="alert"]')?.textContent).toContain('folder was released')
    if (refreshFails) expect(element('#workbench-worktree-trash').querySelector('[role="alert"]')?.textContent).toContain('Refresh failed')
    expect(element('#workbench-worktree-trash').querySelector('[role="alert"]')?.textContent).not.toContain('was kept')
  } finally {
    await act(async () => root.unmount())
    node.remove()
    if (previous) Object.defineProperty(window, 'prime', previous)
    else Reflect.deleteProperty(window, 'prime')
  }
})
