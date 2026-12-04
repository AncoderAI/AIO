import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBotClient, parseBotCliArgs, requestBotControl, runBotCli } from '../../research/tauri-spike/bot-cli'

afterEach(() => vi.unstubAllGlobals())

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
      .mockResolvedValueOnce(Response.json({ status: 'running' }))
      .mockResolvedValueOnce(Response.json({ status: 'completed', counts: { completed: 1 } }))
    vi.stubGlobal('fetch', fetchMock)
    const bot = createBotClient({ AIO_BOT_API_URL: 'http://127.0.0.1:12345', AIO_BOT_CAPABILITY: 'fixture' })
    const worker = await bot.create('grok-build')
    await bot.send(worker.terminalId, 'Summarize the checks')
    await bot.queueStart('mixed', { tasks: [{ id: 'one', agent: 'claude', reviewer: 'grok-build', prompt: 'Add checks' }] })
    expect(await bot.queueWait('mixed', 60_000)).toEqual({ status: 'completed', counts: { completed: 1 } })
    expect(fetchMock.mock.calls.map(([url]) => url.pathname)).toEqual([
      '/v1/terminals', '/v1/terminals/sdk-1/input', '/v1/queues/mixed', '/v1/queues/mixed', '/v1/queues/mixed',
    ])
    expect(JSON.parse(String(fetchMock.mock.calls[2]![1].body))).toMatchObject({
      tasks: [{ agent: 'claude', reviewer: 'grok-build' }],
    })
    expect(() => createBotClient({ AIO_BOT_API_URL: 'https://example.test', AIO_BOT_CAPABILITY: 'fixture' })).toThrow('Invalid AIO Bot control address')
  })

  it('exposes persistent named child tasks through the script client', async () => {
    const fetchMock = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json({ task: 'settings-fix', status: 'running', generation: 1 }))
      .mockResolvedValueOnce(Response.json({ task: 'settings-fix', status: 'idle', generation: 1, lastResult: 'fixed' }))
      .mockResolvedValueOnce(Response.json({ task: 'settings-fix', status: 'running', generation: 2 }))
      .mockResolvedValueOnce(Response.json({ task: 'settings-fix', status: 'idle', generation: 2, lastResult: 'tested' }))
      .mockResolvedValueOnce(Response.json({ tasks: [{ task: 'settings-fix', agent: 'codex' }] }))
    vi.stubGlobal('fetch', fetchMock)
    const bot = createBotClient({ AIO_BOT_API_URL: 'http://127.0.0.1:12345', AIO_BOT_CAPABILITY: 'fixture' })

    await bot.startTask({ task: 'settings-fix', agent: 'codex', model: 'gpt-5.6-codex', prompt: 'Fix saving.' })
    await bot.continueTask({ task: 'settings-fix', prompt: 'Add regression coverage.' })
    await expect(bot.listTasks()).resolves.toEqual({ tasks: [{ task: 'settings-fix', agent: 'codex' }] })

    expect(fetchMock.mock.calls.map(([url]) => url.pathname)).toEqual([
      '/v1/tasks', '/v1/tasks/settings-fix', '/v1/tasks/settings-fix/input', '/v1/tasks/settings-fix', '/v1/tasks',
    ])
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body))).toEqual({
      task: 'settings-fix', agent: 'codex', model: 'gpt-5.6-codex', prompt: 'Fix saving.',
    })
    expect(JSON.parse(String(fetchMock.mock.calls[2]![1].body))).toEqual({ prompt: 'Add regression coverage.' })
    await expect(bot.continueTask({ task: 'settings-fix', prompt: '' })).rejects.toThrow(/requires a prompt/)
    await expect(bot.continueTask('../foreign', 'test')).rejects.toThrow(/valid task name/)
  })

  it('parses named child task lifecycle commands', () => {
    expect(parseBotCliArgs(['task-list', '--json'])).toEqual({ command: 'task-list', args: {}, json: true })
    expect(parseBotCliArgs(['task-start', 'settings-fix', 'claude', 'Fix', 'saving.', '--model', 'sonnet'])).toEqual({
      command: 'task-start',
      args: { task: 'settings-fix', agent: 'claude', prompt: 'Fix saving.', model: 'sonnet' },
      json: false,
    })
    expect(parseBotCliArgs(['task-start', 'settings-fix', 'omp', '--stdin', '--json'])).toEqual({
      command: 'task-start', args: { task: 'settings-fix', agent: 'omp', stdin: true }, json: true,
    })
    expect(parseBotCliArgs(['task-continue', 'settings-fix', '--stdin'])).toEqual({
      command: 'task-continue', args: { task: 'settings-fix', stdin: true }, json: false,
    })
    expect(() => parseBotCliArgs(['task-start', '../other', 'codex', 'Fix it'])).toThrow(/task name/)
    expect(() => parseBotCliArgs(['task-continue', 'settings-fix'])).toThrow(/prompt/)
  })

  it('routes named child task CLI requests to the persistent task API', async () => {
    const fetchMock = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json({ task: 'settings-fix', status: 'running', generation: 1 }))
      .mockResolvedValueOnce(Response.json({ task: 'settings-fix', status: 'idle', generation: 1 }))
      .mockResolvedValueOnce(Response.json({ task: 'settings-fix', status: 'running', generation: 2 }))
      .mockResolvedValueOnce(Response.json({ task: 'settings-fix', status: 'idle', generation: 2 }))
    vi.stubGlobal('fetch', fetchMock)
    const start = parseBotCliArgs(['task-start', 'settings-fix', 'grok-build', '--stdin'])
    if ('help' in start) throw new Error('Unexpected help')
    delete start.args.stdin
    start.args.prompt = 'Inspect state.\nImplement the fix.'
    await requestBotControl('http://127.0.0.1:12345', 'secret', start)
    const continuation = parseBotCliArgs(['task-continue', 'settings-fix', 'Add', 'tests'])
    if ('help' in continuation) throw new Error('Unexpected help')
    await requestBotControl('http://127.0.0.1:12345', 'secret', continuation)

    expect(String(fetchMock.mock.calls[0]![0])).toBe('http://127.0.0.1:12345/v1/tasks')
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body))).toEqual({
      task: 'settings-fix', agent: 'grok-build', prompt: 'Inspect state.\nImplement the fix.',
    })
    expect(String(fetchMock.mock.calls[2]![0])).toBe('http://127.0.0.1:12345/v1/tasks/settings-fix/input')
    expect(JSON.parse(String(fetchMock.mock.calls[2]![1].body))).toEqual({ prompt: 'Add tests' })
  })

  it('parses queue commands and rejects invalid batch ids and wait bounds', () => {
    expect(parseBotCliArgs(['queue-start', 'batch-1', 'tasks.json', '--json'])).toEqual({
      command: 'queue-start', args: { batchId: 'batch-1', manifestPath: 'tasks.json' }, json: true,
    })
    expect(parseBotCliArgs(['queue-status', 'batch-1'])).toMatchObject({ command: 'queue-status', args: { batchId: 'batch-1' } })
    expect(parseBotCliArgs(['queue-resume', 'batch-1'])).toMatchObject({ command: 'queue-resume', args: { batchId: 'batch-1' } })
    expect(() => parseBotCliArgs(['queue-status', '../../other'])).toThrow(/batch id/)
    expect(() => parseBotCliArgs(['queue-wait', 'batch-1', '--timeout-ms', '0'])).toThrow(/timeout-ms/)
  })

  it('keeps waiting locally and returns only the terminal queue summary', async () => {
    const fetchMock = vi.fn<(url: URL) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json({ status: 'running', completed: 3 }))
      .mockResolvedValueOnce(Response.json({ status: 'running', completed: 500 }))
      .mockResolvedValueOnce(Response.json({ status: 'completed', completed: 1000 }))
    vi.stubGlobal('fetch', fetchMock)
    const parsed = parseBotCliArgs(['queue-wait', 'batch-1', '--timeout-ms', '60000', '--json'])
    if ('help' in parsed) throw new Error('Unexpected help')
    expect(await requestBotControl('http://127.0.0.1:12345', 'secret', parsed)).toEqual({ status: 'completed', completed: 1000 })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(String(fetchMock.mock.calls[0][0])).toBe('http://127.0.0.1:12345/v1/queues/batch-1?waitMs=0')
    expect(String(fetchMock.mock.calls[1][0])).toBe('http://127.0.0.1:12345/v1/queues/batch-1?waitMs=25000')
    expect(String(fetchMock.mock.calls[2][0])).toBe('http://127.0.0.1:12345/v1/queues/batch-1?waitMs=25000')
  })

  it('retries a timed-out long poll while keeping the durable queue snapshot', async () => {
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    const fetchMock = vi.fn<(url: URL) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json({ status: 'running', completed: 3 }))
      .mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce(Response.json({ status: 'completed', completed: 4 }))
    vi.stubGlobal('fetch', fetchMock)
    const parsed = parseBotCliArgs(['queue-wait', 'batch-1', '--timeout-ms', '60000'])
    if ('help' in parsed) throw new Error('Unexpected help')
    await expect(requestBotControl('http://127.0.0.1:12345', 'secret', parsed)).resolves.toEqual({ status: 'completed', completed: 4 })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('hands a batch back to the main Bot after three consecutive poll timeouts', async () => {
    const timeout = new DOMException('Request timed out', 'TimeoutError')
    const batch = { batchId: 'batch-1', status: 'running', counts: { completed: 3 } }
    const fetchMock = vi.fn<(url: URL) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json(batch))
      .mockRejectedValueOnce(timeout)
      .mockRejectedValueOnce(timeout)
      .mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce(Response.json({ ...batch, status: 'failed', counts: { completed: 3, failed: 1 } }))
    vi.stubGlobal('fetch', fetchMock)
    const bot = createBotClient({ AIO_BOT_API_URL: 'http://127.0.0.1:12345', AIO_BOT_CAPABILITY: 'fixture' })

    expect(await bot.queueWait('batch-1', 100_000)).toEqual({
      ...batch, timedOut: true, consecutiveTimeouts: 3, requiresStatusCheck: true,
    })
    expect(fetchMock).toHaveBeenCalledTimes(4)
    await expect(bot.queueStatus('batch-1')).resolves.toMatchObject({ status: 'failed', counts: { completed: 3, failed: 1 } })
    expect(String(fetchMock.mock.calls[4]![0])).toBe('http://127.0.0.1:12345/v1/queues/batch-1')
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
    const fetchMock = vi.fn(async () => Response.json({ status: 'running', completed: 15 }))
    vi.stubGlobal('fetch', fetchMock)
    const parsed = parseBotCliArgs(['queue-wait', 'batch-1', '--timeout-ms', '1'])
    if ('help' in parsed) throw new Error('Unexpected help')
    expect(await requestBotControl('http://127.0.0.1:12345', 'secret', parsed)).toEqual({
      status: 'running', completed: 15, timedOut: true,
    })
    expect(fetchMock).toHaveBeenCalledOnce()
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
    expect(parseBotCliArgs(['events', '--wait', '25000'])).toEqual({ command: 'events', args: { waitMs: 25000 }, json: false })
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
