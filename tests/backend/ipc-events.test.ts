import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electronMocks = vi.hoisted(() => ({
  app: {},
  ipcMain: {
    removeHandler: vi.fn(),
    handle: vi.fn(),
    on: vi.fn(),
    removeAllListeners: vi.fn(),
  },
  shell: { openExternal: vi.fn(), showItemInFolder: vi.fn() },
}))

vi.mock('electron', () => electronMocks)

import { registerIpc } from '../../electron/main/ipc'

function serviceStub(): Record<string, unknown> {
  return new Proxy({}, { get: () => vi.fn(async () => undefined) })
}

function harnessStub(): Record<string, unknown> {
  return {
    projects: { ...serviceStub(), authorizePath: vi.fn(async () => { throw new Error('denied') }) },
    sessions: { ...serviceStub(), onDidChange: vi.fn(() => () => undefined), requireSessionPath: vi.fn(async () => { throw new Error('denied') }) },
    agents: { ...serviceStub(), has: vi.fn(() => false) },
    catalog: serviceStub(),
  }
}

interface FakeLoggerCall { message: string; detail?: Record<string, unknown> }

/** Records calls instead of writing to disk; `child()` returns itself so nested scopes still land in the same log. */
function fakeLogger(): { debug: FakeLoggerCall[]; info: FakeLoggerCall[]; warn: FakeLoggerCall[]; error: FakeLoggerCall[]; logger: Record<string, unknown> } {
  const debug: FakeLoggerCall[] = []
  const info: FakeLoggerCall[] = []
  const warn: FakeLoggerCall[] = []
  const error: FakeLoggerCall[] = []
  const logger = {
    debug: (message: string, detail?: Record<string, unknown>) => debug.push({ message, detail }),
    info: (message: string, detail?: Record<string, unknown>) => info.push({ message, detail }),
    warn: (message: string, detail?: Record<string, unknown>) => warn.push({ message, detail }),
    error: (message: string, detail?: Record<string, unknown>) => error.push({ message, detail }),
    child: () => logger,
  }
  return { debug, info, warn, error, logger }
}

