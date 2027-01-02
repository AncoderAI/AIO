import { Readable } from 'node:stream'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBotClient, parseBotCliArgs, requestBotControl, runBotCli } from '../../research/tauri-spike/bots/bot-cli'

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
  it('surfaces a headless-only error for the legacy script terminal method', async () => {
    const error = 'Bot delegation is headless only. Use task-start or task-continue'
    const fetchMock = vi.fn(async () => Response.json({ error }, { status: 400 }))
    vi.stubGlobal('fetch', fetchMock)
    const bot = createBotClient({ AIO_BOT_API_URL: 'http://127.0.0.1:12345', AIO_BOT_CAPABILITY: 'fixture' })
    await expect(bot.create('grok-build')).rejects.toThrow(error)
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
        '/v1/tasks', '/v1/tasks/settings-fix?generation=1&waitMs=900000', '/v1/tasks/settings-fix/input',
        '/v1/tasks/settings-fix?generation=2&waitMs=900000', '/v1/tasks',
      ])
      expect(calls[0]?.body).toEqual({ task: 'settings-fix', agent: 'codex', model: 'gpt-5.6-codex', prompt: 'Fix saving.', requestId: expect.any(String) })
      expect(calls[2]?.body).toEqual({ prompt: 'Add regression coverage.', requestId: expect.any(String) })
      await expect(bot.continueTask({ task: 'settings-fix', prompt: '' })).rejects.toThrow(/requires a prompt/)
      await expect(bot.continueTask('../foreign', 'test')).rejects.toThrow(/valid task name/)
    })
  })

  it('parses named child task lifecycle commands', () => {
    expect(parseBotCliArgs(['task-list', '--json'])).toEqual({ command: 'task-list', args: {}, json: true })
    expect(parseBotCliArgs(['task-start', 'settings-fix', 'claude', 'Fix', 'saving.', '--model', 'sonnet'])).toEqual({
      command: 'task-start',
      args: { task: 'settings-fix', agent: 'claude', prompt: 'Fix saving.', model: 'sonnet', timeoutMs: 900_000 },
      json: false,
    })
    expect(parseBotCliArgs(['task-start', 'settings-fix', 'omp', '--stdin', '--json'])).toEqual({
      command: 'task-start', args: { task: 'settings-fix', agent: 'omp', stdin: true, timeoutMs: 900_000 }, json: true,
    })
    expect(parseBotCliArgs(['task-continue', 'settings-fix', '--stdin'])).toEqual({
      command: 'task-continue', args: { task: 'settings-fix', stdin: true, timeoutMs: 900_000 }, json: false,
    })
    expect(parseBotCliArgs(['task-continue', 'settings-fix', 'Check', '--timeout-ms', '60000'])).toMatchObject({
      command: 'task-continue', args: { task: 'settings-fix', prompt: 'Check', timeoutMs: 60_000 },
    })
    expect(() => parseBotCliArgs(['task-start', '../other', 'codex', 'Fix it'])).toThrow(/task name/)
    expect(() => parseBotCliArgs(['task-continue', 'settings-fix'])).toThrow(/prompt/)
    expect(() => parseBotCliArgs(['task-start', 'settings-fix', 'codex', 'Fix it', '--timeout-ms', '86400001'])).toThrow(/timeout-ms/)
  })

  it('lists dispatch candidates and reads one Agent model catalog on demand', async () => {
    const agents = { agents: [{ id: 'pi', ready: true, defaultModel: 'route-a' }] }
    const models = { models: [{ id: 'route-a', label: 'Route A' }] }
    await withJsonSequence([agents, models], async (baseUrl, calls) => {
      const env = { AIO_BOT_API_URL: baseUrl, AIO_BOT_CAPABILITY: 'fixture' }
      expect(JSON.parse(await runBotCli(['agent-list', '--json'], env))).toEqual(agents)
      expect(JSON.parse(await runBotCli(['agent-models', 'pi', '--json'], env))).toEqual(models)
      expect(calls).toEqual([{ url: '/v1/agents', method: 'GET' }, { url: '/v1/agents/pi/models', method: 'GET' }])
    })
    expect(() => parseBotCliArgs(['agent-models', 'shell'])).toThrow(/supported agent/)
  })

  it('routes the six Project Bot Agent commands only through project-scoped APIs', async () => {
    const agents = { agents: [{ id: 'codex', ready: true }] }
    const models = { models: [{ id: 'gpt-5.6-sol' }] }
    const task = { task: 'inspect', agent: 'codex', prompt: 'Inspect the project' }
    const plan = { id: 'project-plan-1', status: 'started', tasks: [{ task: 'inspect', generation: 1, status: 'running' }] }
    const tasks = { tasks: [{ task: 'inspect', agent: 'codex' }] }
    const running = { task: 'inspect', generation: 1, status: 'running' }
    const firstResult = { task: 'inspect', generation: 1, status: 'idle', lastResult: 'inspected' }
    const continued = { task: 'inspect', generation: 2, status: 'running' }
    const secondResult = { task: 'inspect', generation: 2, status: 'idle', lastResult: 'verified' }
    await withJsonSequence([
      agents, models, plan, tasks, running, firstResult, continued, secondResult,
    ], async (baseUrl, calls) => {
      const env = { AIO_BOT_API_URL: baseUrl, AIO_BOT_CAPABILITY: 'project-fixture' }
      await expect(runBotCli(['project-agent-list', '--json'], env)).resolves.toBe(JSON.stringify(agents))
      await expect(runBotCli(['project-agent-models', 'codex', '--json'], env)).resolves.toBe(JSON.stringify(models))
      await expect(runBotCli(['project-task-plan', '--stdin', '--request-id', plan.id, '--json'], env,
        Readable.from([JSON.stringify({ tasks: [task] })]))).resolves.toBe(JSON.stringify(plan))
      await expect(runBotCli(['project-task-list', '--json'], env)).resolves.toBe(JSON.stringify(tasks))
      await expect(runBotCli(['project-task-wait', 'inspect', '--json'], env)).resolves.toBe(JSON.stringify(firstResult))
      await expect(runBotCli(['project-task-continue', 'inspect', 'Verify', '--request-id', 'turn-2', '--json'], env))
        .resolves.toBe(JSON.stringify(secondResult))

      expect(calls).toEqual([
        { url: '/v1/project-agents', method: 'GET' },
        { url: '/v1/project-agents/codex/models', method: 'GET' },
        { url: '/v1/project-task-plans', method: 'POST', body: { tasks: [task], requestId: expect.any(String) } },
        { url: '/v1/project-tasks', method: 'GET' },
        { url: '/v1/project-tasks/inspect', method: 'GET' },
        { url: '/v1/project-tasks/inspect?generation=1&waitMs=0', method: 'GET' },
        { url: '/v1/project-tasks/inspect/input', method: 'POST', body: { prompt: 'Verify', requestId: 'turn-2' } },
        { url: '/v1/project-tasks/inspect?generation=2&waitMs=0', method: 'GET' },
      ])
      expect(calls.every(({ url }) => !/^\/v1\/(agents|task-plans|tasks)(?:\/|$)/.test(url))).toBe(true)
    })
    await expect(runBotCli(['project-task-plan', '--stdin'], {
      AIO_BOT_API_URL: 'http://127.0.0.1:1', AIO_BOT_CAPABILITY: 'project-fixture',
    }, Readable.from([JSON.stringify({ tasks: [task], projectId: 'foreign' })])))
      .rejects.toThrow(/only accepts a tasks array/)
  })

  describe.each(['task-plan', 'project-task-plan', 'task-team'])('%s dispatch ID', command => {
    const input = () => Readable.from([JSON.stringify({ tasks: [{ task: 'check', agent: 'pi', prompt: 'Inspect' }] })])
    const args = (id: string) => [command, '--stdin', '--request-id', id, '--json']

    it.each(['job.1:retry', ...[64, 65, 128].map(n => 'a'.repeat(n))])('accepts a matching ID %s', async id => {
      await withJsonSequence([{ id, status: 'started', tasks: [{ task: 'check', status: 'idle', generation: 1 }] }], async (baseUrl, calls) => {
        const env = { AIO_BOT_API_URL: baseUrl, AIO_BOT_CAPABILITY: 'fixture' }
        expect(JSON.parse(await runBotCli(args(id), env, input())).id).toBe(id)
        expect(calls.map(call => call.body)).toEqual([expect.objectContaining({ requestId: id })])
      })
    })

    it('rejects invalid IDs before sending', () => {
      for (const id of ['', '.bad', ':bad', 'a b', 'a/b', 'a'.repeat(129)]) {
        expect(() => parseBotCliArgs(args(id))).toThrow(/request-id/)
      }
    })

    it('does not replace invalid programmatic IDs with generated IDs', async () => {
      await withJsonSequence([], async (baseUrl, calls) => {
        const parsed = parseBotCliArgs(args('valid'))
        if ('help' in parsed) throw new Error('Expected a plan')
        for (const requestId of [null, 123, 'bad id']) {
          await expect(requestBotControl(baseUrl, 'fixture', { ...parsed, args: { ...parsed.args, requestId } }))
            .rejects.toThrow(/request-id/)
        }
        expect(calls).toHaveLength(0)
      })
    })

    it.each(['started', 'failed'])('rejects malformed or unrelated %s receipts before waiting', async status => {
      const ids = ['Other', 'case', 'bad id', 'a'.repeat(129), null, 42, undefined]
      await withJsonSequence(ids.map(id => ({ id, status, tasks: [{ task: 'check', status: 'running', generation: 1 }] })),
        async (baseUrl, calls) => {
          const env = { AIO_BOT_API_URL: baseUrl, AIO_BOT_CAPABILITY: 'fixture' }
          for (const id of ids) {
            await expect(runBotCli(args('Case'), env, input()), String(id)).rejects.toThrow(/invalid dispatch result/)
          }
          expect(calls.map(call => call.method)).toEqual(ids.map(() => 'POST'))
        })
    })

    it('checks generated IDs as well', async () => {
      await withJsonSequence([{ id: 'other', status: 'started', tasks: [] }], async (baseUrl, calls) => {
        const env = { AIO_BOT_API_URL: baseUrl, AIO_BOT_CAPABILITY: 'fixture' }
        await expect(runBotCli([command, '--stdin', '--json'], env, input())).rejects.toThrow(/invalid dispatch result/)
        expect(calls).toHaveLength(1)
      })
    })
  })

  it('keeps the task name grammar independent of request IDs', () => {
    expect(() => parseBotCliArgs(['task-wait', 'a'.repeat(64)])).not.toThrow()
    for (const task of ['a.b', 'a:b', 'a'.repeat(65)]) expect(() => parseBotCliArgs(['task-wait', task])).toThrow(/task name/)
  })

  it('submits a named dispatch plan once and returns the started task', async () => {
    const task = { task: 'inspect', agent: 'pi', prompt: 'Inspect the project' }
    const started = { id: 'plan-1', status: 'started', tasks: [{ task: 'inspect', agent: 'pi', generation: 1, status: 'running' }] }
    await withJsonSequence([started], async (baseUrl, calls) => {
      const env = { AIO_BOT_API_URL: baseUrl, AIO_BOT_CAPABILITY: 'fixture' }
      expect(JSON.parse(await runBotCli(['task-plan', '--stdin', '--request-id', started.id, '--json'], env, Readable.from([JSON.stringify({ tasks: [task] })]))))
        .toEqual(started)
      expect(calls).toEqual([
        { url: '/v1/task-plans', method: 'POST', body: { tasks: [task], requestId: expect.any(String) } },
      ])
    })
  })

  it('returns already started task receipts on partial failure without retrying', async () => {
    const tasks = [{ task: 'inspect', agent: 'pi', prompt: 'Inspect' }, { task: 'review', agent: 'codex', prompt: 'Review' }]
    const failed = { id: 'plan-2', status: 'failed', error: 'Review could not start', tasks: [
      { task: 'inspect', agent: 'pi', generation: 1, status: 'running' },
    ] }
    await withJsonSequence([failed], async (baseUrl, calls) => {
      const env = { AIO_BOT_API_URL: baseUrl, AIO_BOT_CAPABILITY: 'fixture' }
      expect(JSON.parse(await runBotCli(['task-plan', '--stdin', '--request-id', failed.id, '--json'], env, Readable.from([JSON.stringify({ tasks })]))))
        .toEqual(failed)
      expect(calls).toEqual([{ url: '/v1/task-plans', method: 'POST', body: { tasks, requestId: expect.any(String) } }])
    })
  })

  it('returns running progress on the default wait deadline without stopping the task', async () => {
    const receipt = { task: 'analysis', generation: 2, status: 'running' }
    const running = { ...receipt, progress: { text: 'partial', updatedAt: new Date().toISOString() } }
    await withJsonSequence([receipt, running, receipt, running], async (baseUrl, calls) => {
      const env = { AIO_BOT_API_URL: baseUrl, AIO_BOT_CAPABILITY: 'fixture' }
      const expected = { ...running, timedOut: true }
      expect(JSON.parse(await runBotCli(['task-wait', 'analysis', '--json'], env))).toEqual(expected)
      await expect(createBotClient(env).waitTask('analysis')).resolves.toEqual(expected)
      expect(calls.map(({ url }) => url)).toEqual(Array(2).fill([
        '/v1/tasks/analysis', '/v1/tasks/analysis?generation=2&waitMs=900000',
      ]).flat())
    })
    for (const timeoutMs of [0, 86_400_000]) {
      const parsed = parseBotCliArgs(['task-wait', 'analysis', '--timeout-ms', String(timeoutMs)])
      if (!('args' in parsed)) throw new Error('Expected a task-wait command')
      expect(parsed.args.timeoutMs).toBe(timeoutMs)
    }
  })

  it('waits for the current generation before a dependent dispatch', async () => {
    const receipt = { task: 'analysis', generation: 2, status: 'running' }
    const outcome = { ...receipt, status: 'idle', lastResult: 'analysis complete' }
    await withJsonSequence([receipt, outcome], async (baseUrl, calls) => {
      const env = { AIO_BOT_API_URL: baseUrl, AIO_BOT_CAPABILITY: 'fixture' }
      expect(JSON.parse(await runBotCli(['task-wait', 'analysis', '--timeout-ms', '5000', '--json'], env))).toEqual(outcome)
      expect(calls.map(({ url }) => url)).toEqual(['/v1/tasks/analysis', '/v1/tasks/analysis?generation=2&waitMs=5000'])
    })
  })

  it('routes named child task CLI requests to the persistent task API', async () => {
    const start = parseBotCliArgs(['task-start', 'settings-fix', 'pi', '--stdin'])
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
        task: 'settings-fix', agent: 'pi', prompt: 'Inspect state.\nImplement the fix.', requestId: expect.any(String),
      } })
      expect(calls[1]?.url).toBe('/v1/tasks/settings-fix?generation=1&waitMs=900000')
      expect(calls[2]).toMatchObject({ url: '/v1/tasks/settings-fix/input', body: { prompt: 'Add tests' } })
      expect(calls[3]?.url).toBe('/v1/tasks/settings-fix?generation=2&waitMs=900000')
    })
  })

  it('reuses a dispatch request ID on plan transport failure and honors an explicit ID', async () => {
    const calls: unknown[] = []
    const tasks = [{ task: 'inspect', agent: 'pi', prompt: 'Inspect' }]
    await withEventServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        calls.push(JSON.parse(body))
        if (calls.length === 1) return req.socket.destroy()
        res.end(JSON.stringify({
          id: 'fixed.plan:1', status: 'started',
          tasks: [{ task: 'inspect', agent: 'pi', generation: 1, status: 'running' }],
        }))
      })
    }, async (baseUrl) => {
      const env = { AIO_BOT_API_URL: baseUrl, AIO_BOT_CAPABILITY: 'test' }
      await runBotCli(['task-plan', '--stdin', '--request-id', 'fixed.plan:1', '--json'], env,
        Readable.from([JSON.stringify({ tasks })]))
      expect(calls).toEqual([
        { tasks, requestId: 'fixed.plan:1' }, { tasks, requestId: 'fixed.plan:1' },
      ])
      await expect(runBotCli(['task-plan', '--stdin', '--request-id', 'bad id', '--json'], env,
        Readable.from([JSON.stringify({ tasks })]))).rejects.toThrow(/request-id/)
      expect(calls).toHaveLength(2)
    })
    expect(() => parseBotCliArgs(['task-plan', '--stdin', '--request-id'])).toThrow(/request-id/)
  })

  it('accepts and validates a dispatch request ID when starting a single named task', async () => {
    await withJsonSequence([
      { task: 'fixed', status: 'running', generation: 1 },
      { task: 'fixed', status: 'idle', generation: 1, lastResult: 'done' },
    ], async (baseUrl, calls) => {
      const bot = createBotClient({ AIO_BOT_API_URL: baseUrl, AIO_BOT_CAPABILITY: 'fixture' })
      await expect(bot.startTask({ task: 'fixed', agent: 'codex', prompt: 'work', requestId: 'bad id' }))
        .rejects.toThrow(/request-id/)
      await expect(bot.startTask({ task: 'fixed', agent: 'codex', prompt: 'work', requestId: 'start-1' }))
        .resolves.toMatchObject({ task: 'fixed', status: 'idle', lastResult: 'done' })
      expect(calls).toEqual([
        { url: '/v1/tasks', method: 'POST', body: { task: 'fixed', agent: 'codex', prompt: 'work', requestId: 'start-1' } },
        { url: '/v1/tasks/fixed?generation=1&waitMs=900000', method: 'GET' },
      ])
    })
  })

  it('reuses a continuation ID on transport failure and never retries a conflict', async () => {
    const calls: unknown[] = []
    await withEventServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        calls.push(JSON.parse(body))
        if (calls.length === 1) return req.socket.destroy()
        if (calls.length === 2) return res.end(JSON.stringify({ task: 'demo', generation: 2, status: 'idle', replayed: true }))
        res.writeHead(409).end(JSON.stringify({ error: 'conflict' }))
      })
    }, async (baseUrl) => {
      const env = { AIO_BOT_API_URL: baseUrl, AIO_BOT_CAPABILITY: 'test' }
      await runBotCli(['task-continue', 'demo', 'check', '--json'], env)
      expect(calls[0]).toEqual({ prompt: 'check', requestId: expect.stringMatching(/^[a-f0-9-]{36}$/) })
      expect(calls[1]).toEqual(calls[0])
      await expect(runBotCli(['task-continue', 'demo', '--request-id', 'fixed', 'check'], env)).rejects.toThrow('conflict')
      expect(calls[2]).toEqual({ prompt: 'check', requestId: 'fixed' })
      expect(calls).toHaveLength(3)
    })
    expect(() => parseBotCliArgs(['task-continue', 'demo', 'check', '--request-id', 'bad id'])).toThrow(/request-id/)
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

  it('parses workflow commands and sends the attempt cursor on resume', async () => {
    const runId = '11111111-1111-4111-8111-111111111111'
    const attemptId = '22222222-2222-4222-8222-222222222222'
    expect(parseBotCliArgs(['workflow-list', '--json'])).toEqual({ command: 'workflow-list', args: {}, json: true })
    expect(parseBotCliArgs(['workflow-start', 'codex', 'Implement', 'and', 'test'])).toEqual({
      command: 'workflow-start', args: { agent: 'codex', prompt: 'Implement and test' }, json: false,
    })
    expect(() => parseBotCliArgs(['workflow-resume', runId, 'confirm', attemptId])).toThrow(/desktop app/)
    expect(() => parseBotCliArgs(['workflow-resume', runId, 'retry', attemptId, 'Verified'])).toThrow(/only a run id/)
    expect(() => parseBotCliArgs(['workflow-resume', runId, 'continue', 'invalid'])).toThrow(/attempt id/)

    const parsed = parseBotCliArgs(['workflow-resume', runId, 'retry', attemptId, '--json'])
    if ('help' in parsed) throw new Error('Unexpected help')
    await withJsonSequence([{ id: runId, status: 'running' }], async (baseUrl, calls) => {
      await requestBotControl(baseUrl, 'secret', parsed)
      expect(calls).toEqual([{
        url: `/v1/workflows/${runId}/resume`, method: 'POST',
        body: { action: 'retry', attemptId },
      }])
    })
  })

  it('limits script workflow resumes to continue or retry with an attempt id', async () => {
    const runId = '11111111-1111-4111-8111-111111111111'
    const attemptId = '22222222-2222-4222-8222-222222222222'
    await withJsonSequence([{}, {}], async (baseUrl, calls) => {
      const bot = createBotClient({ AIO_BOT_API_URL: baseUrl, AIO_BOT_CAPABILITY: 'fixture' })
      // @ts-expect-error JavaScript callers can still request desktop-only confirmation.
      await expect(bot.resumeWorkflow(runId, { action: 'confirm', attemptId })).rejects.toThrow(/desktop app/)
      for (const extra of [{ summary: '' }, { verified: false }, { confirm: true }]) {
        await expect(bot.resumeWorkflow(runId, { action: 'retry', attemptId, ...extra }))
          .rejects.toThrow(/only action and attemptId/)
      }
      await expect(bot.resumeWorkflow(runId, { action: 'continue', attemptId: 'bad' })).rejects.toThrow(/attempt id/)
      expect(calls).toEqual([])

      await bot.resumeWorkflow(runId, { action: 'continue', attemptId })
      await bot.resumeWorkflow(runId, { action: 'retry', attemptId })
      expect(calls).toEqual(['continue', 'retry'].map((action) => ({
        url: `/v1/workflows/${runId}/resume`, method: 'POST', body: { action, attemptId },
      })))
    })
  })

  it('accepts exact multiline workflow input from stdin', async () => {
    const prompt = '第一行\n第二行 $(never-run)'
    const fetchMock = vi.fn(async (_url: URL, init: RequestInit) => Response.json({ id: 'run', body: init.body }))
    vi.stubGlobal('fetch', fetchMock)
    await runBotCli(
      ['workflow-start', 'omp', '--stdin', '--json'],
      { AIO_BOT_API_URL: 'http://127.0.0.1:12345', AIO_BOT_CAPABILITY: 'fixture' },
      Readable.from([prompt]),
    )
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body))).toEqual({ agent: 'omp', prompt })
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

  it('waits for the server to wake the command when no deadline is specified', async () => {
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

  it('accepts multiline stdin for a named headless task', () => {
    expect(parseBotCliArgs(['task-start', 'inspect', 'pi', '--stdin', '--json'])).toEqual({
      command: 'task-start', args: { task: 'inspect', agent: 'pi', stdin: true, timeoutMs: 900_000 }, json: true,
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
  it('keeps listing and event commands available while refusing terminal dispatch', () => {
    const error = 'Bot delegation is headless only. Use task-start or task-continue'
    expect(parseBotCliArgs(['list', '--json'])).toEqual({ command: 'list', args: {}, json: true })
    for (const agent of ['omp', 'claude', 'codex', 'grok-build', 'pi']) {
      expect(() => parseBotCliArgs(['create', agent, '--fallback-task', 'failed-task'])).toThrow(error)
    }
    expect(() => parseBotCliArgs(['send', 'terminal-1', 'repair tests'])).toThrow(error)
    expect(() => parseBotCliArgs(['close', 'terminal-1'])).toThrow(error)
    expect(parseBotCliArgs(['events', '--wait', '25000'])).toEqual({ command: 'events', args: { wait: 25000 }, json: false })
    expect(parseBotCliArgs(['events', '--wait', 'next'])).toEqual({ command: 'events', args: { wait: 'next' }, json: false })
    expect(() => parseBotCliArgs(['events', '--wait', '25001'])).toThrow(/25000/)
  })

  it('sends an authenticated request to acknowledge an input handled by the Bot', async () => {
    const receipt = { ok: true }
    const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => Response.json(receipt))
    vi.stubGlobal('fetch', fetchMock)
    const parsed = parseBotCliArgs(['input-handled', 'repair'])
    if ('help' in parsed) throw new Error('Unexpected help')
    expect(await requestBotControl('http://127.0.0.1:12345', 'secret', parsed)).toEqual(receipt)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe('http://127.0.0.1:12345/v1/inputs/handled')
    expect(init).toMatchObject({ method: 'POST', headers: { authorization: 'Bearer secret', 'content-type': 'application/json' } })
    expect(JSON.parse(String(init.body))).toEqual({ id: 'repair' })
  })
})
