// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { WorktreeTrash } from '../../src/components/WorktreeTrash'
import type { AgentWorktreeTrashEntry } from '../../src/types/api'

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
    const dialog = document.querySelector('#workbench-worktree-trash')!
    const alpha = dialog.querySelector('section[aria-label="Alpha"]')!
    const beta = dialog.querySelector('section[aria-label="Beta"]')!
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
    const dialog = document.querySelector('#workbench-worktree-trash')!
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
