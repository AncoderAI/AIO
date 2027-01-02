import { type ChildProcessByStdio, spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createServer } from 'node:net'
import type { Readable } from 'node:stream'

import type {
  LlmGatewayAutoSwitch,
  LlmGatewayAutoSwitchStatus,
  LlmGatewayAutoSwitchStrategy,
  LlmGatewayAutoGroups,
  LlmGatewayConfig,
  LlmGatewayDefaults,
  LlmGatewayGroupNameMode,
  LlmGatewayProbeRequest,
  LlmGatewayProbeResult,
  LlmGatewayStatus,
  LlmGatewayStrategy,
  LlmGatewayToken,
  LlmGatewayTraceEntries,
  LlmGatewayTraceEntry,
  LlmGatewayUpstream,
} from '../../../src/types/api'
import { withGatewayAutoGroups } from '../../../src/lib/gateway-auto-groups'
import {
  AUTO_SWITCH_DEFAULT_INTERVAL_SECONDS,
  AUTO_SWITCH_DEFAULT_WINDOW_MINUTES,
  AUTO_SWITCH_MAX_INTERVAL_SECONDS,
  AUTO_SWITCH_MAX_WINDOW_MINUTES,
  AUTO_SWITCH_MIN_INTERVAL_SECONDS,
  AUTO_SWITCH_MIN_WINDOW_MINUTES,
  planAutoSwitch,
} from '../../../src/lib/gateway-auto-switch'
import { DEFAULT_GATEWAY_PORT } from '../../../src/lib/gateway-defaults'
import { gatewayRouteCandidatesForAgent, openAiCompatibleBaseURL } from '../../../src/lib/gateway-agent-routes'

const CONFIG_LIMIT = 1024 * 1024
const TRACE_LIMIT = 4 * 1024 * 1024
const MAX_TRACE_ENTRIES = 500
const STDERR_LIMIT = 16 * 1024
const START_TIMEOUT_MS = 15_000
const PROBE_TIMEOUT_MS = 20_000
const RESTART_INITIAL_DELAY_MS = 2_000
const RESTART_MAX_DELAY_MS = 30_000
const RESTART_STABLE_MS = 30_000
const DEFAULT_TOKEN_ENV = 'AIO_GATEWAY_TOKEN'
const STRATEGIES: Readonly<Record<LlmGatewayStrategy, true>> = { order: true, rotate: true }
const AUTO_SWITCH_STRATEGIES: Readonly<Record<LlmGatewayAutoSwitchStrategy, true>> = { health: true, balanced: true, rotate: true }
const GROUP_NAME_MODES: Readonly<Record<LlmGatewayGroupNameMode, true>> = { off: true, own: true, on: true }
const DRIVERS: Readonly<Record<string, true>> = { 'openai-compatible': true, 'anthropic-compatible': true }
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]*$/
export const CLAUDE_TERMINAL_ROUTE = 'aio-claude-terminal'

export interface LlmGatewayRestartOptions {
  initialDelayMs?: number
  maxDelayMs?: number
  stableMs?: number
  onRestarted?: () => void | Promise<void>
}

/**
 * Tauri hands the sidecar its resource root as an extended-length Windows path
 * (`\\?\C:\...`). Node 24 cannot execute an entry script given that prefix:
 * it resolves the drive root and fails with EISDIR on `C:`. Normalize before
 * building paths that are handed to child Node processes.
 */