describe('app:reveal-path authorization', () => {
  const expectedUrl = 'prime-work://app/'

  function revealHarness(overrides: { projects?: unknown; sessions?: unknown; plugins?: unknown; logger?: unknown }) {
    const services = {
      meta: {},
      projects: overrides.projects ?? serviceStub(),
      sessions: { ...serviceStub(), onDidChange: vi.fn(() => vi.fn()), ...(overrides.sessions as object | undefined) },
      agents: serviceStub(),
      terminals: serviceStub(),
      git: serviceStub(),
      plugins: overrides.plugins ?? serviceStub(),
      logger: overrides.logger,
      settings: serviceStub(),
      heartbeats: serviceStub(),
      schedules: { ...serviceStub(), onDidChange: vi.fn(() => vi.fn()) },
      browser: { ...serviceStub(), onDidChange: vi.fn(() => vi.fn()), onPointer: vi.fn(() => vi.fn()), onActivity: vi.fn(() => vi.fn()) },
      longRun: { ...serviceStub(), onDidChange: vi.fn(() => vi.fn()) },
      omp: harnessStub(),
      pi: harnessStub(),
    }
    electronMocks.ipcMain.handle.mockClear()
    electronMocks.shell.showItemInFolder.mockClear()
    const registration = registerIpc(services as never, expectedUrl)
    const sender = {
      id: 11,
      getURL: () => expectedUrl,
      mainFrame: { url: expectedUrl },
      isDestroyed: () => false,
    }
    registration.authorize(sender as never)
    const handler = electronMocks.ipcMain.handle.mock.calls.find(([channel]) => channel === 'app:reveal-path')?.[1] as
      (event: unknown, path: unknown) => Promise<boolean>
    const invoke = (path: unknown) => handler({ sender, senderFrame: sender.mainFrame }, path)
    return { invoke, registration }
  }

  it('reveals a path through the first authorization domain that accepts it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prime-work-reveal-'))
    try {
      const deny = async () => { throw new Error('not a project path') }
      const { invoke, registration } = revealHarness({
        projects: { ...serviceStub(), authorizePath: vi.fn(deny) },
        sessions: { requireSessionPath: vi.fn(async () => dir) },
      })
      await expect(invoke(dir)).resolves.toBe(true)
      expect(electronMocks.shell.showItemInFolder).toHaveBeenCalledWith(dir)
      registration.dispose()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('returns false without revealing when every authorization domain denies', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prime-work-reveal-denied-'))
    try {
      const deny = () => { throw new Error('denied') }
      const { invoke, registration } = revealHarness({
        projects: { ...serviceStub(), authorizePath: vi.fn(async () => deny()) },
        sessions: { requireSessionPath: vi.fn(async () => deny()) },
        plugins: { ...serviceStub(), authorizeReveal: vi.fn(deny) },
      })
      await expect(invoke(dir)).resolves.toBe(false)
      await expect(invoke(join(dir, 'missing.txt'))).resolves.toBe(false)
      expect(electronMocks.shell.showItemInFolder).not.toHaveBeenCalled()
      registration.dispose()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('logs instead of swallowing an unexpected reveal failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prime-work-reveal-error-'))
    const { warn, logger } = fakeLogger()
    try {
      const { invoke, registration } = revealHarness({
        projects: { ...serviceStub(), authorizePath: vi.fn(async () => dir) },
        logger,
      })
      electronMocks.shell.showItemInFolder.mockImplementationOnce(() => { throw new Error('shell unavailable') })
      await expect(invoke(dir)).resolves.toBe(false)
      expect(warn).toContainEqual({ message: 'rejected app:reveal-path', detail: { reason: 'shell unavailable' } })
      registration.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('session change IPC', () => {
  it('broadcasts only to still-trusted authorized renderers and unsubscribes on disposal', () => {
    let notify: ((event: { filePath?: string }) => void) | undefined
    const unsubscribe = vi.fn()
    const sessions = {
      ...serviceStub(),
      onDidChange: vi.fn((listener: (event: { filePath?: string }) => void) => {
        notify = listener
        return unsubscribe
      }),
    }
    const services = {
      meta: {},
      projects: serviceStub(),
      sessions,
      agents: serviceStub(),
      terminals: serviceStub(),
      git: serviceStub(),
      plugins: serviceStub(),
      settings: serviceStub(),
      schedules: serviceStub(),
      browser: { ...serviceStub(), onDidChange: vi.fn(() => vi.fn()), onPointer: vi.fn(() => vi.fn()), onActivity: vi.fn(() => vi.fn()) },
      longRun: { ...serviceStub(), onDidChange: vi.fn(() => vi.fn()) },
      omp: harnessStub(),
      pi: harnessStub(),
    }
    const expectedUrl = 'prime-work://app/'
    const trusted = {
      id: 1,
      getURL: () => expectedUrl,
      mainFrame: { url: expectedUrl },
      isDestroyed: () => false,
      send: vi.fn(),
    }
    let navigatedUrl = expectedUrl
    const navigated = {
      id: 2,
      getURL: () => navigatedUrl,
      mainFrame: { get url() { return navigatedUrl } },
      isDestroyed: () => false,
      send: vi.fn(),
    }
    const unauthorized = {
      id: 3,
      getURL: () => expectedUrl,
      mainFrame: { url: expectedUrl },
      isDestroyed: () => false,
      send: vi.fn(),
    }

    const registration = registerIpc(services as never, expectedUrl)
    registration.authorize(trusted as never)
    registration.authorize(navigated as never)
    navigatedUrl = 'https://example.com/'
    notify?.({ filePath: '/tmp/session.jsonl' })

    expect(trusted.send).toHaveBeenCalledWith('sessions:changed', { filePath: '/tmp/session.jsonl' })
    expect(navigated.send).not.toHaveBeenCalled()
    expect(unauthorized.send).not.toHaveBeenCalled()

    registration.revoke(trusted.id)
    notify?.({})
    expect(trusted.send).toHaveBeenCalledTimes(1)

    registration.dispose()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    notify?.({ filePath: '/tmp/later.jsonl' })
    expect(trusted.send).toHaveBeenCalledTimes(1)
  })
})

describe('shell-facing app handlers', () => {
  const expectedUrl = 'prime-work://app/'
  const dirs: string[] = []
  let handlers: Map<string, (event: unknown, ...args: unknown[]) => unknown>
  let sender: { id: number; isDestroyed: () => boolean; getURL: () => string; mainFrame: { url: string } }
  let event: { sender: typeof sender; senderFrame: { url: string } }

  function register(overrides: Record<string, unknown> = {}) {
    handlers = new Map()
    electronMocks.ipcMain.handle.mockImplementation((channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, listener)
    })
    const services = {
      meta: {},
      projects: serviceStub(),
      sessions: { ...serviceStub(), onDidChange: vi.fn(() => () => undefined) },
      agents: serviceStub(),
      terminals: serviceStub(),
      git: serviceStub(),
      plugins: serviceStub(),
      settings: serviceStub(),
      schedules: serviceStub(),
      browser: { ...serviceStub(), onDidChange: vi.fn(() => vi.fn()), onPointer: vi.fn(() => vi.fn()), onActivity: vi.fn(() => vi.fn()) },
      longRun: { ...serviceStub(), onDidChange: vi.fn(() => vi.fn()) },
      omp: harnessStub(),
      pi: harnessStub(),
      ...overrides,
    }
    const registration = registerIpc(services as never, expectedUrl)
    registration.authorize(sender as never)
    return registration
  }

  beforeEach(() => {
    const mainFrame = { url: expectedUrl }
    sender = { id: 11, isDestroyed: () => false, getURL: () => expectedUrl, mainFrame }
    event = { sender, senderFrame: mainFrame }
    electronMocks.shell.openExternal.mockReset()
    electronMocks.shell.showItemInFolder.mockReset()
    electronMocks.ipcMain.handle.mockReset()
  })

  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

  it('opens validated web and mailto URLs through the shell', async () => {
    const registration = register()
    electronMocks.shell.openExternal.mockResolvedValue(undefined)
    await expect(handlers.get('app:open-external')!(event, 'https://example.com')).resolves.toBe(true)
    expect(electronMocks.shell.openExternal).toHaveBeenCalledWith('https://example.com/', { activate: true })
    await expect(handlers.get('app:open-external')!(event, 'mailto:team@example.com')).resolves.toBe(true)
    expect(electronMocks.shell.openExternal).toHaveBeenCalledWith('mailto:team@example.com', { activate: true })
    registration.dispose()
  })

  it('refuses disallowed URLs without ever reaching the shell', async () => {
    const registration = register()
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'https://user:pass@example.com/', 42, `https://example.com/${'a'.repeat(8192)}`]) {
      await expect(handlers.get('app:open-external')!(event, url), String(url)).resolves.toBe(false)
    }
    expect(electronMocks.shell.openExternal).not.toHaveBeenCalled()
    registration.dispose()
  })

  it('reports failure when the shell itself rejects the launch', async () => {
    const registration = register()
    electronMocks.shell.openExternal.mockRejectedValue(new Error('no handler'))
    await expect(handlers.get('app:open-external')!(event, 'https://example.com')).resolves.toBe(false)
    expect(electronMocks.shell.openExternal).toHaveBeenCalledTimes(1)
    registration.dispose()
  })

  it('reveals a path only after project authorization succeeds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prime-work-reveal-')); dirs.push(dir)
    const file = join(dir, 'file.txt'); writeFileSync(file, 'data')
    const canonical = await realpath(file)
    const authorizePath = vi.fn(async (path: string) => path)
    const registration = register({ projects: { ...serviceStub(), authorizePath } })
    await expect(handlers.get('app:reveal-path')!(event, file)).resolves.toBe(true)
    expect(authorizePath).toHaveBeenCalledWith(canonical)
    expect(electronMocks.shell.showItemInFolder).toHaveBeenCalledWith(canonical)
    registration.dispose()
  })

  it('falls back to session and then plugin authorization in order', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prime-work-reveal-')); dirs.push(dir)
    const file = join(dir, 'file.txt'); writeFileSync(file, 'data')
    const canonical = await realpath(file)
    const authorizePath = vi.fn(async () => { throw new Error('outside projects') })
    const requireSessionPath = vi.fn(async () => { throw new Error('not a session file') })
    const authorizeReveal = vi.fn(() => canonical)
    const registration = register({
      projects: { ...serviceStub(), authorizePath },
      sessions: { ...serviceStub(), onDidChange: vi.fn(() => () => undefined), requireSessionPath },
      plugins: { ...serviceStub(), authorizeReveal },
    })
    await expect(handlers.get('app:reveal-path')!(event, file)).resolves.toBe(true)
    expect(requireSessionPath).toHaveBeenCalledWith(canonical)
    expect(authorizeReveal).toHaveBeenCalledWith(canonical)
    expect(electronMocks.shell.showItemInFolder).toHaveBeenCalledWith(canonical)
    registration.dispose()
  })

  it('denies reveal when every authorizer refuses the path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prime-work-reveal-')); dirs.push(dir)
    const file = join(dir, 'file.txt'); writeFileSync(file, 'data')
    const registration = register({
      projects: { ...serviceStub(), authorizePath: vi.fn(async () => { throw new Error('denied') }) },
      sessions: { ...serviceStub(), onDidChange: vi.fn(() => () => undefined), requireSessionPath: vi.fn(async () => { throw new Error('denied') }) },
      plugins: { ...serviceStub(), authorizeReveal: vi.fn(() => { throw new Error('denied') }) },
    })
    await expect(handlers.get('app:reveal-path')!(event, file)).resolves.toBe(false)
    expect(electronMocks.shell.showItemInFolder).not.toHaveBeenCalled()
    registration.dispose()
  })

  it('denies reveal for nonexistent or relative paths before consulting authorizers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prime-work-reveal-')); dirs.push(dir)
    const authorizePath = vi.fn(async (path: string) => path)
    const registration = register({ projects: { ...serviceStub(), authorizePath } })
    await expect(handlers.get('app:reveal-path')!(event, join(dir, 'missing.txt'))).resolves.toBe(false)
    await expect(handlers.get('app:reveal-path')!(event, 'relative/path.txt')).resolves.toBe(false)
    await expect(handlers.get('app:reveal-path')!(event, 42)).resolves.toBe(false)
    expect(authorizePath).not.toHaveBeenCalled()
    expect(electronMocks.shell.showItemInFolder).not.toHaveBeenCalled()
    registration.dispose()
  })
})

