import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { expect, it } from 'vitest'
import { createBotClient } from '../../research/tauri-spike/bots/bot-cli'
import { BotControlService } from '../../research/tauri-spike/bots/bot-control'
import { createCodexRunner } from '../../research/tauri-spike/cli-plugins/codex/coding'

const executable = process.env.AIO_TERMINAL_REPLAY_CODEX
const queueFile = process.env.AIO_TERMINAL_REPLAY_QUEUE

it.skipIf(!executable || !queueFile)('runs Codex through its real app-server and persists normal and SQLite-failed queue outcomes', async () => {
  expect(isAbsolute(executable!)).toBe(true)
  const history = JSON.parse(await readFile(queueFile!, 'utf8')) as {
    tasks: Array<{ agent: string; workspace?: { cwd: string } }>
  }
  const workspace = history.tasks.find(task => task.agent === 'codex')?.workspace
  if (!workspace || !isAbsolute(workspace.cwd)) throw new Error('The replay requires the historical Codex worktree')
  const cwd = await realpath(workspace.cwd)
  const tempRoot = await realpath(tmpdir())
  const root = await mkdtemp(join(tempRoot, 'aio-codex-queue-rpc-'))
  const readySummary = 'Codex RPC ready'
  const content = { type: 'output_text', text: 'AIO status: completed\n' + readySummary, annotations: [] }
  const item = { id: 'msg_fixture', type: 'message', role: 'assistant', status: 'completed', content: [content] }
  const model = 'queue-fixture'
  let requests = 0
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || !request.url?.endsWith('/responses')) {
      response.writeHead(404).end()
      return
    }
    for await (const _chunk of request) { /* consume the local test request */ }
    requests += 1
    const result = { id: 'resp_fixture', object: 'response', status: 'completed', model, output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const [type, data] of [
      ['response.created', { response: { ...result, status: 'in_progress', output: [] } }],
      ['response.output_item.added', { output_index: 0, item: { ...item, content: [], status: 'in_progress' } }],
      ['response.output_text.delta', { output_index: 0, content_index: 0, item_id: item.id, delta: content.text }],
      ['response.output_item.done', { output_index: 0, item }],
      ['response.completed', { response: result }],
    ] as const) {
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    }
    response.end()
  })
  let home = join(root, 'healthy')
  let nativeError: string | undefined
  const closePending = new Set<Promise<void>>()
  const noTerminal = async () => { throw new Error('Codex queue attempted to use a terminal') }
  const service = new BotControlService({ create: noTerminal, submit: noTerminal, kill: noTerminal }, {
    directory: join(root, 'queues'),
    createWorkspace: async () => ({ cwd, projectId: 'historical-worktree' }),
    runCodex: async ({ prompt, signal, environment }) => {
      const runner = createCodexRunner()
      try {
        const result = await runner.run({
          executable: executable!, cwd, prompt, signal, onDelta: () => undefined,
          environment: { ...environment, CODEX_HOME: home, AIO_CODEX_FIXTURE_KEY: 'local-fixture',
            NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
        })
        return result.text
      } catch (error) {
        nativeError = error instanceof Error ? error.message.replaceAll(home, '<fixture>') : String(error)
        throw error
      } finally {
        const closing = runner.close()
        closePending.add(closing)
        try { await closing } finally { closePending.delete(closing) }
      }
    },
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Fixture server address unavailable')
    const config = [
      `model = "${model}"`, 'model_provider = "local_fixture"', '[model_providers.local_fixture]',
      'name = "Local fixture"', `base_url = "http://127.0.0.1:${address.port}/v1"`,
      'env_key = "AIO_CODEX_FIXTURE_KEY"', 'wire_api = "responses"',
    ].join('\n')
    await mkdir(home)
    await writeFile(join(home, 'config.toml'), config)
    const bot = createBotClient((await service.prepare(cwd, 'replay-project')).env)
    const start = async (id: string) => {
      await bot.queueStart(id, { tasks: [{ id, agent: 'codex', workflow: 'single', prompt: 'Return a short readiness report without using tools.' }] })
      await bot.queueWait(id, 30_000)
      return bot.queueStatus(id, id)
    }
    const healthy = await start('codex-ready')
    expect(healthy, `Local model requests: ${requests}`).toMatchObject({ status: 'completed', summary: readySummary })
    expect(requests).toBe(1)
    home = join(root, 'blocked')
    await mkdir(join(home, 'state_5.sqlite'), { recursive: true })
    await writeFile(join(home, 'config.toml'), config)
    const failed = await start('codex-db-error')
    expect(failed, nativeError ?? 'Codex returned normally').toMatchObject({
      status: 'failed', summary: expect.stringContaining('Codex could not open its local state database'),
    })
    expect(failed.summary).not.toContain(home)
    expect(requests).toBe(1)
  } finally {
    await service.stop()
    await Promise.allSettled(closePending)
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    if (dirname(root) === tempRoot && await realpath(root) === root) {
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
    }
  }
}, 75_000)
