// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HeadlessWorkspaceTabs } from '../../src/components/HeadlessWorkspaceTabs'
import { I18nProvider } from '../../src/lib/i18n'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

interface SeedTab {
  id: string
  projectId: string
  cwd: string
  ownerProjectId: string
  sourceCwd: string
  provider: 'omp' | 'claude' | 'codex'
  ordinal: number
  branch: string
}

const sourceATab: SeedTab = {
  id: 'source-a-tab', projectId: 'tree-a', cwd: '/repo/a', ownerProjectId: 'project-a',
  sourceCwd: '/repo/a', provider: 'claude', ordinal: 1, branch: 'feature/a',
}
const sourceBTab: SeedTab = {
  id: 'source-b-tab', projectId: 'tree-b', cwd: '/repo/b', ownerProjectId: 'project-a',
  sourceCwd: '/repo/b', provider: 'omp', ordinal: 2, branch: 'feature/b',
}
const foreignTab: SeedTab = {
  id: 'foreign-tab', projectId: 'tree-c', cwd: '/repo/c', ownerProjectId: 'project-b',
  sourceCwd: '/repo/c', provider: 'codex', ordinal: 1, branch: 'feature/c',
}

function seedTabs() {
  window.localStorage.setItem('aio.headless-workspace-tabs.v1', JSON.stringify({
    version: 1,
    scopes: {
      'project-a\0/repo/a': { activeId: sourceATab.id, tabs: [sourceATab] },
      'project-a\0/repo/b': { activeId: sourceBTab.id, tabs: [sourceBTab] },
      'project-b\0/repo/c': { activeId: foreignTab.id, tabs: [foreignTab] },
    },
  }))
}

describe('HeadlessWorkspaceTabs card overview', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    seedTabs()
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    window.localStorage.clear()
    Reflect.deleteProperty(window, 'prime')
  })

  async function render(cardsLayout = false) {
    await act(async () => root.render(
      <I18nProvider preference="en">
        <HeadlessWorkspaceTabs
          projectId="project-a"
          cwd="/repo/a"
          cardsLayout={cardsLayout}
          legacyTitle="Chat"
          legacy={() => null}
        />
      </I18nProvider>,
    ))
  }

  it('keeps the bottom tab bar as the default layout', async () => {
    await render()

    expect(container.querySelector('.headless-workspace-tabs__bar')).not.toBeNull()
    expect(container.querySelector('.headless-workspace-overview')).toBeNull()
    expect(container.querySelector('[role="tab"][aria-label="Claude Code 1"]')).not.toBeNull()
  })

  it('aggregates every workspace scope owned by the current project', async () => {
    await render(true)

    expect(container.querySelector('[aria-label="Open session: Claude Code 1"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Open session: OMP 2"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Open session: Codex 1"]')).toBeNull()
  })

  it('opens a session from another workspace scope and returns to the overview', async () => {
    await render(true)

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open session: OMP 2"]')!.click())
    expect(container.querySelector('[data-headless-tab="source-b-tab"]')?.hasAttribute('hidden')).toBe(false)
    expect(container.querySelector('[data-cards-view="detail"]')).not.toBeNull()

    await act(async () => container.querySelector<HTMLButtonElement>('.headless-workspace-tabs__detail button')!.click())
    expect(container.querySelector('[data-cards-view="overview"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Open session: OMP 2"]')).not.toBeNull()
  })

  it('closes only the selected workspace card', async () => {
    await render(true)

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Close session: OMP 2"]')!.click())

    expect(container.querySelector('[aria-label="Open session: OMP 2"]')).toBeNull()
    expect(container.querySelector('[aria-label="Open session: Claude Code 1"]')).not.toBeNull()
    expect(window.localStorage.getItem('aio.headless-workspace-tabs.v1')).not.toContain('source-b-tab')
    expect(window.localStorage.getItem('aio.headless-workspace-tabs.v1')).toContain('source-a-tab')
  })
})
