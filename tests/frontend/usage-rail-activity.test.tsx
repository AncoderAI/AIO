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
const start = 1_700_000_000_000
let previousSidebarPreference: string | null

function stubBridge(initialActivity: number | null) {
  const empty = async () => []
  const subscribe = () => () => undefined
  const state: { emit?: (at: number) => void; initial: number | null } = { initial: initialActivity }
  vi.stubGlobal('__TAURI__', {
    core: { invoke: async () => ({ claude: { available: false }, codex: { available: false } }) },
    event: { listen: async () => () => undefined },
  })
  vi.stubGlobal('prime', {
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
    usage: {
      snapshot: async () => null,
      query: async () => ({
        snapshot: 'test',
        asOf: start,
        options: { apps: [], providers: [], models: [] },
        overview: {
          inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
          requests: 0, cacheHitRate: 0, costUsd: 0, estimatedRequests: 0, unpricedRequests: 0,
        },
        intervalMs: 3_600_000,
        trend: [],
        providers: [],
        models: [],
        requests: { page: 1, pageSize: 50, total: 0, items: [] },
        skippedFiles: 0,
      }),
      onActivity: (callback: (at: number) => void) => {
        state.emit = callback
        return () => { if (state.emit === callback) state.emit = undefined }
      },
      activity: async () => state.initial,
    },
    terminal: {},
  })
  return state
}

async function mount() {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  await act(async () => {
    root.render(<App />)
    await Promise.resolve()
  })
  const button = () => container.querySelector<HTMLButtonElement>('#workbench-usage-button')
  return {
    container,
    button,
    consume: async (at: number) => {
      await act(async () => { emitState.emit?.(at) })
    },
    unmount: async () => {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

let emitState: { emit?: (at: number) => void }

beforeEach(() => {
  previousSidebarPreference = window.localStorage.getItem(sidebarPinnedKey)
  window.localStorage.setItem(sidebarPinnedKey, 'false')
  vi.useFakeTimers({ now: start })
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
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  if (previousSidebarPreference === null) window.localStorage.removeItem(sidebarPinnedKey)
  else window.localStorage.setItem(sidebarPinnedKey, previousSidebarPreference)
})

describe('usage rail activity indicator', () => {
  it('turns blue within a minute of token activity and expires at the boundary', async () => {
    emitState = stubBridge(null)
    const app = await mount()
    try {
      expect(app.button()?.classList.contains('is-consuming')).toBe(false)
      expect(app.button()?.hasAttribute('data-token-active')).toBe(false)
      await app.consume(start)
      expect(app.button()?.classList.contains('is-consuming')).toBe(true)
      expect(app.button()?.getAttribute('data-token-active')).toBe('true')
      await act(async () => { vi.advanceTimersByTime(40_000) })
      await app.consume(start + 40_000)
      await act(async () => { vi.advanceTimersByTime(59_999) })
      expect(app.button()?.classList.contains('is-consuming')).toBe(true)
      await act(async () => { vi.advanceTimersByTime(1) })
      expect(app.button()?.classList.contains('is-consuming')).toBe(false)
      expect(app.button()?.hasAttribute('data-token-active')).toBe(false)
    } finally {
      await app.unmount()
    }
  })

  it('restores activity from the sidecar latest timestamp and ignores stale values', async () => {
    emitState = stubBridge(start - 59_000)
    const recent = await mount()
    try {
      expect(recent.button()?.classList.contains('is-consuming')).toBe(true)
      await act(async () => { vi.advanceTimersByTime(999) })
      expect(recent.button()?.classList.contains('is-consuming')).toBe(true)
      await act(async () => { vi.advanceTimersByTime(1) })
      expect(recent.button()?.classList.contains('is-consuming')).toBe(false)
    } finally {
      await recent.unmount()
    }
    emitState = stubBridge(start - 60_000)
    const stale = await mount()
    try {
      expect(stale.button()?.classList.contains('is-consuming')).toBe(false)
    } finally {
      await stale.unmount()
    }
  })

  it('keeps page-active highlighting when idle while letting consumption color win', async () => {
    emitState = stubBridge(null)
    const app = await mount()
    try {
      await act(async () => app.button()?.click())
      expect(app.button()?.classList.contains('is-active')).toBe(true)
      expect(app.button()?.classList.contains('is-consuming')).toBe(false)
      await app.consume(start)
      expect(app.button()?.classList.contains('is-active')).toBe(true)
      expect(app.button()?.classList.contains('is-consuming')).toBe(true)
    } finally {
      await app.unmount()
    }
  })
})
