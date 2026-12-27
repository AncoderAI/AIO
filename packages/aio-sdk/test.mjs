import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createAioClient } from '@ancoder/aio-sdk'

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const run = promisify(execFile)

async function desktop(t) {
  const home = await mkdtemp(join(tmpdir(), 'aio-sdk-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, '.aio')
  await mkdir(dir)
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of Object.keys(env)) if (/^AIO_BOT_/i.test(key)) delete env[key]
  const invoke = (args, input, overrides) => {
    const result = run(process.execPath, [cli, ...args, '--json'], {
      env: { ...env, ...overrides },
    })
    result.child.stdin.end(input)
    return result.then(({ stdout }) => JSON.parse(stdout))
  }
  return {
    env,
    invoke,
    discovery: join(dir, 'control-v1.json'),
    credentials: join(dir, 'credentials-v1.json'),
  }
}

test('staged pairing survives a killed lock owner and ambiguous confirmation', async (t) => {
  const { env, invoke, discovery, credentials } = await desktop(t)
  const expiresAt = new Date(Date.now() + 600000).toISOString()
  const started = Promise.withResolvers()
  const confirms = []
  let drop = 0
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    if (req.url === '/v1/agents') {
      assert.equal(req.headers.authorization, 'Bearer recovered')
      return res.end('{}')
    }
    assert.equal(req.method, 'POST')
    if (req.url === '/v1/pair') {
      const { code, ...options } = JSON.parse(body)
      assert.deepEqual(options, { staged: true, expectedProjectId: 'A' })
      if (code === 'hang') return started.resolve()
      return res.end(
        JSON.stringify({
          token: code,
          projectId: code === 'wrong' ? 'B' : 'A',
          pending: true,
          expiresAt,
        }),
      )
    }
    assert.equal(req.url, '/v1/pair/confirm')
    assert.equal(body, '')
    confirms.push(req.headers.authorization)
    if (req.headers.authorization === 'Bearer denied') {
      res.writeHead(401)
      return res.end('{}')
    }
    if (drop > 0) {
      drop--
      return req.socket.destroy()
    }
    res.end('{"confirmed":true}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}`
  await writeFile(discovery, JSON.stringify({ url }))
  await mkdir(`${credentials}.lock`)
  const args = ['connect', '--stdin', '--expected-project-id', 'A']
  const pair = (code) => invoke(args, code)
  const owner = run(process.execPath, [cli, ...args], { env })
  owner.child.stdin.end('hang')
  await Promise.race([started.promise, owner])
  owner.child.kill('SIGKILL')
  await assert.rejects(owner)
  drop = 1
  assert.equal((await pair('first')).connected, true)
  assert.deepEqual(confirms, ['Bearer first', 'Bearer first'])
  const original = await readFile(credentials, 'utf8')
  await assert.rejects(pair('wrong'), /expected project/)
  await assert.rejects(pair('denied'), /401/)
  assert.equal(confirms.length, 3)
  assert.equal(await readFile(credentials, 'utf8'), original)
  await mkdir(`${credentials}.pending`)
  await assert.rejects(pair('unwritable'))
  assert.equal(confirms.length, 3)
  assert.equal(await readFile(credentials, 'utf8'), original)
  await rm(`${credentials}.pending`, { recursive: true })
  drop = 2
  await assert.rejects(pair('recovered'))
  assert.equal(await readFile(credentials, 'utf8'), original)
  await assert.rejects(invoke(['status', '--expected-project-id', 'B']), /expected project/)
  assert.equal(confirms.length, 5)
  assert.equal(await readFile(credentials, 'utf8'), original)
  await assert.rejects(pair('denied'), /401/)
  assert.equal(JSON.parse(await readFile(credentials)).token, 'recovered')
  assert.equal((await invoke(['status'])).connected, true)
  assert.equal(JSON.parse(await readFile(credentials)).token, 'recovered')
  assert.deepEqual(confirms.slice(3), [...Array(3).fill('Bearer recovered'), 'Bearer denied'])
})

test('offline help and missing session', async (t) => {
  const { env } = await desktop(t)
  const { stdout } = await run(process.execPath, [cli, '--help'], { env })
  assert.match(stdout, /agent-list/)
  await assert.rejects(run(process.execPath, [cli, 'task-list'], { env }), {
    code: 1,
  })
})

test('desktop pairing, scoped commands, Bot isolation and remote revocation', async (t) => {
  const { invoke, discovery, credentials } = await desktop(t)
  const calls = []
  const expiresAt = new Date(Date.now() + 600000).toISOString()
  const task = { task: 'review', generation: 7, status: 'running' }
  const server = createServer(async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    const { method, url } = req
    calls.push({
      method,
      url,
      auth: req.headers.authorization,
      body: raw && JSON.parse(raw),
    })
    const send = (value) => res.end(JSON.stringify(value))
    if (url === '/v1/pair')
      return send(method === 'POST' ? { token: 'private-token', expiresAt } : { ok: true })
    if (url === '/v1/agents') return send({ agents: [] })
    if (url === '/v1/agents/pi/models') return send({ models: [] })
    if (url === '/v1/tasks' && method === 'GET') return send({ tasks: [task] })
    if (url.includes('?')) return send({ ...task, status: 'idle' })
    return send(task)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}`
  const publish = (url) => writeFile(discovery, JSON.stringify({ url }))
  await publish(url)
  assert.deepEqual(await invoke(['connect', '--stdin'], '001234\n'), {
    mode: 'desktop',
    connected: true,
    expiresAt,
  })
  assert.deepEqual(calls[0], {
    method: 'POST',
    url: '/v1/pair',
    auth: undefined,
    body: { code: '001234', staged: true },
  })
  assert.deepEqual(JSON.parse(await readFile(discovery)), { url })
  assert.deepEqual(JSON.parse(await readFile(credentials)), {
    url,
    token: 'private-token',
    expiresAt,
  })
  if (process.platform !== 'win32') assert.equal((await stat(credentials)).mode & 0o777, 0o600)
  assert.equal((await invoke(['status'])).connected, true)
  assert.deepEqual(await invoke(['agent', 'list']), { agents: [] })
  assert.deepEqual(await invoke(['model', 'list', 'pi']), { models: [] })
  assert.deepEqual(await invoke(['task', 'list']), { tasks: [task] })
  const input = {
    task: 'review',
    agent: 'pi',
    prompt: '中文\n--help',
    model: 'demo',
  }
  await invoke(['task', 'start', '--json-stdin'], JSON.stringify({ ...input, timeoutMs: 42 }))
  assert.deepEqual(calls.at(-2).body, input)
  assert.equal(calls.at(-1).url, '/v1/tasks/review?generation=7&waitMs=42')
  await invoke(['task', 'continue', 'review', '--stdin', '--request-id', 'review-2'], '{"raw":true}\n')
  assert.deepEqual(calls.at(-2).body, { prompt: '{"raw":true}\n', requestId: 'review-2' })
  assert.equal(calls.at(-2).url, '/v1/tasks/review/input')
  await invoke(['task-start', 'review', 'pi', 'one', 'two', '--model', 'demo'])
  assert.equal(calls.at(-2).body.prompt, 'one two')
  await invoke(['task-continue', 'review', 'three', 'four'])
  assert.equal(calls.at(-2).body.prompt, 'three four')
  assert.match(calls.at(-2).body.requestId, /^[a-f0-9-]{36}$/)
  await invoke(['task', 'wait', 'review'])
  assert.equal(calls.at(-2).url, '/v1/tasks/review')
  assert.equal(calls.at(-1).url, '/v1/tasks/review?generation=7&waitMs=0')
  const limited = { AIO_BOT_API_URL: url, AIO_BOT_CAPABILITY: 'limited' }
  await invoke(['task-list'], undefined, limited)
  assert.equal(calls.pop().auth, 'Bearer limited')
  const before = calls.length
  await assert.rejects(invoke(['disconnect'], undefined, limited), /inside an AIO Bot/)
  await assert.rejects(invoke(['connect', '--stdin'], 'code', limited), /inside an AIO Bot/)
  await assert.rejects(
    invoke(['task-list'], undefined, { AIO_BOT_CAPABILITY: 'limited' }),
    /Incomplete/,
  )
  await assert.rejects(invoke(['events']), /Bot/)
  await publish('http://127.0.0.1:1')
  await assert.rejects(invoke(['task-list']), /URL changed/)
  await assert.rejects(stat(credentials), { code: 'ENOENT' })
  await publish(url)
  assert.equal(calls.length, before)
  await invoke(['connect', '--stdin'], 'new-code')
  calls.pop()
  assert.equal((await invoke(['disconnect'])).connected, false)
  assert.equal(calls.at(-1).method, 'DELETE')
  assert.equal(calls.at(-1).url, '/v1/pair')
  assert.ok(calls.slice(1).every(({ auth }) => auth === 'Bearer private-token'))
  await assert.rejects(stat(credentials), { code: 'ENOENT' })
  assert.equal((await invoke(['status'])).connected, false)
})

test('retry a lost continuation receipt only with the same ID on a supporting desktop', async (t) => {
  const { invoke } = await desktop(t)
  const submissions = []
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      res.setHeader('AIO-Continuation-Idempotency', '1')
      return res.end(JSON.stringify({ task: 'x', generation: 2, status: 'idle' }))
    }
    let body = ''
    for await (const chunk of req) body += chunk
    submissions.push(JSON.parse(body))
    if (submissions.length === 1) return req.socket.destroy()
    res.end(JSON.stringify({ task: 'x', generation: 2, status: 'idle', replayed: true }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const bot = { AIO_BOT_API_URL: 'http://127.0.0.1:' + server.address().port, AIO_BOT_CAPABILITY: 'test' }
  const result = await invoke(['task-continue', 'x', 'check'], undefined, bot)
  assert.equal(result.generation, 2)
  assert.equal(submissions.length, 2)
  assert.match(submissions[0].requestId, /^[a-f0-9-]{36}$/)
  assert.deepEqual(submissions[1], submissions[0])
})

test('reject unsafe endpoints, redirects and stale generations without replay or fallback', async (t) => {
  const { invoke, discovery } = await desktop(t)
  let requests = 0
  const server = createServer((req, res) => {
    requests++
    if (req.url === '/v1/pair' || req.url === '/v1/agents') {
      res.writeHead(307, { location: '/leak' })
      return res.end('{"error":"denied"}')
    }
    if (req.url === '/v1/tasks/x/input') return req.socket.destroy()
    const task = { task: 'x', generation: 1, status: 'running' }
    if (req.url.includes('?')) Object.assign(task, { generation: 2, status: 'idle' })
    res.end(JSON.stringify(task))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}`
  for (const unsafe of [
    `${url}/`,
    `${url}@example.org`,
    url.replace('127.0.0.1', '127.1'),
    'https://localhost:1234',
  ]) {
    await writeFile(discovery, JSON.stringify({ url: unsafe }))
    await assert.rejects(invoke(['connect', '--stdin'], 'code'), /loopback/)
  }
  assert.equal(requests, 0)
  await writeFile(discovery, JSON.stringify({ url }))
  await assert.rejects(invoke(['connect', '--stdin'], 'code'), /307/)
  const bot = { AIO_BOT_API_URL: url, AIO_BOT_CAPABILITY: 'limited' }
  await assert.rejects(invoke(['agent-list'], undefined, bot), /307/)
  await assert.rejects(invoke(['task-start', 'x', 'pi', 'prompt'], undefined, bot), /changed/)
  await assert.rejects(invoke(['task-continue', 'x', 'prompt'], undefined, bot))
  await assert.rejects(
    invoke(['task-start', 'x', 'pi', 'prompt', '--timeout-ms', '86400001'], undefined, bot),
    /timeout/,
  )
  assert.equal(requests, 6) // One capability probe, no second POST to an older desktop.
})

test('SDK and aio use direct Bot HTTP with bundled fallback for plans', async (t) => {
  const calls = []
  const task = { task: 'example', generation: 1, status: 'running' }
  const server = createServer(async (req, res) => {
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) body += chunk
    calls.push({
      url: req.url,
      body: body && JSON.parse(body),
      auth: req.headers.authorization,
    })
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/v1/agents') return res.end('{"agents":[]}')
    if (req.url === '/v1/task-plans')
      return res.end(JSON.stringify({ id: 'p1', status: 'started', tasks: [task] }))
    if (req.url === '/v1/tasks/example?generation=1&waitMs=0')
      return res.end(JSON.stringify({ ...task, inputPending: true }))
    if (req.url.startsWith('/v1/tasks')) return res.end(JSON.stringify(task))
    res.writeHead(403)
    res.end('{"error":"denied"}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const env = {
    AIO_BOT_API_URL: `http://127.0.0.1:${server.address().port}`,
    AIO_BOT_CAPABILITY: 'test-only',
    AIO_BOT_NODE: process.execPath,
    AIO_BOT_CLI: fileURLToPath(
      new URL('../../research/tauri-spike/sidecar/aio-bot-cli.cjs', import.meta.url),
    ),
  }
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key]
    t.after(() => {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    })
    process.env[key] = value
  }
  const client = createAioClient()
  const result = await run(process.execPath, [cli, 'agent-list', '--json'])
  assert.deepEqual(JSON.parse(result.stdout), await client.listAgents())
  const prompt = '--help 中文\n"$HOME" & more'
  const input = {
    task: 'example',
    agent: 'codex',
    model: 'test-model',
    prompt,
  }
  const started = await client.startTask({ ...input, timeoutMs: 50 })
  assert.equal(started.timedOut, true)
  assert.deepEqual(calls.at(-2).body, input)
  assert.equal(calls.at(-1).url, '/v1/tasks/example?generation=1&waitMs=50')
  await client.continueTask({ task: 'example', prompt, timeoutMs: 50 })
  assert.equal(calls.at(-2).body.prompt, prompt)
  assert.match(calls.at(-2).body.requestId, /^[a-f0-9-]{36}$/)
  assert.equal(calls.at(-2).url, '/v1/tasks/example/input')
  assert.equal((await client.waitTask('example', 50)).timedOut, true)
  const tasks = [{ ...input, reason: 'test' }]
  const plan = await client.planTasks(tasks)
  assert.deepEqual(calls.at(-1).body, { tasks })
  const team = {
    ...plan,
    dispatchStatus: 'started',
    status: 'running',
    tasks: [{ ...task, inputPending: true }],
    inputPending: true,
  }
  assert.deepEqual(await client.runTeam(tasks), team)
  assert.deepEqual(calls.at(-2).body, { tasks })
  const command = run(process.execPath, [cli, 'task-team', '--stdin', '--json'])
  command.child.stdin.end(JSON.stringify({ tasks }))
  assert.deepEqual(JSON.parse((await command).stdout), team)
  await assert.rejects(client.listModels('codex'), /denied/)
  assert.ok(calls.every((call) => call.auth === 'Bearer test-only'))
})

test('desktop clients pin credentials across CLI replacement and delayed responses', async (t) => {
  const { env, invoke, discovery, credentials } = await desktop(t)
  const expiresAt = new Date(Date.now() + 600000).toISOString()
  const requests = []
  let delayed
  const server = createServer(async (req, res) => {
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      const { code } = JSON.parse(body)
      return res.end(JSON.stringify({ token: code, projectId: code[0], expiresAt }))
    }
    requests.push(req.headers.authorization)
    if (delayed) {
      const { status, release } = delayed
      delayed = undefined
      release(res)
      res.statusCode = status
      return
    }
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}`
  await writeFile(discovery, JSON.stringify({ url }))
  const sdk = (source) =>
    run(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          "import assert from 'node:assert/strict'",
          "import { createAioClient } from '@ancoder/aio-sdk'",
          'const client = createAioClient()',
          source,
        ].join('\n'),
      ],
      { env, cwd: fileURLToPath(new URL('.', import.meta.url)) },
    )
  const pair = (code) => invoke(['connect', '--stdin'], code)
  assert.equal((await pair('A1')).projectId, 'A')
  assert.equal((await invoke(['status', '--expected-project-id', 'A'])).projectId, 'A')
  await assert.rejects(invoke(['task-list', '--expected-project-id', 'B']), /expected project/)
  await assert.rejects(
    invoke(['connect', '--stdin', '--expected-project-id', 'B'], 'A2'),
    /expected project/,
  )
  assert.equal(JSON.parse(await readFile(credentials)).token, 'A1')
  await sdk(`
    const second = createAioClient()
    await Promise.all([client.listTasks(), client.listAgents()])
    assert.equal((await second.connect('A3')).projectId, 'A')
    await assert.rejects(client.listTasks(), /credentials changed/)
    await assert.rejects(client.disconnect(), /credentials changed/)
    await assert.rejects(client.status(), /credentials changed/)
    await Promise.all([client.connect('B1'), client.listTasks()])
    await assert.rejects(second.listTasks(), /credentials changed/)
  `)
  assert.deepEqual(requests, ['Bearer A1', 'Bearer A1', 'Bearer A1', 'Bearer B1'])
  for (const [status, source, code] of [
    [200, 'assert.equal((await client.disconnect()).remoteRevoked, true)', 'C1'],
    [401, 'await assert.rejects(client.listTasks(), /401/)', 'D1'],
  ]) {
    const response = new Promise((release) => {
      delayed = { status, release }
    })
    const operation = sdk(source)
    const res = await Promise.race([response, operation])
    try {
      await pair(code)
    } finally {
      res.end('{}')
    }
    await operation
    assert.equal(JSON.parse(await readFile(credentials)).token, code)
  }
})

test('stale desktop credentials are removed without claiming remote revocation', async (t) => {
  const { invoke, discovery, credentials } = await desktop(t)
  const server = createServer((req, res) => {
    if (req.method === 'POST') {
      return res.end(
        JSON.stringify({
          token: 'old',
          expiresAt: new Date(Date.now() + 600000),
        }),
      )
    }
    res.writeHead(401)
    res.end('unauthorized')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}`
  await writeFile(discovery, JSON.stringify({ url }))
  const pair = () => invoke(['connect', '--stdin'], 'code')
  const removed = () => assert.rejects(stat(credentials), { code: 'ENOENT' })
  await pair()
  await assert.rejects(invoke(['task-list', '--expected-project-id', 'A']), /expected project/)
  await assert.rejects(invoke(['task-list']), /401/)
  await removed()
  await pair()
  assert.equal((await invoke(['disconnect'])).remoteRevoked, false)
  await removed()
  await pair()
  await writeFile(credentials, JSON.stringify({ url, token: 'old', expiresAt: new Date(0) }))
  assert.equal((await invoke(['status'])).connected, false)
  await removed()
  await pair()
  await writeFile(discovery, JSON.stringify({ url: 'http://127.0.0.1:1' }))
  assert.equal((await invoke(['disconnect'])).remoteRevoked, false)
  await removed()
  await writeFile(discovery, JSON.stringify({ url }))
  await pair()
  await rm(discovery)
  assert.equal((await invoke(['disconnect'])).remoteRevoked, false)
  await removed()
  await writeFile(discovery, JSON.stringify({ url }))
  await pair()
  await new Promise((resolve) => server.close(resolve))
  assert.equal((await invoke(['disconnect'])).remoteRevoked, false)
  await removed()
})
