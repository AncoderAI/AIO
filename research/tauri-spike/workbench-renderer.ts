import { readHeadlessReceipt, runHeadlessTask } from '../../src/lib/headless-task'
import { mergeBotResult, projectBotConversationId } from '../../src/lib/project-bot'
import { TerminalReplayBuffer } from '../../src/lib/terminal-replay'
import {
  isValidDistributionResult, normalizeDistributionCapabilities, type BotRecoveryResult, type DistributionCapabilities,
  type HeadlessJob, type HeadlessJobListener, type HeadlessStartOptions, type PrimeWorkApi,
  type TerminalCreatedEvent, type TerminalDataEvent, type TerminalExitEvent,
} from '../../src/types/api'
import { parseDistributionRequest, type DistributionRequest } from './contracts/plugins/distribution'
import { parseProjectArtifactRequest } from './contracts/plugins/project-artifacts'
import { parseProjectGrantRequest, parseStaticPackageRequest } from './contracts/plugins/static-packages'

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
  grokBuild: 'grok-build',
  feishu: 'feishu',
  headless: 'headless',
  updates: 'updates',
  projects: 'projects',
  sessions: 'sessions',
  agent: 'agent',
  longRun: 'long-run',
  skillRuns: 'skill-runs',
  providers: 'providers',
  subscriptions: 'subscriptions',
  gateway: 'gateway',
  usage: 'usage',
  terminal: 'terminal',
  git: 'git',
  plugins: 'plugins',
  settings: 'settings',
  browser: 'browser',
  diagnostics: 'diagnostics',
  workflows: 'workflows',
  projectTools: 'project-tools',
  scheduledTasks: 'scheduled-tasks',
}

const eventMethods = new Map<string, string>([
  ['plugins.onDistributionChanged', 'plugins:distribution-changed'],
  ['plugins.onDistributionInvalidated', 'plugins:distribution-invalidated'],
  ['plugins.onProjectGrantsInvalidated', 'plugins:project-grants-invalidated'],
  ['plugins.onStaticPackagesChanged', 'plugins:static-packages-changed'],
  ['plugins.onStaticPackagesInvalidated', 'plugins:static-packages-invalidated'],
  ['plugins.onProjectArtifactsChanged', 'plugins:project-artifacts-changed'],
  ['plugins.onProjectArtifactsInvalidated', 'plugins:project-artifacts-invalidated'],
  ['projects.onTrashProgress', 'projects:trash-progress'],
  ['headless.onEvent', 'headless:event'],
  ['headless.onBotResultsChanged', 'headless:bot-results-changed'],
  ['app.onOpenSettings', 'app:open-settings'],
  ['app.onInstallOmpProgress', 'app:install-omp-progress'],
  ['updates.onChanged', 'updates:changed'],
  ['sessions.onChanged', 'sessions:changed'],
  ['agent.onEvent', 'agent:event'],
  ['longRun.onChanged', 'long-run:changed'],
  ['longRun.onTasksChanged', 'long-run:tasks-changed'],
  ['skillRuns.onChanged', 'skill-runs:changed'],
  ['browser.onChanged', 'browser:changed'],
  ['browser.onPointer', 'browser:pointer'],
  ['browser.onActivity', 'browser:activity'],
  ['gateway.onChanged', 'gateway:changed'],
  ['usage.onRecent', 'usage:recent'],
  ['usage.onActivity', 'usage:activity'],
  ['gateway.onAgentsChanged', 'gateway:agents-changed'],
])

function methodName(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase())
}

function request<T>(channel: string, args: unknown[]): Promise<T> {
  return tauri.core.invoke<T>('desktop_request', { channel, args })
}

const distributionChannel = 'plugins:distribution-v1'
const projectMethods = new Map([
  ['projectGrants', 'plugins:project-grants'],
  ['staticPackages', 'plugins:static-packages'],
  ['projectArtifacts', 'plugins:project-artifacts'],
  ['distributionV1', distributionChannel],
])
const available = new Set<string>()
let distributionCapabilities: DistributionCapabilities = { repair: false, mode: 'apply' }

