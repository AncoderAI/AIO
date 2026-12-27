// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectMemoryDialog } from '../../src/components/ProjectMemoryDialog'
import { I18nProvider } from '../../src/lib/i18n'
import type { ProjectRecord } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const path = '约定/构建'
const project = { id: 'beta', name: 'Beta' } as ProjectRecord
const memory = vi.fn()
let root: Root

beforeEach(async () => {
  memory.mockReset().mockResolvedValue({
    items: [{ path, excerpt: '摘要', updatedAt: 123 }],
    hasMore: true,
  })
  vi.stubGlobal('prime', { projects: { memory } })
  root = createRoot(document.createElement('div'))
  await act(async () =>
    root.render(
      <I18nProvider preference="zh-CN">
        <ProjectMemoryDialog project={project} onClose={vi.fn()} />
      </I18nProvider>,
    ),
  )
})

afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})

async function click(name: string) {
  const button = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim().startsWith(name))
  if (!button) throw new Error(`Missing button ${name}`)
  await act(async () => button.click())
}

async function enter(value: string, selector = 'input') {
  const field = document.querySelector(`.project-memory ${selector}`)
  if (!field) throw new Error(selector)
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set?.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('browses paths, searches, paginates and displays the sync directory', async () => {
  await enter('约定')
  await click('浏览目录')
  expect(memory).toHaveBeenLastCalledWith('beta', {
    action: 'list',
    path: '约定',
    offset: 0,
  })
  await click('搜索')
  await click('下一页')
  expect(memory).toHaveBeenLastCalledWith('beta', {
    action: 'search',
    query: '约定',
    offset: 10,
  })
  await click('上一页')
  expect(memory).toHaveBeenLastCalledWith('beta', {
    action: 'search',
    query: '约定',
    offset: 0,
  })
  memory.mockResolvedValueOnce({ directory: 'D:/记忆/Beta' })
  await click('同步')
  expect(memory.mock.calls.slice(-2)).toEqual([
    ['beta', { action: 'sync' }],
    ['beta', { action: 'search', query: '约定', offset: 0 }],
  ])
  expect(document.body.textContent).toContain('D:/记忆/Beta')
})

it('creates, reads full content, preserves edits on failure and confirms deletion', async () => {
  await click('新建页面')
  await enter(path)
  await enter('完整正文', 'textarea')
  await click('保存')
  await click('确认')
  expect(memory).toHaveBeenCalledWith('beta', {
    action: 'put',
    path,
    content: '完整正文',
    expectedVersion: 0,
  })
  memory.mockResolvedValueOnce({ content: '完整正文', version: 4 })
  await click(path)
  expect(memory).toHaveBeenLastCalledWith('beta', { action: 'read', path })
  expect(document.querySelector('textarea')?.value).toBe('完整正文')
  await enter('编辑后', 'textarea')
  memory.mockRejectedValueOnce(new Error('busy'))
  await click('保存')
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('busy')
  expect(document.querySelector('textarea')?.value).toBe('编辑后')
  await click('保存')
  expect(memory).toHaveBeenCalledWith('beta', {
    action: 'put',
    path,
    content: '编辑后',
    expectedVersion: 4,
  })
  memory.mockResolvedValueOnce({ content: '编辑后', version: 5 })
  await click(path)
  await click('删除')
  await click('取消')
  expect(memory).not.toHaveBeenCalledWith('beta', expect.objectContaining({ action: 'delete' }))
  await click('删除')
  await click('确认')
  expect(memory).toHaveBeenCalledWith('beta', {
    action: 'delete',
    path,
    expectedVersion: 5,
  })
  expect(document.querySelector('input')?.value).toBe(path)
})

it('keeps unsaved edits until the user confirms leaving for history', async () => {
  memory.mockResolvedValueOnce({ content: '原文', version: 1 })
  await click(path)
  await enter('草稿', 'textarea')
  await click('历史版本')
  await click('取消')
  expect(document.querySelector('textarea')?.value).toBe('草稿')
  await click('历史版本')
  memory.mockResolvedValueOnce({
    items: [],
    hasMore: false,
    currentVersion: 0,
  })
  await click('确认')
  expect(memory).toHaveBeenLastCalledWith('beta', {
    action: 'history',
    path,
    offset: 0,
  })
  expect(document.body.textContent).toContain('此路径暂无历史版本')
})

it('recovers a deleted page by exact path from a later history page', async () => {
  await enter(path)
  memory.mockResolvedValueOnce({
    items: [{ version: 21, updatedAt: 1, content: null }],
    currentVersion: 21,
    hasMore: true,
  })
  await click('按路径找回')
  expect(memory).toHaveBeenLastCalledWith('beta', {
    action: 'history',
    path,
    offset: 0,
  })
  expect(document.body.textContent).toContain('已删除')
  expect(document.body.textContent).not.toContain('恢复此版本')
  memory.mockResolvedValueOnce({
    items: [{ version: 11, updatedAt: 1, content: '旧版' }],
    currentVersion: 21,
    hasMore: false,
  })
  await click('下一页')
  expect(memory).toHaveBeenLastCalledWith('beta', {
    action: 'history',
    path,
    offset: 10,
  })
  expect(document.querySelector('pre')?.textContent).toBe('旧版')
  await click('恢复此版本')
  await click('确认')
  expect(memory).toHaveBeenCalledWith('beta', {
    action: 'restore',
    path,
    version: 11,
    expectedVersion: 21,
  })
  expect(memory).toHaveBeenLastCalledWith('beta', {
    action: 'list',
    path,
    offset: 0,
  })
})

const conflict = new Error('Project memory conflict: reload and merge')

it('keeps stale drafts and the original version on save and delete conflicts', async () => {
  memory.mockResolvedValueOnce({ content: '旧稿', version: 6 })
  await click(path)
  await enter('草稿', 'textarea')
  for (const action of ['put', 'delete']) {
    memory.mockRejectedValueOnce(conflict)
    await click(action === 'put' ? '保存' : '删除')
    if (action === 'delete') await click('确认')
    expect(memory).toHaveBeenLastCalledWith('beta', expect.objectContaining({ action, path, expectedVersion: 6 }))
    expect(document.querySelector('textarea')?.value).toBe('草稿')
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('冲突')
  }
})

it('requires separate approval for the exact version of an existing page and never reuses approval', async () => {
  await click('新建页面')
  await enter(path)
  await enter('草稿', 'textarea')
  for (const version of [7, 8]) {
    await click('保存')
    memory.mockRejectedValueOnce(conflict).mockResolvedValueOnce({ content: '现有正文', version })
    await click('确认')
    expect(memory).toHaveBeenLastCalledWith('beta', { action: 'read', path })
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('覆盖')
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(`v${version}`)
    if (version === 7) await click('取消')
  }
  memory.mockRejectedValueOnce(conflict)
  await click('确认')
  expect(memory.mock.calls.filter(([, data]) => data.action === 'put').map(([, data]) => data.expectedVersion)).toEqual(
    [0, 0, 8],
  )
  expect(document.querySelector('textarea')?.value).toBe('草稿')
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('冲突')
})

it('refreshes stale history before a newly confirmed restore', async () => {
  await enter(path)
  const history = {
    items: [{ version: 2, content: '旧版', updatedAt: 1 }],
    hasMore: false,
  }
  memory.mockResolvedValueOnce({ ...history, currentVersion: 9 })
  await click('按路径找回')
  await click('恢复此版本')
  memory.mockRejectedValueOnce(conflict)
  await click('确认')
  expect(memory).toHaveBeenLastCalledWith('beta', {
    action: 'restore',
    path,
    version: 2,
    expectedVersion: 9,
  })
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('冲突')
  memory.mockResolvedValueOnce({ ...history, currentVersion: 10 })
  await click('刷新')
  await click('恢复此版本')
  memory.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('offline'))
  await click('确认')
  expect(memory).toHaveBeenCalledWith('beta', {
    action: 'restore',
    path,
    version: 2,
    expectedVersion: 10,
  })
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('已恢复')
})

