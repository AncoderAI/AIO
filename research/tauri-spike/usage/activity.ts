import { watch, type FSWatcher, type Stats } from 'node:fs'
import { mkdir, open, opendir, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { UsageApp } from '../../../src/types/usage'
import { measurementFile, parseMeasurement } from './capture'
import { grokTurn, parseLine, type Context } from './parse'
import { locations } from './sync'

const TAIL_BYTES = 1024 * 1024
const RETRY_MS = 1_000

export interface UsageActivityWatcher {
  close(): void
  on(event: 'error', listener: (error: Error) => void): UsageActivityWatcher
}

export type UsageActivityWatchFactory = (
  path: string,
  options: { persistent: boolean; recursive?: boolean },
  listener: (eventType: string, filename: string | Buffer | null) => void,
) => UsageActivityWatcher

export interface UsageActivityMonitor {
  start(): void
  stop(): void
  latest(): number | null
}

export interface UsageActivityOptions {
  onActivity?: (at: number) => void
  watchFactory?: UsageActivityWatchFactory
  clock?: () => number
  roots?: Map<string, UsageApp>
  measurements?: string
  retryMs?: number
}

interface FileCursor {
  ino: number
  offset: number
  carry: string
  skipPartial: boolean
  state: Context
  app: UsageApp | 'measurements'
}

const defaultWatch: UsageActivityWatchFactory = (path, options, listener) => watch(
  path,
  options,
  (eventType, filename) => listener(eventType, filename),
) as FSWatcher

function sessionName(app: UsageApp, path: string) {
  return app === 'grok-build' ? basename(dirname(path)) : basename(path, '.jsonl')
}

function matchesSessionFile(app: UsageApp, name: string) {
  return app === 'grok-build' ? name === 'updates.jsonl' : name.endsWith('.jsonl')
}

function watchName(filename: string | Buffer | null) {
  if (filename == null) return null
  return typeof filename === 'string' ? filename : filename.toString()
}

export function createUsageActivityMonitor(profile: string, options: UsageActivityOptions = {}): UsageActivityMonitor {
  const clock = options.clock ?? Date.now
  const watchFactory = options.watchFactory ?? defaultWatch
  const retryMs = options.retryMs ?? RETRY_MS
  const measurements = resolve(options.measurements ?? measurementFile(profile))
  const usageDir = dirname(measurements)
  const measurementName = basename(measurements)
  const roots = options.roots ?? locations().roots
  const cursors = new Map<string, FileCursor>()
  const pending = new Map<string, Promise<void>>()
  const watchers = new Map<string, UsageActivityWatcher>()
  const retries = new Map<string, ReturnType<typeof setTimeout>>()
  let started = false
  let closed = false
  let startedAt = 0
  let latestAt: number | null = null
  let notifyAt: number | undefined
  let notifyScheduled = false

  function scheduleNotify(at: number) {
    latestAt = at
    notifyAt = at
    if (notifyScheduled) return
    notifyScheduled = true
    queueMicrotask(() => {
      notifyScheduled = false
      const value = notifyAt
      notifyAt = undefined
      if (closed || value === undefined) return
      options.onActivity?.(value)
    })
  }

  function markActivity() {
    if (closed) return
    scheduleNotify(clock())
  }

  function enqueue(path: string, task: () => Promise<void>) {
    const previous = pending.get(path) ?? Promise.resolve()
    const next = previous.then(task, task).catch(() => undefined)
    pending.set(path, next)
    void next.finally(() => {
      if (pending.get(path) === next) pending.delete(path)
    })
    return next
  }

  function cursorFor(path: string, app: UsageApp | 'measurements'): FileCursor {
    const existing = cursors.get(path)
    if (existing) return existing
    const created: FileCursor = {
      ino: 0,
      offset: 0,
      carry: '',
      skipPartial: false,
      app,
      state: { app: app === 'measurements' ? 'codex' : app, session: app === 'measurements' ? '' : sessionName(app, path) },
    }
    cursors.set(path, created)
    return created
  }

  async function primeCursor(path: string, app: UsageApp | 'measurements', info: { ino: number; size: number; mtimeMs: number }) {
    const cursor = cursorFor(path, app)
    cursor.ino = Number(info.ino) || 0
    cursor.carry = ''
    cursor.skipPartial = false
    if (info.mtimeMs < startedAt) {
      cursor.offset = info.size
      return
    }
    if (info.size > TAIL_BYTES) {
      cursor.offset = info.size - TAIL_BYTES
      cursor.skipPartial = cursor.offset > 0
      return
    }
    cursor.offset = 0
  }

  function consumeLines(cursor: FileCursor, text: string) {
    const parts = text.split('\n')
    let found = false
    for (const raw of parts) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (!line) continue
      if (cursor.app === 'measurements') {
        const row = parseMeasurement(line)
        if (row && row.totalTokens > 0) found = true
        continue
      }
      if (cursor.app === 'grok-build') {
        if (grokTurn(line, cursor.state.session, cursor.offset).some((row) => row.totalTokens > 0)) found = true
        continue
      }
      const row = parseLine(line, cursor.state)
      if (row && row.totalTokens > 0) found = true
    }
    return found
  }

  async function readFileIncremental(path: string, app: UsageApp | 'measurements') {
    if (closed) return
    let info: Stats
    try {
      info = await stat(path)
    } catch {
      cursors.delete(path)
      return
    }
    if (!info.isFile()) return
    const known = cursors.get(path)
    if (!known) await primeCursor(path, app, info)
    const cursor = cursorFor(path, app)
    const ino = Number(info.ino) || 0
    if (cursor.ino && ino && cursor.ino !== ino) {
      cursor.ino = ino
      cursor.offset = 0
      cursor.carry = ''
      cursor.skipPartial = info.size > TAIL_BYTES
      if (cursor.skipPartial) cursor.offset = info.size - TAIL_BYTES
      cursor.state = { app: app === 'measurements' ? 'codex' : app, session: app === 'measurements' ? '' : sessionName(app, path) }
    } else if (!cursor.ino) cursor.ino = ino
    if (info.size < cursor.offset) {
      cursor.offset = 0
      cursor.carry = ''
      cursor.skipPartial = false
    }
    if (cursor.offset >= info.size) return
    const handle = await open(path, 'r')
    try {
      if (cursor.skipPartial) {
        const probe = Buffer.alloc(Math.min(TAIL_BYTES, info.size - cursor.offset))
        const { bytesRead } = await handle.read(probe, 0, probe.length, cursor.offset)
        const newline = probe.subarray(0, bytesRead).indexOf(10)
        cursor.offset += newline < 0 ? bytesRead : newline + 1
        cursor.skipPartial = false
        cursor.carry = ''
        if (cursor.offset >= info.size) return
      }
      const length = info.size - cursor.offset
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, cursor.offset)
      if (!bytesRead) return
      const text = buffer.subarray(0, bytesRead).toString('utf8')
      cursor.offset += bytesRead
      const data = cursor.carry + text
      const lastNewline = data.lastIndexOf('\n')
      if (lastNewline < 0) {
        cursor.carry = data
        return
      }
      const found = consumeLines(cursor, data.slice(0, lastNewline + 1))
      cursor.carry = data.slice(lastNewline + 1)
      if (found) markActivity()
    } finally {
      await handle.close()
    }
  }

  function inspectPath(path: string, app: UsageApp | 'measurements') {
    return enqueue(path, () => readFileIncremental(path, app))
  }

  async function visitRoot(root: string, app: UsageApp) {
    try {
      for await (const entry of await opendir(root)) {
        if (closed) return
        const path = join(root, entry.name)
        if (entry.isDirectory()) await visitRoot(path, app)
        else if (entry.isFile() && matchesSessionFile(app, entry.name)) {
          try {
            const info = await stat(path)
            if (!cursors.has(path)) await primeCursor(path, app, info)
            if (info.mtimeMs >= startedAt) await inspectPath(path, app)
          } catch { /* File disappeared during discovery. */ }
        }
      }
    } catch { /* Root may not exist yet. */ }
  }

  async function handleSessionEvent(root: string, app: UsageApp, filename: string | Buffer | null) {
    if (closed) return
    const name = watchName(filename)
    if (!name) {
      await visitRoot(root, app)
      return
    }
    const path = resolve(root, name)
    const base = basename(path)
    if (matchesSessionFile(app, base)) {
      await inspectPath(path, app)
      return
    }
    try {
      const info = await stat(path)
      if (info.isDirectory()) await visitRoot(path, app)
    } catch { /* Ignore unrelated or vanished paths. */ }
  }

  function scheduleRetry(key: string, startWatch: () => void) {
    if (closed || retries.has(key)) return
    const timer = setTimeout(() => {
      retries.delete(key)
      if (!closed) startWatch()
    }, retryMs)
    timer.unref()
    retries.set(key, timer)
  }

  function attachWatcher(
    key: string,
    path: string,
    recursive: boolean,
    onEvent: (filename: string | Buffer | null) => void,
    retry: () => void,
  ) {
    if (closed || watchers.has(key)) return
    try {
      const watcher = watchFactory(path, { persistent: false, recursive }, (_eventType, filename) => {
        try { onEvent(filename) } catch { /* Keep the sidecar alive. */ }
      })
      watchers.set(key, watcher)
      watcher.on('error', () => {
        if (watchers.get(key) !== watcher) return
        try { watcher.close() } catch { /* Already closed. */ }
        watchers.delete(key)
        scheduleRetry(key, retry)
      })
    } catch {
      scheduleRetry(key, retry)
    }
  }

  async function startMeasurements() {
    try {
      await mkdir(usageDir, { recursive: true, mode: 0o700 })
    } catch { /* Watch retry covers a missing directory. */ }
    try {
      const info = await stat(measurements)
      if (!cursors.has(measurements)) await primeCursor(measurements, 'measurements', info)
      if (info.mtimeMs >= startedAt) await inspectPath(measurements, 'measurements')
    } catch { /* File may appear later. */ }
    attachWatcher('measurements', usageDir, false, (filename) => {
      const name = watchName(filename)
      if (name && name !== measurementName) return
      void inspectPath(measurements, 'measurements')
    }, () => { void startMeasurements() })
  }

  function startRoot(root: string, app: UsageApp) {
    const key = `root:${root}`
    attachWatcher(key, root, true, (filename) => { void handleSessionEvent(root, app, filename) }, () => startRoot(root, app))
    if (!watchers.has(key)) return
    void visitRoot(root, app)
  }

  return {
    start() {
      if (started || closed) return
      started = true
      startedAt = clock()
      void startMeasurements()
      for (const [root, app] of roots) startRoot(resolve(root), app)
    },
    stop() {
      closed = true
      started = false
      for (const watcher of watchers.values()) {
        try { watcher.close() } catch { /* Ignore close failures. */ }
      }
      watchers.clear()
      for (const timer of retries.values()) clearTimeout(timer)
      retries.clear()
      pending.clear()
    },
    latest() {
      return latestAt
    },
  }
}