// The general proxy synthesizes functions for unknown names. Only expose
// project methods after both the native bridge and sidecar advertise v1.
async function negotiateProjectMethods() {
  if (window.location?.origin !== 'http://tauri.localhost') return
  let timer: number | undefined
  try {
    const caps = await Promise.race([
      request<Record<string, unknown>>('plugins:project-capabilities', []),
      new Promise<undefined>(resolve => { timer = window.setTimeout(() => resolve(undefined), 5000) }),
    ])
    if (caps?.v !== 1 || caps.nativeBridge !== true || caps.projectGrants !== true) return
    for (const name of projectMethods.keys()) {
      if (caps[name] === true) available.add(name)
    }
    distributionCapabilities = normalizeDistributionCapabilities({
      ...(caps.distributionMode !== undefined ? { mode: caps.distributionMode } : {}),
      ...(caps.distributionRepair === true ? { repair: true } : {}),
    })
  } catch {
    // Legacy or disconnected hosts have no project capabilities.
  } finally {
    window.clearTimeout(timer)
  }
}

const distributionCodes = new Set([
  'invalid', 'too_large', 'denied', 'integrity', 'incompatible', 'stale',
  'conflict', 'busy', 'read_only', 'unavailable', 'timeout',
])
const distributionConfirmActions = ['confirm', 'apply', 'promote', 'rollback', 'repair']
const distributionReplyForbidden = new Set(['__proto__', 'constructor', 'prototype'])

type DistributionReplyResult =
  | { ok: true; value: unknown }
  | { ok: false; code: string; requestId: string }

function distributionReplyRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return undefined
  const row: Record<string, unknown> = {}
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || distributionReplyForbidden.has(key)) return undefined
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value') || descriptor.value === undefined) return undefined
    row[key] = descriptor.value
  }
  return row
}

function parseDistributionReply(input: DistributionRequest, reply: unknown, requestId: string): DistributionReplyResult {
  const unavailable: DistributionReplyResult = { ok: false, code: 'unavailable', requestId }
  try {
    const row = distributionReplyRecord(reply)
    if (!row) return unavailable
    const keys = Object.keys(row)
    const ok = row.ok
    if (ok === false) {
      const code = row.code
      const replyRequestId = row.requestId
      if (keys.length !== 3 || !Object.hasOwn(row, 'code') || !Object.hasOwn(row, 'requestId')) return unavailable
      if (typeof code !== 'string' || !distributionCodes.has(code)) return unavailable
      if (typeof replyRequestId !== 'string' || replyRequestId !== requestId) return unavailable
      return { ok: false, code, requestId: replyRequestId }
    }
    if (ok !== true) return unavailable
    if (keys.length !== 2 || !Object.hasOwn(row, 'value')) return unavailable
    if (!isValidDistributionResult(input, row.value)) return unavailable
    return { ok: true, value: row.value }
  } catch {
    return unavailable
  }
}