it.each(['保存', '删除'])('distinguishes a successful %s from a failed refresh', async (operation) => {
  memory.mockResolvedValueOnce({ content: '旧稿', version: 6 })
  await click(path)
  await enter('草稿', 'textarea')
  memory.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('offline'))
  await click(operation)
  if (operation === '删除') await click('确认')
  const alert = document.querySelector('[role="alert"]')?.textContent
  expect(alert).toContain(`已${operation}`)
  expect(alert).toContain('刷新失败')
  expect(alert).not.toContain('操作失败')
  await click('刷新')
  expect(memory).toHaveBeenLastCalledWith('beta', {
    action: 'list',
    offset: 0,
  })
  expect(document.querySelector('[role="alert"]')).toBeNull()
})

const settings = {
  enabled: true,
  managerBudget: 500,
  botBudget: 200,
  strategy: 'relevant',
  turns: 3,
  totalTokens: 852,
  lastTokens: 120,
}

it('loads usage on expansion, saves only settings and keeps manual management available', async () => {
  expect(memory).toHaveBeenCalledTimes(1)
  memory.mockResolvedValueOnce(settings)
  await click('记忆设置')
  expect(memory).toHaveBeenLastCalledWith('beta', { action: 'settings' })
  const panel = document.querySelector('.project-memory__settings')
  expect(panel?.textContent).toContain('轮次 3 · 累计 852 tokens · 上轮 120 tokens')
  expect(panel?.textContent).toContain('仅统计新增注入')
  expect(panel?.textContent).toContain('UTF-8 字节数')
  const toggle = panel?.querySelector<HTMLInputElement>('[name="enabled"]')
  expect(toggle?.checked).toBe(true)
  await act(async () => toggle?.click())
  await enter('0', '[name="managerBudget"]')
  await enter('2000', '[name="botBudget"]')
  const strategy = panel?.querySelector('select')
  if (!strategy) throw new Error('Missing strategy')
  expect(strategy.value).toBe('relevant')
  await act(async () => {
    strategy.value = 'recent'
    strategy.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const changes = {
    enabled: false,
    managerBudget: 0,
    botBudget: 2000,
    strategy: 'recent',
  }
  memory.mockResolvedValueOnce({ ...settings, ...changes, turns: 4 })
  await click('保存设置')
  expect(memory).toHaveBeenLastCalledWith('beta', {
    action: 'configure',
    ...changes,
  })
  expect(panel?.textContent).toContain('轮次 4')
  expect(panel?.textContent).toContain('已保存')
  await click('记忆设置')
  expect(panel?.querySelector('form')).toBeNull()
  expect(memory).toHaveBeenCalledTimes(3)
  memory.mockResolvedValueOnce({ ...settings, ...changes, turns: 5 })
  await click('记忆设置')
  expect(panel?.textContent).toContain('轮次 5')
  expect(panel?.querySelector<HTMLInputElement>('[name="enabled"]')?.checked).toBe(false)
  await click('新建页面')
  expect(document.querySelector('textarea')).toBeTruthy()
})

it('rejects invalid budgets and preserves a failed save for retry', async () => {
  memory.mockResolvedValueOnce(settings)
  await click('记忆设置')
  for (const value of ['', '-1', '0.5', '2001']) {
    await enter(value, '[name="managerBudget"]')
    await click('保存设置')
  }
  expect(memory).toHaveBeenCalledTimes(2)
  await enter('123', '[name="managerBudget"]')
  memory.mockRejectedValueOnce(new Error('busy'))
  await click('保存设置')
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('busy')
  memory.mockResolvedValueOnce({ ...settings, managerBudget: 123 })
  await click('保存设置')
  expect(memory).toHaveBeenLastCalledWith('beta', {
    action: 'configure',
    enabled: true,
    managerBudget: 123,
    botBudget: 200,
    strategy: 'relevant',
  })
  expect(document.querySelector('[role="alert"]')).toBeNull()
})

it('shows English usage guidance and recovers from a failed settings read', async () => {
  await act(async () =>
    root.render(
      <I18nProvider preference="en">
        <ProjectMemoryDialog project={project} onClose={vi.fn()} />
      </I18nProvider>,
    ),
  )
  memory.mockRejectedValueOnce(new Error('offline'))
  await click('Memory settings')
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('offline')
  await click('Memory settings')
  memory.mockResolvedValueOnce(settings)
  await click('Memory settings')
  expect(document.body.textContent).toContain('UTF-8 bytes give a conservative upper bound')
  expect(document.body.textContent).toContain('Automatic recall and extraction')
  expect(document.body.textContent).toContain('Turns 3 · Total 852 tokens · Last turn 120 tokens')
})

it('shows a project page with a persistent switch and preserves notes and budgets when disabled', async () => {
  const config = { enabled: true, strategy: 'recent', managerBudget: 420, botBudget: 120 }
  memory.mockImplementation(async (_id, data) => {
    if (data.action === 'settings') return config
    if (data.action === 'configure') return { ...config, enabled: data.enabled }
    return { items: [{ path, excerpt: '项目内容', updatedAt: 123 }], hasMore: false }
  })
  const host = document.body.appendChild(document.createElement('div'))
  const page = createRoot(host)
  try {
    await act(async () => page.render(
      <I18nProvider preference="zh-CN"><ProjectMemoryDialog project={project} /></I18nProvider>,
    ))
    expect(host.querySelector('h1')?.textContent).toContain('Beta')
    expect(host.textContent).toContain('项目内容')
    const toggle = host.querySelector<HTMLButtonElement>('[role=switch]')!
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    await act(async () => toggle.click())
    expect(memory).toHaveBeenLastCalledWith('beta', { ...config, action: 'configure', enabled: false })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(host.textContent).toContain('项目内容')
    memory.mockRejectedValueOnce(new Error('offline'))
    await act(async () => toggle.click())
    expect(host.querySelector('[role=alert]')?.textContent).toContain('offline')
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await act(async () => toggle.click())
    expect(toggle.getAttribute('aria-checked')).toBe('true')
  } finally {
    await act(async () => page.unmount())
    host.remove()
  }
})

it('discovers deleted pages without a path and loads a single revision on expansion', async () => {
  memory.mockImplementation(async (_id, data) => {
    if (data.action === 'settings') return { enabled: false }
    if (data.action === 'deleted') return { items: [{ path, updatedAt: 1 }], hasMore: false }
    if (data.action === 'versions') return { items: [{ version: 1, updatedAt: 1, content: '' }], currentVersion: 2, hasMore: false }
    if (data.action === 'revision') return { content: '完整历史正文' }
    return { items: [], hasMore: false }
  })
  const host = document.body.appendChild(document.createElement('div'))
  const page = createRoot(host)
  try {
    await act(async () => page.render(<I18nProvider preference="zh-CN"><ProjectMemoryDialog project={project} /></I18nProvider>))
    const deleted = [...host.querySelectorAll('button')].find(button => button.textContent === '已删除')!
    await act(async () => deleted.click())
    await act(async () => host.querySelector<HTMLButtonElement>('.project-memory__page')!.click())
    expect(memory).toHaveBeenLastCalledWith('beta', { action: 'versions', path, offset: 0 })
    const details = host.querySelector('details')!
    await act(async () => {
      details.open = true
      details.dispatchEvent(new Event('toggle'))
    })
    expect(host.textContent).toContain('完整历史正文')
    expect(memory).toHaveBeenLastCalledWith('beta', { action: 'revision', path, version: 1 })
  } finally {
    await act(async () => page.unmount())
    host.remove()
  }
})

it('shows the warm first page during refresh and never reuses it for another project', async () => {
  const { prewarmMemory } = await import('../../src/components/ProjectMemoryDialog')
  function deferredPage() {
    type Result = { items: unknown[]; hasMore: boolean }
    let resolve!: (value: Result) => void
    const promise = new Promise<Result>(done => { resolve = done })
    return { promise, resolve }
  }
  const initial = deferredPage()
  const refresh = deferredPage()
  const next = deferredPage()
  let calls = 0
  memory.mockImplementation((id, data) => {
    if (data.action === 'settings') return Promise.resolve({ enabled: true })
    if (id === 'other') return next.promise
    return ++calls === 1 ? initial.promise : refresh.promise
  })
  prewarmMemory('fast')
  prewarmMemory('fast')
  expect(calls).toBe(1)
  const host = document.body.appendChild(document.createElement('div'))
  const page = createRoot(host)
  const render = (id: string) => <I18nProvider preference="zh-CN"><ProjectMemoryDialog key={id} project={{ ...project, id }} /></I18nProvider>
  try {
    await act(async () => page.render(render('fast')))
    expect(calls).toBe(1)
    await act(async () => initial.resolve({ items: [{ path, excerpt: '快照', updatedAt: 1 }], hasMore: false }))
    await act(async () => page.render(null))
    await act(async () => page.render(render('fast')))
    expect(calls).toBe(2)
    expect(host.textContent).toContain('快照')
    expect(host.querySelector<HTMLButtonElement>('.project-memory__page')?.matches(':disabled')).toBe(false)
    await act(async () => page.render(render('other')))
    expect(host.textContent).not.toContain('快照')
    await act(async () => refresh.resolve({ items: [{ path, excerpt: '旧项目', updatedAt: 2 }], hasMore: false }))
    expect(host.textContent).not.toContain('旧项目')
    await act(async () => next.resolve({ items: [], hasMore: false }))
  } finally {
    await act(async () => page.unmount())
    host.remove()
  }
})
