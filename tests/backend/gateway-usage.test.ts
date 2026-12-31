import { channel } from 'node:diagnostics_channel'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { measurementFile, parseMeasurement, recordUsage } from '../../research/tauri-spike/usage/capture'
import { observeGateway } from '../../research/tauri-spike/usage/gateway'

it('meters only completed local HTTP responses and preserves bytes, callbacks and backpressure', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'gateway-meter-'))
  const unsubscribe = observeGateway(profile)
  let body = ''
  let stream = false
  let status = 200
  let abort = false
  let callbacks = 0
  let blocked = false
  const server = createServer((req, res) => {
    req.resume()
    res.writeHead(status, { 'content-type': stream ? 'text/event-stream; charset=utf-8' : 'application/json' })
    const bytes = Buffer.from(body)
    const split = abort ? bytes.length : Math.floor(bytes.length / 2)
    if (!res.write(bytes.subarray(0, split), () => callbacks++)) blocked = true
    if (abort) return res.destroy()
    res.end(bytes.subarray(split), () => callbacks++)
  })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing port')
    const send = async (path = 'chat/completions', agent = 'pi/1', headers = {}) => {
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/${path}`, {
        method: 'POST', headers: { 'user-agent': agent, authorization: 'Bearer secret', ...headers }, body: 'private request',
      })
      expect(response.status).toBe(status)
      expect(await response.text()).toBe(body)
    }
    const chat = (id: string) => JSON.stringify({
      id, model: 'm1', choices: [{ message: { content: 'private reply' } }],
      usage: { prompt_tokens: 20, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 5, cache_write_tokens: 2 } },
    })
    body = chat('json')
    // Force a filesystem error, then retry the same response ID.
    const diagnostics = channel('aio.gateway.usage')
    const events: unknown[] = []
    const collect = (event: unknown) => events.push(event)
    diagnostics.subscribe(collect)
    try {
      await writeFile(join(profile, 'usage'), '')
      await send()
      await expect.poll(() => events).toEqual([{ reason: 'write-failed' }])
      await rm(join(profile, 'usage'))
    } finally {
      diagnostics.unsubscribe(collect)
    }
    await send()
    await send()
    expect(callbacks).toBe(6)
    body = chat('unknown')
    await send('chat/completions', 'OpenAI/JS')
    await send('chat/completions', 'pi/1', { 'x-aio-agent': 'omp' })
    body = chat('person@example.org')
    await send()
    body = chat('unsafe').replace('m1', 'vendor/sk-proj-private123')
    await send()
    body = '{"id":"no-usage","model":"m1"}'
    await send()
    body = 'invalid JSON'
    await send()
    body = JSON.stringify({ ...JSON.parse(chat('incomplete')), status: 'incomplete' })
    await send('responses', 'codex_cli_rs/1')
    status = 503
    body = chat('failed')
    await send()
    status = 200
    body = ' '.repeat(1024 * 1024) + chat('huge')
    await send()
    expect(blocked).toBe(true)
    stream = true
    body = `data: ${chat('partial')}\n\n`
    await send()
    body += 'event: error\ndata: {"type":"error"}\n\ndata: [DONE]\n\n'
    await send()
    body = `data: ${' '.repeat(132000)}${chat('large-frame')}\n\ndata: [DONE]\n\n`
    await send()
    body = `data: ${chat('aborted')}\n\ndata: [DONE]\n\n`
    abort = true
    await expect(send()).rejects.toThrow()
    abort = false
    body = `${': keepalive\r\n\r\n'.repeat(80000)}data: ${chat('chat')}\r\n\r\ndata: [DONE]\r\n\r\n`
    await send('chat/completions', 'OpenAI/JS', { 'x-aio-agent': 'omp' })
    body = [
      { type: 'message_start', message: { id: 'msg', model: 'claude-m', usage: { input_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: 2, output_tokens: 1 } } },
      { type: 'message_delta', usage: { output_tokens: 9 } },
      { type: 'message_stop' },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
    await send('messages?beta=true', 'claude-cli/1')
    body = `data: ${JSON.stringify({ type: 'response.completed', response: {
      id: 'resp', status: 'completed', model: 'gpt', usage: { input_tokens: 8, output_tokens: 2, input_tokens_details: { cached_tokens: 3 } },
    } })}\n\n`
    await send('responses', 'codex_cli_rs/1')
    const rows = async () => (await readFile(measurementFile(profile), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    await expect.poll(async () => (await rows()).length).toBe(4)
    const measured = await rows()
    expect(JSON.stringify(measured)).not.toMatch(/secret|private/)
    expect(measured).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'json', source: 'gateway', app: 'pi', inputTokens: 13, cacheReadTokens: 5, cacheWriteTokens: 2 }),
      expect.objectContaining({ id: 'chat', app: 'omp', outputTokens: 3 }),
      expect.objectContaining({ id: 'msg', app: 'claude', inputTokens: 5, outputTokens: 9, cacheReadTokens: 7, cacheWriteTokens: 2 }),
      expect.objectContaining({ id: 'resp', app: 'codex', inputTokens: 5, cacheReadTokens: 3 }),
    ]))
  } finally {
    unsubscribe()
    server.close()
    server.closeAllConnections()
    await rm(profile, { recursive: true, force: true })
  }
})

it('preloads the observer in the built-in gateway and preserves gateway authentication', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'aio gateway fixture-'))
  const upstream = createServer((req, res) => {
    req.resume()
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'msg_local', model: 'fixture', type: 'message', usage: { input_tokens: 4, output_tokens: 2 } }))
  })
  const entry = resolve('research/tauri-spike')
  const servicePath = join(profile, 'service.cjs')
  try {
    await build({
      entryPoints: {
        service: join(entry, 'gateway/gateway-service.ts'),
        'gateway-usage': join(entry, 'usage/gateway-preload.ts'),
        'gateway-runtime': join(entry, 'gateway/gateway-runtime.ts'),
      },
      outdir: profile, outExtension: { '.js': '.cjs' }, bundle: true, platform: 'node', format: 'cjs',
    })
    const { LlmGatewayService } = createRequire(import.meta.url)(servicePath) as typeof import('../../research/tauri-spike/gateway/gateway-service')
    const service = new LlmGatewayService(profile, profile)
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
    const address = upstream.address()
    if (!address || typeof address === 'string') throw new Error('Missing port')
    try {
      const token = 'local-fixture-gateway-token'
      await service.saveConfig({
        token,
        upstreams: [{ id: 'local', driver: 'anthropic-compatible', baseURL: `http://127.0.0.1:${address.port}`, apiKey: 'local-fixture-key' }],
        routes: { fixture: [{ provider: 'local', model: 'fixture' }] },
      })
      const { url } = await service.start()
      const send = (key: string) => fetch(`${url}/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'user-agent': 'claude-cli/1' },
        body: JSON.stringify({ model: 'fixture', messages: [{ role: 'user', content: 'private request' }], max_tokens: 32 }),
      })
      expect((await send('wrong')).status).toBe(401)
      expect(await (await send(token)).json()).toMatchObject({ id: 'msg_local' })
      await expect.poll(async () => JSON.parse(await readFile(measurementFile(profile), 'utf8'))).toMatchObject({
        id: 'msg_local', source: 'gateway', app: 'claude', inputTokens: 4, outputTokens: 2,
      })
    } finally {
      await service.dispose()
    }
  } finally {
    upstream.close()
    upstream.closeAllConnections()
    await rm(profile, { recursive: true, force: true })
  }
}, 20000)

it('filters sensitive SDK metadata on write and replay and accepts model versions', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'gateway-labels-'))
  const row = {
    source: 'grok-sdk', app: 'grok-build', id: 'msg_123', provider: 'xai', timestamp: Date.now(),
    model: 'vendor/claude-3.5@20241022', inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0,
  } as const
  try {
    for (const field of ['id', 'model', 'provider']) {
      for (const value of ['me+tag@example.com', 'vendor/SK-ant-private123', 'ghp_private123', 'api_key=private']) {
        const invalid = { ...row, [field]: value }
        expect(parseMeasurement(JSON.stringify(invalid))).toBeUndefined()
        await expect(recordUsage(profile, invalid)).rejects.toThrow('Invalid usage measurement')
      }
    }
    const models = [row.model, 'openai/gpt-4.1:free', 'xai-grok-4', '@cf/meta/llama-3.1+fast']
    for (const model of models) await recordUsage(profile, { ...row, model })
    const lines = (await readFile(measurementFile(profile), 'utf8')).trim().split('\n')
    expect(lines.map(line => parseMeasurement(line)?.model)).toEqual(models)
  } finally {
    await rm(profile, { recursive: true, force: true })
  }
})

it('meters simultaneous HTTP completions and reports overflow without response data', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'gateway-burst-'))
  const diagnostics = channel('aio.gateway.usage')
  const events: unknown[] = []
  const collect = (event: unknown) => events.push(event)
  diagnostics.subscribe(collect)
  const unsubscribe = observeGateway(profile)
  const pending: (() => void)[] = []
  const server = createServer((req, res) => {
    req.resume()
    const id = 'private-' + pending.length
    res.writeHead(200, { 'content-type': 'application/json' })
    pending.push(() => res.end(JSON.stringify({
      id, model: 'vendor/model@20241022', usage: { prompt_tokens: 2, completion_tokens: 1 },
    })))
    if (pending.length === 72) for (const finish of pending) finish()
  })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing port')
    await Promise.all(Array.from({ length: 72 }, async () => {
      const response = await fetch('http://127.0.0.1:' + address.port + '/v1/chat/completions', {
        method: 'POST', headers: { 'user-agent': 'pi/1' },
      })
      expect(await response.json()).toMatchObject({ model: 'vendor/model@20241022' })
    }))
    expect(events).toEqual(Array(8).fill({ reason: 'observer-limit' }))
    await expect.poll(async () => {
      const lines = (await readFile(measurementFile(profile), 'utf8')).trim().split('\n')
      return new Set(lines.map(line => JSON.parse(line).id)).size
    }).toBe(64)
  } finally {
    unsubscribe()
    diagnostics.unsubscribe(collect)
    server.close()
    server.closeAllConnections()
    await rm(profile, { recursive: true, force: true })
  }
})
