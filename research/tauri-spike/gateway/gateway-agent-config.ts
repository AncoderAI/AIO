import { randomBytes } from 'node:crypto'
import { rename, readFile, unlink, writeFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { dump, load } from 'js-yaml'

import { withGatewayAutoGroups } from '../../../src/lib/gateway-auto-groups'
import { gatewayRouteCandidatesForAgent } from '../../../src/lib/gateway-agent-routes'
import type { GatewayAgentId, GatewayAgentWiringState, GatewayAgentWiringStatus, LlmGatewayConfig, LlmGatewayStatus, LlmGatewayToken } from '../../../src/types/api'

const CLAUDE_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
] as const
const OMP_ROLES = ['default', 'task', 'smol', 'slow', 'plan', 'vision', 'advisor', 'commit', 'tiny', 'memory'] as const
const OMP_EVERY = 'magpie/**'

interface ClaudeStash {
  path: string
  model: string | null
  applied?: string
  env: Record<string, string | null>
}

interface OmpStash {
  configPath: string
  modelsPath: string
  config: string | null
  models: string | null
  model: string
  applied?: string
}

interface AgentStash {
  claude?: ClaudeStash
  omp?: OmpStash
  pi?: OmpStash
}

export interface GatewayAgentConnection {
  status: LlmGatewayStatus
  config: LlmGatewayConfig
  token: LlmGatewayToken
}

export interface GatewayAgentConfigOptions {
  appDataPath: string
  home?: string
  env?: NodeJS.ProcessEnv
  connection(): Promise<GatewayAgentConnection>
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringRecord(value: unknown): Record<string, unknown> {
  return record(value) ? value : {}
}

function gatewayProvider(agent: 'omp' | 'pi', existing: unknown, address: string, token: string, routes: string[]) {
  const localEndpoint = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/v1$/
  const baseUrl = `${address.replace(/\/$/, '')}/v1`
  if (!localEndpoint.test(baseUrl)) {
    throw new Error('Expected a local gateway address')
  }
  const provider = stringRecord(existing)
  const previousUrl = typeof provider.baseUrl === 'string' ? provider.baseUrl.replace(/\/$/, '') : ''
  // A matching caller token also identifies the gateway after a port change.
  const sameGateway = previousUrl === baseUrl || (provider.apiKey === token && localEndpoint.test(previousUrl))
  if (existing !== undefined && !sameGateway) {
    throw new Error('The magpie provider already belongs to another endpoint')
  }
  const originalHeaders = (value: unknown) => Object.fromEntries(
    Object.entries(stringRecord(value)).filter(([name]) => name.toLowerCase() !== 'x-aio-agent'),
  )
  const models = Array.isArray(provider.models) ? provider.models.filter(record) : []
  return {
    baseUrl,
    api: 'openai-completions',
    apiKey: token,
    headers: { ...originalHeaders(provider.headers), 'x-aio-agent': agent },
    models: routes.map((id) => {
      const headers = originalHeaders(models.find((model) => model.id === id)?.headers)
      return Object.keys(headers).length ? { id, name: id, headers } : { id, name: id }
    }),
  }
}

async function existingText(path: string): Promise<string | null> {
  try { return await readFile(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  }
}

async function atomicWrite(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temporary, contents, { encoding: 'utf8', mode: 0o600 })
    for (let attempt = 0; ; attempt += 1) {
      try { await rename(temporary, path); break }
      catch (error) {
        if (process.platform !== 'win32' || attempt >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
        await delay(125)
      }
    }
  } finally {
    await unlink(temporary).catch(() => undefined)
  }
}

function yamlObject(text: string | null): Record<string, unknown> {
  if (!text?.trim()) return {}
  const parsed = load(text)
  return record(parsed) ? parsed : {}
}

function yamlText(value: Record<string, unknown>): string {
  return dump(value, { lineWidth: 120, noRefs: true })
}

/**
 * Writes the gateway into OMP's and Claude Code's own configuration, keeping
 * enough of the previous values to put the user's setup back on disconnect.
 */
export class GatewayAgentConfig {
  readonly #home: string
  readonly #env: NodeJS.ProcessEnv
  readonly #connection: GatewayAgentConfigOptions['connection']
  readonly #stashPath: string
  #pendingWrite = Promise.resolve()

