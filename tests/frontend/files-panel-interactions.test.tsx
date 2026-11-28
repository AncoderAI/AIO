// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FilesPanel } from '../../src/components/inspector/FilesPanel'
import { I18nProvider } from '../../src/lib/i18n'
import type { ProjectRecord } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const project: ProjectRecord = {
  id: 'project', harness: 'omp', name: 'project', path: '/repo', folders: ['/repo'], primaryFolder: '/repo',
  pinned: false, createdAt: '', lastOpenedAt: '', sessionCount: 0,
}
const git = { isRepo: true, files: [] }

describe('FilesPanel interactions', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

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

  const render = async (projects: Record<string, unknown>) => {
    Object.defineProperty(window, 'prime', { configurable: true, value: { projects } })
    await act(async () => {
      root.render(<I18nProvider preference="en"><FilesPanel project={project} git={git} onReveal={vi.fn()} /></I18nProvider>)
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  it('copies absolute file and folder paths from the context menu without selecting the row', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    await render({
      listDirectory: vi.fn(async () => ({ entries: [{ path: 'src', type: 'directory' }, { path: 'README.md', type: 'file' }], skipped: 0, truncated: false })),
    })

    const file = [...container.querySelectorAll<HTMLButtonElement>('.file-tree__item')].find((item) => item.textContent?.includes('README.md'))!
    await act(async () => file.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 50 })))
    expect(file.getAttribute('aria-current')).toBeNull()
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="copy-path-menu-item"]')!.click())
    expect(writeText).toHaveBeenLastCalledWith('/repo/README.md')

    const folder = [...container.querySelectorAll<HTMLButtonElement>('.file-tree__item')].find((item) => item.textContent?.includes('src'))!
    await act(async () => folder.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 50 })))
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="copy-path-menu-item"]')!.click())
    expect(writeText).toHaveBeenLastCalledWith('/repo/src')
  })
})
