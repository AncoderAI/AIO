// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { FileSearchSplit } from '../../src/components/inspector/FileSearchSplit'
import { I18nProvider } from '../../src/lib/i18n'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

it('resizes the split and restores either collapsed region without replacing the tree', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const render = (searching: boolean) => act(() => root.render(
    <I18nProvider preference="en"><FileSearchSplit searching={searching} results={<div>Search hit</div>}><div data-testid="test-tree">Tree</div></FileSearchSplit></I18nProvider>,
  ))
  const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)!
  const click = (id: string) => act(() => byId(id).click())

  try {
    await render(true)
    const tree = byId('test-tree')
    const results = byId('project-search-results')
    const separator = byId('files-search-resize')
    expect(separator.getAttribute('aria-orientation')).toBe('horizontal')
    expect(separator.getAttribute('aria-valuenow')).toBe('220')
    act(() => { separator.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })) })
    expect(separator.getAttribute('aria-valuenow')).toBe('208')

    await click('files-search-split-toggle')
    await click('collapse-search-results')
    expect(results.hidden).toBe(true)
    expect(tree.parentElement?.hidden).toBe(false)
    await click('files-search-split-toggle')
    expect(results.hidden).toBe(false)
    expect(byId('files-search-resize').getAttribute('aria-valuenow')).toBe('208')

    await click('files-search-split-toggle')
    await click('collapse-file-tree')
    expect(tree.parentElement?.hidden).toBe(true)
    await click('files-search-split-toggle')
    expect(tree.parentElement?.hidden).toBe(false)

    await render(false)
    expect(byId('test-tree')).toBe(tree)
    expect(container.querySelector('[data-testid="project-search-results"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    container.remove()
  }
})
