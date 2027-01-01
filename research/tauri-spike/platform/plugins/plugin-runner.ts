import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PluginRunMetrics } from '../../../../src/types/api'

export const PLUGIN_RUN_MODE = '--aio-plugin-run-v1'
export const PLUGIN_RUN_HOST_LIMIT_MS = 5_000
const MAX_TIMEOUT_MS = 4_000
const MIN_TIMEOUT_MS = 100
const MIN_MEMORY_BYTES = 4 << 20
const MAX_MEMORY_BYTES = 1 << 30
const DEFAULT_MEMORY_BYTES = 64 << 20
const MAX_ARGS = 32
const MAX_ARG_BYTES = 4_096
const MAX_READ_ONLY = 16
const MAX_PATH_BYTES = 32_768
const MAX_FRAME_BYTES = 256 * 1024
const MAX_RESULT_BYTES = 8 * 1024

const windowsExe = /^[a-z]:[\\/][^:*?"<>|\p{Cc}]+\.exe$/iu
const windowsAbsolute = /^[a-z]:[\\/][^:*?"<>|\p{Cc}]+$/iu

type Runner = (hostExe: string, request: ControlledRunRequest) => Promise<PluginRunMetrics>

export interface ControlledRunRequest {
  packageRoot: string
  entry: string
  args?: readonly string[]
  timeoutMs: number
  memoryBytes: number
  readOnlyPaths?: readonly string[]
  signal?: AbortSignal
}

export interface PluginExecutionTarget {
  id: string
  root: string
  entry: string
  args?: readonly string[]
  timeoutMs?: number
  memoryBytes?: number
  readOnlyPaths?: readonly string[]
}

export interface PluginExecutionConfig {
  hostExe?: string
  enabled?: boolean
  targets?: readonly PluginExecutionTarget[]
  platform?: NodeJS.Platform
  selfTest?: (signal: AbortSignal) => Promise<void>
  runner?: Runner
}

function byteLength(value: string) {
  return Buffer.byteLength(value, 'utf8')
}

export function validExecutionTargetId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9.-]{0,63}$/.test(value)
}

function validWindowsPath(value: string, maxBytes: number) {
  return windowsAbsolute.test(value) && byteLength(value) <= maxBytes && !value.includes('\0')
}

function validEntry(value: string) {
  if (!value || byteLength(value) > 1024 || /[\0\r\n]/.test(value) || value.startsWith('/') || value.startsWith('\\') || value.includes(':')) return false
  const parts = value.split(/[\\/]/)
  return parts.length > 0 && parts.every((part) => part !== '' && part !== '.' && part !== '..')
}

function validateRunRequest(request: ControlledRunRequest) {
  if (typeof request.timeoutMs !== 'number' || !Number.isInteger(request.timeoutMs) || request.timeoutMs < MIN_TIMEOUT_MS || request.timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError('Invalid plugin timeout')
  }
  if (typeof request.memoryBytes !== 'number' || !Number.isInteger(request.memoryBytes) || request.memoryBytes < MIN_MEMORY_BYTES || request.memoryBytes > MAX_MEMORY_BYTES) {
    throw new TypeError('Invalid plugin memory limit')
  }
  if (typeof request.packageRoot !== 'string' || !validWindowsPath(request.packageRoot, MAX_PATH_BYTES)) {
    throw new TypeError('Invalid plugin package root')
  }
  if (typeof request.entry !== 'string' || !validEntry(request.entry)) {
    throw new TypeError('Invalid plugin entry')
  }
  const args = request.args ?? []
  if (!Array.isArray(args) || args.length > MAX_ARGS) throw new TypeError('Invalid plugin arguments')
  for (const arg of args) {
    if (typeof arg !== 'string' || !arg || arg.includes('\0') || byteLength(arg) > MAX_ARG_BYTES) {
      throw new TypeError('Invalid plugin arguments')
    }
  }
  const readOnly = request.readOnlyPaths ?? []
  if (!Array.isArray(readOnly) || readOnly.length > MAX_READ_ONLY) {
    throw new TypeError('Invalid read-only paths')
  }
  for (const path of readOnly) {
    if (typeof path !== 'string' || !validWindowsPath(path, MAX_PATH_BYTES)) {
      throw new TypeError('Invalid read-only paths')
    }
  }
  return { args, readOnly }
}

function encodeFrame(request: ControlledRunRequest, args: readonly string[], readOnly: readonly string[]) {
  const entry = /^[a-z]:/iu.test(request.entry) || request.entry.startsWith('\\\\') ? request.entry : join(request.packageRoot, request.entry)
  const lines = [
    `RUN\t${request.timeoutMs}\t${request.memoryBytes}\t${args.length}\t${readOnly.length}`,
    Buffer.from(request.packageRoot, 'utf8').toString('hex'),
    Buffer.from(entry, 'utf8').toString('hex'),
    ...args.map((arg) => Buffer.from(arg, 'utf8').toString('hex')),
    ...readOnly.map((path) => Buffer.from(path, 'utf8').toString('hex')),
    '',
  ]
  const frame = lines.join('\n') + '\n'
  if (byteLength(frame) > MAX_FRAME_BYTES) throw new TypeError('Plugin request too large')
  return frame
}

