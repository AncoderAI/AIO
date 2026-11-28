// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Sidebar } from '../../src/components/Sidebar'
import { PROJECT_CATEGORIES_STORAGE_KEY } from '../../src/lib/project-categories'
import type { ProjectRecord } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const projects: ProjectRecord[] = ['Alpha', 'Beta'].map((name) => ({
  id: name.toLowerCase(), harness: 'omp', name, path: `C:\\${name}`, folders: [`C:\\${name}`], primaryFolder: `C:\\${name}`,
  pinned: false, createdAt: '2026-01-01T00:00:00.000Z', lastOpenedAt: '2026-01-01T00:00:00.000Z', sessionCount: 0,
}))

const noop = () => undefined
let container: HTMLDivElement
let root: Root

beforeEach(() => {
  window.localStorage.clear()
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  window.localStorage.clear()
  vi.restoreAllMocks()
})

async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
}

async function enter(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function button(text: string): HTMLButtonElement {
  const match = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => candidate.textContent?.trim() === text)
  if (!match) throw new Error(`Missing button ${text}`)
  return match
}

async function renderSidebar() {
  await act(async () => root.render(<Sidebar
    projects={projects} sessions={[]} activeView="session"
    onSelectProject={noop} onSelectSession={noop} onNavigate={noop} onNewSession={noop} onAddProject={noop} onRemoveProject={noop}
    onClose={noop} onOpenPalette={noop} onRenameSession={async () => undefined} onArchiveSession={async () => undefined}
  />))
}

describe('sidebar project categories', () => {
  it('creates nested categories, moves projects, persists, and collapses the tree', async () => {
    await renderSidebar()
    await click(container.querySelector('[aria-label="Add project category"]')!)
    await enter(document.body.querySelector<HTMLInputElement>('.modal input')!, 'AI Coding')
    await click(button('Add'))
    expect(container.querySelector('.project-category__main')?.textContent).toContain('AI Coding')

    await click(container.querySelector('[aria-label="Category options for AI Coding"]')!)
    await click(button('Add nested category'))
    await enter(document.body.querySelector<HTMLInputElement>('.modal input')!, 'Agents')
    await click(button('Add'))
    expect([...container.querySelectorAll('.project-category__main')].map((item) => item.textContent)).toEqual(expect.arrayContaining(['AI Coding', 'Agents']))

    const alphaRow = [...container.querySelectorAll<HTMLElement>('.project-row')].find((row) => row.textContent?.includes('Alpha'))!
    await act(async () => alphaRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })))
    await click(button('Move to category'))
    await click([...document.body.querySelectorAll<HTMLButtonElement>('.modal button')].find((candidate) => candidate.textContent?.trim() === 'Agents')!)
    const movedAlpha = [...container.querySelectorAll<HTMLElement>('.project-row')].find((row) => row.textContent?.includes('Alpha'))!
    expect(movedAlpha.parentElement?.style.marginLeft).toBe('28px')

    await click([...container.querySelectorAll<HTMLButtonElement>('.project-category__main')].find((item) => item.textContent?.includes('AI Coding'))!)
    expect([...container.querySelectorAll<HTMLElement>('.project-row')].some((row) => row.textContent?.includes('Alpha'))).toBe(false)
    expect([...container.querySelectorAll<HTMLElement>('.project-row')].some((row) => row.textContent?.includes('Beta'))).toBe(true)

    await act(async () => { await Promise.resolve() })
    const stored = JSON.parse(window.localStorage.getItem(PROJECT_CATEGORIES_STORAGE_KEY) ?? '{}')
    expect(stored.categories.map(({ name }: { name: string }) => name)).toEqual(['AI Coding', 'Agents'])
    expect(stored.projectCategoryIds).toEqual({ alpha: stored.categories[1].id })
    expect(stored.collapsedIds).toEqual([stored.categories[0].id])
  })
})