export function stripWindowsExtendedPath(value: string): string {
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`
  if (value.startsWith('\\\\?\\')) return value.slice(4)
  return value
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown, name: string, max = 4096): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new TypeError(`${name} must be a non-empty string`)
  return value
}

function optionalText(value: unknown, name: string, max = 4096): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  return text(value, name, max)
}

function optionalIdentifier(value: unknown, name: string, max = 128): string | undefined {
  const parsed = optionalText(value, name, max)
  if (parsed !== undefined && !ENV_NAME.test(parsed)) throw new TypeError(`${name} must be an environment variable name`)
  return parsed
}

function urlText(value: unknown, name: string): string {
  const raw = text(value, name)
  const parsed = new URL(raw)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new TypeError(`${name} must be an http or https URL`)
  if (parsed.username || parsed.password) throw new TypeError(`${name} must not contain credentials`)
  return raw
}

function portAvailable(port: number): Promise<boolean> {
  return new Promise((resolvePort) => {
    const server = createServer()
    server.once('error', () => resolvePort(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolvePort(true)))
  })
}

async function findFreePort(start: number): Promise<number> {
  for (let port = start; port <= 65535; port += 1) {
    if (await portAvailable(port)) return port
  }
  throw new Error('No free local port is available for the gateway')
}

/** The environment variable AIO uses for a key stored in the app config. */
export function gatewayKeyEnv(upstreamId: string): string {
  return `AIO_GATEWAY_KEY_${upstreamId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`
}

function upstream(value: unknown, index: number): LlmGatewayUpstream {
  if (!record(value)) throw new TypeError(`upstreams[${index}] must be an object`)
  const id = text(value.id, `upstreams[${index}].id`, 128)
  if (!PROVIDER_ID.test(id)) throw new TypeError(`upstreams[${index}].id must match ${PROVIDER_ID}`)
  const driver = optionalText(value.driver, `upstreams[${index}].driver`, 64)
  if (driver !== undefined && !DRIVERS[driver]) throw new TypeError(`upstreams[${index}].driver must be openai-compatible or anthropic-compatible`)
  const models = value.models
  if (models !== undefined && (!Array.isArray(models) || models.some((model) => typeof model !== 'string' || !model.trim()))) {
    throw new TypeError(`upstreams[${index}].models must be a list of model ids`)
  }
  const apiKey = optionalText(value.apiKey, `upstreams[${index}].apiKey`, 16_384)
  const apiKeyEnv = optionalIdentifier(value.apiKeyEnv, `upstreams[${index}].apiKeyEnv`, 128)
  if (apiKey !== undefined && apiKey.length < 8) throw new TypeError(`upstreams[${index}].apiKey looks too short`)
  return {
    id,
    baseURL: urlText(value.baseURL, `upstreams[${index}].baseURL`),
    ...(driver ? { driver } : {}),
    ...(optionalText(value.label, `upstreams[${index}].label`, 128) ? { label: value.label as string } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
    ...(Array.isArray(models) ? { models: [...new Set((models as string[]).map((model) => model.trim()).filter(Boolean))] } : {}),
  }
}

function routeCandidates(value: unknown, name: string, providerIds: ReadonlySet<string>): Array<{ provider: string; model: string }> {
  if (!Array.isArray(value) || !value.length) throw new TypeError(`routes.${name} must be a non-empty list`)
  return value.map((candidate, index) => {
    if (!record(candidate)) throw new TypeError(`routes.${name}[${index}] must be an object`)
    const provider = text(candidate.provider, `routes.${name}[${index}].provider`, 128)
    if (!providerIds.has(provider)) throw new TypeError(`routes.${name}[${index}].provider is not a configured provider`)
    return {
      provider,
      model: text(candidate.model, `routes.${name}[${index}].model`, 256),
    }
  })
}

function gatewayDefaults(value: unknown): LlmGatewayDefaults | undefined {
  if (value === undefined || value === null) return undefined
  if (!record(value)) throw new TypeError('defaults must be an object')
  const sink = value.sink
  if (sink !== undefined && typeof sink !== 'boolean') throw new TypeError('defaults.sink must be true or false')
  const firstToken = value.firstToken
  if (firstToken !== undefined && (typeof firstToken !== 'number' || !Number.isSafeInteger(firstToken) || firstToken < 0 || firstToken > 3600)) {
    throw new TypeError('defaults.firstToken must be a number of seconds from 0 to 3600')
  }
  const patience = value.patience
  if (patience !== undefined && (typeof patience !== 'number' || !Number.isSafeInteger(patience) || patience < -1 || patience > 3600)) {
    throw new TypeError('defaults.patience must be -1 or a number of seconds from 0 to 3600')
  }
  return {
    ...(typeof sink === 'boolean' ? { sink } : {}),
    ...(typeof firstToken === 'number' ? { firstToken } : {}),
    ...(typeof patience === 'number' ? { patience } : {}),
  }
}

function gatewayAutoGroups(value: unknown): LlmGatewayAutoGroups | undefined {
  if (value === undefined || value === null) return undefined
  if (!record(value)) throw new TypeError('autoGroups must be an object')
  const enabled = value.enabled
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new TypeError('autoGroups.enabled must be true or false')
  const exclude = value.exclude
  if (exclude !== undefined && (!Array.isArray(exclude) || exclude.some((id) => typeof id !== 'string' || !id.trim()))) {
    throw new TypeError('autoGroups.exclude must be a list of provider ids')
  }
  return {
    ...(typeof enabled === 'boolean' ? { enabled } : {}),
    ...(Array.isArray(exclude) ? { exclude: [...new Set(exclude as string[])] } : {}),
  }
}
function gatewayAutoSwitch(value: unknown): LlmGatewayAutoSwitch | undefined {
  if (value === undefined || value === null) return undefined
  if (!record(value)) throw new TypeError('autoSwitch must be an object')
  if (typeof value.enabled !== 'boolean') throw new TypeError('autoSwitch.enabled must be true or false')
  const strategy = value.strategy ?? 'balanced'
  if (typeof strategy !== 'string' || !AUTO_SWITCH_STRATEGIES[strategy as LlmGatewayAutoSwitchStrategy]) {
    throw new TypeError('autoSwitch.strategy must be health, balanced or rotate')
  }
  const intervalSeconds = value.intervalSeconds ?? AUTO_SWITCH_DEFAULT_INTERVAL_SECONDS
  if (typeof intervalSeconds !== 'number' || !Number.isSafeInteger(intervalSeconds)
    || intervalSeconds < AUTO_SWITCH_MIN_INTERVAL_SECONDS || intervalSeconds > AUTO_SWITCH_MAX_INTERVAL_SECONDS) {
    throw new TypeError(`autoSwitch.intervalSeconds must be an integer from ${AUTO_SWITCH_MIN_INTERVAL_SECONDS} to ${AUTO_SWITCH_MAX_INTERVAL_SECONDS}`)
  }
  const windowMinutes = value.windowMinutes ?? AUTO_SWITCH_DEFAULT_WINDOW_MINUTES
  if (typeof windowMinutes !== 'number' || !Number.isSafeInteger(windowMinutes)
    || windowMinutes < AUTO_SWITCH_MIN_WINDOW_MINUTES || windowMinutes > AUTO_SWITCH_MAX_WINDOW_MINUTES) {
    throw new TypeError(`autoSwitch.windowMinutes must be an integer from ${AUTO_SWITCH_MIN_WINDOW_MINUTES} to ${AUTO_SWITCH_MAX_WINDOW_MINUTES}`)
  }
  return { enabled: value.enabled, strategy: strategy as LlmGatewayAutoSwitchStrategy, intervalSeconds, windowMinutes }
}

export function validateGatewayConfig(value: unknown): LlmGatewayConfig {
  if (!record(value)) throw new TypeError('Gateway config must be an object')
  if (!Array.isArray(value.upstreams)) throw new TypeError('Gateway config requires upstreams')
  if (!record(value.routes)) throw new TypeError('Gateway config requires routes')
  const ids = new Set<string>()
  const keyEnvs = new Set<string>()
  const upstreams = value.upstreams.map((entry, index) => {
    const parsed = upstream(entry, index)
    if (ids.has(parsed.id)) throw new TypeError(`Duplicate upstream id: ${parsed.id}`)
    ids.add(parsed.id)
    if (parsed.apiKey) {
      const keyEnv = gatewayKeyEnv(parsed.id)
      if (keyEnvs.has(keyEnv)) throw new TypeError(`Provider id ${parsed.id} collides with another provider's key variable`)
      keyEnvs.add(keyEnv)
    }
    return parsed
  })
  const routes: Record<string, Array<{ provider: string; model: string }>> = {}
  for (const [name, candidates] of Object.entries(value.routes)) {
    if (!name.trim() || name.length > 256) throw new TypeError('Route names must be non-empty')
    if (name === CLAUDE_TERMINAL_ROUTE) throw new TypeError(`Route name ${name} is reserved for Claude Code terminals`)
    routes[name] = routeCandidates(candidates, name, ids)
  }
  const token = optionalText(value.token, 'token', 4096)
  if (token !== undefined && !/^[A-Za-z0-9_-]{16,}$/.test(token)) throw new TypeError('token must be at least 16 URL-safe characters')
  const port = value.port
  if (port !== undefined && (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 0 || port > 65535)) {
    throw new TypeError('Gateway port must be an integer from 1 to 65535')
  }
  // Older configs stored 0 to mean "pick a free port"; the gateway keeps a
  // stable listen port instead.
  const listenPort = port === undefined || port === 0 ? DEFAULT_GATEWAY_PORT : port
  const strategy = optionalText(value.strategy, 'strategy', 64)
  if (strategy !== undefined && !STRATEGIES[strategy as LlmGatewayStrategy]) throw new TypeError('strategy must be order or rotate')
  const groupNames = optionalText(value.groupNames, 'groupNames', 16)
  if (groupNames !== undefined && !GROUP_NAME_MODES[groupNames as LlmGatewayGroupNameMode]) throw new TypeError('groupNames must be off, own or on')
  const autoSwitch = gatewayAutoSwitch(value.autoSwitch)
  return {
    ...(optionalIdentifier(value.tokenEnv, 'tokenEnv', 128) ? { tokenEnv: value.tokenEnv as string } : {}),
    ...(token !== undefined ? { token } : {}),
    port: listenPort,
    ...(strategy !== undefined ? { strategy: strategy as LlmGatewayStrategy } : {}),
    ...(groupNames !== undefined ? { groupNames: groupNames as LlmGatewayGroupNameMode } : {}),
    ...(gatewayAutoGroups(value.autoGroups) ? { autoGroups: value.autoGroups as LlmGatewayAutoGroups } : {}),
    ...(gatewayDefaults(value.defaults) ? { defaults: value.defaults as LlmGatewayDefaults } : {}),
    ...(autoSwitch ? { autoSwitch } : {}),
    upstreams,
    routes,
  }
}

