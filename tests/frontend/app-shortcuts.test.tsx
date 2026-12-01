// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../../src/App'

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    loadAddon() {}
    open() {}
    writeln() {}
    write() {}
    focus() {}
    getSelection() { return '' }
    onData() { return { dispose() {} } }
    onResize() { return { dispose() {} } }
    onSelectionChange() { return { dispose() {} } }
    attachCustomKeyEventHandler() {}
    dispose() {}
  },
}))

globalThis.IS_REACT_ACT_ENVIRONMENT = true

beforeEach(() => {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['zh-CN'])
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
  })
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    value: class { observe() {} unobserve() {} disconnect() {} },
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('app keyboard shortcuts lifecycle', () => {
  it('restores a manually pinned sidebar and remembers closing it', async () => {
    const tauriWindow = window as typeof window & { __TAURI__?: unknown }
    tauriWindow.__TAURI__ = {
      core: { invoke: async () => ({ claude: { available: false }, codex: { available: false } }) },
      event: { listen: async () => () => undefined },
    }
    const container = document.body.appendChild(document.createElement('div'))
    let root = createRoot(container)
    const key = 'aio.sidebar-pinned.v1'
    const trigger = () => container.querySelector<HTMLButtonElement>('[data-testid="sidebar-hover-trigger"]')!
    const reopen = async () => {
      await act(async () => root.unmount())
      root = createRoot(container)
      await act(async () => root.render(<App />))
    }
    window.localStorage.removeItem(key)
    try {
      await act(async () => root.render(<App />))
      expect(trigger().getAttribute('aria-expanded')).toBe('false')
      await act(async () => trigger().dispatchEvent(new PointerEvent('pointerover', { bubbles: true })))
      expect(trigger().getAttribute('aria-expanded')).toBe('true')
      expect(window.localStorage.getItem(key)).toBeNull()
      await act(async () => trigger().click())
      await reopen()
      expect(trigger().getAttribute('aria-expanded')).toBe('true')
      await act(async () => trigger().click())
      expect(trigger().getAttribute('aria-expanded')).toBe('false')
      await reopen()
      expect(trigger().getAttribute('aria-expanded')).toBe('false')
    } finally {
      await act(async () => root.unmount())
      window.localStorage.removeItem(key)
      container.remove()
      delete tauriWindow.__TAURI__
    }
  })

  it('reveals auto-hidden panels only from their visible toolbar buttons', async () => {
    const tauriWindow = window as typeof window & { __TAURI__?: unknown }
    tauriWindow.__TAURI__ = {
      core: { invoke: async () => ({ claude: { available: false }, codex: { available: false } }) },
      event: { listen: async () => () => undefined },
    }
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    try {
      await act(async () => { root.render(<App />) })
      const sidebar = container.querySelector('.auto-hide-panel--sidebar')!
      expect(sidebar.hasAttribute('data-collapsed')).toBe(true)
      expect(container.querySelector('.panel-edge-trigger')).toBeNull()
      const explorer = container.querySelector('#workbench-files-button')
      expect(explorer?.querySelectorAll('[data-folder-level="1"] path')).toHaveLength(1)
      expect(explorer?.querySelectorAll('[data-folder-level="2"] path')).toHaveLength(1)
      expect(explorer?.querySelectorAll('svg path')).toHaveLength(2)
      expect(explorer?.querySelector('svg')?.getAttribute('width')).toBe('20')

      await act(async () => {
        container.querySelector('.sidebar-rail')?.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
      })
      expect(sidebar.hasAttribute('data-collapsed')).toBe(true)

      await act(async () => {
        container.querySelector('[data-testid="sidebar-hover-trigger"]')?.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
      })
      expect(sidebar.hasAttribute('data-collapsed')).toBe(false)
      const rail = container.querySelector('.sidebar-rail')!
      const trigger = container.querySelector('[data-testid="sidebar-hover-trigger"]')!
      await act(async () => {
        trigger.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: rail }))
      })
      expect(sidebar.hasAttribute('data-collapsed')).toBe(false)
      await act(async () => {
        rail.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: sidebar }))
      })
      expect(sidebar.hasAttribute('data-collapsed')).toBe(false)
      await act(async () => {
        sidebar.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: container.querySelector('.workbench') }))
        await new Promise((resolve) => window.setTimeout(resolve, 140))
      })
      expect(sidebar.hasAttribute('data-collapsed')).toBe(true)

      expect(container.querySelector('.auto-hide-panel--inspector')).toBeNull()
      await act(async () => {
        container.querySelector('[data-testid="inspector-hover-trigger"]')?.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
      })
      expect(container.querySelector('.auto-hide-panel--inspector')).not.toBeNull()
      await act(async () => {
        container.querySelector('[data-testid="inspector-hover-trigger"]')?.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }))
        await new Promise((resolve) => window.setTimeout(resolve, 140))
      })
      expect(container.querySelector('.auto-hide-panel--inspector')).toBeNull()

      const inspectorTrigger = container.querySelector<HTMLButtonElement>('[data-testid="inspector-hover-trigger"]')!
      await act(async () => {
        inspectorTrigger.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
        inspectorTrigger.click()
        inspectorTrigger.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }))
        await new Promise((resolve) => window.setTimeout(resolve, 140))
      })
      expect(container.querySelector('.auto-hide-panel--inspector')).not.toBeNull()
      await act(async () => inspectorTrigger.click())
      expect(container.querySelector('.auto-hide-panel--inspector')).toBeNull()
    } finally {
      await act(async () => root.unmount())
      container.remove()
      delete tauriWindow.__TAURI__
    }
  })

  it('keeps the Tauri sidebar visible on pages and restores automatic hiding on return', async () => {
    const tauriWindow = window as typeof window & { __TAURI__?: unknown }
    tauriWindow.__TAURI__ = {
      core: { invoke: async () => ({ claude: { available: false }, codex: { available: false } }) },
      event: { listen: async () => () => undefined },
    }
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const click = async (selector: string) => {
      await act(async () => container.querySelector<HTMLButtonElement>(selector)!.click())
    }
    try {
      await act(async () => { root.render(<App />) })
      const sidebar = container.querySelector('.auto-hide-panel--sidebar')!
      expect(sidebar.hasAttribute('data-collapsed')).toBe(true)
      await click('[data-testid="sidebar-hover-trigger"]')
      expect(sidebar.hasAttribute('data-collapsed')).toBe(false)
      await click('.sidebar__title-actions button')
      expect(sidebar.hasAttribute('data-collapsed')).toBe(true)
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true })) })
      expect(sidebar.hasAttribute('data-collapsed')).toBe(false)
      await click('.sidebar__footer button[title="插件"]')
      const close = '.title-toolbar button[aria-label="关闭页面"]'
      await click(close)
      expect(sidebar.hasAttribute('data-collapsed')).toBe(false)
      await click(close)
      expect(sidebar.hasAttribute('data-collapsed')).toBe(true)
    } finally {
      await act(async () => root.unmount())
      container.remove()
      delete tauriWindow.__TAURI__
    }
  })

  it('opens a fresh OMP terminal when starting a new session from an active OMP terminal', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
    const tauriWindow = window as typeof window & { __TAURI__?: unknown }
    tauriWindow.__TAURI__ = {
      core: { invoke: async () => ({ claude: { available: false }, codex: { available: false } }) },
      event: { listen: async () => () => undefined },
    }
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const tabs = () => [...container.querySelectorAll<HTMLButtonElement>('.terminal-tab [role="tab"]')]
    try {
      await act(async () => { root.render(<App />) })
      await vi.waitFor(async () => {
        await act(async () => undefined)
        expect(container.querySelector('.app-shell[data-ready="true"]')).not.toBeNull()
      })
      const picker = container.querySelector<HTMLButtonElement>('[data-testid="coding-runtime-select"] button')!
      await act(async () => picker.click())
      const omp = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
        .find((option) => option.textContent?.trim() === 'OMP')!
      await act(async () => omp.click())
      await vi.waitFor(async () => {
        await act(async () => undefined)
        expect(tabs()).toHaveLength(1)
      })
      const first = tabs()[0]
      expect(first.textContent).toContain('OMP')
      expect(first.getAttribute('aria-selected')).toBe('true')

      await act(async () => container.querySelector<HTMLButtonElement>('.sidebar__new-session')!.click())

      await vi.waitFor(() => expect(tabs()).toHaveLength(2))
      expect(tabs()[0]).toBe(first)
      expect(tabs()[1].textContent).toContain('OMP')
      expect(tabs()[1].getAttribute('aria-selected')).toBe('true')

      const actions = container.querySelector('.terminal-actions')!
      const close = actions.querySelector<HTMLButtonElement>('[aria-label="关闭终端"], [aria-label="Close terminal"]')!
      await act(async () => close.click())
      expect(tabs()).toEqual([first])
      expect(first.getAttribute('aria-selected')).toBe('true')

      const newTerminal = container.querySelector<HTMLButtonElement>('[data-testid="toolbar-new-terminal"]')!
      await act(async () => newTerminal.click())
      expect(tabs()).toHaveLength(2)
      expect(tabs()[0]).toBe(first)
      expect(tabs()[1].getAttribute('aria-selected')).toBe('true')
      await act(async () => newTerminal.click())
      expect(tabs()).toHaveLength(3)
      expect(tabs()[2].getAttribute('aria-selected')).toBe('true')
    } finally {
      await act(async () => root.unmount())
      container.remove()
      delete tauriWindow.__TAURI__
    }
  })

  it('gives sidebar pages the workspace and restores the same terminal when they close', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const click = async (selector: string) => {
      const button = container.querySelector<HTMLButtonElement>(selector)
      expect(button, selector).not.toBeNull()
      await act(async () => button!.click())
    }
    const toggle = '.title-toolbar button[aria-label^="切换终端"]'
    const closePage = '.title-toolbar button[aria-label="关闭页面"]'
    try {
      await act(async () => { root.render(<App />) })
      await click(toggle)
      await vi.waitFor(() => expect(container.querySelector('.terminal-drawer:not([hidden]) .terminal-surface')).not.toBeNull())
      const surface = container.querySelector('.terminal-surface')
      await click('#workbench-files-button')
      expect(container.querySelector('#inspector-panel-files:not([hidden])')).not.toBeNull()
      await click('[data-testid="workbench-git-button"]')
      expect(container.querySelector('#inspector-panel-files:not([hidden])')).toBeNull()
      expect(container.querySelector('#workbench-git-pane:not([hidden])')).not.toBeNull()
      expect(container.querySelector('.workbench__content[hidden] .terminal-surface')).toBe(surface)
      await click('#workbench-files-button')
      expect(container.querySelector('#inspector-panel-files:not([hidden])')).not.toBeNull()
      expect(container.querySelector('#workbench-git-pane:not([hidden])')).toBeNull()
      await click('#workbench-files-button')
      expect(container.querySelector('#inspector-panel-files:not([hidden])')).toBeNull()
      expect(container.querySelector('#workbench-git-pane:not([hidden])')).toBeNull()
      await click('[data-testid="workbench-git-button"]')
      await click(toggle)
      expect(container.querySelector('#workbench-git-pane:not([hidden])')).toBeNull()
      expect(container.querySelector('.terminal-drawer:not([hidden]) .terminal-surface')).toBe(surface)
      for (const title of ['项目', '动态', '插件', '技能', '设置']) {
        await click(`.sidebar__footer button[title="${title}"]`)
        expect(container.querySelector('.workbench-page')).not.toBeNull()
        expect(container.querySelector('.terminal-drawer:not([hidden])')).toBeNull()
        expect(container.querySelector('.terminal-drawer[hidden] .terminal-surface')).toBe(surface)
        await click(closePage)
        expect(container.querySelector('.workbench-page')).toBeNull()
        expect(container.querySelector('.terminal-drawer:not([hidden]) .terminal-surface')).toBe(surface)
      }
      await click('.sidebar__footer button[title="插件"]')
      await click('.sidebar__footer button[title="设置"]')
      await click('.sidebar__footer button[title="设置"]')
      await click(closePage)
      expect(container.querySelector('.sidebar__footer button[title="插件"].is-active')).not.toBeNull()
      expect(container.querySelector('.terminal-drawer[hidden] .terminal-surface')).toBe(surface)
      await click(toggle)
      expect(container.querySelector('.workbench-page')).toBeNull()
      expect(container.querySelector('.terminal-drawer:not([hidden]) .terminal-surface')).toBe(surface)
      await click(toggle)
      expect(container.querySelector('.terminal-drawer[hidden] .terminal-surface')).toBe(surface)
      await click(toggle)
      expect(container.querySelector('.terminal-drawer:not([hidden]) .terminal-surface')).toBe(surface)
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it('subscribes the window keydown handler once and keeps it across re-renders', async () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => { root.render(<App />) })
    const keydownAdds = () => addSpy.mock.calls.filter(([type]) => type === 'keydown').length
    const keydownRemoves = () => removeSpy.mock.calls.filter(([type]) => type === 'keydown').length
    const initialAdds = keydownAdds()
    expect(initialAdds).toBeGreaterThan(0)

    // Force state-driven re-renders through the shortcut itself.
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', metaKey: true })) })
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', metaKey: true })) })

    expect(keydownAdds()).toBe(initialAdds)
    expect(keydownRemoves()).toBe(0)
    await act(async () => root.unmount())
    expect(keydownRemoves()).toBeGreaterThan(0)
    container.remove()
  })

  it('auto-closes the sidebar on entering the smallest breakpoint but still allows toggling it', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 721 })
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)

    await act(async () => { root.render(<App />) })
    expect(container.querySelector('.sidebar')).not.toBeNull()

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 720 })
    await act(async () => { window.dispatchEvent(new Event('resize')) })
    expect(container.querySelector('.sidebar')).toBeNull()
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', metaKey: true })) })
    expect(container.querySelector('.sidebar')).not.toBeNull()
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', metaKey: true })) })
    expect(container.querySelector('.sidebar')).toBeNull()
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', metaKey: true })) })
    expect(container.querySelector('.sidebar')).not.toBeNull()

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 721 })
    await act(async () => { window.dispatchEvent(new Event('resize')) })
    expect(container.querySelector('.sidebar')).not.toBeNull()
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 720 })
    await act(async () => { window.dispatchEvent(new Event('resize')) })
    expect(container.querySelector('.sidebar')).toBeNull()

    await act(async () => root.unmount())
    container.remove()
  })
})
