// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FilesPanel } from '../../src/components/inspector/FilesPanel'
import { I18nProvider } from '../../src/lib/i18n'
import type { LocalePreference, ProjectRecord } from '../../src/types/api'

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
    vi.unstubAllGlobals()
  })

  const render = async (
    projects: Record<string, unknown>,
    { onReveal = vi.fn(), app, preference = 'en' }: {
      onReveal?: (path: string) => void
      app?: { openDocument?: (path: string) => Promise<boolean> }
      preference?: LocalePreference
    } = {},
  ) => {
    Object.defineProperty(window, 'prime', { configurable: true, value: { projects, app } })
    await act(async () => {
      root.render(<I18nProvider preference={preference}><FilesPanel project={project} git={git} onReveal={onReveal} /></I18nProvider>)
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  const menu = () => document.querySelector<HTMLElement>('.file-tree-context-menu')
  const menuLabels = () => [...(menu()?.querySelectorAll('[role="menuitem"]') ?? [])].map((item) => item.textContent)
  const openTreeMenu = async (name: string, clientX = 40, clientY = 50) => {
    const row = [...container.querySelectorAll('.file-tree__item')].find((item) => item.textContent?.includes(name))!
    await act(async () => row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX, clientY })))
    return row
  }
  const clickOpenDocument = async (label = 'Open with default app') => {
    const item = [...(menu()?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])].find((button) => button.textContent === label)
    await act(async () => item!.click())
  }

  it('opens supported documents by absolute path and keeps Copy path in the menu', async () => {
    const names = [
      'Annual report.PDF', 'Readme.md', 'Notes.markdown', 'Index.htm', 'Report.HTML',
      'Letter.doc', 'Draft.docx', 'Budget.xls', 'Forecast.xlsx', 'Slides.ppt', 'Briefing.pptx',
    ]
    const openDocument = vi.fn(async () => true)
    await render({
      listDirectory: vi.fn(async () => ({ entries: names.map((path) => ({ path, type: 'file' })), skipped: 0, truncated: false })),
    }, { app: { openDocument } })

    for (const name of names) {
      const row = await openTreeMenu(name)
      expect(menuLabels()).toEqual(['Open with default app', 'Copy path'])
      await clickOpenDocument()
      expect(openDocument).toHaveBeenLastCalledWith(`/repo/${name}`)
      expect(row.getAttribute('aria-current')).toBeNull()
      expect(menu()).toBeNull()
    }
    expect(openDocument).toHaveBeenCalledTimes(names.length)
  })

  it('opens supported documents with the default app on double click', async () => {
    const openDocument = vi.fn(async () => true)
    const onReveal = vi.fn()
    await render({
      listDirectory: vi.fn(async () => ({
        entries: [{ path: 'report.pdf', type: 'file' }, { path: 'script.ts', type: 'file' }],
        skipped: 0,
        truncated: false,
      })),
      openCodeFile: vi.fn(async () => ''),
    }, { app: { openDocument }, onReveal })

    const row = (name: string) => [...container.querySelectorAll<HTMLButtonElement>('.file-tree__item')]
      .find((item) => item.textContent?.includes(name))!
    await act(async () => {
      const pdf = row('report.pdf')
      pdf.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
      pdf.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }))
      pdf.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }))
    })
    await new Promise((resolve) => setTimeout(resolve, 450))
    expect(openDocument).toHaveBeenCalledExactlyOnceWith('/repo/report.pdf')
    expect(onReveal).not.toHaveBeenCalled()

    await act(async () => row('script.ts').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
    expect(openDocument).toHaveBeenCalledTimes(1)
    expect(onReveal).toHaveBeenLastCalledWith('/repo/script.ts')
  })

  it('keeps the default-app action off folders and unsupported files', async () => {
    const openDocument = vi.fn(async () => true)
    await render({
      listDirectory: vi.fn(async () => ({
        entries: [{ path: 'archive.pdf', type: 'directory' }, { path: 'script.exe', type: 'file' }],
        skipped: 0,
        truncated: false,
      })),
    }, { app: { openDocument } })

    for (const name of ['archive.pdf', 'script.exe']) {
      await openTreeMenu(name)
      expect(menuLabels()).toEqual(['Copy path'])
    }
    expect(openDocument).not.toHaveBeenCalled()
  })

  it('keeps Copy path available when the desktop bridge lacks the open method', async () => {
    await render({
      listDirectory: vi.fn(async () => ({ entries: [{ path: 'report.pdf', type: 'file' }], skipped: 0, truncated: false })),
    }, { app: {} })
    await openTreeMenu('report.pdf')
    expect(menuLabels()).toEqual(['Copy path'])
  })

  it('reports both bridge failure modes and clears the localized error on retry', async () => {
    const openDocument = vi.fn(async () => true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('Open failed'))
    await render({
      listDirectory: vi.fn(async () => ({ entries: [{ path: 'report.pdf', type: 'file' }], skipped: 0, truncated: false })),
    }, { app: { openDocument }, preference: 'zh-CN' })

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await openTreeMenu('report.pdf')
      expect(menuLabels()).toEqual(['使用默认应用打开', '复制路径'])
      await clickOpenDocument('使用默认应用打开')
      expect(menu()).toBeNull()
      expect(container.querySelector('[role="alert"]')?.textContent).toBe('无法使用默认应用打开此文件。')
    }
    await openTreeMenu('report.pdf')
    await clickOpenDocument('使用默认应用打开')
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('ignores a late failure after a newer open succeeds', async () => {
    let finish!: (opened: boolean) => void
    const pending = new Promise<boolean>((resolve) => { finish = resolve })
    const openDocument = vi.fn(async () => true).mockReturnValueOnce(pending)
    await render({
      listDirectory: vi.fn(async () => ({ entries: [{ path: 'report.pdf', type: 'file' }], skipped: 0, truncated: false })),
    }, { app: { openDocument } })

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await openTreeMenu('report.pdf')
      await clickOpenDocument('Open with default app')
    }
    await act(async () => finish(false))
    expect(openDocument).toHaveBeenCalledTimes(2)
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('keeps the rendered menu within the viewport and dismisses it with Escape', async () => {
    vi.stubGlobal('innerWidth', 320)
    vi.stubGlobal('innerHeight', 240)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 185, 100))
    await render({
      listDirectory: vi.fn(async () => ({ entries: [{ path: 'report.html', type: 'file' }], skipped: 0, truncated: false })),
      previewHtml: vi.fn(async () => undefined),
    }, { app: { openDocument: vi.fn(async () => true) } })

    await openTreeMenu('report.html', 315, 235)
    expect(menuLabels()).toEqual(['Preview HTML', 'Open with default app', 'Copy path'])
    expect(menu()?.style.left).toBe('131px')
    expect(menu()?.style.top).toBe('136px')
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    expect(menu()).toBeNull()
  })

  it('copies absolute file and folder paths from the context menu without selecting the row', async () => {
    const writeText = vi.fn(async () => undefined)
    const openDocument = vi.fn(async () => true)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    await render({
      listDirectory: vi.fn(async () => ({ entries: [{ path: 'src', type: 'directory' }, { path: 'README.md', type: 'file' }], skipped: 0, truncated: false })),
    }, { app: { openDocument } })

    const file = [...container.querySelectorAll<HTMLButtonElement>('.file-tree__item')].find((item) => item.textContent?.includes('README.md'))!
    await act(async () => file.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 50 })))
    expect(file.getAttribute('aria-current')).toBeNull()
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="copy-path-menu-item"]')!.click())
    expect(writeText).toHaveBeenLastCalledWith('/repo/README.md')

    const folder = [...container.querySelectorAll<HTMLButtonElement>('.file-tree__item')].find((item) => item.textContent?.includes('src'))!
    await act(async () => folder.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 50 })))
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="copy-path-menu-item"]')!.click())
    expect(writeText).toHaveBeenLastCalledWith('/repo/src')
    expect(openDocument).not.toHaveBeenCalled()
  })

  it('opens the root and directory folders from hover actions', async () => {
    const onReveal = vi.fn()
    await render({
      listDirectory: vi.fn(async () => ({ entries: [{ path: 'src', type: 'directory' }, { path: 'README.md', type: 'file' }], skipped: 0, truncated: false })),
    }, { onReveal })

    const rootAction = container.querySelector<HTMLButtonElement>('.file-tree__root-row > .file-tree__open-folder')!
    expect(rootAction.getAttribute('aria-label')).toBe('Open folder')
    const directoryRow = [...container.querySelectorAll('.file-tree__row')].find((row) => row.textContent?.includes('src'))!
    const directoryAction = directoryRow.querySelector<HTMLButtonElement>('.file-tree__open-folder')!
    const fileItem = [...container.querySelectorAll<HTMLButtonElement>('.file-tree__item.is-file')].find((item) => item.textContent?.includes('README.md'))!
    expect(fileItem).toBeDefined()
    expect(fileItem.closest('.file-tree__row')).toBeNull()
    expect(fileItem.querySelector('.file-tree__open-folder')).toBeNull()

    await act(async () => rootAction.click())
    expect(onReveal).toHaveBeenLastCalledWith('/repo')
    await act(async () => directoryAction.click())
    expect(onReveal).toHaveBeenLastCalledWith('/repo/src')
  })

  it('opens the copy-path menu from folder action buttons', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    await render({
      listDirectory: vi.fn(async () => ({ entries: [{ path: 'src', type: 'directory' }, { path: 'README.md', type: 'file' }], skipped: 0, truncated: false })),
    })

    const openMenu = async (action: HTMLButtonElement) => {
      await act(async () => action.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 50 })))
      return document.querySelector<HTMLButtonElement>('[data-testid="copy-path-menu-item"]')
    }
    const rootAction = container.querySelector<HTMLButtonElement>('.file-tree__root-row > .file-tree__open-folder')!
    const readmeAction = await openMenu(rootAction)
    expect(readmeAction).not.toBeNull()
    await act(async () => readmeAction!.click())
    expect(writeText).toHaveBeenLastCalledWith('/repo')

    const directoryAction = [...container.querySelectorAll<HTMLButtonElement>('.file-tree__row')]
      .find((row) => row.textContent?.includes('src'))!
      .querySelector<HTMLButtonElement>('.file-tree__open-folder')!
    const srcAction = await openMenu(directoryAction)
    expect(srcAction).not.toBeNull()
    await act(async () => srcAction!.click())
    expect(writeText).toHaveBeenLastCalledWith('/repo/src')
  })

  it('opens HTML from the right-click menu and keeps the action off other entries', async () => {
    const previewHtml = vi.fn(async () => undefined)
    await render({
      previewHtml,
      listDirectory: vi.fn(async () => ({ entries: [{ path: 'folder.html', type: 'directory' }, { path: 'report.HTML', type: 'file' }, { path: 'README.md', type: 'file' }], skipped: 0, truncated: false })),
    })
    const openMenu = async (name: string) => {
      const row = [...container.querySelectorAll('.file-tree__item')].find((item) => item.textContent?.includes(name))!
      await act(async () => row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })))
    }
    const previewAction = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent === 'Preview HTML')
    await openMenu('README.md')
    expect(previewAction()).toBeUndefined()
    await openMenu('folder.html')
    expect(previewAction()).toBeUndefined()
    await openMenu('report.HTML')
    await act(async () => previewAction()!.click())
    expect(previewHtml).toHaveBeenCalledOnce()
    expect(previewHtml).toHaveBeenCalledWith('/repo/report.HTML')
    expect(previewAction()).toBeUndefined()
  })

  it('shows filename and content matches above the unchanged file tree from one query', async () => {
    const searchProjectFiles = vi.fn(async () => ({ paths: ['src/match.ts'], truncated: false }))
    const searchProjectCode = vi.fn(async () => ({ matches: [
      { path: 'src/match.ts', line: 4, column: 2, preview: 'match here' },
      { path: 'src/match.ts', line: 4, column: 2, preview: 'duplicate' },
    ], truncated: false }))
    await render({
      listDirectory: vi.fn(async () => ({ entries: [{ path: 'src', type: 'directory' }, { path: 'README.md', type: 'file' }], skipped: 0, truncated: false })),
      searchProjectFiles,
      searchProjectCode,
    })
    const input = container.querySelector<HTMLInputElement>('[data-testid="project-search-input"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'match')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 220))
    })

    expect(searchProjectFiles).toHaveBeenCalledWith('/repo', 'match', expect.any(String))
    expect(searchProjectCode).toHaveBeenCalledWith('/repo', 'match', expect.any(String))
    expect([...container.querySelectorAll('[data-testid="project-search-result"]')].map((result) => result.getAttribute('data-search-kind'))).toEqual(['file', 'code'])
    expect(container.querySelector('[data-testid="project-search-results"]')).not.toBeNull()
    expect(container.querySelector('.file-tree__name')?.textContent).toBe('src')

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'another-query')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelector('[data-testid="project-search-result"]')).toBeNull()
    expect(container.querySelector('.file-tree__name')?.textContent).toBe('src')
  })
})
