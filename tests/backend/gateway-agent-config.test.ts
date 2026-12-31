import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { load } from 'js-yaml'
import { GatewayAgentConfig, type GatewayAgentConnection } from '../../research/tauri-spike/gateway/gateway-agent-config'
import { measurementFile } from '../../research/tauri-spike/usage/capture'
import { observeGateway } from '../../research/tauri-spike/usage/gateway'
import type { LlmGatewayConfig, LlmGatewayStatus } from '../../src/types/api'

const directories: string[] = []

async function tempSetup() {
  const root = await mkdtemp(join(tmpdir(), 'aio-agent-config-'))
  directories.push(root)
  const home = join(root, 'home')
  const appData = join(root, 'data')
  await mkdir(home, { recursive: true })
  return { root, home, appData }
}

function connection(overrides: Partial<LlmGatewayConfig> = {}): GatewayAgentConnection {
  const config: LlmGatewayConfig = {
    port: 3425,
    token: 'token-0123456789abcdef',
    routes: { fast: [{ provider: 'deepseek', model: 'deepseek-chat' }], quality: [{ provider: 'openai', model: 'gpt' }] },
    upstreams: [],
    ...overrides,
  }
  const status: LlmGatewayStatus = {
    phase: 'running', url: 'http://127.0.0.1:3425', port: 3425,
    configPath: '', runtimeConfigPath: '', tracePath: '', tokenEnv: 'AIO_GATEWAY_TOKEN',
    tokenReady: true, tokenSource: 'generated', restartRequired: false, credentials: {}, sdkAvailable: true,
  }
  return { status, config, token: { tokenEnv: 'AIO_GATEWAY_TOKEN', source: 'generated', value: config.token } }
}

