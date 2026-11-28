// @vitest-environment jsdom

import { act, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FilePreviewTabs, type FilePreviewTabsState, useFilePreviewTabs } from '../../src/components/inspector/FilePreviewTabs'
import { I18nProvider } from '../../src/lib/i18n'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const tab = (name: string, line?: number) => ({
  root: '/repo',
  path: `/repo/${name}`,
  relativePath: name,
  ...(line ? { target: { line, revision: line } } : {}),
})

describe('useFilePreviewTabs', () => {
  let container: HTMLDivElement
  let root: Root
  let state: FilePreviewTabsState

  beforeEach(() => {
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  const render = async (projectId = 'project-a') => {
    function Harness() {
      const next = useFilePreviewTabs(projectId)
      useEffect(() => { state = next })
      return null
    }
    await act(async () => root.render(<Harness />))
  }

  it('deduplicates paths, preserves locations, and resets between projects', async () => {
    await render()
    act(() => state.open(tab('a.ts', 7)))
    act(() => state.open(tab('b.ts')))
    act(() => state.open(tab('a.ts')))
    expect(state.tabs).toHaveLength(2)
    expect(state.active?.path).toBe('/repo/a.ts')
    expect(state.active?.target?.line).toBe(7)

    await render('project-b')
    expect(state.tabs).toEqual([])
    expect(state.active).toBeUndefined()
  })

  it('chooses the next or previous tab and closes only files to the right', async () => {
    await render()
    act(() => state.open(tab('a.ts')))
    act(() => state.open(tab('b.ts')))
    act(() => state.open(tab('c.ts')))
    act(() => state.select('/repo/b.ts'))
    act(() => state.close('/repo/b.ts'))
    expect(state.active?.path).toBe('/repo/c.ts')

    act(() => state.open(tab('b.ts')))
    act(() => state.select('/repo/b.ts'))
    act(() => state.close('/repo/b.ts'))
    expect(state.active?.path).toBe('/repo/c.ts')

    act(() => state.open(tab('d.ts')))
    act(() => state.select('/repo/d.ts'))
    act(() => state.closeToRight('/repo/a.ts'))
    expect(state.tabs.map((item) => item.path)).toEqual(['/repo/a.ts'])
    expect(state.active?.path).toBe('/repo/a.ts')
    act(() => state.open(tab('e.ts')))
    act(() => state.closeAll())
    expect(state.tabs).toEqual([])
    expect(state.active).toBeUndefined()
  })
})

describe('FilePreviewTabs', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.restoreAllMocks()
  })

  it('renders close buttons and applies close-to-right to the right-clicked tab', async () => {
    const tabs = [tab('a.ts'), tab('b.ts'), tab('c.ts')]
    const onSelect = vi.fn()
    const onClose = vi.fn()
    const onCloseToRight = vi.fn()
    const onCloseAll = vi.fn()
    await act(async () => root.render(<I18nProvider preference="en"><FilePreviewTabs tabs={tabs} activePath="/repo/b.ts" onSelect={onSelect} onClose={onClose} onCloseToRight={onCloseToRight} onCloseAll={onCloseAll} /></I18nProvider>))

    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(3)
    expect(container.querySelector('[aria-label="Close b.ts"]')).not.toBeNull()
    act(() => container.querySelectorAll<HTMLElement>('[role="tab"]')[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 })))
    const menuItem = document.querySelector<HTMLButtonElement>('.file-preview-tabs__menu [role="menuitem"]')!
    expect(menuItem.disabled).toBe(false)
    act(() => menuItem.click())
    expect(onCloseToRight).toHaveBeenCalledWith('/repo/a.ts')
    expect(onSelect).not.toHaveBeenCalled()

    act(() => { container.querySelectorAll<HTMLElement>('[role="tab"]')[2].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 })) })
    const closeAll = document.querySelector<HTMLButtonElement>('[data-testid="close-all-file-tabs"]')!
    expect(closeAll.textContent).toBe('Close All Files')
    expect(closeAll.disabled).toBe(false)
    act(() => closeAll.click())
    expect(onCloseAll).toHaveBeenCalledTimes(1)

    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close c.ts"]')!.click())
    expect(onClose).toHaveBeenCalledWith('/repo/c.ts')
  })
})
