// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { WorktreeTrash } from '../../src/components/WorktreeTrash'
import { I18nProvider } from '../../src/lib/i18n'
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

async function confirmBulk(action: HTMLButtonElement) {
  await act(async () => action.click())
  await act(async () => button('Confirm', element('[aria-modal="true"]')).click())
}

const folder: UnassignedIntegration = {
  ownerProjectId: 'alpha', cwd: 'C:\\repos\\alpha.worktrees\\integration-test',
  branch: 'aio/integration/test', head: 'a'.repeat(40),
}

async function withTrash(projects: object, check: (page: Element) => Promise<void>, locale: 'en' | 'zh-CN' = 'en') {
  const previous = Object.getOwnPropertyDescriptor(window, 'prime')
  Object.defineProperty(window, 'prime', { configurable: true, value: { projects } })
  const root = createRoot(document.createElement('div'))
  try {
    await act(async () => root.render(<I18nProvider preference={locale}>
      <WorktreeTrash onClose={() => undefined} onRestore={async () => undefined} />
    </I18nProvider>))
    await check(element('#workbench-worktree-trash'))
  } finally {
    await act(async () => root.unmount())
    if (previous) Object.defineProperty(window, 'prime', previous)
    else Reflect.deleteProperty(window, 'prime')
  }
}

it('shows live cleanup progress and removes the listener after completion', async () => {
  let finish!: () => void
  const done = new Promise<{ removed: string[]; retained: [] }>(resolve => {
    finish = () => resolve({ removed: ['slow'], retained: [] })
  })
  const unsubscribe = vi.fn()
  let report!: (item: { current: number; total: number; branch: string }) => void
  await withTrash({
    listTrashedAgentWorktrees: async () => [entry('slow', 'alpha')],
    onTrashProgress: (callback: typeof report) => { report = callback; return unsubscribe },
    clearAgentWorktreeTrash: () => done,
  }, async page => {
    await confirmBulk(button('Clean up all', page))
    await act(async () => report({ current: 1, total: 1, branch: 'aio/slow' }))
    expect(page.textContent).toContain('Checking 1/1 · aio/slow')
    await act(async () => finish())
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(page.textContent).not.toContain('Checking 1/1')
  })
})

it.each(['Clean up all', 'Release all'])('allows %s on historical folders while the ordinary list is pending', async name => {
  const release = vi.fn(async () => true)
  const clear = vi.fn()
  await withTrash({
    listTrashedAgentWorktrees: () => new Promise(() => undefined),
    listUnassignedIntegrations: async () => [folder],
    releaseUnassignedIntegration: release,
    clearAgentWorktreeTrash: clear,
  }, async page => {
    const action = button(name, page)
    expect(action.disabled).toBe(false)
    await act(async () => action.click())
    expect(release).not.toHaveBeenCalled()
    await act(async () => button('Cancel', element('[aria-modal="true"]')).click())
    expect(release).not.toHaveBeenCalled()
    await confirmBulk(action)
    expect(release).toHaveBeenCalledExactlyOnceWith(name === 'Clean up all' ? { ...folder, force: true } : folder)
    expect(clear).not.toHaveBeenCalled()
    expect(page.textContent).toContain('Released 1')
  })
})

it('keeps the confirmed scope and restore lock when a late trash list arrives during release', async () => {
  let finishList!: (rows: AgentWorktreeTrashEntry[]) => void
  let finishRelease!: (status: boolean) => void
  const clear = vi.fn()
  const release = vi.fn(() => new Promise<boolean>(resolve => { finishRelease = resolve }))
  await withTrash({
    listTrashedAgentWorktrees: () => new Promise<AgentWorktreeTrashEntry[]>(resolve => { finishList = resolve }),
    listUnassignedIntegrations: async () => [folder],
    releaseUnassignedIntegration: release,
    clearAgentWorktreeTrash: clear,
  }, async page => {
    await act(async () => button('一键清理', page).click())
    const confirmation = element('[aria-modal="true"]')
    expect(confirmation.textContent).toContain('Git 分支和提交会保留')
    expect(confirmation.textContent).toContain('未提交的改动和未跟踪的文件将丢失')
    expect(confirmation.textContent).not.toContain('永久清理')
    await act(async () => button('确认', confirmation).click())
    await act(async () => finishList([entry('late', 'alpha')]))
    expect(button('恢复 aio/late', page).disabled).toBe(true)
    expect(button('一键释放', page).disabled).toBe(true)
    expect(button('正在清理…', page).disabled).toBe(true)
    expect(page.textContent).not.toContain('1 小时')
    await act(async () => finishRelease(false))
    expect(clear).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledOnce()
    expect(page.textContent).toContain('已释放 0 个历史集成目录，跳过并保留 1 个')
    expect(button('恢复 aio/late', page).disabled).toBe(false)
  }, 'zh-CN')
})