/**
 * Drops route candidates whose provider is no longer configured. Older builds
 * allowed such references; a removed provider must not make the panel unopenable.
 */
function migrateUpstream(value: unknown): unknown {
  if (!record(value) || typeof value.baseURL !== 'string') return value
  const driver = value.driver
  if (driver !== 'openai-compatible' && driver !== 'anthropic-compatible') return value
  let url: URL
  try { url = new URL(value.baseURL) } catch { return value }
  if (url.hostname.toLowerCase() !== 'api.deepseek.com') return value
  const path = url.pathname.replace(/\/+$/, '')
  if (driver === 'openai-compatible' && path === '/anthropic') {
    return { ...value, baseURL: 'https://api.deepseek.com/v1' }
  }
  if (driver === 'anthropic-compatible' && (path === '' || path === '/v1')) {
    return { ...value, baseURL: 'https://api.deepseek.com/anthropic' }
  }
  return value
}

export function migrateGatewayConfig(value: unknown): unknown {
  if (!record(value) || !Array.isArray(value.upstreams) || !record(value.routes)) return value
  const upstreams = value.upstreams.map(migrateUpstream)
  const ids = new Set(upstreams.flatMap((upstream) => record(upstream) && typeof upstream.id === 'string' ? [upstream.id] : []))
  const routes = Object.fromEntries(Object.entries(value.routes).flatMap(([name, candidates]) => {
    const kept = Array.isArray(candidates)
      ? candidates.filter((candidate) => record(candidate)
        && typeof candidate.provider === 'string' && ids.has(candidate.provider)
        && typeof candidate.model === 'string' && candidate.model.trim())
      : []
    return kept.length ? [[name, kept]] : []
  }))
  const port = value.port === 0 || value.port === undefined ? DEFAULT_GATEWAY_PORT : value.port
  return { ...value, upstreams, routes, port }
}

