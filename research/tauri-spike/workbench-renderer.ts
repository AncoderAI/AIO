import { runHeadlessTask } from '../../src/lib/headless-task'
import type { HeadlessJob, HeadlessStartOptions, PrimeWorkApi } from '../../src/types/api'

interface TauriEvent<T> {
  payload: T
}

interface DesktopEvent {
  event: string
  payload: unknown
}

interface TauriGlobals {
  core: {
    invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>
  }
  event: {
    listen<T>(event: string, callback: (event: TauriEvent<T>) => void): Promise<() => void>
  }
}

type DesktopDomain = keyof PrimeWorkApi

const tauriGlobals = (window as typeof window & { __TAURI__?: TauriGlobals }).__TAURI__
if (!tauriGlobals) throw new Error('AIO requires the Tauri desktop bridge')
const tauri = tauriGlobals

const domainNames: Record<DesktopDomain, string> = {
  app: 'app',
  codingPlugins: 'coding-plugins',
  headless: 'headless',
  updates: 'updates',
  projects: 'projects',
  sessions: 'sessions',
  agent: 'agent',
  longRun: 'long-run',
  skillRuns: 'skill-runs',
  providers: 'providers',
  terminal: 'terminal',
  git: 'git',
  plugins: 'plugins',
  settings: 'settings',
  browser: 'browser',
  diagnostics: 'diagnostics',
}

const eventMethods = new Map<string, string>([
  ['headless.onEvent', 'headless:event'],
  ['app.onOpenSettings', 'app:open-settings'],
  ['app.onInstallOmpProgress', 'app:install-omp-progress'],
  ['updates.onChanged', 'updates:changed'],
  ['sessions.onChanged', 'sessions:changed'],
  ['agent.onEvent', 'agent:event'],
  ['longRun.onChanged', 'long-run:changed'],
  ['skillRuns.onChanged', 'skill-runs:changed'],
  ['browser.onChanged', 'browser:changed'],
  ['browser.onPointer', 'browser:pointer'],
  ['browser.onActivity', 'browser:activity'],
])

function methodName(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase())
}

function request<T>(channel: string, args: unknown[]): Promise<T> {
  return tauri.core.invoke<T>('desktop_request', { channel, args })
}

const terminalListeners = new Map([
  ['terminal:data', new Set<(payload: unknown) => void>()],
  ['terminal:exit', new Set<(payload: unknown) => void>()],
])
let terminalListenerReady: Promise<() => void> | undefined
let terminalInput = Promise.resolve()

function terminalBridgeMethod(property: string): ((...args: never[]) => unknown) | undefined {
  switch (property) {
    case 'onData':
    case 'onExit':
      return (callback: (payload: unknown) => void) => {
        const listeners = terminalListeners.get(property === 'onData' ? 'terminal:data' : 'terminal:exit')!
        listeners.add(callback)
        return () => { listeners.delete(callback) }
      }
    case 'create':
      return async (...args: unknown[]) => {
        terminalListenerReady ??= tauri.event.listen<DesktopEvent>('desktop-event', ({ payload }) => {
          terminalListeners.get(payload.event)?.forEach((listener) => { listener(payload.payload) })
        }).catch((error) => {
          terminalListenerReady = undefined
          throw error
        })
        await terminalListenerReady
        return request('terminal:create', args)
      }
    case 'input':
      return (...args: unknown[]) => {
        // Separate Tauri invokes are asynchronous. Preserve the order of keystrokes and paste events.
        const input = terminalInput.then(() => request<void>('terminal:input', args))
        terminalInput = input.catch((error) => {
          console.error('AIO terminal input failed:', error)
        })
        return input
      }
    case 'resize':
    case 'setActiveContext':
    case 'clearActiveContext':
      return (...args: unknown[]) => {
        void request('terminal:' + methodName(property), args).catch((error) => console.error('AIO terminal request failed:', error))
      }
    default: return undefined
  }
}

function subscribe(eventName: string, callback: (payload: unknown) => void, notifyOnReady = false): () => void {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function')
  let cancelled = false
  let unlisten: (() => void) | undefined
  void tauri.event.listen<DesktopEvent>('desktop-event', ({ payload }) => {
    if (!cancelled && payload.event === eventName) callback(payload.payload)
  }).then((dispose) => {
    if (cancelled) dispose()
    else {
      unlisten = dispose
      if (notifyOnReady) callback(undefined)
    }
  }).catch((error) => {
    if (!cancelled) console.error('AIO could not subscribe to ' + eventName + ':', error)
  })
  return () => {
    cancelled = true
    unlisten?.()
    unlisten = undefined
  }
}

function domainApi(domain: DesktopDomain): object {
  const wireDomain = domainNames[domain]
  return new Proxy(Object.create(null) as object, {
    get(_target, property) {
      if (typeof property !== 'string') return undefined
      if (domain === 'headless' && property === 'run') {
        return (options: HeadlessStartOptions, onUpdate?: (job: HeadlessJob) => void) => runHeadlessTask({
          start: (input) => request('headless:start', [input]),
          get: (id) => request('headless:get', [id]),
          cancel: (id) => request('headless:cancel', [id]),
          listen: (listener) => tauri.event.listen<DesktopEvent>('desktop-event', ({ payload }) => {
            if (payload.event === 'headless:event') listener(payload.payload as HeadlessJob)
          }),
        }, options, onUpdate)
      }
      if (domain === 'terminal') {
        const method = terminalBridgeMethod(property)
        if (method) return method
      }
      if (domain === 'app' && property === 'onOpenFolder') {
        return (callback: () => void) => subscribe('app:open-folder', callback, true)
      }
      if (domain === 'app' && property === 'setTitleBarTheme') {
        return (theme: 'light' | 'dark') => tauri.core.invoke('set_title_bar_theme', { theme })
      }
      if (domain === 'diagnostics' && property === 'log') return () => undefined
      const eventName = eventMethods.get(domain + '.' + property)
      if (eventName) {
        return (callback: (payload: unknown) => void) => subscribe(eventName, (payload) => {
          if (eventName === 'app:open-settings') callback(undefined)
          else if (eventName === 'app:install-omp-progress'
            && typeof payload === 'object' && payload !== null && 'phase' in payload) {
            callback((payload as { phase: unknown }).phase)
          } else callback(payload)
        })
      }
      const channel = wireDomain + ':' + methodName(property)
      return (...args: unknown[]) => request(channel, args)
    },
  })
}

const api = Object.fromEntries(
  (Object.keys(domainNames) as DesktopDomain[]).map((domain) => [domain, Object.freeze(domainApi(domain))]),
) as unknown as PrimeWorkApi

Object.defineProperty(window, 'prime', {
  value: Object.freeze(api),
  configurable: false,
  enumerable: true,
  writable: false,
})

void import('../../src/main')
