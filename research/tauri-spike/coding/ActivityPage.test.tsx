// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { ActivityPage } from './ActivityPage'
import type { ProjectCodingCliActivity } from './activity-types'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

interface InvokeInput { channel: string; args: unknown[] }
type Invoke = (command: string, input: InvokeInput) => Promise<unknown>

const summary: ProjectCodingCliActivity[] = [{
  projectId: 'project',
  projectName: 'Project',
  projectPath: 'C:\\project',
  entries: [{ agent: 'codex', cwd: 'C:\\project\\docs', launchCount: 2, bytes: null }],
}]

let container: HTMLDivElement
let root: Root
let invoke: Mock<Invoke>

beforeEach(() => {
  invoke = vi.fn<Invoke>(async (_command, input) => (
    input.channel === 'app:list-coding-cli-history' ? summary : 4096
  ))
  const tauriWindow = window as unknown as { __TAURI__?: { core: { invoke: Invoke } } }
  tauriWindow.__TAURI__ = { core: { invoke } }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  const tauriWindow = window as unknown as { __TAURI__?: { core: { invoke: Invoke } } }
  delete tauriWindow.__TAURI__
  vi.restoreAllMocks()
})

function channels(): string[] {
  return invoke.mock.calls.map(([, input]) => input.channel)
}

describe('Tauri Activity launch history', () => {
  it('renders the lightweight summary, then refreshes disk sizes for the same project', async () => {
    await act(async () => root.render(<ActivityPage />))

    expect(channels()).toEqual(['app:list-coding-cli-history', 'app:refresh-coding-cli-history'])
    const row = container.querySelector('tbody tr')
    expect([...row!.querySelectorAll('td')].map((cell) => cell.textContent)).toEqual([
      'Codex', 'C:\\project\\docs', '2', '4 KiB',
    ])
  })

  it('refreshes previously saved sizes when Activity opens', async () => {
    const cached = summary.map((project) => ({
      ...project, entries: project.entries.map((entry) => ({ ...entry, bytes: 1024 })),
    }))
    invoke.mockImplementation(async (_command, input) => (
      input.channel === 'app:list-coding-cli-history' ? cached : 4096
    ))

    await act(async () => root.render(<ActivityPage />))

    expect(channels()).toEqual(['app:list-coding-cli-history', 'app:refresh-coding-cli-history'])
    expect(container.querySelector('tbody tr td:last-child')?.textContent).toBe('4 KiB')
  })

  it('keeps the summary visible when only the size refresh fails', async () => {
    invoke.mockImplementation(async (_command, input) => {
      if (input.channel === 'app:list-coding-cli-history') return summary
      throw new Error('refresh failed')
    })
    await act(async () => root.render(<ActivityPage />))

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not update some workspace sizes')
    expect(container.textContent).toContain('C:\\project\\docs')
    expect(container.textContent).toContain('Unknown')
  })

  it('reports a summary read failure without requesting sizes', async () => {
    invoke.mockRejectedValue(new Error('read failed'))
    await act(async () => root.render(<ActivityPage />))

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not read launch history')
    expect(channels()).toEqual(['app:list-coding-cli-history'])
  })

  it('reloads both the summary and sizes when the user refreshes', async () => {
    await act(async () => root.render(<ActivityPage />))
    invoke.mockClear()

    await act(async () => {
      container.querySelector<HTMLButtonElement>('.tauri-cli-history button')!.click()
    })

    expect(channels()).toEqual(['app:list-coding-cli-history', 'app:refresh-coding-cli-history'])
  })
})