async function projectCall(channel: string, args: unknown[]) {
  const requestId = crypto.randomUUID()
  const failure = (code: string): { ok: false; code: string; requestId: string } => ({ ok: false, code, requestId })
  if (args.length !== 1) return failure('invalid')
  let input
  if (channel === distributionChannel) {
    const parsed = parseDistributionRequest(args[0])
    // Extra fields such as a renderer-supplied confirmation are rejected here.
    if (!parsed.ok) return failure(parsed.code)
    input = parsed.value
  } else {
    try {
      input = channel === 'plugins:project-grants' ? parseProjectGrantRequest(args[0])
        : channel === 'plugins:static-packages' ? parseStaticPackageRequest(args[0])
        : parseProjectArtifactRequest(args[0])
    } catch (error) {
      return failure(error instanceof Error && error.message === 'too_large' ? 'too_large' : 'invalid')
    }
  }
  try {
    const needsConfirm = channel === distributionChannel
      ? distributionConfirmActions.includes(input.action)
      : ['request', 'apply', 'export', 'append'].includes(input.action)
    if (needsConfirm) {
      // No token crosses this boundary. Only the native host can attach proof.
      const result = await request<unknown>('plugins:project-confirm', [channel, input, requestId])
      if (result !== null) return failure('denied')
    }
    const reply = await request<unknown>(channel, [input, requestId])
    if (channel === distributionChannel) {
      return parseDistributionReply(input as DistributionRequest, reply, requestId)
    }
    if (!reply || typeof reply !== 'object' || !('ok' in reply)) return failure('unavailable')
    if (reply.ok === false && 'code' in reply && typeof reply.code === 'string'
      && 'requestId' in reply && typeof reply.requestId === 'string') {
      if (channel === distributionChannel && !distributionCodes.has(reply.code)) return failure('unavailable')
      return { ok: false, code: reply.code, requestId: reply.requestId }
    }
    if (reply.ok !== true || !('value' in reply) || !reply.value || typeof reply.value !== 'object') {
      return failure('unavailable')
    }
    const { value } = reply
    if (channel === 'plugins:project-grants' && input.action === 'request'
      && (!('grantId' in value) || typeof value.grantId !== 'string'
        || !/^[a-zA-Z0-9_-]{1,128}$/.test(value.grantId) || !('expiresAt' in value)
        || typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt)
        || value.expiresAt <= Date.now())) return failure('denied')
    if (channel === 'plugins:project-grants' && input.action === 'revoke'
      && (!('revoked' in value) || value.revoked !== true)) return failure('denied')
    return { ok: true, value }
  } catch (error) {
    const raw = String(error)
    const allowed = [
      'invalid', 'busy', 'denied', 'timeout', 'too_large', 'stale',
      'conflict', 'integrity', 'read_only', 'unavailable', 'isolated', 'incompatible',
    ]
    const code = allowed.includes(raw) ? raw : 'unavailable'
    return failure(channel === distributionChannel && !distributionCodes.has(code) ? 'unavailable' : code)
  }
}

const terminalListeners = new Map([
  ['terminal:data', new Set<(payload: unknown) => void>()],
  ['terminal:exit', new Set<(payload: unknown) => void>()],
  ['bot:terminal-created', new Set<(payload: unknown) => void>()],
])
let terminalListenerReady: Promise<() => void> | undefined
let terminalInput = Promise.resolve()
const terminalReplay = new TerminalReplayBuffer()

function rememberTerminalEvent(event: string, payload: unknown): void {
  if (event === 'bot:terminal-created') {
    terminalReplay.pause((payload as TerminalCreatedEvent).terminalId)
    return
  }
  if (event !== 'terminal:data' && event !== 'terminal:exit') return
  terminalReplay.remember(payload as TerminalDataEvent | TerminalExitEvent)
}

function dispatchTerminalEvent(event: string, payload: unknown): void {
  rememberTerminalEvent(event, payload)
  const terminalId = event === 'terminal:data' || event === 'terminal:exit'
    ? (payload as TerminalDataEvent | TerminalExitEvent).terminalId
    : undefined
  if (terminalId && !terminalReplay.shouldForward(terminalId)) return
  terminalListeners.get(event)?.forEach((listener) => { listener(payload) })
}

