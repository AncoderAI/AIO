// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../../src/App'
import { DEFAULT_SETTINGS } from '../../src/lib/data'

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

const sidebarPinnedKey = 'aio.sidebar-pinned.v1'
let previousSidebarPreference: string | null

function expectLowerRailOrder(container: HTMLElement, withTrash: boolean) {
  const expected = [
    'workbench-memory-button',
    'workbench-subscriptions-button',
    ...(withTrash ? ['workbench-worktree-trash-button'] : []),
    'workbench-usage-button',
    'workbench-gateway-button',
    'workbench-settings-button',
  ]
  const ids = Array.from(container.querySelectorAll('.sidebar-rail > *'), (item) => item.id)
  expect(ids.slice(-expected.length)).toEqual(expected)
}

beforeEach(() => {
  previousSidebarPreference = window.localStorage.getItem(sidebarPinnedKey)
  window.localStorage.setItem(sidebarPinnedKey, 'false')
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
  if (previousSidebarPreference === null) window.localStorage.removeItem(sidebarPinnedKey)
  else window.localStorage.setItem(sidebarPinnedKey, previousSidebarPreference)
})

describe('app keyboard shortcuts lifecycle', () => {
  function stubRailBridge(gateway?: object) {
    const empty = async () => []
    const subscribe = () => () => undefined
    vi.stubGlobal('__TAURI__', {
      core: { invoke: async () => ({ claude: { available: false }, codex: { available: false } }) },
      event: { listen: async () => () => undefined },
    })
    vi.stubGlobal('prime', {
      gateway,
      app: { getMeta: async () => ({ platform: 'win32', harnesses: { omp: { path: '/omp' } } }) },
      settings: { get: async () => ({ ...DEFAULT_SETTINGS, locale: 'en', onboardingCompleted: true }) },
      projects: { list: empty, listTrashedAgentWorktrees: empty },
      headless: { run: vi.fn(), listSessions: empty, onEvent: subscribe },
      sessions: { list: empty, onChanged: subscribe },
      agent: { list: empty, onEvent: subscribe },
      browser: {
        state: async () => ({ tabs: [] }),
        onChanged: subscribe,
        onPointer: subscribe,
        onActivity: subscribe,
      },
      longRun: { get: async () => null, onChanged: subscribe, listTasks: empty, onTasksChanged: subscribe },
      skillRuns: { get: async () => null, onChanged: subscribe },
      updates: { getState: async () => ({ phase: 'unsupported' }), onChanged: subscribe },
      plugins: { list: async () => ({ skills: [] }) },
      providers: { catalog: async () => ({ providers: [], models: [] }) },
      subscriptions: { list: empty },
      terminal: {},
    })
  }

  it('updates the gateway alert and accessible label on gateway changes', async () => {
    let phase = 'stopped'
    let configured = false
    let notify: ((status: { phase: string }) => void) | undefined
    stubRailBridge({
      status: async () => ({ phase }),
      config: async () => configured
        ? { upstreams: [{ id: 'p', baseURL: 'https://p.test' }], routes: { demo: [{ provider: 'p', model: 'm' }] } }
        : { upstreams: [], routes: {} },
      agents: async () => null,
      onChanged(callback: typeof notify) {
        notify = callback
        return () => { notify = undefined }
      },
    })
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    try {
      await act(async () => root.render(<App />))
      const button = container.querySelector<HTMLButtonElement>('#workbench-gateway-button')!
      const dot = () => button.querySelector('[data-testid="gateway-alert-dot"]')
      expect(dot()).toBeNull()
      configured = true
      await act(async () => notify?.({ phase }))
      expect(dot()?.getAttribute('aria-hidden')).toBe('true')
      expect(button.getAttribute('aria-label')).toBe('LLM Gateway is stopped')
      expect(button.title).toBe('LLM Gateway is stopped')
      phase = 'running'
      await act(async () => notify?.({ phase }))
      expect(dot()).toBeNull()
      expect(button.title).toBe('LLM Gateway')
      phase = 'stopped'
      await act(async () => notify?.({ phase }))
      expect(dot()).not.toBeNull()
    } finally {
      await act(async () => root.unmount())
      container.remove()
      vi.unstubAllGlobals()
    }
  })

  it('keeps the rail interactive when opening, switching, and dismissing full-page overlays', async () => {
    stubRailBridge()
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const sidebarToggle = '[data-testid="sidebar-hover-trigger"]'
    const closePage = '.title-toolbar button[aria-label="Close page"]'
    const projectsButton = '.sidebar__footer button[title="Projects"]'
    const usageButton = '.sidebar-rail #workbench-usage-button'
    const subscriptionsButton = '.sidebar-rail #workbench-subscriptions-button'
    const trashButton = '.sidebar-rail #workbench-worktree-trash-button'
    const overlayDialog = 'body > .modal-backdrop--page [role="dialog"]'
    const click = async (selector: string) => {
      const button = container.querySelector<HTMLButtonElement>(selector)
      expect(button, selector).not.toBeNull()
      await act(async () => button!.click())
    }
    const expectSidebarCollapsed = (collapsed: boolean) => {
      expect(container.querySelector(sidebarToggle)?.getAttribute('aria-expanded')).toBe(String(!collapsed))
      expect(container.querySelector('.auto-hide-panel--sidebar')?.hasAttribute('data-collapsed')).toBe(collapsed)
    }
    const expectActiveRailButton = (button: Element | null) => {
      expect([...container.querySelectorAll('.sidebar-rail button.is-active')]).toEqual([button])
    }
    const expectOverlay = (trigger: string, title: string) => {
      const dialogs = document.querySelectorAll<HTMLElement>(overlayDialog)
      expect(dialogs).toHaveLength(1)
      const [dialog] = dialogs
      expect(dialog.getAttribute('aria-modal')).not.toBe('true')
      expect(dialog.querySelector('.modal__header h2')?.textContent).toBe(title)
      expect(dialog.querySelector('.modal__body h1')?.textContent).toBe(title)
      expect(container.querySelector('[role="dialog"]')).toBeNull()

      expect(container.querySelector('.app-shell')?.hasAttribute('inert')).toBe(false)
      expect(container.querySelector('.workbench-content')?.hasAttribute('inert')).toBe(true)
      const rail = container.querySelector<HTMLElement>('.sidebar-rail')
      expect(rail).not.toBeNull()
      expectLowerRailOrder(container, true)
      expect(rail!.closest('[hidden], [inert], [aria-hidden="true"]')).toBeNull()
      expect(getComputedStyle(rail!).display).not.toBe('none')
      expect(getComputedStyle(rail!).visibility).not.toBe('hidden')
      expect(getComputedStyle(rail!).pointerEvents).not.toBe('none')
      expectActiveRailButton(container.querySelector(trigger))
      expect(rail!.querySelector('[aria-current="page"]')).toBeNull()
      for (const selector of [subscriptionsButton, trashButton, usageButton]) {
        expect(container.querySelector<HTMLButtonElement>(selector)?.disabled).toBe(false)
      }
      for (const selector of [subscriptionsButton, trashButton]) {
        const button = container.querySelector(selector)
        expect(button?.getAttribute('aria-expanded')).toBe(String(selector === trigger))
        expect(button?.hasAttribute('aria-current')).toBe(false)
      }
      return dialog
    }
    const expectOverlayDismissed = () => {
      expect(document.querySelector(overlayDialog)).toBeNull()
      expect(container.querySelector('.workbench-content')?.hasAttribute('inert')).toBe(false)
      for (const selector of [subscriptionsButton, trashButton]) {
        const button = container.querySelector(selector)
        expect(button?.getAttribute('aria-expanded')).toBe('false')
        expect(button?.hasAttribute('aria-current')).toBe(false)
      }
    }
    const dismissOverlay = async (dialog: HTMLElement, dismiss: 'escape' | 'close') => {
      const close = dialog.querySelector<HTMLButtonElement>('.modal__header button[aria-label="Close"]')
      expect(close?.disabled).toBe(false)
      await act(async () => {
        if (dismiss === 'escape') {
          close!.focus()
          close!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        } else {
          close!.click()
        }
      })
      expectOverlayDismissed()
    }
    const verifyOverlay = async (trigger: string, title: string, dismiss: 'escape' | 'close') => {
      const button = container.querySelector<HTMLButtonElement>(trigger)
      expect(button?.getAttribute('aria-haspopup')).toBe('dialog')
      expect(button?.getAttribute('aria-expanded')).toBe('false')
      const page = container.querySelector('.workbench-page')
      const pageTitle = container.querySelector('.title-toolbar__identity strong')?.textContent
      const activeRailPage = container.querySelector('.sidebar-rail [aria-current="page"]')
      const collapsed = container.querySelector(sidebarToggle)?.getAttribute('aria-expanded') === 'false'
      const preference = window.localStorage.getItem(sidebarPinnedKey)
      const expectUnderlyingView = () => {
        expect(container.querySelector('.workbench-page')).toBe(page)
        expect(container.querySelector('.title-toolbar__identity strong')?.textContent).toBe(pageTitle)
        expectSidebarCollapsed(collapsed)
        expect(window.localStorage.getItem(sidebarPinnedKey)).toBe(preference)
      }

      await click(trigger)
      const dialog = expectOverlay(trigger, title)
      if (activeRailPage) expect(activeRailPage.hasAttribute('aria-current')).toBe(false)
      expectUnderlyingView()

      await dismissOverlay(dialog, dismiss)
      expect(container.querySelector('.sidebar-rail [aria-current="page"]')).toBe(activeRailPage)
      if (activeRailPage) expectActiveRailButton(activeRailPage)
      expectUnderlyingView()
    }
    try {
      await act(async () => root.render(<App />))
      await vi.waitFor(async () => {
        await act(async () => { await new Promise(requestAnimationFrame) })
        expect(container.querySelector('.app-shell[data-ready="true"]')).not.toBeNull()
      })
      expectSidebarCollapsed(true)
      await verifyOverlay(subscriptionsButton, 'Subscription balances', 'escape')
      expect(container.querySelector('.workbench-page')).toBeNull()

      await click(sidebarToggle)
      await click(projectsButton)
      expectSidebarCollapsed(false)
      await verifyOverlay(trashButton, 'Worktree recycle bin', 'close')
      expect(container.querySelector(`${projectsButton}.is-active`)).not.toBeNull()

      await click(trashButton)
      expectOverlay(trashButton, 'Worktree recycle bin')
      await click(subscriptionsButton)
      expectOverlay(subscriptionsButton, 'Subscription balances')
      await click(trashButton)
      expectOverlay(trashButton, 'Worktree recycle bin')
      expect(container.querySelector('.title-toolbar__identity strong')?.textContent).toBe('Projects')
      await click(usageButton)
      expectOverlayDismissed()
      await vi.waitFor(async () => {
        await act(async () => undefined)
        expect(container.querySelector('.workbench-page h1')?.textContent).toBe('Usage dashboard')
      })
      expect(container.querySelector(usageButton)?.getAttribute('aria-current')).toBe('page')
      expectSidebarCollapsed(true)
      await verifyOverlay(subscriptionsButton, 'Subscription balances', 'close')
      await verifyOverlay(trashButton, 'Worktree recycle bin', 'escape')
      await click(subscriptionsButton)
      expectOverlay(subscriptionsButton, 'Subscription balances')
      await click(trashButton)
      const dialog = expectOverlay(trashButton, 'Worktree recycle bin')
      await dismissOverlay(dialog, 'escape')
      expect(container.querySelector(usageButton)?.getAttribute('aria-current')).toBe('page')
      expectActiveRailButton(container.querySelector(usageButton))
      await click(closePage)
      expect(container.querySelector(usageButton)?.hasAttribute('aria-current')).toBe(false)
      expect(container.querySelector('.title-toolbar__identity strong')?.textContent).toBe('Projects')
      expect(container.querySelector(`${projectsButton}.is-active`)).not.toBeNull()
      expectSidebarCollapsed(false)
      for (const id of ['workbench-gateway-button', 'workbench-settings-button']) {
        const utilityButton = `.sidebar-rail #${id}`
        await click(utilityButton)
        expect(container.querySelector(utilityButton)?.getAttribute('aria-current')).toBe('page')
        await verifyOverlay(subscriptionsButton, 'Subscription balances', 'close')
        await click(closePage)
      }
      await click(closePage)
      expect(container.querySelector('.workbench-page')).toBeNull()
      expectSidebarCollapsed(false)
      expect(window.localStorage.getItem(sidebarPinnedKey)).toBe('true')
    } finally {
      await act(async () => root.unmount())
      container.remove()
      vi.unstubAllGlobals()
    }
  })

  it('restores a manually pinned sidebar and remembers closing it', async () => {
    const tauriWindow = window as typeof window & { __TAURI__?: unknown }
    tauriWindow.__TAURI__ = {
      core: { invoke: async () => ({ claude: { available: false }, codex: { available: false } }) },
      event: { listen: async () => () => undefined },
    }
    const container = document.body.appendChild(document.createElement('div'))
    let root = createRoot(container)
    const trigger = () => container.querySelector<HTMLButtonElement>('[data-testid="sidebar-hover-trigger"]')!
    const verifySidebarOnUtilityPages = async () => {
      expectLowerRailOrder(container, false)
      const before = trigger().getAttribute('aria-expanded')
      const preference = window.localStorage.getItem(sidebarPinnedKey)
      for (const id of ['workbench-memory-button', 'workbench-usage-button', 'workbench-gateway-button', 'workbench-settings-button']) {
        const button = container.querySelector<HTMLButtonElement>(`#${id}`)
        await act(async () => button?.click())
        expect(button?.getAttribute('aria-current')).toBe('page')
        expect(trigger().getAttribute('aria-expanded')).toBe('false')
        expect(container.querySelector('.auto-hide-panel--sidebar')?.hasAttribute('data-collapsed')).toBe(true)
        expect(window.localStorage.getItem(sidebarPinnedKey)).toBe(preference)
        const close = container.querySelector<HTMLButtonElement>('.title-toolbar button[aria-label="关闭页面"]')
        await act(async () => close?.click())
        expect(trigger().getAttribute('aria-expanded')).toBe(before)
      }
    }
    const reopen = async () => {
      await act(async () => root.unmount())
      root = createRoot(container)
      await act(async () => root.render(<App />))
    }
    try {
      await act(async () => root.render(<App />))
      expect(trigger().getAttribute('aria-expanded')).toBe('false')
      await verifySidebarOnUtilityPages()
      await act(async () => trigger().dispatchEvent(new PointerEvent('pointerover', { bubbles: true })))
      expect(trigger().getAttribute('aria-expanded')).toBe('true')
      expect(window.localStorage.getItem(sidebarPinnedKey)).toBe('false')
      await act(async () => trigger().click())
      await reopen()
      expect(trigger().getAttribute('aria-expanded')).toBe('true')
      await verifySidebarOnUtilityPages()
      await act(async () => trigger().click())
      expect(trigger().getAttribute('aria-expanded')).toBe('false')
      await reopen()
      expect(trigger().getAttribute('aria-expanded')).toBe('false')
    } finally {
      await act(async () => root.unmount())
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

  it('restores the Tauri sidebar when closing Settings opened by shortcut over Plugins', async () => {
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
      await click('[data-testid="sidebar-hover-trigger"]')
      await click('.sidebar__footer button[title="插件"]')
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true })) })
      expect(sidebar.hasAttribute('data-collapsed')).toBe(true)
      const close = '.title-toolbar button[aria-label="关闭页面"]'
      await click(close)
      expect(sidebar.hasAttribute('data-collapsed')).toBe(false)
      expect(container.querySelector('.sidebar__footer button[title="插件"].is-active')).not.toBeNull()
      await click(close)
      await click('.sidebar__title-actions button')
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
      }, { timeout: 5000 })
      const first = tabs()[0]
      expect(first.textContent).toContain('OMP')
      expect(first.getAttribute('aria-selected')).toBe('true')

      await act(async () => container.querySelector<HTMLButtonElement>('.sidebar__new-session')!.click())

      await vi.waitFor(() => expect(tabs()).toHaveLength(2), { timeout: 5000 })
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
      await vi.waitFor(() => expect(container.querySelector('.terminal-drawer:not([hidden]) .terminal-surface')).not.toBeNull(), { timeout: 5000 })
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
      const settings = '.sidebar-rail > #workbench-settings-button:last-child'
      expect(container.querySelector('.sidebar__footer button[title="设置"]')).toBeNull()
      for (const selector of [...['项目', '动态', '插件', '技能'].map((title) => `.sidebar__footer button[title="${title}"]`), settings]) {
        await click(selector)
        expect(container.querySelector('.workbench-page')).not.toBeNull()
        expect(container.querySelector('.terminal-drawer:not([hidden])')).toBeNull()
        expect(container.querySelector('.terminal-drawer[hidden] .terminal-surface')).toBe(surface)
        expect(container.querySelectorAll('.title-toolbar__actions button')).toHaveLength(1)
        await click(closePage)
        expect(container.querySelector('.workbench-page')).toBeNull()
        expect(container.querySelector('.terminal-drawer:not([hidden]) .terminal-surface')).toBe(surface)
      }
      await click('#workbench-usage-button')
      await vi.waitFor(() => expect(container.querySelector('.workbench-page h1')?.textContent).toBe('用量统计'))
      expect(container.querySelector('.terminal-drawer[hidden] .terminal-surface')).toBe(surface)
      await click(closePage)
      expect(container.querySelector('.terminal-drawer:not([hidden]) .terminal-surface')).toBe(surface)
      await click('.sidebar__footer button[title="插件"]')
      await click(settings)
      await vi.waitFor(() => expect(container.querySelector('.settings-nav')).not.toBeNull())
      expect(container.querySelector('.settings-nav')?.textContent).not.toContain('LLM 网关')
      const gateway = '.sidebar-rail > #workbench-gateway-button:nth-last-child(2)'
      await click(gateway)
      await vi.waitFor(() => expect(container.querySelector('.workbench-page h1')?.textContent).toBe('LLM 网关'))
      expect(container.querySelectorAll('.title-toolbar__actions button')).toHaveLength(1)
      expect(container.querySelector(gateway)?.getAttribute('aria-current')).toBe('page')
      expect(container.querySelector('.settings-nav')).toBeNull()
      await click(closePage)
      expect(container.querySelector(gateway)?.hasAttribute('aria-current')).toBe(false)
      expect(container.querySelector(settings)?.hasAttribute('aria-current')).toBe(false)
      expect(container.querySelector('.sidebar__footer button[title="插件"].is-active')).not.toBeNull()
      await click(gateway)
      await vi.waitFor(() => expect(container.querySelector('.workbench-page h1')?.textContent).toBe('LLM 网关'))
      await click(settings)
      await vi.waitFor(() => expect(container.querySelector('.settings-nav')).not.toBeNull())
      expect(container.querySelector(settings)?.getAttribute('aria-current')).toBe('page')
      await click(closePage)
      expect(container.querySelector(gateway)?.hasAttribute('aria-current')).toBe(false)
      expect(container.querySelector('.sidebar__footer button[title="插件"].is-active')).not.toBeNull()
      expect(container.querySelector('.terminal-drawer[hidden] .terminal-surface')).toBe(surface)
      await click(closePage)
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