function traceEntry(value: unknown): LlmGatewayTraceEntry | undefined {
  if (!record(value)) return undefined
  if (!Number.isSafeInteger(value.seq) || !Number.isSafeInteger(value.routeId)) return undefined
  return {
    seq: value.seq as number,
    routeId: value.routeId as number,
    at: typeof value.at === 'string' ? value.at : '',
    model: typeof value.model === 'string' ? value.model : '',
    dialect: typeof value.dialect === 'string' ? value.dialect : '',
    provider: typeof value.provider === 'string' ? value.provider : '',
    candidateModel: typeof value.candidateModel === 'string' ? value.candidateModel : '',
    attempt: Number.isSafeInteger(value.attempt) ? (value.attempt as number) : 0,
    outcome: typeof value.outcome === 'string' ? value.outcome : 'unknown',
    ...(typeof value.error === 'string' ? { error: value.error } : {}),
    ...(typeof value.kind === 'string' ? { kind: value.kind } : {}),
  }
}

/** Config sent to the bundled runtime: stored keys become environment variable references. */
export function runtimeGatewayConfig(config: LlmGatewayConfig, claudeRoute?: string): { config: LlmGatewayConfig & { groupDefaults?: LlmGatewayDefaults }; env: Record<string, string> } {
  const env: Record<string, string> = {}
  const upstreams = config.upstreams.map((upstream) => {
    const { apiKey, ...rest } = upstream
    const mirror = upstream.driver === 'anthropic-compatible' ? openAiCompatibleBaseURL(upstream.baseURL) : undefined
    const row = { ...rest, ...(mirror ? { openaiBaseURL: mirror } : {}) }
    if (apiKey) {
      const keyEnv = gatewayKeyEnv(upstream.id)
      env[keyEnv] = apiKey
      return { ...row, apiKeyEnv: keyEnv }
    }
    return row
  })
  const base = { ...config }
  delete base.autoSwitch
  const served = withGatewayAutoGroups({ ...base, tokenEnv: base.tokenEnv ?? DEFAULT_TOKEN_ENV, upstreams })
  const candidates = claudeRoute && served.routes[claudeRoute]
  const claudeCandidates = candidates ? gatewayRouteCandidatesForAgent(config, candidates, 'claude') : []
  if (claudeCandidates.length) served.routes = { ...served.routes, [CLAUDE_TERMINAL_ROUTE]: claudeCandidates }
  return { config: { ...served, ...(config.defaults ? { groupDefaults: config.defaults } : {}) }, env }
}

function keyFingerprint(config: LlmGatewayConfig | undefined): string {
  return JSON.stringify((config?.upstreams ?? []).map((upstream) => [upstream.id, upstream.apiKey ?? null, upstream.apiKeyEnv ?? null]))
}

function modelIds(value: unknown): string[] {
  const rows = Array.isArray(value)
    ? value
    : record(value) && Array.isArray(value.data)
      ? value.data
      : record(value) && Array.isArray(value.models)
        ? value.models
        : []
  const ids = new Set<string>()
  for (const row of rows) {
    if (typeof row === 'string') ids.add(row)
    else if (record(row) && typeof row.id === 'string') ids.add(row.id)
  }
  return [...ids].sort((left, right) => left.localeCompare(right))
}

/**
 * Owns the standalone `aio gateway` process and the config/trace files a UI
 * edits and reads. The bundled runtime remains the component that validates routing
 * config against AIO's built-in drivers and applies it; AIO keeps provider presets, keys
 * and the compiled runtime config.
 */
export class LlmGatewayService {
  readonly configPath: string
  readonly runtimeConfigPath: string
  readonly tracePath: string
  #resourceRoot: string
  #child?: ChildProcessByStdio<null, Readable, Readable>
  #status: LlmGatewayStatus
  #config?: LlmGatewayConfig
  #generatedToken?: string
  #tokenEnv?: string
  #configuredPort = 0
  #stderr = ''
  #listeners = new Set<(status: LlmGatewayStatus) => void>()
  #autoTimer?: ReturnType<typeof setInterval>
  #autoBusy = false
  #autoTick = 0
  #autoLastRunAt?: number
  #autoLastChangeAt?: number
  #autoLastChanged: string[] = []
  #autoError?: string
  #desired = false
  #disposed = false
  #intent = 0
  #restartTimer?: ReturnType<typeof setTimeout>
  #stableTimer?: ReturnType<typeof setTimeout>
  #restartAttempt = 0
  readonly #restartInitialDelayMs: number
  readonly #restartMaxDelayMs: number
  readonly #restartStableMs: number
  readonly #onRestarted?: () => void | Promise<void>