describe('IPC registration lifecycle', () => {
  function servicesWithUnsubscribe(unsubscribe: () => void, logger?: unknown): Record<string, unknown> {
    return {
      meta: {},
      projects: serviceStub(),
      sessions: { ...serviceStub(), onDidChange: vi.fn(() => unsubscribe) },
      agents: serviceStub(),
      terminals: serviceStub(),
      git: serviceStub(),
      plugins: serviceStub(),
      logger,
      settings: serviceStub(),
      schedules: { ...serviceStub(), onDidChange: vi.fn(() => vi.fn()) },
      browser: { ...serviceStub(), onDidChange: vi.fn(() => vi.fn()), onPointer: vi.fn(() => vi.fn()), onActivity: vi.fn(() => vi.fn()) },
      longRun: { ...serviceStub(), onDidChange: vi.fn(() => vi.fn()) },
      omp: harnessStub(),
      pi: harnessStub(),
    }
  }

  it('removes any prior listener before registering event channels', () => {
    electronMocks.ipcMain.on.mockClear()
    electronMocks.ipcMain.removeAllListeners.mockClear()
    const registration = registerIpc(servicesWithUnsubscribe(vi.fn()) as never, 'prime-work://app/')

    const eventChannels = electronMocks.ipcMain.on.mock.calls.map(([channel]) => channel)
    expect(eventChannels.length).toBeGreaterThan(0)
    const removed = electronMocks.ipcMain.removeAllListeners.mock.calls.map(([channel]) => channel)
    for (const channel of eventChannels) expect(removed).toContain(channel)

    registration.dispose()
  })

  it('warns and disposes a previous registration when registerIpc is called again', () => {
    const { warn, logger } = fakeLogger()
    const firstUnsubscribe = vi.fn()
    const first = registerIpc(servicesWithUnsubscribe(firstUnsubscribe, logger) as never, 'prime-work://app/')
    expect(firstUnsubscribe).not.toHaveBeenCalled()

    const second = registerIpc(servicesWithUnsubscribe(vi.fn(), logger) as never, 'prime-work://app/')
    expect(warn.some((call) => call.message.includes('previous registration'))).toBe(true)
    expect(firstUnsubscribe).toHaveBeenCalledTimes(1)

    // Disposing the stale handle again is a no-op.
    first.dispose()
    expect(firstUnsubscribe).toHaveBeenCalledTimes(1)
    second.dispose()
  })
})