  constructor(options: GatewayAgentConfigOptions) {
    this.#home = options.home ?? homedir()
    this.#env = options.env ?? process.env
    this.#connection = options.connection
    this.#stashPath = join(options.appDataPath, 'gateway-agent-wiring.json')
  }

  async state(): Promise<GatewayAgentWiringState> {
    const stash = await this.#readStash()
    return { omp: this.#status('omp', stash.omp), claude: this.#status('claude', stash.claude), pi: this.#status('pi', stash.pi) }
  }

  apply(agent: GatewayAgentId, model: string): Promise<GatewayAgentWiringState> {
    return this.#serializeWrite(() => this.#apply(agent, model))
  }

  async #apply(agent: GatewayAgentId, model: string): Promise<GatewayAgentWiringState> {
    const route = model.trim()
    if (!route || route.length > 256 || /[\r\n]/.test(route)) throw new TypeError('A gateway route is required')
    const connection = await this.#connection()
    if (connection.status.phase !== 'running' || !connection.status.url) throw new Error('Start the gateway before routing agents through it')
    const token = connection.token.value
    if (!token) throw new Error('The gateway has no caller token')
    const routed = withGatewayAutoGroups(connection.config).routes
    const routes = Object.keys(routed)
    if (!routes.includes(route)) throw new Error('The selected gateway route is no longer configured')
    const candidates = routed[route] ?? []
    if (candidates.length && !gatewayRouteCandidatesForAgent(connection.config, candidates, agent).length) {
      const required = agent === 'claude' ? 'anthropic-compatible' : 'openai-compatible'
      throw new Error(`Route ${route} has no ${required} provider for ${agent === 'claude' ? 'Claude Code' : agent.toUpperCase()}`)
    }
    const stash = await this.#readStash()
    if (agent === 'claude') stash.claude = await this.#writeClaude(stash.claude, route, connection.status.url, token)
    else if (agent === 'pi') stash.pi = await this.#writePi(stash.pi, route, connection.status.url, token, routes.filter((id) =>
      gatewayRouteCandidatesForAgent(connection.config, routed[id], 'pi').length > 0))
    else stash.omp = await this.#writeOmp(stash.omp, route, connection.status.url, token, routes)
    await this.#writeStash(stash)
    return this.state()
  }

  /** Rewrites already-connected agents after the gateway address changes. */
  refresh(): Promise<GatewayAgentWiringState> {
    return this.#serializeWrite(() => this.#refresh())
  }

  async #refresh(): Promise<GatewayAgentWiringState> {
    const stash = await this.#readStash()
    const claudeModel = stash.claude?.applied
    const ompModel = stash.omp?.applied
    const piModel = stash.pi?.applied
    if (!claudeModel && !ompModel && !piModel) return this.state()
    const connection = await this.#connection()
    if (connection.status.phase !== 'running' || !connection.status.url) return this.state()
    const token = connection.token.value
    if (!token) return this.state()
    const routes = Object.keys(withGatewayAutoGroups(connection.config).routes)
    if (claudeModel && routes.includes(claudeModel)) {
      stash.claude = await this.#writeClaude(stash.claude, claudeModel, connection.status.url, token)
    }
    if (ompModel && routes.includes(ompModel)) {
      stash.omp = await this.#writeOmp(stash.omp, ompModel, connection.status.url, token, routes)
    }
    if (piModel && routes.includes(piModel)) {
      const routed = withGatewayAutoGroups(connection.config).routes
      stash.pi = await this.#writePi(stash.pi, piModel, connection.status.url, token, routes.filter((id) =>
        gatewayRouteCandidatesForAgent(connection.config, routed[id], 'pi').length > 0))
    }
    await this.#writeStash(stash)
    return this.state()
  }

  restore(agent: GatewayAgentId): Promise<GatewayAgentWiringState> {
    return this.#serializeWrite(() => this.#restore(agent))
  }

  async #restore(agent: GatewayAgentId): Promise<GatewayAgentWiringState> {
    const stash = await this.#readStash()
    if (agent === 'claude' && stash.claude) {
      await this.#restoreClaude(stash.claude)
      delete stash.claude
    }
    if (agent === 'omp' && stash.omp) {
      await this.#restoreOmp(stash.omp)
      delete stash.omp
    }
    if (agent === 'pi' && stash.pi) {
      await this.#restorePi(stash.pi)
      delete stash.pi
    }
    await this.#writeStash(stash)
    return this.state()
  }

  #serializeWrite(action: () => Promise<GatewayAgentWiringState>): Promise<GatewayAgentWiringState> {
    const result = this.#pendingWrite.then(action)
    this.#pendingWrite = result.then(() => undefined, () => undefined)
    return result
  }

  #status(agent: GatewayAgentId, entry: ClaudeStash | OmpStash | undefined): GatewayAgentWiringStatus {
    return {
      agent,
      applied: entry !== undefined,
      ...(entry && (entry.applied ?? entry.model) ? { model: entry.applied ?? entry.model ?? undefined } : {}),
      configPath: agent === 'claude' ? this.#claudePath() : agent === 'pi' ? this.#piDir() : this.#ompDir(),
    }
  }

  #piDir(): string {
    const configured = this.#env.PI_CODING_AGENT_DIR?.trim()
    return configured && isAbsolute(configured) ? configured : join(this.#home, '.pi', 'agent')
  }

  async #writePi(previous: OmpStash | undefined, model: string, baseURL: string, token: string, routes: string[]): Promise<OmpStash> {
    const configPath = previous?.configPath ?? join(this.#piDir(), 'settings.json')
    const modelsPath = previous?.modelsPath ?? join(this.#piDir(), 'models.json')
    const [config, models] = await Promise.all([existingText(configPath), existingText(modelsPath)])
    const settings = stringRecord(config ? JSON.parse(config) : {})
    const modelConfig = stringRecord(models ? JSON.parse(models) : {})
    const providers = stringRecord(modelConfig.providers)
    providers.magpie = gatewayProvider('pi', providers.magpie, baseURL, token, routes)
    modelConfig.providers = providers
    settings.defaultProvider = 'magpie'
    settings.defaultModel = model
    const nextModels = JSON.stringify(modelConfig, null, 2) + '\n'
    const nextSettings = JSON.stringify(settings, null, 2) + '\n'
    if (nextModels !== models) await atomicWrite(modelsPath, nextModels)
    if (nextSettings !== config) await atomicWrite(configPath, nextSettings)
    return { ...(previous ?? { configPath, modelsPath, config, models, model }), applied: model }
  }

  async #restorePi(stash: OmpStash): Promise<void> {
    const [config, models] = await Promise.all([existingText(stash.configPath), existingText(stash.modelsPath)])
    const settings = stringRecord(config ? JSON.parse(config) : {})
    const previous = stringRecord(stash.config ? JSON.parse(stash.config) : {})
    for (const key of ['defaultProvider', 'defaultModel']) {
      if (Object.hasOwn(previous, key)) settings[key] = previous[key]
      else delete settings[key]
    }
    const modelConfig = stringRecord(models ? JSON.parse(models) : {})
    const providers = stringRecord(modelConfig.providers)
    const previousProviders = stringRecord(stash.models ? stringRecord(JSON.parse(stash.models)).providers : undefined)
    if (Object.hasOwn(previousProviders, 'magpie')) providers.magpie = previousProviders.magpie
    else delete providers.magpie
    if (Object.keys(providers).length) modelConfig.providers = providers
    else delete modelConfig.providers
    if (stash.config !== null || Object.keys(settings).length) await atomicWrite(stash.configPath, JSON.stringify(settings, null, 2) + '\n')
    else await unlink(stash.configPath).catch((error) => { if (error.code !== 'ENOENT') throw error })
    if (stash.models !== null || Object.keys(modelConfig).length) await atomicWrite(stash.modelsPath, JSON.stringify(modelConfig, null, 2) + '\n')
    else await unlink(stash.modelsPath).catch((error) => { if (error.code !== 'ENOENT') throw error })
  }

  #claudePath(): string {
    const configured = this.#env.CLAUDE_CONFIG_DIR?.trim()
    const directory = configured && isAbsolute(configured) ? configured : join(this.#home, '.claude')
    return join(directory, 'settings.json')
  }

  #ompDir(): string {
    const root = this.#env.PI_CONFIG_DIR?.trim() || '.omp'
    const profile = (this.#env.OMP_PROFILE || this.#env.PI_PROFILE || '').trim()
    if (profile && profile !== 'default') return join(this.#home, root, 'profiles', profile, 'agent')
    const custom = this.#env.PI_CODING_AGENT_DIR?.trim()
    if (custom && isAbsolute(custom)) return custom
    return join(this.#home, root, 'agent')
  }

  async #writeClaude(previous: ClaudeStash | undefined, model: string, baseURL: string, token: string): Promise<ClaudeStash> {
    const path = this.#claudePath()
    const text = await existingText(path)
    let settings: Record<string, unknown> = {}
    if (text?.trim()) {
      const parsed = JSON.parse(text) as unknown
      if (!record(parsed)) throw new Error('Claude Code settings.json is not an object')
      settings = parsed
    }
    const env = stringRecord(settings.env)
    const stash: ClaudeStash = previous ?? { path, model: typeof settings.model === 'string' ? settings.model : null, env: {} }
    if (!previous) {
      for (const key of CLAUDE_ENV_KEYS) stash.env[key] = typeof env[key] === 'string' ? env[key] as string : null
    }
    stash.applied = model
    settings.model = model
    delete env.ANTHROPIC_MODEL
    env.ANTHROPIC_BASE_URL = baseURL
    env.ANTHROPIC_AUTH_TOKEN = token
    for (const key of ['ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) {
      env[key] = model
    }
    settings.env = env
    await atomicWrite(path, `${JSON.stringify(settings, null, 2)}\n`)
    return stash
  }

  async #restoreClaude(stash: ClaudeStash): Promise<void> {
    const text = await existingText(stash.path)
    if (!text?.trim()) return
    const parsed = JSON.parse(text) as unknown
    if (!record(parsed)) return
    const settings = parsed
    const env = stringRecord(settings.env)
    if (stash.model === null) delete settings.model
    else settings.model = stash.model
    for (const [key, value] of Object.entries(stash.env)) {
      if (value === null) delete env[key]
      else env[key] = value
    }
    settings.env = env
    await atomicWrite(stash.path, `${JSON.stringify(settings, null, 2)}\n`)
  }

  async #writeOmp(previous: OmpStash | undefined, model: string, baseURL: string, token: string, routes: string[]): Promise<OmpStash> {
    const directory = this.#ompDir()
    const configPath = join(directory, 'config.yml')
    const modelsPath = join(directory, 'models.yml')
    const configRaw = await existingText(configPath)
    const modelsRaw = await existingText(modelsPath)
    const stash: OmpStash = previous ?? {
      configPath,
      modelsPath,
      config: configRaw,
      models: modelsRaw,
      model,
    }
    stash.applied = model
    const config = yamlObject(configRaw)
    const roles = stringRecord(config.modelRoles)
    for (const role of OMP_ROLES) roles[role] = `magpie/${model}`
    config.modelRoles = roles
    if (Array.isArray(config.enabledModels) && config.enabledModels.length && !config.enabledModels.includes(OMP_EVERY)) {
      config.enabledModels = [...config.enabledModels, OMP_EVERY]
    }
    const models = yamlObject(modelsRaw)
    const providers = stringRecord(models.providers)
    providers.magpie = gatewayProvider('omp', providers.magpie, baseURL, token, routes)
    models.providers = providers
    await atomicWrite(configPath, yamlText(config))
    await atomicWrite(modelsPath, yamlText(models))
    return stash
  }

  async #restoreOmp(stash: OmpStash): Promise<void> {
    if (stash.config === null) await unlink(stash.configPath).catch(() => undefined)
    else await atomicWrite(stash.configPath, stash.config)
    if (stash.models === null) await unlink(stash.modelsPath).catch(() => undefined)
    else await atomicWrite(stash.modelsPath, stash.models)
  }

  async #readStash(): Promise<AgentStash> {
    const text = await existingText(this.#stashPath)
    if (!text?.trim()) return {}
    const parsed = JSON.parse(text) as unknown
    return record(parsed) ? parsed as AgentStash : {}
  }

  async #writeStash(stash: AgentStash): Promise<void> {
    if (!stash.claude && !stash.omp && !stash.pi) {
      await unlink(this.#stashPath).catch(() => undefined)
      return
    }
    await atomicWrite(this.#stashPath, `${JSON.stringify(stash, null, 2)}\n`)
  }
}
