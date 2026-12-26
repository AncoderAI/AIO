// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FilesPanel } from '../../src/components/inspector/FilesPanel'
import { GitWorkspace } from '../../src/components/GitWorkspace'
import type { ProjectRecord } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const project: ProjectRecord = {
  id: 'p', harness: 'omp', name: 'p', path: '/repo', folders: ['/repo'], primaryFolder: '/repo',
  pinned: false, createdAt: '', lastOpenedAt: '', sessionCount: 0,
}
let host: HTMLDivElement
let input: HTMLTextAreaElement
let root: ReturnType<typeof createRoot>
const settle = vi.fn()
const readCodeLines = vi.fn()
beforeEach(() => {
  settle.mockReset()
  readCodeLines.mockReset()
  host = document.body.appendChild(document.createElement('div'))
  input = document.body.appendChild(document.createElement('textarea'))
  input.focus()
  root = createRoot(host)
  vi.stubGlobal('prime', { projects: {
    listDirectory: async (_root: string, path: string) => ({
      entries: path === '/repo' ? [{ path: 'src', type: 'directory' }] : [{ path: 'src/a.ts', type: 'file' }],
      skipped: 0, truncated: false,
    }),
    openCodeFile: async () => ({ id: 'handle', totalLines: 100, kind: 'source' }),
    closeCodeFile: async () => {},
    readCodeLines,
  } })
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  input.remove()
  vi.unstubAllGlobals()
})

it('acknowledges a revealed directory without moving focus', async () => {
  await act(async () => root.render(<FilesPanel project={project} visible git={{ isRepo: false, files: [] }}
    onReveal={vi.fn()} predictionTarget={{ id: 1, action: { type: 'directory', path: 'src' }, settle }} />))
  expect(host.querySelector('[title="src"]')?.getAttribute('aria-expanded')).toBe('true')
  expect(settle).toHaveBeenCalledExactlyOnceWith(true)
  expect(document.activeElement).toBe(input)
})

it.each([true, false])('waits for the file read and preserves focus (success %s)', async (success) => {
  let complete!: () => void
  readCodeLines.mockReturnValueOnce(new Promise((resolve, reject) => {
    complete = () => success ? resolve({ start: 0, lines: ['ok'] }) : reject(new Error('unreadable'))
  }))
  await act(async () => root.render(<FilesPanel project={project} visible git={{ isRepo: false, files: [] }}
    onReveal={vi.fn()} predictionTarget={{ id: 1, action: { type: 'file', path: 'src/a.ts', line: 2 }, settle }} />))
  expect(settle).not.toHaveBeenCalled()
  await act(async () => { complete() })
  await vi.waitFor(() => expect(settle).toHaveBeenCalledExactlyOnceWith(success))
  expect(document.activeElement).toBe(input)
})

it.each([true, false])('waits for mounted Git status (repo %s)', async (isRepo) => {
  const render = (pending: boolean) => act(async () => root.render(<GitWorkspace active projectRoot="/repo"
    statusPending={pending} status={{ isRepo, files: [] }} onPredictionReady={settle} onRefreshStatus={vi.fn()} />))
  await render(true)
  expect(settle).not.toHaveBeenCalled()
  await render(false)
  expect(settle).toHaveBeenCalledExactlyOnceWith(isRepo)
  expect(document.activeElement).toBe(input)
})
