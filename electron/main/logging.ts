import { appendFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { appendFile, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Single disk sink for the main process: every AncoderWork subsystem writes
 * through a `Logger` (or a scoped `child()` of one), never through raw
 * `console.*` or bespoke `appendFileSync` calls. This is what a user running
 * AncoderWork on their own machine exports and sends to a maintainer, so
 * every line is bounded and redacted before it ever reaches disk.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 }
const ROOT_SCOPE = 'app'
export const LOG_FILENAME = 'ancoderwork.log'
const MAX_MESSAGE_BYTES = 2 * 1024
const MAX_DETAIL_BYTES = 4 * 1024
const MAX_RING_RECORDS = 2_000
const ROTATE_BYTES = 2 * 1024 * 1024
/** Rotated files ancoderwork.1.log..ancoderwork.4.log, plus the live file: 5 files total. */
const MAX_ROTATED_FILES = 4
const FLUSH_DELAY_MS = 200

export interface LogRecord {
  ts: string
  level: LogLevel
  scope: string
  message: string
  detail?: string
}

export interface Logger {
  debug(message: string, detail?: Record<string, unknown>): void
  info(message: string, detail?: Record<string, unknown>): void
  warn(message: string, detail?: Record<string, unknown>): void
  error(message: string, detail?: Record<string, unknown>): void
  /** A scoped logger whose records are tagged for one subsystem, e.g. child('agent-rpc'). */
  child(scope: string): Logger
}

export interface AppLogger extends Logger {
  /** Waits for every write queued so far to land on disk. */
  flush(): Promise<void>
  /** Synchronous best-effort flush for crash and shutdown paths that cannot await. */
  flushSync(): void
  /** In-memory tail, newest last; a fallback when disk cannot be read. */
  recentRecords(): readonly LogRecord[]
  /** Existing log files on disk, oldest first, current file last. */
  files(): Array<{ path: string; bytes: number }>
  dispose(): void
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

const REDACTED = '[REDACTED]'
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi
const PROVIDER_KEY_PATTERN = /\bsk-(?:ant-)?[A-Za-z0-9_-]{10,}/g
const GITHUB_TOKEN_PATTERN = /\bgh[pousr]_[A-Za-z0-9]{20,}/g
const GITHUB_PAT_PATTERN = /\bgithub_pat_[A-Za-z0-9_]{20,}/g
const KEY_VALUE_SECRET_PATTERN = /\b(api[-_]?key|token|secret|password|passwd|authorization)(\s*[:=]\s*)["']?([^\s"',;]+)/gi
const URL_CREDENTIAL_PATTERN = /(\b\w+:\/\/)[^\s/@]+:[^\s/@]+@/g
// Neither dash nor slash is in the class, so UUIDs (runtime/session ids) and
// filesystem paths — the context that makes a log worth reading — survive,
// while long unprefixed hex/base64 runs are still caught. A base64 secret
// containing a slash is split here, but the prefixed-token and key=value
// patterns above are the primary net for real credentials.
const LONG_OPAQUE_PATTERN = /\b[A-Za-z0-9+_]{32,}\b/g

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

let homeDirPattern: RegExp | null = null
function homeDirRegex(): RegExp {
  if (!homeDirPattern) {
    const home = homedir()
    homeDirPattern = home ? new RegExp(escapeRegExp(home), 'g') : /(?!)/
  }
  return homeDirPattern
}

/** Pure and exported so it can be unit-tested directly against real secret shapes. */
export function redact(text: string): string {
  let result = text.replace(homeDirRegex(), '~')
  result = result.replace(BEARER_TOKEN_PATTERN, REDACTED)
  result = result.replace(PROVIDER_KEY_PATTERN, REDACTED)
  result = result.replace(GITHUB_TOKEN_PATTERN, REDACTED)
  result = result.replace(GITHUB_PAT_PATTERN, REDACTED)
  result = result.replace(KEY_VALUE_SECRET_PATTERN, (_match, key: string, separator: string) => `${key}${separator}${REDACTED}`)
  result = result.replace(URL_CREDENTIAL_PATTERN, (_match, scheme: string) => `${scheme}${REDACTED}@`)
  result = result.replace(LONG_OPAQUE_PATTERN, REDACTED)
  return result
}

// ---------------------------------------------------------------------------
// Bounded formatting
// ---------------------------------------------------------------------------

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let buf = Buffer.from(value, 'utf8').subarray(0, maxBytes)
  // Never split a multi-byte UTF-8 sequence: drop trailing continuation bytes.
  while (buf.length > 0 && (buf[buf.length - 1] & 0xc0) === 0x80) buf = buf.subarray(0, buf.length - 1)
  return `${buf.toString('utf8')}…[truncated]`
}

function safeStringify(value: unknown): string {
  try { return JSON.stringify(value) } catch { return '"[unserializable detail]"' }
}

function formatLine(record: LogRecord): string {
  const base = `[${record.ts}] ${record.level.toUpperCase()} ${record.scope}: ${record.message}`
  return `${record.detail ? `${base} ${record.detail}` : base}\n`
}

function resolveLevel(explicit?: LogLevel): LogLevel {
  if (explicit) return explicit
  const fromEnv = process.env.ANCODER_LOG_LEVEL?.toLowerCase()
  if (fromEnv === 'debug' || fromEnv === 'info' || fromEnv === 'warn' || fromEnv === 'error') return fromEnv
  return 'info'
}

// ---------------------------------------------------------------------------
// Rotation
// ---------------------------------------------------------------------------

function rotatedPath(directory: string, index: number): string {
  return join(directory, `ancoderwork.${index}.log`)
}

async function rotate(directory: string, logPath: string): Promise<void> {
  await rm(rotatedPath(directory, MAX_ROTATED_FILES), { force: true })
  for (let index = MAX_ROTATED_FILES - 1; index >= 1; index -= 1) {
    try { await rename(rotatedPath(directory, index), rotatedPath(directory, index + 1)) } catch { /* nothing to rotate at this slot */ }
  }
  try { await rename(logPath, rotatedPath(directory, 1)) } catch { /* current file may not exist yet */ }
}

function rotateSync(directory: string, logPath: string): void {
  try { rmSync(rotatedPath(directory, MAX_ROTATED_FILES), { force: true }) } catch { /* best effort */ }
  for (let index = MAX_ROTATED_FILES - 1; index >= 1; index -= 1) {
    try { renameSync(rotatedPath(directory, index), rotatedPath(directory, index + 1)) } catch { /* nothing to rotate at this slot */ }
  }
  try { renameSync(logPath, rotatedPath(directory, 1)) } catch { /* current file may not exist yet */ }
}

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

export function openLogger(options: { directory: string; level?: LogLevel }): AppLogger {
  const { directory } = options
  try { mkdirSync(directory, { recursive: true }) } catch { /* writes below fail closed if this did not work */ }
  const minLevel = LEVEL_ORDER[resolveLevel(options.level)]
  const logPath = join(directory, LOG_FILENAME)
  const ring: LogRecord[] = []
  let pendingText = ''
  let flushTimer: NodeJS.Timeout | null = null
  let writeQueue: Promise<void> = Promise.resolve()
  let disposed = false

  const pushRing = (record: LogRecord): void => {
    ring.push(record)
    if (ring.length > MAX_RING_RECORDS) ring.shift()
  }

  const flush = (): Promise<void> => {
    if (!pendingText) return writeQueue
    const text = pendingText
    pendingText = ''
    const bytes = Buffer.byteLength(text, 'utf8')
    const operation = writeQueue.catch(() => undefined).then(async () => {
      try {
        let currentBytes = 0
        try { currentBytes = (await stat(logPath)).size } catch { currentBytes = 0 }
        if (currentBytes > 0 && currentBytes + bytes > ROTATE_BYTES) await rotate(directory, logPath)
        await appendFile(logPath, text, 'utf8')
      } catch (error) {
        // The logger cannot log its own failure without risking recursion.
        process.stderr.write(`AncoderWork logger failed to write ${logPath}: ${error instanceof Error ? error.message : String(error)}\n`)
      }
    })
    writeQueue = operation
    return operation
  }

  const scheduleFlush = (): void => {
    if (flushTimer || disposed) return
    flushTimer = setTimeout(() => { flushTimer = null; void flush() }, FLUSH_DELAY_MS)
    flushTimer.unref?.()
  }

  const flushSync = (): void => {
    if (!pendingText) return
    const text = pendingText
    pendingText = ''
    try {
      let currentBytes = 0
      try { currentBytes = statSync(logPath).size } catch { currentBytes = 0 }
      if (currentBytes > 0 && currentBytes + Buffer.byteLength(text, 'utf8') > ROTATE_BYTES) rotateSync(directory, logPath)
      appendFileSync(logPath, text, 'utf8')
    } catch { /* the crash/shutdown path must never throw */ }
  }

  const write = (level: LogLevel, scope: string, message: string, detail?: Record<string, unknown>): void => {
    if (disposed || LEVEL_ORDER[level] < minLevel) return
    const record: LogRecord = {
      ts: new Date().toISOString(),
      level,
      scope,
      message: truncateUtf8(redact(message), MAX_MESSAGE_BYTES),
    }
    if (detail !== undefined) record.detail = truncateUtf8(redact(safeStringify(detail)), MAX_DETAIL_BYTES)
    pushRing(record)
    pendingText += formatLine(record)
    scheduleFlush()
  }

  const childScope = (parent: string, name: string): string => (parent === ROOT_SCOPE ? name : `${parent}:${name}`)

  const makeLogger = (scope: string): Logger => ({
    debug: (message, detail) => write('debug', scope, message, detail),
    info: (message, detail) => write('info', scope, message, detail),
    warn: (message, detail) => write('warn', scope, message, detail),
    error: (message, detail) => write('error', scope, message, detail),
    child: (name) => makeLogger(childScope(scope, name)),
  })

  const files = (): Array<{ path: string; bytes: number }> => {
    let names: string[]
    try { names = readdirSync(directory) } catch { return [] }
    const entries: Array<{ index: number; path: string; bytes: number }> = []
    for (const name of names) {
      const match = /^ancoderwork(?:\.(\d+))?\.log$/.exec(name)
      if (!match) continue
      const path = join(directory, name)
      let bytes = 0
      try { bytes = statSync(path).size } catch { continue }
      entries.push({ index: match[1] ? Number(match[1]) : 0, path, bytes })
    }
    // Higher rotation index is older; the live file (index 0) sorts last.
    entries.sort((a, b) => b.index - a.index)
    return entries.map(({ path, bytes }) => ({ path, bytes }))
  }

  return {
    ...makeLogger(ROOT_SCOPE),
    flush,
    flushSync,
    recentRecords: () => ring.slice(),
    files,
    dispose: () => {
      disposed = true
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
    },
  }
}

/** No-op default so subsystems can accept an optional `Logger` without a null check at every call site. */
export const noopLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => noopLogger,
}

/**
 * Mirrors third-party main-process console output (electron-updater, node-pty,
 * etc.) into the logger, in addition to the original console. AncoderWork's
 * own call sites should call the logger directly instead of console.*.
 */
export function bridgeConsole(logger: Logger): () => void {
  const original = { log: console.log, warn: console.warn, error: console.error }
  const stringifyArgs = (args: unknown[]): string => (
    args.map((arg) => (arg instanceof Error ? (arg.stack ?? arg.message) : typeof arg === 'string' ? arg : safeStringify(arg))).join(' ')
  )
  console.log = (...args: unknown[]) => { original.log(...args); logger.info(stringifyArgs(args)) }
  console.warn = (...args: unknown[]) => { original.warn(...args); logger.warn(stringifyArgs(args)) }
  console.error = (...args: unknown[]) => { original.error(...args); logger.error(stringifyArgs(args)) }
  return () => { console.log = original.log; console.warn = original.warn; console.error = original.error }
}
