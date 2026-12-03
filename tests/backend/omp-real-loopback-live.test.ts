import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AgentRpcManager, OMP_RPC_ADAPTER } from '../../electron/main/agent-rpc'

const enabled = process.env.AIO_RUN_REAL_OMP_LOOPBACK === '1'
const suite = enabled ? describe : describe.skip
const roots: string[] = []

interface CapturedRequest { path: string; body: string }

suite('real OMP loopback continuity', () => {
  let closeServer: (() => Promise<void>) | undefined

  beforeAll(() => {
    if (!enabled) return
    if (!/^19\.4\.1(?:\s|$)/.test(execFileSync(realOmpBinary(), ['--version'], { encoding: 'utf8', timeout: 5_000 }).replace(/^omp\//, ''))) {
      throw new Error('This opt-in test requires OMP 19.4.1')
    }
  })

  afterAll(async () => {
    await closeServer?.()
    for (const root of roots.splice(0)) await removeIsolatedProfile(root)
  })

  it('continues one native session file across two OMP processes without external network access', async () => {
    const requests: CapturedRequest[] = []
    const anchor = `AIO-OMP-CONTINUITY-${Date.now()}`
    const server = createServer((request, response) => void handleModelRequest(request, response, requests, anchor))
    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolveListen)
    })
    closeServer = () => new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Loopback model fixture did not expose a TCP port')

    const root = mkdtempSync(join(tmpdir(), 'aio-real-omp-loopback-'))
    roots.push(root)
    const workspace = join(root, 'workspace')
    const agentDirectory = join(root, 'agent')
    mkdirSync(workspace, { recursive: true })
    const skillDirectory = join(agentDirectory, 'skills', 'continuity-check')
    mkdirSync(skillDirectory, { recursive: true })
    writeFileSync(join(skillDirectory, 'SKILL.md'), '---\nname: continuity-check\ndescription: Preserve the supplied continuity anchor.\n---\nReturn the supplied anchor exactly.\n')
    writeFileSync(join(agentDirectory, 'models.yml'), [
      'providers:',
      '  aio-loopback:',
      `    baseUrl: http://127.0.0.1:${address.port}/v1`,
      '    api: openai-completions',
      '    apiKey: loopback-only-test-key',
      '    models:',
      '      - id: continuity-model',
      '        name: AIO continuity fixture',
      '        reasoning: false',
      '        input: [text]',
      '        contextWindow: 32000',
      '        maxTokens: 1024',
      '',
    ].join('\n'))
    writeFileSync(join(agentDirectory, 'config.yml'), 'lsp:\n  shared: false\nmcp:\n  shared: false\n')

    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDirectory,
      USERPROFILE: root,
      APPDATA: join(root, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(root, 'AppData', 'Local'),
      OMP_DAEMON_DIR: join(root, '.omp', 'run', 'daemon'),
      OMP_DAEMON_IDLE_EXIT_GRACE_MS: '100',
      OMP_DAEMON_RESUME_LEASE_GRACE_MS: '100',
      NODE_OPTIONS: '', NODE_PATH: '',
      NO_PROXY: '127.0.0.1,localhost',
      HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '',
    }
    const first = manager(realOmpBinary(), environment)
    const firstEvents: Array<Record<string, unknown>> = []
    first.setEventSink(({ event }) => firstEvents.push(event))
    let sessionFile: string
    try {
      const runtime = await withTimeout(first.startUnattended(
        { cwd: workspace, model: 'aio-loopback/continuity-model' }, 'yolo', { evictIdle: false, promptOnly: true, noTitle: true, environment },
      ), 15_000, 'first OMP RPC handshake')
      const outcome = await withTimeout(first.runPromptWithOutcome(
        runtime.runtimeId,
        `Use the continuity-check skill. Remember and return exactly ${anchor}`,
        15_000,
      ), 20_000, 'first OMP prompt')
      if (outcome.kind !== 'success') {
        throw new Error(`First OMP prompt ended as ${outcome.kind}: ${outcome.message ?? 'no diagnostic'}; loopback requests=${requests.map(({ path }) => path).join(',') || 'none'}; events=${JSON.stringify(firstEvents).slice(-2000)}`)
      }
      sessionFile = outcome.runtime?.sessionFile ?? first.list().find((entry) => entry.runtimeId === runtime.runtimeId)?.sessionFile ?? ''
      expect(sessionFile).toBeTruthy()
      expect(existsSync(sessionFile)).toBe(true)
    } finally {
      await first.stopAll()
    }

    const second = manager(realOmpBinary(), environment)
    try {
      const runtime = await withTimeout(second.startUnattended(
        { cwd: workspace, model: 'aio-loopback/continuity-model', sessionPath: sessionFile! }, 'yolo',
        { evictIdle: false, promptOnly: true, noTitle: true, environment },
      ), 15_000, 'resumed OMP RPC handshake')
      const outcome = await withTimeout(second.runPromptWithOutcome(
        runtime.runtimeId,
        'Return the exact continuity anchor from the prior turn.',
        15_000,
      ), 20_000, 'resumed OMP prompt')
      expect(outcome.kind).toBe('success')
      expect(outcome.runtime?.sessionFile).toBe(sessionFile)
    } finally {
      await second.stopAll()
    }

    expect(requests.length).toBeGreaterThanOrEqual(2)
    expect(requests.every(({ path }) => path.startsWith('/v1/'))).toBe(true)
    expect(requests.at(-1)?.body).toContain(anchor)
  }, 60_000)
})