function service(home: string, appData: string, current = connection()) {
  return new GatewayAgentConfig({
    appDataPath: appData,
    home,
    env: {
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      PI_CODING_AGENT_DIR: join(home, '.omp', 'agent'),
    },
    connection: async () => current,
  })
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe('gateway agent configuration', () => {
  describe.each(['omp', 'pi'] as const)('%s gateway headers', (agent) => {
    async function setup() {
      const { home, appData } = await tempSetup()
      const dir = join(home, `.${agent}`, 'agent')
      await mkdir(dir, { recursive: true })
      const path = join(dir, agent === 'omp' ? 'models.yml' : 'models.json')
      const current = connection()
      const gateway = new GatewayAgentConfig({ home, appDataPath: appData, env: {}, connection: async () => current })
      const providers = async () => {
        const text = await readFile(path, 'utf8')
        return (agent === 'omp' ? load(text) : JSON.parse(text)).providers
      }
      return { path, current, gateway, providers, appData }
    }

    it('attributes a new provider with a generic SDK user agent to the correct app', async () => {
      const { current, gateway, providers, appData } = await setup()
      const stop = observeGateway(appData)
      const server = createServer((req, res) => {
        req.resume()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'response', model: 'fast', usage: { prompt_tokens: 2, completion_tokens: 1 } }))
      })
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(0, '127.0.0.1', resolve)
        })
        const address = server.address()
        if (!address || typeof address === 'string') throw new Error('Missing gateway port')
        current.status.url = `http://127.0.0.1:${address.port}`
        await gateway.apply(agent, 'fast')
        const { magpie } = await providers()
        expect(magpie.headers).toEqual({ 'x-aio-agent': agent })
        const response = await fetch(`${magpie.baseUrl}/chat/completions`, {
          method: 'POST', headers: { 'user-agent': 'OpenAI/JS', ...magpie.headers },
        })
        await response.text()
        await expect.poll(async () => JSON.parse(await readFile(measurementFile(appData), 'utf8')).app).toBe(agent)
      } finally {
        stop()
        server.close()
      }
    })

    it('preserves unrelated headers and providers through apply, refresh and restore', async () => {
      const { path, current, gateway, providers } = await setup()
      const other = { baseUrl: 'https://example.test/v1', headers: { Authorization: 'fixture' } }
      const magpie = {
        baseUrl: `${current.status.url}/v1`,
        headers: { 'X-Custom': 'keep', 'X-AIO-Agent': 'stale' },
        models: [{ id: 'fast', headers: { 'x-model': 'keep', 'X-Aio-Agent': 'stale' } }],
      }
      await writeFile(path, JSON.stringify({ providers: { magpie, other } }))
      await gateway.apply(agent, 'fast')
      current.status.url = 'http://127.0.0.1:5678'
      await gateway.refresh()
      const updated = await providers()
      expect(updated.other).toEqual(other)
      expect(updated.magpie.baseUrl).toBe(`${current.status.url}/v1`)
      expect(updated.magpie.headers).toEqual({ 'X-Custom': 'keep', 'x-aio-agent': agent })
      expect(updated.magpie.models[0].headers).toEqual({ 'x-model': 'keep' })
      await gateway.restore(agent)
      expect(await providers()).toEqual({ magpie, other })
    })

    it('refuses to transfer credentials to a different endpoint', async () => {
      const { path, current, gateway } = await setup()
      const original = JSON.stringify({ providers: { magpie: {
        baseUrl: 'https://example.test/v1', headers: { Authorization: 'private' },
      } } })
      await writeFile(path, original)
      await expect(gateway.apply(agent, 'fast')).rejects.toThrow('another endpoint')
      current.status.url = 'http://127.0.0.1:3425@example.test'
      await expect(gateway.apply(agent, 'fast')).rejects.toThrow('local gateway address')
      expect(await readFile(path, 'utf8')).toBe(original)
    })
  })

  it('keeps both Agent routes when selections are submitted concurrently', async () => {
    const { home, appData } = await tempSetup()
    const gateway = service(home, appData)

    await Promise.all([gateway.apply('omp', 'fast'), gateway.apply('claude', 'quality')])

    await expect(gateway.state()).resolves.toMatchObject({
      omp: { applied: true, model: 'fast' },
      claude: { applied: true, model: 'quality' },
    })
  })

  it('writes Claude Code settings and restores the previous values', async () => {
    const { home, appData } = await tempSetup()
    const settingsPath = join(home, '.claude', 'settings.json')
    await mkdir(join(home, '.claude'), { recursive: true })
    await writeFile(settingsPath, JSON.stringify({
      model: 'claude-opus-4-5',
      env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_AUTH_TOKEN: 'user-token', KEEP: 'yes' },
      other: true,
    }))
    const gateway = service(home, appData)

    const state = await gateway.apply('claude', 'fast')
    expect(state.claude).toMatchObject({ applied: true, model: 'fast', configPath: settingsPath })
    const written = JSON.parse(await readFile(settingsPath, 'utf8'))
    expect(written.model).toBe('fast')
    expect(written.other).toBe(true)
    expect(written.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
      ANTHROPIC_AUTH_TOKEN: 'token-0123456789abcdef',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'fast',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'fast',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'fast',
      ANTHROPIC_DEFAULT_FABLE_MODEL: 'fast',
      ANTHROPIC_SMALL_FAST_MODEL: 'fast',
      CLAUDE_CODE_SUBAGENT_MODEL: 'fast',
      KEEP: 'yes',
    })
    expect(written.env.ANTHROPIC_MODEL).toBeUndefined()

    const restored = await gateway.restore('claude')
    expect(restored.claude.applied).toBe(false)
    const back = JSON.parse(await readFile(settingsPath, 'utf8'))
    expect(back.model).toBe('claude-opus-4-5')
    expect(back.env).toMatchObject({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_AUTH_TOKEN: 'user-token', KEEP: 'yes' })
    expect(back.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined()
  })

  it('writes OMP provider, roles and enabled models, then restores both files', async () => {
    const { home, appData } = await tempSetup()
    const dir = join(home, '.omp', 'agent')
    await mkdir(dir, { recursive: true })
    const configPath = join(dir, 'config.yml')
    const modelsPath = join(dir, 'models.yml')
    const originalConfig = 'modelRoles:\n  default: openai/gpt-5\nenabledModels:\n  - openai/gpt-5\nother: keep\n'
    const originalModels = 'providers:\n  openai:\n    baseUrl: https://api.openai.com/v1\n    api: openai-completions\n    models:\n      - id: gpt-5\n'
    await writeFile(configPath, originalConfig)
    await writeFile(modelsPath, originalModels)
    const gateway = service(home, appData)

    const state = await gateway.apply('omp', 'fast')
    expect(state.omp).toMatchObject({ applied: true, model: 'fast', configPath: dir })
    const config = load(await readFile(configPath, 'utf8')) as Record<string, any>
    expect(config.modelRoles).toMatchObject({ default: 'magpie/fast', task: 'magpie/fast', smol: 'magpie/fast' })
    expect(config.enabledModels).toEqual(['openai/gpt-5', 'magpie/**'])
    expect(config.other).toBe('keep')
    const models = load(await readFile(modelsPath, 'utf8')) as Record<string, any>
    expect(models.providers.magpie).toMatchObject({
      baseUrl: 'http://127.0.0.1:3425/v1',
      api: 'openai-completions',
      apiKey: 'token-0123456789abcdef',
      models: [{ id: 'fast', name: 'fast' }, { id: 'quality', name: 'quality' }],
    })
    expect(models.providers.openai.baseUrl).toBe('https://api.openai.com/v1')

    await gateway.restore('omp')
    expect(await readFile(configPath, 'utf8')).toBe(originalConfig)
    expect(await readFile(modelsPath, 'utf8')).toBe(originalModels)
  })

  it('refuses to write without a running gateway but follows the running address', async () => {
    const { home, appData } = await tempSetup()
    const stopped = service(home, appData, {
      ...connection(),
      status: { ...connection().status, phase: 'stopped', url: undefined },
    })
    await expect(stopped.apply('claude', 'fast')).rejects.toThrow(/Start the gateway/)

    const auto = connection()
    auto.status = { ...auto.status, port: 55948, url: 'http://127.0.0.1:55948' }
    const gateway = service(home, appData, auto)
    const state = await gateway.apply('claude', 'fast')
    expect(state.claude).toMatchObject({ applied: true, model: 'fast' })
    const settings = JSON.parse(await readFile(join(home, '.claude', 'settings.json'), 'utf8'))
    expect(settings.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:55948')
  })

  it('rejects a route with no provider for the agent dialect', async () => {
    const { home, appData } = await tempSetup()
    const config: LlmGatewayConfig = {
      ...connection().config,
      upstreams: [
        { id: 'deepseek', baseURL: 'https://api.deepseek.com/v1', driver: 'openai-compatible', models: ['m'] },
        { id: 'aliyun', baseURL: 'https://example.test/apps/anthropic', driver: 'anthropic-compatible', models: ['m'] },
        { id: 'token-plan', baseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic', driver: 'anthropic-compatible', models: ['m'] },
      ],
      routes: {
        openai: [{ provider: 'deepseek', model: 'm' }],
        anthropic: [{ provider: 'aliyun', model: 'm' }],
        tokenplan: [{ provider: 'token-plan', model: 'm' }],
      },
    }
    const gateway = service(home, appData, { ...connection(), config })
    await expect(gateway.apply('omp', 'anthropic')).rejects.toThrow(/openai-compatible provider for OMP/)
    await expect(gateway.apply('claude', 'openai')).rejects.toThrow(/anthropic-compatible provider for Claude Code/)
    await expect(gateway.apply('omp', 'openai')).resolves.toBeTruthy()
    await expect(gateway.apply('claude', 'anthropic')).resolves.toBeTruthy()
    await expect(gateway.apply('omp', 'tokenplan')).resolves.toBeTruthy()
  })

  it('updates applied agents when the gateway address changes', async () => {
    const { home, appData } = await tempSetup()
    const auto = connection()
    auto.status = { ...auto.status, port: 55948, url: 'http://127.0.0.1:55948' }
    const gateway = service(home, appData, auto)
    await gateway.apply('claude', 'fast')
    const settingsPath = join(home, '.claude', 'settings.json')
    expect(JSON.parse(await readFile(settingsPath, 'utf8')).env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:55948')

    auto.status = { ...auto.status, port: 56001, url: 'http://127.0.0.1:56001' }
    const refreshed = await gateway.refresh()
    expect(refreshed.claude).toMatchObject({ applied: true, model: 'fast' })
    expect(JSON.parse(await readFile(settingsPath, 'utf8')).env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:56001')
  })
})
