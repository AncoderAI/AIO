import { once } from 'node:events'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { runGateway } from '../../research/tauri-spike/gateway/gateway-runtime'

it('shares no caller credentials with upstreams, fails over, rotates and follows atomic config replacements', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-native-gateway-'))
  const config = join(dir, 'runtime.json')
  const trace = join(dir, 'trace.jsonl')
  const token = 'only-for-desktop-clients'
  const seen: Array<[string, string | undefined]> = []
  const server = createServer(async (req, res) => {
    let data = ''
    for await (const part of req) data += part
    const { model } = JSON.parse(data)
    seen.push([model, req.headers.authorization])
    if (model === 'unavailable') return res.writeHead(503).end('private upstream detail')
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model, choices: [] }))
  })
  let gateway: Awaited<ReturnType<typeof runGateway>> | undefined
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing upstream address')
    const save = async (route: string, models: string[]) => {
      const next = {
        token, port: 0, strategy: 'rotate', groupDefaults: { patience: -1 },
        upstreams: [{ id: 'local', baseURL: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: 'PROVIDER_KEY', models: ['direct'] }],
        routes: { [route]: models.map((model) => ({ model, provider: 'local' })) },
      }
      await writeFile(config + '.tmp', JSON.stringify(next))
      await rename(config + '.tmp', config)
    }
    await save('initial', ['unavailable', 'b'])
    gateway = await runGateway({ config, trace, watch: true, env: { PROVIDER_KEY: 'local-test-key' } })
    const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
    const endpoint = gateway.address.url + '/v1/'
    const send = async (model: string) => {
      const response = await fetch(endpoint + 'chat/completions', {
        headers, method: 'POST', body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }] }),
        signal: AbortSignal.timeout(3_000),
      })
      return response.json()
    }
    expect(await send('initial')).toMatchObject({ model: 'b' })
    expect(seen[0][0]).toBe('unavailable')
    expect(await send('direct')).toMatchObject({ model: 'direct' })
    for (const name of ['second', 'third']) {
      await save(name, ['x', 'y'])
      await vi.waitFor(async () => {
        const catalog = await (await fetch(endpoint + 'models', { headers })).text()
        expect(catalog).toContain(name)
      }, { timeout: 3000 })
      expect(await send(name)).toMatchObject({ model: 'x' })
      expect(await send(name)).toMatchObject({ model: 'y' })
    }
    expect(seen.every(([, auth]) => auth === 'Bearer local-test-key')).toBe(true)
    const log = await readFile(trace, 'utf8')
    expect(log).toContain('unavailable')
    expect(log).not.toMatch(/local-test-key|only-for-desktop-clients|private upstream detail/)
  } finally {
    await gateway?.close()
    server.close()
    server.closeAllConnections()
    await rm(dir, { recursive: true, force: true })
  }
}, 15_000)