it('reports a zero-match rescan and never releases a vanished folder', async () => {
  const release = vi.fn()
  await withTrash({
    listTrashedAgentWorktrees: async () => [],
    listUnassignedIntegrations: vi.fn().mockResolvedValueOnce([folder]).mockResolvedValueOnce([]),
    releaseUnassignedIntegration: release,
  }, async page => {
    await confirmBulk(button('Release all', page))
    expect(release).not.toHaveBeenCalled()
    expect(page.querySelector('[role="status"]')?.textContent).toContain('No matching historical folders')
  })
})

it('refreshes stale trash after a zero-match cleanup', async () => {
  const list = vi.fn().mockResolvedValueOnce([entry('stale', 'alpha')]).mockResolvedValueOnce([])
  await withTrash({
    listTrashedAgentWorktrees: list,
    clearAgentWorktreeTrash: async () => ({ removed: [], retained: [] }),
  }, async page => {
    await confirmBulk(button('Clean up all', page))
    expect(list).toHaveBeenCalledTimes(2)
    expect(page.textContent).toContain('No matching recycle bin entries')
    expect(page.textContent).not.toContain('aio/stale')
    expect(button('Clean up all', page).disabled).toBe(true)
  })
})

it('separates skips and failures, protects changed heads and clears outdated results on retry', async () => {
  const changed = { ...folder, branch: 'aio/integration/changed', cwd: 'C:\\changed' }
  const failed = { ...folder, branch: 'aio/integration/failed', cwd: 'C:\\failed' }
  const release = vi.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('Release unavailable')).mockResolvedValue(true)
  const clear = vi.fn(async () => ({ removed: [], retained: [
    { id: 'busy', reason: 'busy' }, { id: 'error', reason: 'cleanup-failed' },
  ] }))
  await withTrash({
    listTrashedAgentWorktrees: async () => [entry('busy', 'alpha'), entry('error', 'alpha')],
    clearAgentWorktreeTrash: clear,
    listUnassignedIntegrations: vi.fn().mockResolvedValueOnce([folder, failed, changed])
      .mockResolvedValue([folder, failed, { ...changed, head: 'b'.repeat(40) }]),
    releaseUnassignedIntegration: release,
  }, async page => {
    await confirmBulk(button('Clean up all', page))
    expect(release).toHaveBeenCalledTimes(2)
    expect(page.textContent).toContain('Cleaned up 0. Kept 1. Failed: 1.')
    expect(page.textContent).toContain('Released 0 historical folders. Kept 2. Failed: 1.')
    expect(page.textContent).toContain('commit changed')
    expect(page.querySelector('[role="alert"]')?.textContent).toContain('Release unavailable')
    expect(button('Restore aio/error', page).disabled).toBe(false)
    await confirmBulk(button('Release all', page))
    expect(clear).toHaveBeenCalledOnce()
    expect(page.textContent).not.toContain('Cleaned up')
    expect(page.textContent).not.toContain('Release unavailable')
    expect(page.textContent).toContain('Released 3 historical folders')
  })
})

it('still releases confirmed historical folders when ordinary cleanup fails and warns about unverified branches', async () => {
  const release = vi.fn(async () => ({ status: 'released-unverified' }))
  await withTrash({
    listTrashedAgentWorktrees: async () => [entry('retry', 'alpha')],
    clearAgentWorktreeTrash: async () => { throw new Error('Cleanup unavailable') },
    listUnassignedIntegrations: async () => [folder],
    releaseUnassignedIntegration: release,
  }, async page => {
    await confirmBulk(button('Clean up all', page))
    expect(release).toHaveBeenCalledExactlyOnceWith({ ...folder, force: true })
    expect(page.textContent).toContain('Cleanup unavailable')
    expect(page.textContent).toContain('could not confirm the historical branch')
    expect(page.textContent).toContain('aio/retry')
    expect(page.textContent).not.toContain(folder.branch)
  })
})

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
    expect(dialog.textContent).toContain('Restore any sessions you need first')
    expect(dialog.textContent).not.toContain('After an hour')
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
    expect(clear).not.toHaveBeenCalled()
    const confirmation = element('[aria-modal="true"]')
    expect(confirmation.textContent).toContain('cannot be restored')
    expect(confirmation.textContent).toContain('unmerged branches')
    expect(button('Restore aio/third', beta).disabled).toBe(true)
    await act(async () => button('Cancel', confirmation).click())
    expect(clear).not.toHaveBeenCalled()
    await confirmBulk(button('Clean up all', dialog))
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
    await confirmBulk(cleanup)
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

it('forces historical folder removal alongside archived worktrees and reports refusals', async () => {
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
    await confirmBulk(button('Clean up all', element('#workbench-worktree-trash')))
    expect(clear).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledTimes(2)
    expect(release).toHaveBeenCalledWith({ ...released, force: true })
    expect(release).toHaveBeenCalledWith({ ...kept, force: true })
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
    await confirmBulk(releaseAll)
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
