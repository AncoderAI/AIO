import { Readable } from 'node:stream'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBotClient, parseBotCliArgs, requestBotControl, runBotCli } from '../../research/tauri-spike/bot-cli'

afterEach(() => vi.unstubAllGlobals())

async function withEventServer<T>(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  run: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  try { return await run(`http://127.0.0.1:${address.port}`) } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
}

interface CapturedRequest { url: string; method?: string; body?: unknown }

async function withJsonSequence<T>(responses: Record<string, unknown>[], run: (baseUrl: string, calls: CapturedRequest[]) => Promise<T>): Promise<T> {
  const calls: CapturedRequest[] = []
  return withEventServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      calls.push({ url: request.url ?? '', method: request.method, ...(text ? { body: JSON.parse(text) } : {}) })
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(responses.shift() ?? { error: 'Missing fixture response' }))
    })
  }, (baseUrl) => run(baseUrl, calls))
}

describe('AIO Bot CLI', () => {
  it('sends the initial Claude analysis as part of the create request', async () => {
    const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ terminalId: 'claude-1' }))
    vi.stubGlobal('fetch', fetchMock)
    const bot = createBotClient({ AIO_BOT_API_URL: 'http://127.0.0.1:12345', AIO_BOT_CAPABILITY: 'fixture' })
    const initialPrompt = '检查 PTC\n逐项列出证据'
    await bot.create('claude', { initialPrompt })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body))).toEqual({ agent: 'claude', initialPrompt })
  })

  it('exposes a script client for direct agent calls and optional durable dispatch', async () => {
    const fetchMock = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json({ terminalId: 'sdk-1' }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ status: 'running' }))
    vi.stubGlobal('fetch', fetchMock)
    const eventPaths: string[] = []
    await withEventServer((request, response) => {
      eventPaths.push(request.url ?? '')
      response.end(JSON.stringify({ status: 'completed', counts: { completed: 1 } }))
    }, async (baseUrl) => {
      const bot = createBotClient({ AIO_BOT_API_URL: baseUrl, AIO_BOT_CAPABILITY: 'fixture' })
      const worker = await bot.create('grok-build')
      await bot.send(worker.terminalId, 'Summarize the checks')
      await bot.queueStart('mixed', { tasks: [{ id: 'one', agent: 'claude', reviewer: 'grok-build', prompt: 'Add checks' }] })
      expect(await bot.queueWait('mixed', 0)).toEqual({ status: 'completed', counts: { completed: 1 } })
    })
    expect(fetchMock.mock.calls.map(([url]) => url.pathname)).toEqual([
      '/v1/terminals', '/v1/terminals/sdk-1/input', '/v1/queues/mixed',
    ])
    expect(eventPaths).toEqual(['/v1/queues/mixed?waitUntil=terminal'])
    expect(JSON.parse(String(fetchMock.mock.calls[2]![1].body))).toMatchObject({
      tasks: [{ agent: 'claude', reviewer: 'grok-build' }],
    })
    expect(() => createBotClient({ AIO_BOT_API_URL: 'https://example.test', AIO_BOT_CAPABILITY: 'fixture' })).toThrow('Invalid AIO Bot control address')
  })

  it('exposes persistent named child tasks through the script client', async () => {
    const invalid = createBotClient({ AIO_BOT_API_URL: 'http://127.0.0.1:1', AIO_BOT_CAPABILITY: 'fixture' })
    await expect(invalid.startTask({ task: 'bad-timeout', agent: 'codex', prompt: 'work', timeoutMs: -1 }))
      .rejects.toThrow(/wait timeout/)
    await expect(invalid.continueTask({ task: 'bad-timeout', prompt: 'work', timeoutMs: 86_400_001 }))
      .rejects.toThrow(/wait timeout/)
    await withJsonSequence([
      { task: 'settings-fix', status: 'running', generation: 1 },
      { task: 'settings-fix', status: 'idle', generation: 1, lastResult: 'fixed' },
      { task: 'settings-fix', status: 'running', generation: 2 },
      { task: 'settings-fix', status: 'idle', generation: 2, lastResult: 'tested' },
      { tasks: [{ task: 'settings-fix', agent: 'codex' }] },
    ], async (baseUrl, calls) => {
      const bot = createBotClient({ AIO_BOT_API_URL: baseUrl, AIO_BOT_CAPABILITY: 'fixture' })
      await bot.startTask({ task: 'settings-fix', agent: 'codex', model: 'gpt-5.6-codex', prompt: 'Fix saving.' })
      await bot.continueTask({ task: 'settings-fix', prompt: 'Add regression coverage.' })
      await expect(bot.listTasks()).resolves.toEqual({ tasks: [{ task: 'settings-fix', agent: 'codex' }] })
      expect(calls.map(({ url }) => url)).toEqual([
        '/v1/tasks', '/v1/tasks/settings-fix?generation=1&waitMs=0', '/v1/tasks/settings-fix/input',
        '/v1/tasks/settings-fix?generation=2&waitMs=0', '/v1/tasks',
      ])
      expect(calls[0]?.body).toEqual({ task: 'settings-fix', agent: 'codex', model: 'gpt-5.6-codex', prompt: 'Fix saving.' })
      expect(calls[2]?.body).toEqual({ prompt: 'Add regression coverage.' })
      await expect(bot.continueTask({ task: 'settings-fix', prompt: '' })).rejects.toThrow(/requires a prompt/)
      await expect(bot.continueTask('../foreign', 'test')).rejects.toThrow(/valid task name/)
    })
  })

  it('parses named child task lifecycle commands', () => {
    expect(parseBotCliArgs(['task-list', '--json'])).toEqual({ command: 'task-list', args: {}, json: true })
    expect(parseBotCliArgs(['task-start', 'settings-fix', 'claude', 'Fix', 'saving.', '--model', 'sonnet'])).toEqual({
      command: 'task-start',
      args: { task: 'settings-fix', agent: 'claude', prompt: 'Fix saving.', model: 'sonnet', timeoutMs: 0 },
      json: false,
    })
    expect(parseBotCliArgs(['task-start', 'settings-fix', 'omp', '--stdin', '--json'])).toEqual({
      command: 'task-start', args: { task: 'settings-fix', agent: 'omp', stdin: true, timeoutMs: 0 }, json: true,
    })
    expect(parseBotCliArgs(['task-continue', 'settings-fix', '--stdin'])).toEqual({
      command: 'task-continue', args: { task: 'settings-fix', stdin: true, timeoutMs: 0 }, json: false,
    })
    expect(parseBotCliArgs(['task-continue', 'settings-fix', 'Check', '--timeout-ms', '60000'])).toMatchObject({
      command: 'task-continue', args: { task: 'settings-fix', prompt: 'Check', timeoutMs: 60_000 },
    })
    expect(() => parseBotCliArgs(['task-start', '../other', 'codex', 'Fix it'])).toThrow(/task name/)
    expect(() => parseBotCliArgs(['task-continue', 'settings-fix'])).toThrow(/prompt/)
    expect(() => parseBotCliArgs(['task-start', 'settings-fix', 'codex', 'Fix it', '--timeout-ms', '86400001'])).toThrow(/timeout-ms/)
  })

  it('routes named child task CLI requests to the persistent task API', async () => {
    const start = parseBotCliArgs(['task-start', 'settings-fix', 'grok-build', '--stdin'])
    if ('help' in start) throw new Error('Unexpected help')
    delete start.args.stdin
    start.args.prompt = 'Inspect state.\nImplement the fix.'
    const continuation = parseBotCliArgs(['task-continue', 'settings-fix', 'Add', 'tests'])
    if ('help' in continuation) throw new Error('Unexpected help')
    await withJsonSequence([
      { task: 'settings-fix', status: 'running', generation: 1 },
      { task: 'settings-fix', status: 'idle', generation: 1 },
      { task: 'settings-fix', status: 'running', generation: 2 },
      { task: 'settings-fix', status: 'idle', generation: 2 },
    ], async (baseUrl, calls) => {
      await requestBotControl(baseUrl, 'secret', start)
      await requestBotControl(baseUrl, 'secret', continuation)
      expect(calls[0]).toMatchObject({ url: '/v1/tasks', body: {
        task: 'settings-fix', agent: 'grok-build', prompt: 'Inspect state.\nImplement the fix.',
      } })
      expect(calls[1]?.url).toBe('/v1/tasks/settings-fix?generation=1&waitMs=0')
      expect(calls[2]).toMatchObject({ url: '/v1/tasks/settings-fix/input', body: { prompt: 'Add tests' } })
      expect(calls[3]?.url).toBe('/v1/tasks/settings-fix?generation=2&waitMs=0')
    })
  })

  it('parses queue commands and rejects invalid batch ids and wait bounds', () => {
    expect(parseBotCliArgs(['queue-start', 'batch-1', 'tasks.json', '--json'])).toEqual({
      command: 'queue-start', args: { batchId: 'batch-1', manifestPath: 'tasks.json' }, json: true,
    })
    expect(parseBotCliArgs(['queue-status', 'batch-1'])).toMatchObject({ command: 'queue-status', args: { batchId: 'batch-1' } })
    expect(parseBotCliArgs(['queue-resume', 'batch-1'])).toMatchObject({ command: 'queue-resume', args: { batchId: 'batch-1' } })
    expect(() => parseBotCliArgs(['queue-status', '../../other'])).toThrow(/batch id/)
    expect(parseBotCliArgs(['queue-wait', 'batch-1', '--timeout-ms', '0'])).toMatchObject({
      command: 'queue-wait', args: { batchId: 'batch-1', timeoutMs: 0 },
    })
  })

  it('waits for the terminal queue event in one request', async () => {
    const parsed = parseBotCliArgs(['queue-wait', 'batch-1', '--timeout-ms', '60000', '--json'])
    if ('help' in parsed) throw new Error('Unexpected help')
    const paths: string[] = []
    await withEventServer((request, response) => {
      paths.push(request.url ?? '')
      response.end(JSON.stringify({ status: 'completed', completed: 1000 }))
    }, async (baseUrl) => {
      expect(await requestBotControl(baseUrl, 'secret', parsed)).toEqual({ status: 'completed', completed: 1000 })
    })
    expect(paths).toEqual(['/v1/queues/batch-1?waitUntil=terminal&timeoutMs=60000'])
  })

  it('waits indefinitely without a client timer when requested', async () => {
    const parsed = parseBotCliArgs(['queue-wait', 'batch-1', '--timeout-ms', '0'])
    if ('help' in parsed) throw new Error('Unexpected help')
    await withEventServer((_request, response) => {
      setTimeout(() => response.end(JSON.stringify({ status: 'completed', completed: 4 })), 20)
    }, async (baseUrl) => {
      await expect(requestBotControl(baseUrl, 'secret', parsed)).resolves.toEqual({ status: 'completed', completed: 4 })
    })
  })

  it('requests details for a single task without loading the rest of the queue', async () => {
    const task = { id: 'task-1', worktree: 'fixture-worktree' }
    const fetchMock = vi.fn<(url: URL) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json(task))
    vi.stubGlobal('fetch', fetchMock)
    const parsed = parseBotCliArgs(['queue-status', 'batch-1', '--task-id', 'task-1', '--json'])
    if ('help' in parsed) throw new Error('Unexpected help')
    expect(await requestBotControl('http://127.0.0.1:12345', 'secret', parsed)).toEqual(task)
    expect(String(fetchMock.mock.calls[0][0])).toBe('http://127.0.0.1:12345/v1/queues/batch-1?taskId=task-1')
    expect(() => parseBotCliArgs(['queue-status', 'batch-1', '--task-id'])).toThrow(/task-id/)
  })

  it('returns the last queue summary on timeout without stopping the batch', async () => {
    const parsed = parseBotCliArgs(['queue-wait', 'batch-1', '--timeout-ms', '1'])
    if ('help' in parsed) throw new Error('Unexpected help')
    await withEventServer((_request, response) => response.end(JSON.stringify({ status: 'running', completed: 15 })), async (baseUrl) => {
      expect(await requestBotControl(baseUrl, 'secret', parsed)).toEqual({
        status: 'running', completed: 15, timedOut: true,
      })
    })
  })

  it('allows a shell to stream a multiline prompt without passing shell delimiters', () => {
    expect(parseBotCliArgs(['send', 'worker', '--stdin', '--json'])).toEqual({
      command: 'send', args: { terminalId: 'worker', stdin: true }, json: true,
    })
    expect(parseBotCliArgs(['create', 'codex', '--stdin', '--model', 'gpt-5.6-codex', '--json'])).toEqual({
      command: 'create', args: { agent: 'codex', model: 'gpt-5.6-codex', stdin: true }, json: true,
    })
    expect(parseBotCliArgs(['create', 'claude', '--stdin', '--model', 'sonnet', '--json'])).toEqual({
      command: 'create', args: { agent: 'claude', model: 'sonnet', stdin: true }, json: true,
    })
  })

  it('streams an exact multiline report without shell interpolation', async () => {
    const summary = '第一行包含单引号 \' 和双引号 "\n第二行包含 `backticks` 和 $(never-run)\n路径 C:\\repo\\file.ts'
    const fetchMock = vi.fn(async (_url: URL, init: RequestInit) => Response.json({ accepted: true, body: init.body }))
    vi.stubGlobal('fetch', fetchMock)

    expect(parseBotCliArgs(['report', 'completed', '--stdin', '--json'])).toEqual({
      command: 'report', args: { status: 'completed', stdin: true }, json: true,
    })
    await expect(runBotCli(
      ['report', 'completed', '--stdin', '--json'],
      { AIO_BOT_API_URL: 'http://127.0.0.1:12345', AIO_BOT_CAPABILITY: 'fixture' },
      Readable.from([summary]),
    )).resolves.toContain('accepted')
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body))).toEqual({ status: 'completed', summary })

    await expect(runBotCli(
      ['report', 'completed', '--stdin'],
      { AIO_BOT_API_URL: 'http://127.0.0.1:12345', AIO_BOT_CAPABILITY: 'fixture' },
      Readable.from(['\\'.repeat(70_000)]),
    )).rejects.toThrow(/JSON encoding/)
    expect(fetchMock).toHaveBeenCalledOnce()
  })
  it('parses terminal lifecycle commands into bounded structured arguments', () => {
    expect(parseBotCliArgs(['list', '--json'])).toEqual({ command: 'list', args: {}, json: true })
    expect(parseBotCliArgs(['create', 'claude', '--model', 'claude-opus-4-5'])).toEqual({ command: 'create', args: { agent: 'claude', model: 'claude-opus-4-5' }, json: false })
    expect(parseBotCliArgs(['create', 'codex'])).toEqual({ command: 'create', args: { agent: 'codex' }, json: false })
    expect(parseBotCliArgs(['send', 'terminal-1', 'fix', 'the', 'test'])).toEqual({ command: 'send', args: { terminalId: 'terminal-1', prompt: 'fix the test' }, json: false })
    expect(parseBotCliArgs(['close', 'terminal-1'])).toEqual({ command: 'close', args: { terminalId: 'terminal-1' }, json: false })
    expect(parseBotCliArgs(['events', '--wait', '25000'])).toEqual({ command: 'events', args: { wait: 25000 }, json: false })
    expect(parseBotCliArgs(['events', '--wait', 'next'])).toEqual({ command: 'events', args: { wait: 'next' }, json: false })
    expect(parseBotCliArgs(['report', 'done', 'tests', 'pass'])).toEqual({ command: 'report', args: { status: 'done', summary: 'tests pass' }, json: false })
  })

  it('rejects malformed or unsupported commands before contacting the host', () => {
    expect(() => parseBotCliArgs(['create', 'shell'])).toThrow(/omp, claude, codex, or grok-build/)
    expect(() => parseBotCliArgs(['create', 'codex', '--model'])).toThrow(/valid model id/)
    expect(() => parseBotCliArgs(['create', 'codex', '--model', "bad\nmodel"])).toThrow(/valid model id/)
    expect(() => parseBotCliArgs(['create', 'omp', '--stdin'])).toThrow(/Claude Code and Codex/)
    expect(() => parseBotCliArgs(['send', 'terminal-1'])).toThrow(/prompt/)
    expect(() => parseBotCliArgs(['close', 'one', 'two'])).toThrow(/one terminal id/)
    expect(() => parseBotCliArgs(['events', '--wait', '25001'])).toThrow(/25000/)
  })

  it('sends an authenticated request to the loopback control API', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ terminalId: 'worker-1' }), { status: 201, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    const parsed = parseBotCliArgs(['create', 'codex', '--model', 'gpt-5.6-codex'])
    if ('help' in parsed) throw new Error('Unexpected help')
    const result = await requestBotControl('http://127.0.0.1:12345', 'secret', parsed)
    expect(result).toEqual({ terminalId: 'worker-1' })
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = (fetchMock.mock.calls as unknown as [URL, RequestInit][])[0]
    expect(String(url)).toBe('http://127.0.0.1:12345/v1/terminals')
    expect(init).toMatchObject({ method: 'POST', headers: { authorization: 'Bearer secret', 'content-type': 'application/json' }, body: JSON.stringify({ agent: 'codex', model: 'gpt-5.6-codex' }) })

    const native = parseBotCliArgs(['create', 'codex', '--stdin'])
    if ('help' in native) throw new Error('Unexpected help')
    delete native.args.stdin
    native.args.initialPrompt = 'Inspect the tests.\nFix the failure.'
    await requestBotControl('http://127.0.0.1:12345', 'secret', native)
    const [, nativeInit] = (fetchMock.mock.calls as unknown as [URL, RequestInit][])[1]
    expect(nativeInit).toMatchObject({ method: 'POST', body: JSON.stringify({ agent: 'codex', initialPrompt: 'Inspect the tests.\nFix the failure.' }) })

    const send = parseBotCliArgs(['send', 'worker-1', 'fix', 'the', 'tests'])
    if ('help' in send) throw new Error('Unexpected help')
    await requestBotControl('http://127.0.0.1:12345', 'secret', send)
    const [sendUrl, sendInit] = (fetchMock.mock.calls as unknown as [URL, RequestInit][])[2]
    expect(String(sendUrl)).toBe('http://127.0.0.1:12345/v1/terminals/worker-1/input')
    expect(sendInit).toMatchObject({ method: 'POST', body: JSON.stringify({ data: 'fix the tests' }) })
  })
})
