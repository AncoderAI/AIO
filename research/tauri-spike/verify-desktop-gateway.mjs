// Exercise the actual packaged Node and gateway against a loopback-only upstream.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'

if (!process.argv[2]) throw new Error('Supply the extracted probe-sidecar directory')
const root = resolve(process.argv[2])
const node = join(root, process.platform === 'win32' ? 'node.exe' : 'node')
const runtime = join(root, 'gateway-runtime.cjs')
assert.ok(existsSync(runtime), 'Missing desktop gateway')
assert.ok(!existsSync(join(root, 'sdk', 'aio.mjs')), 'Unexpected separate SDK in package')
const token = randomUUID()
const key = randomUUID()
const alias = 'aio-claude-terminal'
const requests = []
const upstream = createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  requests.push([req.url, JSON.parse(body).model, req.headers['x-api-key'] === key, req.headers.authorization === 'Bearer ' + key])
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ id: 'msg_test', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }))
})
const profile = await mkdtemp(join(tmpdir(), 'aio-gateway-check-'))
let child
try {
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const config = join(profile, 'runtime.json')
  const trace = join(profile, 'trace.jsonl')
  const routes = [{ provider: 'local', model: 'local-model' }]
  await writeFile(config, JSON.stringify({
    port: 0, tokenEnv: 'AIO_GATEWAY_TOKEN', strategy: 'order',
    upstreams: [{ id: 'local', driver: 'anthropic-compatible', apiKeyEnv: 'TEST_KEY',
      baseURL: `http://127.0.0.1:${upstream.address().port}/anthropic` }],
    routes: { group: routes, [alias]: routes },
  }))
  child = spawn(node, [runtime, 'gateway', '--config', config, '--routing-trace', trace, '--watch-config'], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, TEST_KEY: key, AIO_GATEWAY_TOKEN: token },
  })
  const lines = createInterface({ input: child.stdout })
  const signal = AbortSignal.timeout(15_000)
  const [line] = await Promise.race([
    once(lines, 'line', { signal }),
    once(child, 'exit', { signal }).then(([code]) => { throw new Error(`Gateway exited early (${code})`) }),
  ])
  const { url } = JSON.parse(line)
  assert.equal(new URL(url).hostname, '127.0.0.1')
  const send = (apiKey) => fetch(new URL('/v1/messages', url), {
    method: 'POST', signal, headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: alias, max_tokens: 16, messages: [{ role: 'user', content: 'ping' }] }),
  })
  assert.equal((await send('wrong')).status, 401)
  const response = await send(token)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).content[0].text, 'ok')
  assert.deepEqual(requests, [['/anthropic/v1/messages', 'local-model', true, false]])
  const log = await readFile(trace, 'utf8')
  assert.ok(log.includes(alias) && !log.includes(key) && !log.includes(token))
  console.log('Desktop gateway startup, authentication, Claude routing and trace verified')
} finally {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit')
    child.kill()
    await exited
  }
  upstream.close()
  upstream.closeAllConnections()
  await rm(profile, { recursive: true, force: true })
}
