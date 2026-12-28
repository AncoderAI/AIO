import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { parseBotCliArgs, runBotCli } from '../../research/tauri-spike/bot-cli'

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
        id: 'plan-1', status: error ? 'failed' : 'started', error, tasks: admitted,
      }))
      return
    }
    const index = receipts.findIndex(({ task, generation }) => path === `/v1/tasks/${task}?generation=${generation}&waitMs=0`)
    if (waiting) return response.end('{"error":"Capacity lease is already yielded"}')
    waiting = true
    await new Promise((resolve) => setTimeout(resolve, 15))
    waiting = false
    response.end(JSON.stringify(results[index] ?? {}))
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
    expect(calls.slice(2).sort()).toEqual(admitted
      .filter(({ status }) => status !== 'idle' && status !== 'failed')
      .map(({ task, generation }) => `GET /v1/tasks/${task}?generation=${generation}&waitMs=0`))
    return JSON.parse(output)
  } finally {
    server.close()
  }
}

describe('task-team', () => {
  it('dispatches once and joins each admitted generation in plan order', async () => {
    const results = [done, { ...receipts[1], status: 'idle', result: 'reviewed' }]
    expect(await team(results)).toMatchObject({ id: 'plan-1', status: 'completed', tasks: results })
  })

  it('joins only started members after partial dispatch failure', async () => {
    expect(await team([done], 'review unavailable')).toMatchObject({
      status: 'failed', error: 'review unavailable', tasks: [done],
    })
  })

  it('returns terminal replay receipts without waiting again', async () => {
    const terminal = [done, { ...receipts[1], status: 'idle', result: 'reviewed' }]
    expect(await team(terminal, undefined, terminal)).toMatchObject({ id: 'plan-1', status: 'completed', tasks: terminal })
  })

  it('preserves completed results and surfaces pending input', async () => {
    const pending = { ...receipts[1], inputPending: true }
    expect(await team([done, pending])).toMatchObject({ status: 'running', inputPending: true, tasks: [done, pending] })
  })

  it('preserves sibling results when a wait returns the wrong generation', async () => {
    expect(await team([{ ...done, generation: 99 }, { ...receipts[1], status: 'failed', error: 'review failed' }]))
      .toMatchObject({ status: 'failed', tasks: [
        { task: 'inspect', status: 'failed', error: expect.stringContaining('changed') },
        { task: 'review', status: 'failed', error: 'review failed' },
      ] })
  })

  it('requires a plan on stdin', () => {
    expect(() => parseBotCliArgs(['task-team', '--json'])).toThrow('task-team requires')
  })
})