function terminalBridgeMethod(property: string): ((...args: never[]) => unknown) | undefined {
  switch (property) {
    case 'onData':
    case 'onExit':
    case 'onCreated':
      return (callback: (payload: unknown) => void) => {
        const eventName = property === 'onData' ? 'terminal:data' : property === 'onExit' ? 'terminal:exit' : 'bot:terminal-created'
        const listeners = terminalListeners.get(eventName)!
        listeners.add(callback)
        return () => { listeners.delete(callback) }
      }
    case 'create':
      return async (...args: unknown[]) => {
        terminalListenerReady ??= tauri.event.listen<DesktopEvent>('desktop-event', ({ payload }) => {
          dispatchTerminalEvent(payload.event, payload.payload)
        }).catch((error) => {
          terminalListenerReady = undefined
          throw error
        })
        await terminalListenerReady
        const receipt = await request<{ terminalId: string; shell: string }>('terminal:create', args)
        terminalReplay.finishRendererCreate(receipt.terminalId)
        return receipt
      }
    case 'adopt':
      return async (terminalId: string) => {
        return terminalReplay.adopt(terminalId)
      }
    case 'submitTask':
      return (...args: unknown[]) => request<void>('terminal:submit-task', args)
    case 'cancelTaskSubmission':
      return (submissionId: string) => request<boolean>('terminal:cancel-task-submission', [submissionId])
    case 'switchModel':
      return (...args: unknown[]) => request<void>('terminal:switch-model', args)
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
  let cached: { key: string; cursor: number; rows: Map<string, BotRecoveryResult> } | undefined
  let revision = 0
  let readingProject: string | undefined
  return new Proxy(Object.create(null) as object, {
    get(_target, property) {
      if (typeof property !== 'string') return undefined
      if (domain === 'plugins') {
        const channel = projectMethods.get(property)
        if (channel) {
          if (!available.has(property)) return undefined
          const method = (...args: unknown[]) => projectCall(channel, args)
          if (property === 'distributionV1') {
            return Object.assign(method, { capabilities: Object.freeze({ ...distributionCapabilities }) })
          }
          return method
        }
      }
      if (domain === 'headless' && property === 'decideProjectApproval') {
        return (...args: unknown[]) => request('headless:decide-project-approval', args).catch(error => {
          // A lost reply may already have consumed the approval. Force a full read.
          if (readingProject === args[0]) {
            revision++
            cached = undefined
          }
          throw error
        })
      }
      if (domain === 'headless' && property === 'projectBotDefaults') {
        return (...args: unknown[]) => request('headless:project-bot-defaults', args)
      }
      if (domain === 'headless' && property === 'projectDependencies') {
        return (project: string, cwd: string, conversation: string) =>
          request('headless:list-bot-results', [project, cwd, conversation, 0, 0, 'dependencies'])
      }
      if (domain === 'headless' && property === 'listBotResults') {
        return async (projectId: string, cwd: string, conversationId: string) => {
          const key = JSON.stringify([projectId, cwd, conversationId])
          readingProject = projectId
          const version = ++revision
          if (cached?.key !== key) cached = undefined
          let since = cached?.cursor ?? 0
          const results = new Map(cached?.rows)
          let offset = 0
          let restarts = 0
          let cursor: number | undefined
          let activeIds: string[] | undefined
          while (true) {
            const args = [projectId, cwd, conversationId, offset]
            if (conversationId === projectBotConversationId(projectId)) args.push(since)
            const page = await request<{ rows: BotRecoveryResult[]; next?: number; cursor?: number; reset?: boolean; activeIds?: string[] }>(
              'headless:list-bot-results', args,
            )
            if (version !== revision && page.cursor !== undefined) throw new Error('Bot result request superseded')
            if (!offset) {
              cursor = page.cursor
              activeIds = page.activeIds
              if (page.reset || cursor === undefined) results.clear()
              else if (page.activeIds) {
                const retained = new Set(page.activeIds)
                for (const [id, row] of results) if (!retained.has(row.id)) results.delete(id)
              }
            }
            // Grants and global history eviction can change membership without advancing this project's cursor.
            const moved = cursor !== page.cursor || activeIds?.length !== page.activeIds?.length
              || activeIds?.some((id, index) => id !== page.activeIds?.[index])
            if (!moved) for (const row of page.rows) mergeBotResult(results, row)
            const received = activeIds && page.next === undefined
              ? new Set([...results.values()].map(row => row.id)) : undefined
            if (moved || (received && activeIds?.some(id => !received.has(id)))) {
              if (++restarts > 3) throw new Error('Bot results changed during pagination. Retry to refresh.')
              offset = 0
              since = 0
              results.clear()
              continue
            }
            if (page.next === undefined) {
              if (version === revision && cursor !== undefined) cached = { key, cursor, rows: results }
              return [...results.values()]
            }
            if (page.next <= offset) throw new Error('Invalid bot result offset')
            offset = page.next
          }
        }
      }
      if (domain === 'headless' && property === 'listRecentSessions') {
        return (projectId: string) => request('headless:list-sessions', [projectId, 'recent'])
      }
      if (domain === 'headless' && property === 'listRunningJobs') {
        return async (scope?: 'sidebar') => {
          const jobs = new Map<string, HeadlessJob>()
          let cursor: string | undefined
          do {
            const page: { jobs: HeadlessJob[]; next?: string } = await request(
              'headless:list-running-jobs', cursor !== undefined ? [cursor] : scope === 'sidebar' ? [null, scope] : [],
            )
            for (const job of page.jobs) jobs.set(job.id, job)
            if (page.next && page.next === cursor) throw new Error('Invalid headless job cursor')
            cursor = page.next
          } while (cursor)
          return [...jobs.values()]
        }
      }
      if (domain === 'headless' && property === 'run') {
        return (options: HeadlessStartOptions, onUpdate?: HeadlessJobListener, signal?: AbortSignal) => runHeadlessTask({
          start: async (input) => {
            signal?.throwIfAborted()
            const receipt = await request<HeadlessJob | { requestId: string }>('headless:start', [input, true])
            if (!('requestId' in receipt)) return receipt
            const { requestId } = receipt
            const cancel = () => { void request('headless:cancel-start', [requestId]).catch(() => undefined) }
            if (signal?.aborted) cancel()
            else signal?.addEventListener('abort', cancel, { once: true })
            try {
              for (;;) {
                const status = await readHeadlessReceipt(() => request<{ pending: true; queued?: boolean; waitingForTask?: string } | { job: HeadlessJob } | { error: string }>('headless:read-start', [requestId]), signal)
                if ('job' in status) return status.job
                if ('error' in status) throw new Error(status.error)
                if (!signal?.aborted) onUpdate?.onQueueChange?.(status.queued === true, status.waitingForTask)
                await new Promise<void>((resolve) => window.setTimeout(resolve, 500))
              }
            } catch (error) {
              cancel()
              throw error
            } finally {
              signal?.removeEventListener('abort', cancel)
            }
          },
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
      if (domain === 'plugins' && (property === 'probe' || property === 'review' || property === 'cancelReview') && !/^Win/i.test(navigator.platform)) return undefined
      if (domain === 'app' && property === 'readPasteText') {
        return /^Win/i.test(navigator.platform) ? () => tauri.core.invoke<string>('desktop_paste_text') : undefined
      }
      if (domain === 'app' && property === 'setTitleBarTheme') {
        return (theme: 'light' | 'dark') => tauri.core.invoke('set_title_bar_theme', { theme })
      }
      if (domain === 'app' && property === 'listDesktopIdes') {
        return () => request('app:list-desktop-ides', [])
      }
      if (domain === 'app' && property === 'openDesktopIde') {
        return (id: string, projectRoot?: string) => request(
          'app:open-desktop-ide',
          projectRoot === undefined ? [id] : [id, projectRoot],
        )
      }
      if (domain === 'diagnostics' && property === 'log') return () => undefined
      const eventName = eventMethods.get(domain + '.' + property)
      if (eventName) {
        return (callback: (payload: unknown) => void) => subscribe(eventName, (payload) => {
          if (eventName === 'plugins:static-packages-invalidated'
            || eventName === 'plugins:distribution-invalidated') callback(undefined)
          else if (eventName.startsWith('plugins:')) {
            if (!payload || typeof payload !== 'object' || !('projectId' in payload)
              || typeof payload.projectId !== 'string' || !payload.projectId.trim()) return
            const { projectId } = payload
            if (eventName === 'plugins:static-packages-changed' || eventName === 'plugins:distribution-changed') {
              if ('epoch' in payload && typeof payload.epoch === 'number' && Number.isSafeInteger(payload.epoch)
                && payload.epoch >= 0) callback({ projectId, epoch: payload.epoch })
            } else callback({ projectId })
          } else if (eventName === 'app:open-settings') callback(undefined)
          else if (eventName === 'app:install-omp-progress'
            && typeof payload === 'object' && payload !== null && 'phase' in payload) {
            callback((payload as { phase: unknown }).phase)
          } else callback(payload)
        }, eventName === 'headless:bot-results-changed')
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

void negotiateProjectMethods().then(() => import('../../src/main'))
