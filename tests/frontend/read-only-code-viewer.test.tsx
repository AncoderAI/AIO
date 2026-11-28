// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ReadOnlyCodeViewer, type CodeViewerTarget } from '../../src/components/inspector/ReadOnlyCodeViewer'
import { I18nProvider } from '../../src/lib/i18n'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('ReadOnlyCodeViewer navigation', () => {
  let container: HTMLDivElement
  let root: Root
  let readCodeLines: ReturnType<typeof vi.fn>

  beforeEach(() => {
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    readCodeLines = vi.fn(async (_id: string, start: number, count: number) => ({
      start,
      lines: Array.from({ length: count }, (_, index) => `line ${start + index + 1}`),
    }))
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { projects: {
        openCodeFile: vi.fn(async () => ({ id: 'source', fileName: 'reader.ts', byteLength: 4096, totalLines: 120, kind: 'source' })),
        readCodeLines,
        readCodeText: vi.fn(),
        closeCodeFile: vi.fn(async () => undefined),
      } },
    })
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0))
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
    vi.unstubAllGlobals()
  })

  const render = async (target?: CodeViewerTarget) => {
    await act(async () => {
      root.render(<I18nProvider preference="en"><ReadOnlyCodeViewer root="/repo" path="/repo/reader.ts" relativePath="reader.ts" target={target} onClose={vi.fn()} /></I18nProvider>)
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  it('opens an external target once and highlights its UTF-16 column', async () => {
    await render({ line: 75, column: 3, revision: 1 })
    await vi.waitFor(() => expect(container.querySelector('.code-viewer__line[aria-current="true"]')).not.toBeNull())

    expect(readCodeLines).toHaveBeenCalledWith('source', 24, 96)
    expect(container.querySelector('.code-viewer__line[aria-current="true"]')?.textContent).toContain('75')
    expect(container.querySelector('.code-viewer__located-column')?.textContent).toBe('n')
    expect(container.querySelector('.code-viewer__line[aria-current="true"] .code-highlight--number')?.textContent).toBe('75')
    expect(container.querySelector<HTMLInputElement>('[data-testid="code-viewer-jump-line"]')?.value).toBe('75:3')

    const calls = readCodeLines.mock.calls.length
    await render({ line: 75, column: 3, revision: 1 })
    expect(readCodeLines).toHaveBeenCalledTimes(calls)

    await render({ line: 10, column: 1, revision: 2 })
    await vi.waitFor(() => expect(container.querySelector('.code-viewer__line[aria-current="true"]')?.textContent).toContain('10'))
    expect(readCodeLines).toHaveBeenLastCalledWith('source', 0, 96)
    expect(container.querySelector<HTMLInputElement>('[data-testid="code-viewer-jump-line"]')?.value).toBe('10:1')
  })

  it('accepts direct line and column navigation', async () => {
    await render()
    await vi.waitFor(() => expect(container.querySelector('[data-testid="code-viewer-jump-line"]')).not.toBeNull())
    const title = container.querySelector('.code-viewer__toolbar strong')
    expect(title?.textContent).toBe('reader.ts')
    expect(title?.previousElementSibling?.tagName).toBe('BUTTON')
    const input = container.querySelector<HTMLInputElement>('[data-testid="code-viewer-jump-line"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '7:2')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      container.querySelector<HTMLFormElement>('.code-viewer__jump')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    await vi.waitFor(() => expect(container.querySelector('.code-viewer__line[aria-current="true"]')?.textContent).toContain('7'))
    expect(readCodeLines).toHaveBeenCalledWith('source', 0, 96)
    expect(container.querySelector('.code-viewer__located-column')?.textContent).toBe('i')
  })
})
