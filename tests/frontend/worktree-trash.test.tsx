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
    expect(node.textContent).toContain('Scan unavailable')
    expect(node.textContent).toContain('aio/kept')
    expect(button('Clean up all', node).disabled).toBe(false)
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
    expect(button('Clean up all', dialog).disabled).toBe(true)
    const releaseButton = button('Release folder for aio/integration/integration-one', dialog)
    await act(async () => releaseButton.click())
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('It was kept')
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
    await act(async () => button('Release folder for aio/integration/integration-two', node).click())
    expect(scan).toHaveBeenCalledTimes(2)
    expect(node.textContent).not.toContain(historical.branch)
    expect(node.querySelector('[role="alert"]')?.textContent).toContain('folder was released')
    if (refreshFails) expect(node.querySelector('[role="alert"]')?.textContent).toContain('Refresh failed')
    expect(node.querySelector('[role="alert"]')?.textContent).not.toContain('was kept')
  } finally {
    await act(async () => root.unmount())
    node.remove()
    if (previous) Object.defineProperty(window, 'prime', previous)
    else Reflect.deleteProperty(window, 'prime')
  }
})