function manager(binary: string, environment: NodeJS.ProcessEnv): AgentRpcManager {
  const instance = new AgentRpcManager(binary, async (cwd) => resolve(cwd), async (path) => resolve(path), undefined, () => new Set(), OMP_RPC_ADAPTER, () => 'yolo')
  instance.setRuntimeEnvironmentProvider(() => environment)
  return instance
}

function realOmpBinary(): string {
  const configured = process.env.AIO_REAL_OMP_BINARY ?? process.env.OMP_BINARY
  if (configured) return resolve(configured)
  const command = process.platform === 'win32' ? 'where.exe' : 'which'
  const located = execFileSync(command, ['omp'], { encoding: 'utf8', timeout: 5_000 }).split(/\r?\n/).find(Boolean)
  if (!located) throw new Error('OMP executable was not found')
  return resolve(located)
}

async function handleModelRequest(request: IncomingMessage, response: ServerResponse, captured: CapturedRequest[], anchor: string): Promise<void> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  const body = Buffer.concat(chunks).toString('utf8')
  const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
  captured.push({ path, body })
  if (path.endsWith('/models')) return json(response, { object: 'list', data: [{ id: 'gpt-4o-mini', object: 'model', owned_by: 'loopback' }] })
  if (path.endsWith('/chat/completions')) return chatCompletion(response, anchor)
  if (path.endsWith('/responses')) return responsesCompletion(response, anchor)
  json(response, { error: { message: `Unsupported loopback endpoint ${path}` } }, 404)
}

function chatCompletion(response: ServerResponse, text: string): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
  const id = 'chatcmpl-loopback'
  response.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'gpt-4o-mini', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`)
  response.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'gpt-4o-mini', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
  response.end('data: [DONE]\n\n')
}

function responsesCompletion(response: ServerResponse, text: string): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
  const item = { id: 'msg_loopback', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
  const completed = { id: 'resp_loopback', object: 'response', created_at: 1, status: 'completed', model: 'gpt-4o-mini', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }
  for (const event of [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_text.done', item_id: item.id, output_index: 0, content_index: 0, text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: completed },
  ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  response.end()
}

function json(response: ServerResponse, value: unknown, status = 200): void {
  response.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
  response.end(JSON.stringify(value))
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, stage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`${stage} timed out after ${timeoutMs} ms`)), timeoutMs) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function removeIsolatedProfile(root: string): Promise<void> {
  const deadline = Date.now() + 20_000
  for (;;) {
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM' || Date.now() >= deadline) throw error
      await new Promise((resolveWait) => setTimeout(resolveWait, 250))
    }
  }
}