function nonNegativeNumber(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function nonNegativeInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

const metricKeys = [
  'schemaVersion',
  'status',
  'exitCode',
  'durationMs',
  'prepareMs',
  'launchMs',
  'runMs',
  'cleanupMs',
  'peakCommitBytes',
  'outputBytes',
  'stdoutBytes',
  'stderrBytes',
  'eventCount',
] as const

export function parsePluginRunMetrics(line: string): PluginRunMetrics {
  if (!line.startsWith('RESULT ') || line.length > MAX_RESULT_BYTES || /[\r\n]/.test(line)) {
    throw Error('Invalid plugin execution result')
  }
  let data: unknown
  try {
    data = JSON.parse(line.slice('RESULT '.length))
  } catch {
    throw Error('Invalid plugin execution result')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid plugin execution result')
  const value = data as Record<string, unknown>
  const keys = Object.keys(value)
  if (keys.some((key) => !(metricKeys as readonly string[]).includes(key) && key !== 'error') || metricKeys.some((key) => !Object.hasOwn(value, key))) {
    throw Error('Invalid plugin execution result')
  }
  if (value.schemaVersion !== 1 || !['exited', 'timed_out', 'revoked', 'failed'].includes(String(value.status))) {
    throw Error('Invalid plugin execution result')
  }
  if (value.exitCode !== null && !nonNegativeInteger(value.exitCode)) throw Error('Invalid plugin execution result')
  for (const key of ['durationMs', 'prepareMs', 'launchMs', 'runMs', 'cleanupMs'] as const) {
    if (!nonNegativeNumber(value[key])) throw Error('Invalid plugin execution result')
  }
  for (const key of ['peakCommitBytes', 'outputBytes', 'stdoutBytes', 'stderrBytes', 'eventCount'] as const) {
    if (!nonNegativeInteger(value[key])) throw Error('Invalid plugin execution result')
  }
  if (value.outputBytes !== (value.stdoutBytes as number) + (value.stderrBytes as number)) {
    throw Error('Invalid plugin execution result')
  }
  if (value.error !== undefined && (typeof value.error !== 'string' || value.error.length > 1024)) {
    throw Error('Invalid plugin execution result')
  }
  return value as unknown as PluginRunMetrics
}

export function runControlledPlugin(hostExe: string, request: ControlledRunRequest): Promise<PluginRunMetrics> {
  if (process.platform !== 'win32') {
    return Promise.reject(Error('Plugin execution requires Windows AppContainer isolation'))
  }
  if (typeof hostExe !== 'string' || !windowsExe.test(hostExe)) {
    return Promise.reject(Error('Invalid plugin execution host'))
  }
  let frame: string
  try {
    const { args, readOnly } = validateRunRequest(request)
    frame = encodeFrame(request, args, readOnly)
  } catch (error) {
    return Promise.reject(error)
  }
  if (request.signal?.aborted) return Promise.reject(Error('Plugin execution revoked'))
  return new Promise((resolve, reject) => {
    const child = spawn(hostExe, [PLUGIN_RUN_MODE], {
      shell: false,
      windowsHide: true,
      stdio: 'pipe',
    })
    let failure: Error | undefined
    let closed = false
    let stdout = ''
    let stderr = ''
    let killTimer: NodeJS.Timeout | undefined
    let deadline: NodeJS.Timeout | undefined

    function cleanup() {
      clearTimeout(deadline)
      clearTimeout(killTimer)
      request.signal?.removeEventListener('abort', revoke)
    }
    function abortChild() {
      try {
        if (!child.stdin.writableEnded) child.stdin.write('CANCEL\n')
      } catch {
        // The pipe may already be closed by a failed host.
      }
      try {
        if (!child.stdin.writableEnded) child.stdin.end()
      } catch {
        // Keep cleanup best effort.
      }
    }
    function fail(message: string) {
      if (failure || closed) return
      failure = Error(message)
      cleanup()
      abortChild()
      killTimer = setTimeout(() => {
        if (!closed) {
          try {
            child.kill()
          } catch {
            // The host may have exited between the check and kill.
          }
        }
      }, 1_000)
      killTimer.unref?.()
      reject(failure)
    }
    function revoke() {
      // CANCEL lets the supervisor close the ProjectScope, reclaim the Job
      // tree and delete the per-run AppContainer profile before it reports.
      abortChild()
    }

    deadline = setTimeout(() => fail('Plugin execution timed out'), PLUGIN_RUN_HOST_LIMIT_MS)
    request.signal?.addEventListener('abort', revoke, { once: true })
    child.once('error', (error) => fail('Plugin execution failed: ' + error.message))
    child.stdin.on('error', () => undefined)
    child.stdout.on('error', () => fail('Plugin execution failed'))
    child.stderr.on('error', () => fail('Plugin execution failed'))
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4_096) stderr += chunk.toString('utf8').slice(0, 4_096 - stderr.length)
    })
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure || closed) return
      stdout += chunk.toString('latin1')
      if (stdout.length > MAX_RESULT_BYTES) fail('Plugin execution output exceeded the result limit')
    })
    child.once('close', (code, reason) => {
      closed = true
      cleanup()
      if (failure) return
      if (code !== 0 || reason) {
        const detail = stderr.trim().replace(/\s+/g, ' ').slice(0, 512)
        reject(Error('Plugin execution failed' + (detail ? ': ' + detail : '')))
        return
      }
      if (!stdout.endsWith('\n')) {
        reject(Error('Invalid plugin execution result'))
        return
      }
      const lines = stdout.slice(0, -1).split('\n')
      if (lines.length !== 1) {
        reject(Error('Invalid plugin execution result'))
        return
      }
      try {
        resolve(parsePluginRunMetrics(lines[0]))
      } catch (error) {
        reject(error)
      }
    })
    try {
      child.stdin.write(frame)
      if (request.signal?.aborted) revoke()
    } catch {
      fail('Plugin execution failed')
    }
  })
}

