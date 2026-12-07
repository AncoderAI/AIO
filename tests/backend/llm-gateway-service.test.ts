import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { gatewayAutoGroups, withGatewayAutoGroups } from '../../src/lib/gateway-auto-groups'
import { DEFAULT_GATEWAY_PORT } from '../../src/lib/gateway-defaults'
import { CLAUDE_TERMINAL_ROUTE, LlmGatewayService, migrateGatewayConfig, runtimeGatewayConfig, stripWindowsExtendedPath, validateGatewayConfig } from '../../research/tauri-spike/gateway-service'

const directories: string[] = []
const servers: Server[] = []

async function tempService() {
  const directory = await mkdtemp(join(tmpdir(), 'aio-gateway-service-'))
  directories.push(directory)
  return { directory, service: new LlmGatewayService(directory, directory) }
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') reject(new Error('No address'))
      else resolve(address.port)
    })
  })
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe('LLM gateway service', () => {
  it.runIf(Boolean(process.env.AIO_LIVE_GATEWAY_TEST))('hot reloads the Claude terminal alias without changing the request model', async () => {
    const requests: string[] = []
    const upstream = createServer(async (request, response) => {
      let data = ''
      for await (const chunk of request) data += chunk
      const body = JSON.parse(data)
      requests.push(body.model)
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        id: 'msg_fixture', type: 'message', role: 'assistant', model: body.model,
        content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
      }))
    })
    servers.push(upstream)
    const port = await listen(upstream)
    const { directory } = await tempService()
    let selected = 'first'
    const service = new LlmGatewayService(directory, directory, async () => selected)
    const token = 'loopback-gateway-test-token'
    try {
      await service.saveConfig({
        token,
        upstreams: [{ id: 'fixture', driver: 'anthropic-compatible', baseURL: `http://127.0.0.1:${port}`, apiKey: 'fixture-upstream-key' }],
        routes: { first: [{ provider: 'fixture', model: 'model-a' }], second: [{ provider: 'fixture', model: 'model-b' }] },
      })
      const { url } = await service.start()
      const request = async () => {
        const response = await fetch(`${url}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({ model: CLAUDE_TERMINAL_ROUTE, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
        })
        expect(response.status).toBe(200)
        await response.json()
        return requests.at(-1)
      }
      expect(await request()).toBe('model-a')
      selected = 'second'
      await service.refreshClaudeRoute()
      await expect.poll(request).toBe('model-b')
      expect((await service.config()).routes).not.toHaveProperty(CLAUDE_TERMINAL_ROUTE)
    } finally {
      await service.dispose()
    }
  })

  it('normalizes extended-length Windows paths before spawning Node', () => {
    expect(stripWindowsExtendedPath('\\\\?\\C:\\AIO\\probe-sidecar')).toBe('C:\\AIO\\probe-sidecar')
    expect(stripWindowsExtendedPath('\\\\?\\UNC\\server\\share\\aio')).toBe('\\\\server\\share\\aio')
    expect(stripWindowsExtendedPath('/opt/aio')).toBe('/opt/aio')
  })

  it('rejects malformed config before it reaches the SDK', () => {
    expect(() => validateGatewayConfig({ upstreams: [], routes: {} })).not.toThrow()
    expect(() => validateGatewayConfig({ upstreams: [{ id: 'p', baseURL: 'file:///tmp/x' }], routes: {} })).toThrow(/http/)
    expect(() => validateGatewayConfig({ upstreams: [{ id: 'p', baseURL: 'http://127.0.0.1:1' }], routes: { group: [] } })).toThrow(/non-empty/)
    expect(() => validateGatewayConfig({ upstreams: [{ id: 'p', baseURL: 'http://127.0.0.1:1' }], routes: { group: [{ provider: 'p', model: '' }] } })).toThrow(/model/)
    expect(() => validateGatewayConfig({ strategy: 'smart', upstreams: [], routes: {} })).toThrow(/order or rotate/)
    expect(() => validateGatewayConfig({ upstreams: [{ id: 'p', baseURL: 'http://127.0.0.1:1', driver: 'gemini' }], routes: {} })).toThrow(/openai-compatible/)
    expect(() => validateGatewayConfig({ upstreams: [], routes: { group: [{ provider: 'missing', model: 'm' }] } })).toThrow(/configured provider/)
    expect(() => validateGatewayConfig({ groupNames: 'bogus', upstreams: [], routes: {} })).toThrow(/groupNames/)
    expect(() => validateGatewayConfig({ defaults: { firstToken: -1 }, upstreams: [], routes: {} })).toThrow(/firstToken/)
    expect(() => validateGatewayConfig({ autoGroups: { exclude: [1] }, upstreams: [], routes: {} })).toThrow(/exclude/)
  })

  it('uses the fixed default port instead of a random one', async () => {
    const { service } = await tempService()
    expect((await service.config()).port).toBe(DEFAULT_GATEWAY_PORT)
    expect(validateGatewayConfig({ port: 0, upstreams: [], routes: {} }).port).toBe(DEFAULT_GATEWAY_PORT)
    expect(validateGatewayConfig({ port: 4319, upstreams: [], routes: {} }).port).toBe(4319)
    expect(() => validateGatewayConfig({ port: -1, upstreams: [], routes: {} })).toThrow(/port/)
    expect(migrateGatewayConfig({ port: 0, upstreams: [], routes: {} })).toMatchObject({ port: DEFAULT_GATEWAY_PORT })
  })

  it('builds automatic groups for models two providers serve', () => {
    const config = validateGatewayConfig({
      autoGroups: { enabled: true, exclude: ['third'] },
      groupNames: 'own',
      upstreams: [
        { id: 'one', baseURL: 'http://127.0.0.1:1', models: ['shared', 'one-only'] },
        { id: 'two', baseURL: 'http://127.0.0.1:2', models: ['shared'] },
        { id: 'third', baseURL: 'http://127.0.0.1:3', models: ['shared'] },
      ],
      routes: {},
    })
    expect(gatewayAutoGroups(config)).toEqual([
      { model: 'shared', name: 'shared', providers: ['one', 'two'], candidates: [{ provider: 'one', model: 'shared' }, { provider: 'two', model: 'shared' }] },
    ])
    expect(withGatewayAutoGroups(config).routes.shared).toHaveLength(2)
    expect(gatewayAutoGroups({ ...config, groupNames: 'on' })[0].name).toBe('shared · routing group')
    expect(gatewayAutoGroups({ ...config, autoGroups: { enabled: false } })).toEqual([])
  })

  it('repairs DeepSeek base URLs for the selected driver', () => {
    const anthropic = migrateGatewayConfig({
      upstreams: [{ id: 'deepseek', baseURL: 'https://api.deepseek.com/v1', driver: 'anthropic-compatible' }],
      routes: {},
    })
    expect(validateGatewayConfig(anthropic).upstreams[0].baseURL).toBe('https://api.deepseek.com/anthropic')
    const openai = migrateGatewayConfig({
      upstreams: [{ id: 'deepseek', baseURL: 'https://api.deepseek.com/anthropic', driver: 'openai-compatible' }],
      routes: {},
    })
    expect(validateGatewayConfig(openai).upstreams[0].baseURL).toBe('https://api.deepseek.com/v1')
  })

  it('drops route candidates whose provider was removed', () => {
    const migrated = migrateGatewayConfig({
      upstreams: [{ id: 'kept', baseURL: 'http://127.0.0.1:1' }],
      routes: {
        mixed: [{ provider: 'kept', model: 'a' }, { provider: 'removed', model: 'b' }],
        orphan: [{ provider: 'removed', model: 'c' }],
      },
    })
    expect(validateGatewayConfig(migrated).routes).toEqual({ mixed: [{ provider: 'kept', model: 'a' }] })
  })

  it('persists a config and reports per-upstream credential readiness', async () => {
    const { service } = await tempService()
    process.env.AIO_GATEWAY_TEST_KEY = 'secret'
    try {
      const saved = await service.saveConfig({
        tokenEnv: 'AIO_GATEWAY_TEST_KEY',
        port: 0,
        upstreams: [
          { id: 'with-key', baseURL: 'http://127.0.0.1:1', apiKeyEnv: 'AIO_GATEWAY_TEST_KEY' },
          { id: 'without-key', baseURL: 'http://127.0.0.1:2', apiKeyEnv: 'AIO_GATEWAY_MISSING_KEY' },
          { id: 'stored-key', baseURL: 'http://127.0.0.1:3', apiKey: 'stored-secret-key' },
        ],
        routes: { demo: [{ provider: 'with-key', model: 'm' }] },
      })
      expect(saved.upstreams).toHaveLength(3)
      expect((await service.config()).routes.demo[0]).toEqual({ provider: 'with-key', model: 'm' })
      const status = service.status()
      expect(status.credentials).toEqual({ 'with-key': true, 'without-key': false, 'stored-key': true })
      expect(status.tokenEnv).toBe('AIO_GATEWAY_TEST_KEY')
      expect(status.runtimeConfigPath).toContain('llm-gateway.runtime.json')
    } finally {
      delete process.env.AIO_GATEWAY_TEST_KEY
    }
  })

  it('compiles stored keys into environment variables and keeps them out of the runtime config', async () => {
    const config = validateGatewayConfig({
      upstreams: [
        { id: 'p', baseURL: 'http://127.0.0.1:1', apiKey: 'stored-secret-key' },
        { id: 'q', baseURL: 'http://127.0.0.1:2', apiKeyEnv: 'Q_KEY' },
      ],
      routes: { demo: [{ provider: 'p', model: 'm' }] },
    })
    const runtime = runtimeGatewayConfig({ ...config, defaults: { sink: true, firstToken: 30, patience: 120 } })
    expect(runtime.config.groupDefaults).toEqual({ sink: true, firstToken: 30, patience: 120 })
    expect(runtime.env).toEqual({ AIO_GATEWAY_KEY_P: 'stored-secret-key' })
    expect(runtime.config.upstreams[0]).not.toHaveProperty('apiKey')
    expect(runtime.config.upstreams[0].apiKeyEnv).toBe('AIO_GATEWAY_KEY_P')
    expect(runtime.config.upstreams[1].apiKeyEnv).toBe('Q_KEY')
  })

  it('adds the OpenAI mirror for Aliyun Anthropic providers', () => {
    const runtime = runtimeGatewayConfig({
      upstreams: [{ id: 'aliyun', baseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic', driver: 'anthropic-compatible', models: ['m'] }],
      routes: { aliyun: [{ provider: 'aliyun', model: 'm' }] },
    })
    expect(runtime.config.upstreams[0]).toMatchObject({
      baseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
      openaiBaseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    })
  })
  it('validates auto switch settings and strips them from the runtime config', () => {
    const config = validateGatewayConfig({
      autoSwitch: { enabled: true, strategy: 'health' },
      upstreams: [],
      routes: {},
    })
    expect(config.autoSwitch).toEqual({ enabled: true, strategy: 'health', intervalSeconds: 60, windowMinutes: 30 })
    expect(runtimeGatewayConfig(config).config).not.toHaveProperty('autoSwitch')
    expect(() => validateGatewayConfig({ autoSwitch: { enabled: true, strategy: 'smart' }, upstreams: [], routes: {} })).toThrow(/autoSwitch.strategy/)
    expect(() => validateGatewayConfig({ autoSwitch: { enabled: true, intervalSeconds: 1 }, upstreams: [], routes: {} })).toThrow(/intervalSeconds/)
    expect(() => validateGatewayConfig({ autoSwitch: { enabled: true, windowMinutes: 0 }, upstreams: [], routes: {} })).toThrow(/windowMinutes/)
  })

  it('reorders a route from the trace when auto switch is enabled', async () => {
    const { directory, service } = await tempService()
    const fake = join(directory, 'fake-aio.mjs')
    await writeFile(fake, [
      "console.log(JSON.stringify({ host: '127.0.0.1', port: 3425, url: 'http://127.0.0.1:3425' }))",
      'setInterval(() => undefined, 1000)',
    ].join('\n'))
    const previous = process.env.AIO_SDK_CLI
    process.env.AIO_SDK_CLI = fake
    try {
      await service.saveConfig({
        tokenEnv: 'AIO_GATEWAY_TEST_TOKEN',
        port: 0,
        autoSwitch: { enabled: true, strategy: 'health', intervalSeconds: 15, windowMinutes: 30 },
        upstreams: [{ id: 'p', baseURL: 'http://127.0.0.1:1', apiKey: 'stored-secret-key' }],
        routes: {
          demo: [
            { provider: 'p', model: 'first' },
            { provider: 'p', model: 'second' },
          ],
        },
      })
      const at = new Date().toISOString()
      await writeFile(service.tracePath, `${[
        JSON.stringify({ seq: 1, routeId: 1, at, model: 'demo', dialect: 'openai-chat', provider: 'p', candidateModel: 'first', attempt: 0, outcome: 'next' }),
        JSON.stringify({ seq: 2, routeId: 1, at, model: 'demo', dialect: 'openai-chat', provider: 'p', candidateModel: 'second', attempt: 0, outcome: 'success' }),
      ].join('\n')}\n`)
      const switched = new Promise<void>((resolve) => {
        const off = service.onChanged((next) => {
          if (next.autoSwitch?.changed?.includes('demo')) {
            off()
            resolve()
          }
        })
      })
      await service.start()
      await switched
      const routes = (await service.config()).routes.demo
      expect(routes.map((candidate) => candidate.model)).toEqual(['second', 'first'])
      expect(service.status().autoSwitch).toMatchObject({ enabled: true, strategy: 'health' })
      const runtime = JSON.parse(await readFile(service.runtimeConfigPath, 'utf8'))
      expect(runtime).not.toHaveProperty('autoSwitch')
      await service.stop()
    } finally {
      if (previous === undefined) delete process.env.AIO_SDK_CLI
      else process.env.AIO_SDK_CLI = previous
    }
  })

  it('starts and stops the SDK gateway process and reports its address', async () => {
    const { directory, service } = await tempService()
    const dump = join(directory, 'env.json')
    const fake = join(directory, 'fake-aio.mjs')
    await writeFile(fake, [
      "import { writeFileSync } from 'node:fs'",
      `writeFileSync(${JSON.stringify(dump)}, JSON.stringify({ key: process.env.AIO_GATEWAY_KEY_P, token: process.env.AIO_GATEWAY_TEST_TOKEN }))`,
      "process.stdout.write(JSON.stringify({ host: '127.0.0.1', port: 3425, url: 'http://127.0.0.1:3425' }) + '\\n')",
      'setInterval(() => undefined, 1000)',
    ].join('\n'))
    const previous = process.env.AIO_SDK_CLI
    process.env.AIO_SDK_CLI = fake
    process.env.AIO_GATEWAY_TEST_TOKEN = '0123456789abcdef'
    try {
      await service.saveConfig({
        tokenEnv: 'AIO_GATEWAY_TEST_TOKEN',
        port: 0,
        upstreams: [{ id: 'p', baseURL: 'http://127.0.0.1:1', apiKey: 'stored-secret-key' }],
        routes: { demo: [{ provider: 'p', model: 'm' }] },
      })
      const running = await service.start()
      expect(running.phase).toBe('running')
      expect(running.url).toBe('http://127.0.0.1:3425')
      expect(running.pid).toBeGreaterThan(0)
      expect(JSON.parse(await readFile(dump, 'utf8'))).toEqual({ key: 'stored-secret-key', token: '0123456789abcdef' })
      const runtime = JSON.parse(await readFile(service.runtimeConfigPath, 'utf8'))
      expect(runtime.upstreams[0]).not.toHaveProperty('apiKey')
      expect(runtime.upstreams[0].apiKeyEnv).toBe('AIO_GATEWAY_KEY_P')

      await service.saveConfig({
        tokenEnv: 'AIO_GATEWAY_TEST_TOKEN',
        port: 0,
        upstreams: [{ id: 'p', baseURL: 'http://127.0.0.1:1', apiKey: 'rotated-secret-key' }],
        routes: { demo: [{ provider: 'p', model: 'm' }] },
      })
      expect(service.status().restartRequired).toBe(true)

      const stopped = await service.stop()
      expect(stopped.phase).toBe('stopped')
      expect(stopped.url).toBeUndefined()
    } finally {
      if (previous === undefined) delete process.env.AIO_SDK_CLI
      else process.env.AIO_SDK_CLI = previous
      delete process.env.AIO_GATEWAY_TEST_TOKEN
    }
  })

  it('ignores a directory or drive path given as the SDK CLI', async () => {
    const { directory, service } = await tempService()
    const previousCli = process.env.AIO_SDK_CLI
    const previousRoot = process.env.AIO_SDK_ROOT
    process.env.AIO_SDK_CLI = directory
    process.env.AIO_SDK_ROOT = directory
    try {
      await service.saveConfig({
        tokenEnv: 'AIO_GATEWAY_TEST_TOKEN',
        port: 0,
        upstreams: [{ id: 'p', baseURL: 'http://127.0.0.1:1' }],
        routes: { demo: [{ provider: 'p', model: 'm' }] },
      })
      expect(service.status().sdkAvailable).toBe(false)
      await expect(service.start()).rejects.toThrow(/CLI was not found/)
    } finally {
      if (previousCli === undefined) delete process.env.AIO_SDK_CLI
      else process.env.AIO_SDK_CLI = previousCli
      if (previousRoot === undefined) delete process.env.AIO_SDK_ROOT
      else process.env.AIO_SDK_ROOT = previousRoot
    }
  })

  it('keeps the generated caller token across restarts for agent configs', async () => {
    const { directory, service } = await tempService()
    const fake = join(directory, 'fake-token-aio.mjs')
    await writeFile(fake, "process.stdout.write(JSON.stringify({ host: '127.0.0.1', port: 3425, url: 'http://127.0.0.1:3425' }) + '\\n'); setInterval(() => undefined, 1000)")
    const previousCli = process.env.AIO_SDK_CLI
    const previousToken = process.env.AIO_GATEWAY_TOKEN
    process.env.AIO_SDK_CLI = fake
    delete process.env.AIO_GATEWAY_TOKEN
    try {
      await service.saveConfig({
        tokenEnv: 'AIO_GATEWAY_TOKEN',
        port: 0,
        upstreams: [{ id: 'p', baseURL: 'http://127.0.0.1:1' }],
        routes: { demo: [{ provider: 'p', model: 'm' }] },
      })
      await service.start()
      const config = await service.config()
      expect(config.token).toMatch(/^[A-Za-z0-9_-]{16,}$/)
      expect((await service.token()).value).toBe(config.token)
      await service.stop()
      expect((await service.token()).value).toBe(config.token)
    } finally {
      if (previousCli === undefined) delete process.env.AIO_SDK_CLI
      else process.env.AIO_SDK_CLI = previousCli
      if (previousToken === undefined) delete process.env.AIO_GATEWAY_TOKEN
      else process.env.AIO_GATEWAY_TOKEN = previousToken
    }
  })

  it.runIf(process.platform === 'win32')('starts with an extended-length resource root', async () => {
    const { directory } = await tempService()
    const sdk = join(directory, 'sdk')
    await mkdir(sdk, { recursive: true })
    await writeFile(join(sdk, 'aio.mjs'), [
      "process.stdout.write(JSON.stringify({ host: '127.0.0.1', port: 3426, url: 'http://127.0.0.1:3426' }) + '\\n')",
      'setInterval(() => undefined, 1000)',
    ].join('\n'))
    const service = new LlmGatewayService(directory, `\\\\?\\${directory}`)
    const previousCli = process.env.AIO_SDK_CLI
    const previousRoot = process.env.AIO_SDK_ROOT
    delete process.env.AIO_SDK_CLI
    delete process.env.AIO_SDK_ROOT
    try {
      expect(service.status().sdkPath).toBe(join(directory, 'sdk', 'aio.mjs'))
      await service.saveConfig({
        port: 0,
        upstreams: [{ id: 'p', baseURL: 'http://127.0.0.1:1' }],
        routes: { demo: [{ provider: 'p', model: 'm' }] },
      })
      const running = await service.start()
      expect(running.phase).toBe('running')
      await service.stop()
    } finally {
      if (previousCli === undefined) delete process.env.AIO_SDK_CLI
      else process.env.AIO_SDK_CLI = previousCli
      if (previousRoot === undefined) delete process.env.AIO_SDK_ROOT
      else process.env.AIO_SDK_ROOT = previousRoot
    }
  })

  it('moves to a free port when the configured port is busy', async () => {
    const { directory, service } = await tempService()
    const server = createServer()
    servers.push(server)
    const busy = await listen(server)
    const fake = join(directory, 'fake-port.mjs')
    await writeFile(fake, [
      "import { readFileSync } from 'node:fs'",
      "const index = process.argv.indexOf('--config')",
      "const config = JSON.parse(readFileSync(process.argv[index + 1], 'utf8'))",
      'const port = config.port',
      "process.stdout.write(JSON.stringify({ host: '127.0.0.1', port, url: `http://127.0.0.1:${port}` }) + '\\n')",
      'setInterval(() => undefined, 1000)',
    ].join('\n'))
    const previous = process.env.AIO_SDK_CLI
    process.env.AIO_SDK_CLI = fake
    try {
      await service.saveConfig({
        port: busy,
        upstreams: [{ id: 'p', baseURL: 'http://127.0.0.1:1' }],
        routes: { demo: [{ provider: 'p', model: 'm' }] },
      })
      const running = await service.start()
      expect(running.phase).toBe('running')
      expect(running.port).toBeGreaterThan(0)
      expect(running.port).not.toBe(busy)
      expect(running.portFallbackFrom).toBe(busy)
      expect((await service.config()).port).toBe(running.port)
      await service.stop()
    } finally {
      if (previous === undefined) delete process.env.AIO_SDK_CLI
      else process.env.AIO_SDK_CLI = previous
    }
  })

  it('reports a gateway that exits before it is ready', async () => {
    const { directory, service } = await tempService()
    const fake = join(directory, 'fake-aio-fail.mjs')
    await writeFile(fake, "process.stderr.write('missing driver\\n'); process.exit(1)")
    const previous = process.env.AIO_SDK_CLI
    process.env.AIO_SDK_CLI = fake
    process.env.AIO_GATEWAY_TEST_TOKEN = '0123456789abcdef'
    try {
      await service.saveConfig({
        tokenEnv: 'AIO_GATEWAY_TEST_TOKEN',
        port: 0,
        upstreams: [{ id: 'p', baseURL: 'http://127.0.0.1:1' }],
        routes: { demo: [{ provider: 'p', model: 'm' }] },
      })
      await expect(service.start()).rejects.toThrow(/missing driver/)
      expect(service.status().phase).toBe('failed')
    } finally {
      if (previous === undefined) delete process.env.AIO_SDK_CLI
      else process.env.AIO_SDK_CLI = previous
      delete process.env.AIO_GATEWAY_TEST_TOKEN
    }
  })

  it('reads routing attempts in sequence order and skips malformed lines', async () => {
    const { directory, service } = await tempService()
    await writeFile(
      service.tracePath,
      [
        JSON.stringify({ seq: 1, routeId: 1, at: '2026-12-05T00:00:00.000Z', model: 'group', dialect: 'openai-chat', provider: 'p', candidateModel: 'm', attempt: 0, outcome: 'retry' }),
        'not json',
        JSON.stringify({ seq: 2, routeId: 1, at: '2026-12-05T00:00:01.000Z', model: 'group', dialect: 'openai-chat', provider: 'p', candidateModel: 'm', attempt: 1, outcome: 'success' }),
      ].join('\n'),
    )
    const first = await service.trace(0)
    expect(first.entries.map((entry) => entry.seq)).toEqual([1, 2])
    expect(first.cursor).toBe(2)
    expect((await service.trace(first.cursor)).entries).toEqual([])
    expect(join(directory, 'llm-gateway-trace.jsonl')).toBe(service.tracePath)
    expect(await service.clearTrace()).toBe(true)
    expect(await service.clearTrace()).toBe(false)
  })

  it('probes an OpenAI-compatible model list and surfaces HTTP errors', async () => {
    const { service } = await tempService()
    let authorization = ''
    const server = createServer((request, response) => {
      authorization = String(request.headers.authorization ?? '')
      if (request.url === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: [{ id: 'model-b' }, { id: 'model-a' }] }))
        return
      }
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'unauthorized' }))
    })
    servers.push(server)
    const port = await listen(server)
    const result = await service.probeModels({ baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'stored-secret-key' })
    expect(result.models).toEqual(['model-a', 'model-b'])
    expect(authorization).toBe('Bearer stored-secret-key')
    await expect(service.probeModels({ baseURL: `http://127.0.0.1:${port}/denied`, apiKey: 'stored-secret-key' })).rejects.toThrow(/HTTP 401/)
  })
})
