// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ResizeHandle } from '../../src/components/ResizeHandle'
import { I18nProvider } from '../../src/lib/i18n'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('file resize handles', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    container = document.body.appendChild(document.createElement('div'))
    container.className = 'app-shell'
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  it('resizes a left-docked pane toward the arrow direction and exposes separator values', async () => {
    const onChange = vi.fn()
    await act(async () => root.render(<I18nProvider preference="en"><ResizeHandle orientation="vertical" inverted label="Resize files" value={220} min={120} max={500} defaultValue={220} containerSelector=".app-shell" cssVariable="--files-tree-width" testId="files-tree-resize" onChange={onChange} /></I18nProvider>))
    const handle = container.querySelector<HTMLElement>('[data-testid="files-tree-resize"]')!
    expect(handle.getAttribute('role')).toBe('separator')
    expect(handle.getAttribute('aria-valuenow')).toBe('220')
    act(() => handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
    expect(onChange).toHaveBeenCalledWith(232)
    act(() => handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })))
    expect(onChange).toHaveBeenCalledWith(208)
  })
})