export async function loadPluginExecutionConfig(appDataRoot: string, hostExe: string | undefined, platform: NodeJS.Platform = process.platform): Promise<PluginExecutionConfig> {
  const disabled: PluginExecutionConfig = { hostExe, enabled: false, targets: [], platform }
  let raw: string
  try {
    raw = await readFile(join(appDataRoot, 'plugin-execution.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return disabled
    throw error
  }
  if (raw.length > 262_144) throw Error('Invalid plugin execution configuration')
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    throw Error('Invalid plugin execution configuration')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw Error('Invalid plugin execution configuration')
  }
  const config = data as Record<string, unknown>
  const keys = Object.keys(config)
  if (
    keys.some((key) => !['schemaVersion', 'enabled', 'targets'].includes(key)) ||
    !Object.hasOwn(config, 'schemaVersion') ||
    !Object.hasOwn(config, 'enabled') ||
    !Object.hasOwn(config, 'targets') ||
    config.schemaVersion !== 1 ||
    typeof config.enabled !== 'boolean' ||
    !Array.isArray(config.targets) ||
    config.targets.length > 64
  ) {
    throw Error('Invalid plugin execution configuration')
  }
  const seen = new Set<string>()
  const targets: PluginExecutionTarget[] = []
  for (const rawTarget of config.targets) {
    const target = normalizePluginExecutionTarget(rawTarget)
    if (seen.has(target.id)) throw Error('Invalid plugin execution configuration')
    seen.add(target.id)
    targets.push(target)
  }
  return { hostExe, enabled: config.enabled === true, targets, platform }
}

export function normalizePluginExecutionTarget(rawTarget: unknown): PluginExecutionTarget {
  if (!rawTarget || typeof rawTarget !== 'object' || Array.isArray(rawTarget)) {
    throw Error('Invalid plugin execution configuration')
  }
  const target = rawTarget as Record<string, unknown>
  const targetKeys = Object.keys(target)
  if (
    targetKeys.some((key) => !['id', 'root', 'entry', 'args', 'timeoutMs', 'memoryBytes', 'readOnlyPaths'].includes(key)) ||
    !Object.hasOwn(target, 'id') ||
    !Object.hasOwn(target, 'root') ||
    !Object.hasOwn(target, 'entry') ||
    !validExecutionTargetId(target.id) ||
    typeof target.root !== 'string' ||
    typeof target.entry !== 'string'
  ) {
    throw Error('Invalid plugin execution configuration')
  }
  const request: ControlledRunRequest = {
    packageRoot: target.root,
    entry: target.entry,
    args: target.args as readonly string[] | undefined,
    timeoutMs: target.timeoutMs === undefined ? MAX_TIMEOUT_MS : (target.timeoutMs as number),
    memoryBytes: target.memoryBytes === undefined ? DEFAULT_MEMORY_BYTES : (target.memoryBytes as number),
    readOnlyPaths: target.readOnlyPaths as readonly string[] | undefined,
  }
  const { args, readOnly } = validateRunRequest(request)
  return {
    id: target.id,
    root: request.packageRoot,
    entry: request.entry,
    ...(request.args === undefined ? {} : { args }),
    timeoutMs: request.timeoutMs,
    memoryBytes: request.memoryBytes,
    ...(request.readOnlyPaths === undefined ? {} : { readOnlyPaths: readOnly }),
  }
}
