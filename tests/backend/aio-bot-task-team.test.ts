import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { parseBotCliArgs, runBotCli } from '../../research/tauri-spike/bots/bot-cli'

const tasks = ['inspect', 'review'].map((task) => ({ task, agent: 'pi', prompt: task }))
const receipts = tasks.map(({ task, agent }, index) => ({ task, agent, generation: index + 2, status: 'running' }))
const done = { ...receipts[0], status: 'idle', result: 'inspected' }

async function team(results: Record<string, unknown>[], error?: string,
  admitted = receipts.slice(0, results.length)) {
  const calls: string[] = []
  let waiting = false
  const server = createServer(async (request, response) => {
    const path = request.url ?? ''
    calls.push(`${request.method} ${path}`)
    if (path === '/v1/task-plans') {
      let body = ''
      for await (const chunk of request) body += chunk
      calls.push(body)
      response.end(JSON.stringify({
        id: JSON.parse(body).requestId, status: error ? 'failed' : 'started', error, tasks: admitted,
      }))
      return
    }
    const index = receipts.findIndex(({ task, generation }) => path === `/v1/tasks/${task}?generation=${generation}&waitMs=0`)
    if (waiting) return response.end('{"error":"Capacity lease is already yielded"}')
    waiting = true
    await new Promise((resolve) => setTimeout(resolve, 15))
    waiting = false
    const result = results[index] ?? {}
    if (result.error && !result.status) response.statusCode = 409
    response.end(JSON.stringify(result))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test port')
    const env = { AIO_BOT_API_URL: `http://127.0.0.1:${address.port}`, AIO_BOT_CAPABILITY: 'fixture' }
    const body = JSON.stringify({ tasks })
    const output = await runBotCli(['task-team', '--stdin', '--json'], env, Readable.from([body]))
    expect(calls[0]).toBe('POST /v1/task-plans')
    expect(JSON.parse(calls[1]!)).toEqual({ tasks, requestId: expect.any(String) })
    const interrupted = results.findIndex((result) => result.inputPending === true)
    expect(calls.slice(2)).toEqual((interrupted < 0 ? admitted : admitted.slice(0, interrupted + 1))
      .filter(({ status }) => status !== 'idle' && status !== 'failed')
      .map(({ task, generation }) => `GET /v1/tasks/${task}?generation=${generation}&waitMs=0`))
    return JSON.parse(output)
  } finally {
    server.close()
  }
}

describe('task-team', () => {
  it('returns immediately on native input and retains later receipts without waiting', async () => {
    const pending = { ...receipts[0], inputPending: true, nativeSteered: true }
    expect(await team([pending], undefined, receipts)).toMatchObject({
      status: 'running', inputPending: true, nativeSteered: true, resultsConfirmed: false,
      tasks: [{ ...pending, resultConfirmed: false }, { ...receipts[1], resultConfirmed: false }],
    })
  })

  it('dispatches once and joins each admitted generation in plan order', async () => {
    const results = [done, { ...receipts[1], status: 'idle', result: 'reviewed' }]
    expect(await team(results)).toMatchObject({ id: expect.any(String), status: 'completed', resultsConfirmed: true, tasks: results })
  })

  it('joins only started members after partial dispatch failure', async () => {
    expect(await team([done], 'review unavailable')).toMatchObject({
      status: 'failed', error: 'review unavailable', tasks: [done],
    })
  })

  it('returns terminal replay receipts without waiting again', async () => {
    const terminal = [done, { ...receipts[1], status: 'idle', result: 'reviewed' }]
    expect(await team(terminal, undefined, terminal)).toMatchObject({ id: expect.any(String), status: 'completed', tasks: terminal })
  })

  it('preserves completed results and surfaces pending input', async () => {
    const pending = { ...receipts[1], inputPending: true }
    expect(await team([done, pending])).toMatchObject({
      status: 'running', inputPending: true, resultsConfirmed: false, tasks: [done, { ...pending, resultConfirmed: false }],
    })
  })

  it('keeps the admitted generation and recovery commands after a lease conflict without redispatch', async () => {
    const waitError = 'Capacity lease is already yielded'
    const output = await team([done, { error: waitError }])
    expect(output).toMatchObject({
      status: 'running', dispatchStatus: 'started', resultsConfirmed: false,
      tasks: [
        { ...done, resultConfirmed: true },
        { ...receipts[1], waitError, resultConfirmed: false, recoveryHint: expect.stringContaining('task-wait review --json') },
      ],
    })
    expect(output.tasks[1].recoveryHint).toContain('task-list --json')
    expect(output.tasks[1]).not.toHaveProperty('error')
  })

  it('keeps host uncertainty distinct from a confirmed execution failure', async () => {
    const failed = { ...receipts[0], status: 'failed', error: 'interrupted', unconfirmed: true }
    expect(await team([failed])).toMatchObject({
      status: 'failed', resultsConfirmed: false, tasks: [{ ...failed, resultConfirmed: false }],
    })
  })

  it('preserves sibling results when a wait returns the wrong generation', async () => {
    expect(await team([{ ...done, generation: 99 }, { ...receipts[1], status: 'failed', error: 'review failed' }]))
      .toMatchObject({ status: 'failed', tasks: [
        { ...receipts[0], resultConfirmed: false, waitError: expect.stringContaining('changed') },
        { task: 'review', status: 'failed', resultConfirmed: true, error: 'review failed' },
      ] })
  })

  it('requires a plan on stdin', () => {
    expect(() => parseBotCliArgs(['task-team', '--json'])).toThrow('task-team requires')
  })
})