describe('diagnostics IPC', () => {
  const expectedUrl = 'prime-work://app/'

  function baseServices(overrides: { diagnostics?: unknown; logRendererEvent?: unknown } = {}): Record<string, unknown> {
    return {
      meta: {},
      projects: serviceStub(),
      sessions: { ...serviceStub(), onDidChange: vi.fn(() => () => undefined) },
      agents: serviceStub(),
      terminals: serviceStub(),
      git: serviceStub(),
      plugins: serviceStub(),
      settings: serviceStub(),
      schedules: { ...serviceStub(), onDidChange: vi.fn(() => vi.fn()) },
      browser: { ...serviceStub(), onDidChange: vi.fn(() => vi.fn()), onPointer: vi.fn(() => vi.fn()), onActivity: vi.fn(() => vi.fn()) },
      longRun: { ...serviceStub(), onDidChange: vi.fn(() => vi.fn()) },
      omp: harnessStub(),
      pi: harnessStub(),
      ...overrides,
    }
  }

  function register(overrides: { diagnostics?: unknown; logRendererEvent?: unknown } = {}) {
    const handleHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
    const onHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
    electronMocks.ipcMain.handle.mockImplementation((channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => { handleHandlers.set(channel, listener) })
    electronMocks.ipcMain.on.mockImplementation((channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => { onHandlers.set(channel, listener) })
    const registration = registerIpc(baseServices(overrides) as never, expectedUrl)
    const sender = { id: 21, isDestroyed: () => false, getURL: () => expectedUrl, mainFrame: { url: expectedUrl } }
    registration.authorize(sender as never)
    const event = { sender, senderFrame: sender.mainFrame }
    return { registration, handleHandlers, onHandlers, event }
  }

  beforeEach(() => {
    electronMocks.ipcMain.handle.mockReset()
    electronMocks.ipcMain.on.mockReset()
  })

  it('throws a friendly error when diagnostics was not wired up for this application context', () => {
    const { registration, handleHandlers, event } = register()
    expect(() => handleHandlers.get('diagnostics:summary')!(event)).toThrow('Diagnostics logging is unavailable')
    registration.dispose()
  })

  it('routes summary/export/reveal to the injected diagnostics service for an authorized sender', async () => {
    const summary = vi.fn(async () => ({ directory: '/logs', files: [], totalBytes: 0 }))
    const exportLog = vi.fn(async () => ({ ok: true, path: '/logs/out.log' }))
    const reveal = vi.fn(async () => true)
    const { registration, handleHandlers, event } = register({ diagnostics: { summary, export: exportLog, reveal } })

    await expect(handleHandlers.get('diagnostics:summary')!(event)).resolves.toEqual({ directory: '/logs', files: [], totalBytes: 0 })
    await expect(handleHandlers.get('diagnostics:export')!(event)).resolves.toEqual({ ok: true, path: '/logs/out.log' })
    await expect(handleHandlers.get('diagnostics:reveal')!(event)).resolves.toBe(true)
    expect(summary).toHaveBeenCalledTimes(1)
    expect(exportLog).toHaveBeenCalledTimes(1)
    expect(reveal).toHaveBeenCalledTimes(1)
    registration.dispose()
  })

  it('rejects diagnostics:summary from a sender that was never authorized', () => {
    const summary = vi.fn(async () => ({ directory: '/logs', files: [], totalBytes: 0 }))
    const { registration, handleHandlers } = register({ diagnostics: { summary, export: vi.fn(), reveal: vi.fn() } })
    const unauthorizedSender = { id: 999, isDestroyed: () => false, getURL: () => expectedUrl, mainFrame: { url: expectedUrl } }
    const unauthorizedEvent = { sender: unauthorizedSender, senderFrame: unauthorizedSender.mainFrame }

    expect(() => handleHandlers.get('diagnostics:summary')!(unauthorizedEvent)).toThrow('not authorized')
    expect(summary).not.toHaveBeenCalled()
    registration.dispose()
  })

  it('forwards a well-formed renderer log record and silently drops an invalid level', () => {
    const logRendererEvent = vi.fn()
    const { registration, onHandlers, event } = register({ logRendererEvent })

    onHandlers.get('diagnostics:log')!(event, 'warn', 'renderer message', { componentStack: 'x' })
    expect(logRendererEvent).toHaveBeenCalledWith('warn', 'renderer message', { componentStack: 'x' })

    onHandlers.get('diagnostics:log')!(event, 'not-a-level', 'renderer message')
    expect(logRendererEvent).toHaveBeenCalledTimes(1)
    registration.dispose()
  })

  it('rejects an oversized renderer log message instead of forwarding it', () => {
    const logRendererEvent = vi.fn()
    const { registration, onHandlers, event } = register({ logRendererEvent })

    onHandlers.get('diagnostics:log')!(event, 'info', 'x'.repeat(5_000))
    expect(logRendererEvent).not.toHaveBeenCalled()
    registration.dispose()
  })

  it('rate-limits a runaway renderer logger instead of writing unbounded events', () => {
    const logRendererEvent = vi.fn()
    const { registration, onHandlers, event } = register({ logRendererEvent })

    for (let i = 0; i < 250; i += 1) onHandlers.get('diagnostics:log')!(event, 'info', `line ${i}`)
    expect(logRendererEvent.mock.calls.length).toBeLessThanOrEqual(200)
    registration.dispose()
  })

  it('ignores diagnostics:log events from a sender that was never authorized', () => {
    const logRendererEvent = vi.fn()
    const { registration, onHandlers } = register({ logRendererEvent })
    const unauthorizedSender = { id: 998, isDestroyed: () => false, getURL: () => expectedUrl, mainFrame: { url: expectedUrl } }
    const unauthorizedEvent = { sender: unauthorizedSender, senderFrame: unauthorizedSender.mainFrame }

    onHandlers.get('diagnostics:log')!(unauthorizedEvent, 'info', 'should not land')
    expect(logRendererEvent).not.toHaveBeenCalled()
    registration.dispose()
  })
})