  constructor(appDataPath: string, resourceRoot: string, private readonly claudeRoute?: () => Promise<string | undefined>, restart: LlmGatewayRestartOptions = {}) {
    const appData = stripWindowsExtendedPath(appDataPath)
    const resources = stripWindowsExtendedPath(resourceRoot)
    if (!isAbsolute(appData) || !isAbsolute(resources)) throw new TypeError('Gateway paths must be absolute')
    this.#restartInitialDelayMs = Math.max(0, restart.initialDelayMs ?? RESTART_INITIAL_DELAY_MS)
    this.#restartMaxDelayMs = Math.max(this.#restartInitialDelayMs, restart.maxDelayMs ?? RESTART_MAX_DELAY_MS)
    this.#restartStableMs = Math.max(0, restart.stableMs ?? RESTART_STABLE_MS)
    this.#onRestarted = restart.onRestarted
    this.#resourceRoot = resources
    this.configPath = resolve(appData, 'llm-gateway.json')
    this.runtimeConfigPath = resolve(appData, 'llm-gateway.runtime.json')
    this.tracePath = resolve(appData, 'llm-gateway-trace.jsonl')
    const runtime = this.#gatewayRuntime()
    this.#status = {
      phase: 'stopped',
      configPath: this.configPath,
      runtimeConfigPath: this.runtimeConfigPath,
      tracePath: this.tracePath,
      tokenEnv: DEFAULT_TOKEN_ENV,
      tokenReady: Boolean(process.env[DEFAULT_TOKEN_ENV]),
      tokenSource: process.env[DEFAULT_TOKEN_ENV] ? 'environment' : 'none',
      restartRequired: false,
      credentials: {},
      sdkAvailable: this.#runtimeAvailable(),
      sdkPath: runtime,
    }
  }

  status(): LlmGatewayStatus {
    const runtime = this.#gatewayRuntime()
    const autoSwitch = this.#autoSwitchStatus()
    return {
      ...this.#status,
      configPath: this.configPath,
      runtimeConfigPath: this.runtimeConfigPath,
      tracePath: this.tracePath,
      credentials: this.#credentials(this.#config),
      sdkAvailable: this.#runtimeAvailable(),
      sdkPath: runtime,
      ...(autoSwitch ? { autoSwitch } : {}),
    }
  }

  async config(): Promise<LlmGatewayConfig> {
    return structuredClone(await this.#loadConfig())
  }

  async saveConfig(value: unknown): Promise<LlmGatewayConfig> {
    const config = validateGatewayConfig(value)
    const previous = this.#config
    await this.#writeConfig(config)
    await this.#writeRuntimeConfig(config)
    this.#config = config
    this.#syncAutoSwitch()
    const tokenEnv = config.tokenEnv ?? DEFAULT_TOKEN_ENV
    const nextPort = config.port ?? DEFAULT_GATEWAY_PORT
    const keysChanged = keyFingerprint(previous) !== keyFingerprint(config)
    const restricted = this.#status.phase === 'running'
      && (tokenEnv !== this.#tokenEnv || nextPort !== this.#configuredPort || keysChanged)
    this.#setStatus({ ...this.#status, tokenEnv, restartRequired: this.#status.restartRequired || restricted })
    return structuredClone(config)
  }

  async start(): Promise<LlmGatewayStatus> {
    if (this.#status.phase === 'running' || this.#status.phase === 'starting') return this.status()
    const intent = ++this.#intent
    this.#clearRestartTimer()
    let config = await this.#loadConfig()
    if (!config.upstreams.length) throw new Error('Add at least one provider before starting the gateway')
    if (!Object.keys(withGatewayAutoGroups(config).routes).length) throw new Error('Add at least one routing group before starting the gateway')
    if (this.#intent !== intent) return this.status()
    const preferredPort = config.port ?? DEFAULT_GATEWAY_PORT
    let portFallbackFrom: number | undefined
    if (preferredPort > 0 && !(await portAvailable(preferredPort))) {
      const fallback = await findFreePort(preferredPort + 1)
      if (this.#intent !== intent) return this.status()
      config = { ...config, port: fallback }
      portFallbackFrom = preferredPort
      this.#config = config
      await this.#writeConfig(config)
    }
    if (this.#intent !== intent) return this.status()
    const { env: keyEnv } = runtimeGatewayConfig(config)
    const runtime = this.#gatewayRuntime()
    if (!this.#runtimeAvailable()) throw new Error('AIO gateway runtime was not found')
    await this.#writeRuntimeConfig(config)
    const tokenEnv = config.tokenEnv ?? DEFAULT_TOKEN_ENV
    let token = process.env[tokenEnv] ?? config.token
    if (!token) {
      token = randomBytes(24).toString('base64url')
      this.#config = { ...config, token }
      await this.#writeConfig(this.#config)
      this.#generatedToken = token
    }
    if (this.#intent !== intent || this.#disposed) return this.status()
    this.#tokenEnv = tokenEnv
    this.#configuredPort = config.port ?? DEFAULT_GATEWAY_PORT
    this.#stderr = ''
    this.#clearStableTimer()
    this.#setStatus({
      ...this.#status,
      phase: 'starting',
      error: undefined,
      tokenEnv,
      tokenReady: true,
      tokenSource: process.env[tokenEnv] ? 'environment' : 'generated',
      restartRequired: false,
      portFallbackFrom,
    })
    // Optional even when an older sidecar lacks the observer.
    const observer = pathToFileURL(join(__dirname, 'gateway-usage.cjs')).href
    const preload = `await import(${JSON.stringify(observer)}).catch(() => {})`
    const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, runtime, 'gateway', '--config', this.runtimeConfigPath, '--routing-trace', this.tracePath, '--watch-config'], {
      cwd: this.#resourceRoot,
      env: { ...process.env, ...keyEnv, [tokenEnv]: token, AIO_GATEWAY_PARENT_PID: String(process.pid) },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.#child = child
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-STDERR_LIMIT)
    })
    child.once('exit', (code, signal) => {
      if (this.#child !== child) return
      this.#child = undefined
      this.#stopAutoSwitch()
      this.#clearStableTimer()
      const failed = this.#status.phase === 'starting'
      this.#setStatus({
        ...this.#status,
        phase: failed ? 'failed' : 'stopped',
        url: undefined,
        pid: undefined,
        port: undefined,
        startedAt: undefined,
        error: failed
          ? this.#stderr.trim() || `Gateway exited before it was ready (${signal ?? code ?? 'unknown'})`
          : `Gateway exited unexpectedly (${signal ?? code ?? 'unknown'})`,
      })
      if (this.#desired && !this.#disposed) this.#scheduleRestart()
    })
    const address = await this.#readAddress(child).catch(async (error) => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill()
        await new Promise<void>((resolveExit) => {
          const timer = setTimeout(resolveExit, 3_000)
          timer.unref?.()
          child.once('exit', () => {
            clearTimeout(timer)
            resolveExit()
          })
        })
      }
      throw error
    })
    if (this.#intent !== intent || this.#disposed) {
      if (this.#child === child) {
        this.#child = undefined
        child.kill()
      }
      return this.status()
    }
    this.#desired = true
    this.#setStatus({
      ...this.#status,
      phase: 'running',
      url: address.url,
      port: address.port,
      pid: child.pid,
      startedAt: Date.now(),
      error: undefined,
    })
    this.#scheduleStableReset()
    this.#syncAutoSwitch()
    return this.status()
  }

  async stop(): Promise<LlmGatewayStatus> {
    this.#desired = false
    this.#intent += 1
    this.#clearRestartTimer()
    this.#clearStableTimer()
    this.#restartAttempt = 0
    const child = this.#child
    this.#stopAutoSwitch()
    if (child) {
      this.#child = undefined
      child.kill()
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(resolveExit, 3_000)
        timer.unref?.()
        child.once('exit', () => {
          clearTimeout(timer)
          resolveExit()
        })
      })
    }
    this.#generatedToken = undefined
    this.#setStatus({ ...this.#status, phase: 'stopped', url: undefined, port: undefined, pid: undefined, startedAt: undefined, error: undefined, restartRequired: false, portFallbackFrom: undefined })
    return this.status()
  }

  async token(): Promise<LlmGatewayToken> {
    const tokenEnv = this.#status.tokenEnv
    const environment = process.env[tokenEnv]
    if (environment) return { tokenEnv, source: 'environment', value: environment }
    if (this.#generatedToken) return { tokenEnv, source: 'generated', value: this.#generatedToken }
    if (this.#config?.token) return { tokenEnv, source: 'generated', value: this.#config.token }
    return { tokenEnv, source: 'none' }
  }

  async trace(afterSeq = 0): Promise<LlmGatewayTraceEntries> {
    const info = await stat(this.tracePath).catch(() => undefined)
    if (!info?.isFile()) return { entries: [], cursor: afterSeq }
    if (info.size > TRACE_LIMIT) {
      return { entries: [], cursor: Math.max(0, afterSeq), truncated: true }
    }
    let lines: string[]
    try {
      lines = (await readFile(this.tracePath, 'utf8')).split('\n')
    } catch {
      return { entries: [], cursor: afterSeq }
    }
    const entries: LlmGatewayTraceEntry[] = []
    let cursor = afterSeq
    for (const line of lines) {
      if (!line.trim()) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      const entry = traceEntry(parsed)
      if (!entry) continue
      if (entry.seq <= afterSeq) continue
      cursor = Math.max(cursor, entry.seq)
      entries.push(entry)
    }
    const bounded = entries.slice(-MAX_TRACE_ENTRIES)
    return { entries: bounded, cursor, ...(entries.length > bounded.length ? { truncated: true } : {}) }
  }

  async clearTrace(): Promise<boolean> {
    try {
      await unlink(this.tracePath)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false
      throw error
    }
  }

  /** Asks an OpenAI- or Anthropic-compatible provider which models it serves. */
  async probeModels(request: LlmGatewayProbeRequest): Promise<LlmGatewayProbeResult> {
    if (!record(request)) throw new TypeError('Model probe request must be an object')
    const baseURL = urlText(request.baseURL, 'baseURL')
    const driver = optionalText(request.driver, 'driver', 64) ?? 'openai-compatible'
    if (!DRIVERS[driver]) throw new TypeError('driver must be openai-compatible or anthropic-compatible')
    const stored = optionalText(request.apiKey, 'apiKey', 16_384)
    const apiKeyEnv = optionalIdentifier(request.apiKeyEnv, 'apiKeyEnv', 128)
    const key = stored ?? (apiKeyEnv ? process.env[apiKeyEnv] : undefined)
    const endpoint = new URL(baseURL.endsWith('/') ? `${baseURL}models` : `${baseURL}/models`)
    const headers: Record<string, string> = { accept: 'application/json' }
    if (key) {
      if (driver === 'anthropic-compatible') {
        headers['x-api-key'] = key
        headers['anthropic-version'] = '2023-06-01'
      } else {
        headers.authorization = `Bearer ${key}`
      }
    }
    let response: Response
    try {
      response = await fetch(endpoint, {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      })
    } catch (error) {
      throw new Error(`Could not reach ${endpoint.origin}: ${(error as Error).message}`)
    }
    if (!response.ok) {
      const body = (await response.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 240)
      throw new Error(`${endpoint.origin} answered HTTP ${response.status}${body ? `: ${body}` : ''}`)
    }
    const payload = await response.json().catch(() => undefined)
    const models = modelIds(payload)
    return { models, ...(models.length ? {} : { empty: true }) }
  }

  onChanged(listener: (status: LlmGatewayStatus) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    this.#desired = false
    this.#intent += 1
    this.#clearRestartTimer()
    this.#clearStableTimer()
    await this.stop()
    this.#listeners.clear()
  }

  #clearRestartTimer(): void {
    if (this.#restartTimer) clearTimeout(this.#restartTimer)
    this.#restartTimer = undefined
  }

  #clearStableTimer(): void {
    if (this.#stableTimer) clearTimeout(this.#stableTimer)
    this.#stableTimer = undefined
  }

  #scheduleStableReset(): void {
    this.#clearStableTimer()
    if (this.#restartStableMs <= 0) {
      this.#restartAttempt = 0
      return
    }
    this.#stableTimer = setTimeout(() => {
      this.#stableTimer = undefined
      if (this.#status.phase === 'running') this.#restartAttempt = 0
    }, this.#restartStableMs)
    this.#stableTimer.unref?.()
  }

  #scheduleRestart(): void {
    if (!this.#desired || this.#disposed || this.#restartTimer) return
    if (this.#status.phase === 'running' || this.#status.phase === 'starting') return
    const exponent = Math.min(this.#restartAttempt, 16)
    const delay = Math.min(this.#restartMaxDelayMs, this.#restartInitialDelayMs * 2 ** exponent)
    this.#restartAttempt += 1
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = undefined
      void this.#restartAfterExit()
    }, delay)
    this.#restartTimer.unref?.()
  }

  async #restartAfterExit(): Promise<void> {
    if (!this.#desired || this.#disposed) return
    if (this.#status.phase === 'running' || this.#status.phase === 'starting') return
    try {
      const status = await this.start()
      if (!this.#desired || this.#disposed || status.phase !== 'running') return
      try {
        await this.#onRestarted?.()
      } catch {
        /* A restart hook cannot break gateway supervision. */
      }
    } catch (error) {
      if (!this.#desired || this.#disposed) return
      const message = error instanceof Error ? error.message : String(error)
      if (/^Add at least one (provider|routing group)/.test(message)) {
        this.#desired = false
        return
      }
      this.#scheduleRestart()
    }
  }

  #autoSwitchStatus(): LlmGatewayAutoSwitchStatus | undefined {
    const settings = this.#config?.autoSwitch
    if (!settings) return undefined
    return {
      enabled: settings.enabled,
      strategy: settings.strategy,
      ...(this.#autoLastRunAt ? { lastRunAt: this.#autoLastRunAt } : {}),
      ...(this.#autoLastChangeAt ? { lastChangeAt: this.#autoLastChangeAt } : {}),
      ...(this.#autoLastChanged.length ? { changed: [...this.#autoLastChanged] } : {}),
      ...(this.#autoError ? { error: this.#autoError } : {}),
    }
  }

  #stopAutoSwitch(): void {
    if (this.#autoTimer) clearInterval(this.#autoTimer)
    this.#autoTimer = undefined
  }

  #syncAutoSwitch(): void {
    this.#stopAutoSwitch()
    const settings = this.#config?.autoSwitch
    if (!settings?.enabled || this.#status.phase !== 'running') return
    const seconds = Math.min(
      AUTO_SWITCH_MAX_INTERVAL_SECONDS,
      Math.max(AUTO_SWITCH_MIN_INTERVAL_SECONDS, settings.intervalSeconds ?? AUTO_SWITCH_DEFAULT_INTERVAL_SECONDS),
    )
    this.#autoTimer = setInterval(() => { void this.#runAutoSwitch() }, seconds * 1_000)
    this.#autoTimer.unref?.()
    void this.#runAutoSwitch()
  }

  async #runAutoSwitch(): Promise<void> {
    if (this.#autoBusy || this.#status.phase !== 'running') return
    const config = this.#config
    if (!config?.autoSwitch?.enabled) return
    this.#autoBusy = true
    try {
      const { entries } = await this.trace(0)
      const claudeRoute = await this.claudeRoute?.()
      // A save or restart during the read wins; its config or loop owns the next run.
      if (this.#config !== config || this.#status.phase !== 'running') return
      const routeEntries = claudeRoute ? entries.map((entry) =>
        entry.model === CLAUDE_TERMINAL_ROUTE ? { ...entry, model: claudeRoute } : entry) : entries
      const plan = planAutoSwitch(config, routeEntries, { now: Date.now(), tick: this.#autoTick++ })
      this.#autoLastRunAt = Date.now()
      this.#autoLastChanged = plan.changed
      if (plan.changed.length) {
        await this.#writeConfig(plan.config)
        await this.#writeRuntimeConfig(plan.config)
        this.#config = plan.config
        this.#autoLastChangeAt = this.#autoLastRunAt
      }
      this.#autoError = undefined
    } catch (error) {
      this.#autoLastRunAt = Date.now()
      this.#autoError = error instanceof Error ? error.message : String(error)
    } finally {
      this.#autoBusy = false
      if (this.#status.phase === 'running') {
        this.#setStatus({ ...this.#status, autoSwitch: this.#autoSwitchStatus() })
      }
    }
  }

  #setStatus(next: LlmGatewayStatus, notify = true): void {
    this.#status = next
    if (!notify) return
    for (const listener of this.#listeners) {
      try {
        listener(this.status())
      } catch {
        /* A status listener cannot break the gateway. */
      }
    }
  }

  #credentials(config: LlmGatewayConfig | undefined): Record<string, boolean> {
    const readiness: Record<string, boolean> = {}
    for (const upstream of config?.upstreams ?? []) {
      readiness[upstream.id] = upstream.apiKey ? true : upstream.apiKeyEnv ? Boolean(process.env[upstream.apiKeyEnv]) : true
    }
    return readiness
  }

  async #writeConfig(config: LlmGatewayConfig): Promise<void> {
    await mkdir(dirname(this.configPath), { recursive: true })
    const temporary = `${this.configPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.configPath)
    } finally {
      await unlink(temporary).catch(() => undefined)
    }
  }

  async refreshClaudeRoute(): Promise<void> {
    await this.#writeRuntimeConfig(await this.#loadConfig())
  }

  async #writeRuntimeConfig(config: LlmGatewayConfig): Promise<void> {
    const { config: runtime } = runtimeGatewayConfig(config, await this.claudeRoute?.())
    await mkdir(dirname(this.runtimeConfigPath), { recursive: true })
    const temporary = `${this.runtimeConfigPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify(runtime, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.runtimeConfigPath)
    } finally {
      await unlink(temporary).catch(() => undefined)
    }
  }

  async #loadConfig(): Promise<LlmGatewayConfig> {
    if (this.#config) return this.#config
    try {
      const info = await stat(this.configPath)
      if (!info.isFile() || info.size > CONFIG_LIMIT) throw new Error('Gateway config is not a regular file under 1 MiB')
      this.#config = validateGatewayConfig(migrateGatewayConfig(JSON.parse(await readFile(this.configPath, 'utf8'))))
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
      this.#config = { tokenEnv: DEFAULT_TOKEN_ENV, port: DEFAULT_GATEWAY_PORT, strategy: 'order', groupNames: 'off', autoGroups: { enabled: true, exclude: [] }, defaults: { sink: false, firstToken: 0, patience: 60 }, upstreams: [], routes: {} }
    }
    const tokenEnv = this.#config.tokenEnv ?? DEFAULT_TOKEN_ENV
    this.#status = {
      ...this.#status,
      tokenEnv,
      tokenReady: Boolean(process.env[tokenEnv]) || Boolean(this.#generatedToken),
      tokenSource: process.env[tokenEnv] ? 'environment' : this.#generatedToken ? 'generated' : 'none',
    }
    return this.#config
  }

  #gatewayRuntime(): string {
    return join(this.#resourceRoot, 'gateway-runtime.cjs')
  }

  #runtimeAvailable(): boolean {
    try { return statSync(this.#gatewayRuntime()).isFile() } catch { return false }
  }

  #readAddress(child: ChildProcessByStdio<null, Readable, Readable>): Promise<{ host: string; port: number; url: string }> {
    return new Promise<{ host: string; port: number; url: string }>((resolveAddress, rejectAddress) => {
    let buffer = ''
    let settled = false
    const finish = (error?: Error, address?: { host: string; port: number; url: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout.removeListener('data', onData)
      child.removeListener('exit', onExit)
      if (error || !address) rejectAddress(error ?? new Error('Gateway did not report its address'))
      else resolveAddress(address)
    }
    const timer = setTimeout(() => finish(new Error('Gateway did not start within 15 seconds')), START_TIMEOUT_MS)
    timer.unref?.()
    const onData = (chunk: string) => {
      buffer += chunk
      for (;;) {
        const newline = buffer.indexOf('\n')
        if (newline < 0) return
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line) continue
        try {
          const value = JSON.parse(line)
          if (record(value) && typeof value.url === 'string' && Number.isSafeInteger(value.port)) {
            finish(undefined, { host: value.host as string, port: value.port as number, url: value.url as string })
            return
          }
        } catch {
          /* Non-address output is diagnostics. */
        }
      }
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(new Error(this.#stderr.trim() || `Gateway exited before it was ready (${signal ?? code ?? 'unknown'})`))
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', onData)
    child.once('exit', onExit)
    })
  }
}
