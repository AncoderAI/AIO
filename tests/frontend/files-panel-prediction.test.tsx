// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FilesPanel } from '../../src/components/inspector/FilesPanel'
import { I18nProvider } from '../../src/lib/i18n'
import type { Prediction } from '../../src/lib/prediction'
import type { ProjectFileListing, ProjectRecord } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const project: ProjectRecord = {
  id: 'p', harness: 'omp', name: 'p', path: '/repo', folders: ['/repo'], primaryFolder: '/repo',
  pinned: false, createdAt: '', lastOpenedAt: '', sessionCount: 0,
}
const listing = (path: string, type: 'directory' | 'file'): ProjectFileListing => ({
  entries: [{ path, type }], skipped: 0, truncated: false,
})
const listDirectory = vi.fn(async (_root: string, directory: string) => {
  if (directory === '/repo') return listing('src', 'directory')
  if (directory === '/repo/src') return listing('src/lib', 'directory')
  return listing('src/lib/a.ts', 'file')
})
const openCodeFile = vi.fn(async () => ({ id: 'handle', totalLines: 5000, kind: 'source' }))
const readCodeLines = vi.fn(async () => ({ start: 0, lines: [] }))
const external = vi.fn()
let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  Object.defineProperty(window, 'prime', { configurable: true, value: {
    projects: { listDirectory, openCodeFile, readCodeLines, closeCodeFile: async () => {}, previewHtml: external },
    app: { openDocument: external },
  } })
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  Reflect.deleteProperty(window, 'prime')
  vi.clearAllMocks()
})

const render = async (id: number, action: Prediction, active = project, visible = true) => {
  await act(async () => {
    root.render(<I18nProvider preference="en">
      <FilesPanel project={active} visible={visible} git={{ isRepo: true, files: [] }}
        onReveal={external} predictionTarget={{ id, action }} />
    </I18nProvider>)
  })
}

const directory = { type: 'directory', path: 'src/lib' } as const
const file = { type: 'file', path: 'src/lib/a.ts', line: 100 } as const

it('expands ancestors and the target without toggling or replaying an id', async () => {
  await render(1, directory)
  expect(container.querySelectorAll('.is-directory[aria-expanded=true]')).toHaveLength(2)
  expect(container.textContent).toContain('a.ts')
  await render(2, directory)
  expect(container.querySelectorAll('.is-directory[aria-expanded=true]')).toHaveLength(2)
  const calls = listDirectory.mock.calls.length
  const button = container.querySelector<HTMLButtonElement>('[title="src/lib"]')
  if (!button) throw new Error('Missing nested directory')
  await act(async () => button.click())
  await render(2, { ...directory })
  await render(1, directory)
  expect(button.getAttribute('aria-expanded')).toBe('false')
  expect(listDirectory).toHaveBeenCalledTimes(calls)
  expect(external).not.toHaveBeenCalled()
})

it('uses the read-only viewer and navigates again only for a new id', async () => {
  await render(1, file)
  await render(1, { ...file, line: 200 })
  expect(openCodeFile).toHaveBeenCalledExactlyOnceWith('/repo', '/repo/src/lib/a.ts')
  expect(readCodeLines).toHaveBeenCalledExactlyOnceWith('handle', 75, expect.any(Number))
  await render(2, { ...file, line: 200 })
  expect(readCodeLines).toHaveBeenLastCalledWith('handle', 175, expect.any(Number))
  expect(openCodeFile).toHaveBeenCalledTimes(1)
  expect(external).not.toHaveBeenCalled()
})

it('rejects traversal, foreign roots, missing entries, invalid types and unsafe previews', async () => {
  await render(0, { type: 'git' })
  for (const [id, path] of ['../a.ts', '/repo-other/a.ts', 'C:\\outside.ts', 'https://host/a.ts', 'a.pdf'].entries()) {
    await render(id + 1, { ...file, path })
  }
  await render(6, { ...file, line: -1 })
  expect(listDirectory).toHaveBeenCalledTimes(1)
  await render(7, { ...file, path: 'src' })
  await render(8, { ...file, path: 'src/deleted.ts' })
  await render(9, { ...directory, path: file.path })
  expect(container.querySelectorAll('.is-directory[aria-expanded=true]')).toHaveLength(0)
  expect(openCodeFile).not.toHaveBeenCalled()
  expect(external).not.toHaveBeenCalled()
})

it('reveals the collapsed tree only after a successful directory lookup', async () => {
  await render(0, { type: 'git' })
  const toggle = container.querySelector<HTMLButtonElement>('[data-testid="file-tree-toggle"]')
  if (!toggle) throw new Error('Missing tree toggle')
  await act(async () => toggle.click())
  await render(1, { ...directory, path: 'absent' })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  await render(2, directory)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
})

it.each(['project', 'hidden', 'newer', 'manual'])('drops pending navigation after %s changes', async (change) => {
  await render(0, { type: 'git' })
  let resolve!: (listing: ProjectFileListing) => void
  listDirectory.mockImplementationOnce(() => new Promise<ProjectFileListing>((done) => { resolve = done }))
  await render(1, file)
  if (change === 'project') await render(1, file, { ...project, id: 'other' })
  if (change === 'hidden') await render(1, file, project, false)
  if (change === 'newer') await render(2, directory)
  if (change === 'manual') await act(async () => container.querySelector<HTMLButtonElement>('[title="src"]')?.click())
  await act(async () => resolve(listing('src', 'directory')))
  await render(1, file)
  expect(openCodeFile).not.toHaveBeenCalled()
})
