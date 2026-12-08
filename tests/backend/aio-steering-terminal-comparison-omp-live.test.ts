import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { expect, it } from 'vitest'

import { AgentRpcManager, OMP_RPC_ADAPTER } from '../../electron/main/agent-rpc'
import { OmpHeadlessExecution } from '../../research/tauri-spike/cli-plugins/omp/headless'

/**
 * Compares an interactive OMP terminal with the AIO headless OMP RPC steering
 * path. Both surfaces drive the real OMP binary against a deterministic
 * loopback OpenAI-compatible model. The fixture holds the first assistant
 * response open so we can tell whether the follow-up was delivered into the
 * still-running request or only after that response completed.
 *
 * Run with AIO_RUN_STEERING_COMPARISON=1. The test never contacts a real model.
 */
const enabled = process.env.AIO_RUN_STEERING_COMPARISON === '1'
const installedOmp = commandPath('omp')
const TASK = 'TASK-MARKER: start a slow answer and keep the turn open.'
const STEER = 'STEER-MARKER: include this steering input in the current turn.'
const STEER2 = 'STEER2-MARKER: include this second steering input in the current turn.'
const INITIAL_TEXT = 'INITIAL-STREAM'
const FINAL_TEXT = 'STEER-SEEN'
const MODEL = 'steering-model'

it.skipIf(!enabled || !installedOmp || !existsSync(installedOmp))(
  'compares an OMP terminal steering input with the headless OMP RPC steering path',
  async () => {
    const tempRoot = await realpath(tmpdir())
    const root = await mkdtemp(join(tempRoot, 'aio-steering-compare-omp-'))
    try {
      const startedAt = performance.now()
      const terminalResult = await runTerminalSide(root)
      console.info(`[steering-comparison:omp] terminal side settled after ${Math.round(performance.now() - startedAt)} ms`)
      const headlessResult = await runHeadlessSide(root)
      console.info(`[steering-comparison:omp] headless side settled after ${Math.round(performance.now() - startedAt)} ms`)

      const summary = { terminal: terminalResult.summary, headless: headlessResult.summary }
      console.info('[steering-comparison:omp] ' + JSON.stringify(summary))

      for (const [mode, result] of [['terminal', terminalResult], ['headless', headlessResult]] as const) {
        expect(result.taskRequestSeen, `${mode} initial request`).toBe(true)
        expect(result.steerRequestSeen, `${mode} delivered steering into the running turn`).toBe(true)
        expect(result.finalTextSeen, `${mode} produced the steering answer`).toBe(true)
        expect(result.summary.steer2RequestSeen, `${mode} delivered the second steering input`).toBe(true)
      }
      expect(headlessResult.steerAccepted, 'AIO headless OMP RPC accepted the first steering input').toBe(true)
      expect(headlessResult.steerAccepted2, 'AIO headless OMP RPC accepted the second steering input').toBe(true)
    } finally {
      console.info('[steering-comparison:omp] cleanup start')
      stopIsolatedDaemons(root)
      if (existsSync(root) && await realpath(root).catch(() => '') === root) {
        await withTimeout(
          rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }),
          20_000, 'remove isolated OMP profile',
        ).catch((error) => console.info('[steering-comparison:omp] cleanup: ' + String(error)))
      }
      console.info('[steering-comparison:omp] cleanup done')
    }
  },
  240_000,
)

interface SideResult {
  summary: ReturnType<SteeringFixture['summary']>
  taskRequestSeen: boolean
  steerRequestSeen: boolean
  finalTextSeen: boolean
  steerAccepted: boolean
  steerAccepted2: boolean
}

async function runTerminalSide(root: string): Promise<SideResult> {
  const agent = join(root, 'terminal-agent')
  const cwd = join(root, 'terminal-workspace')
  await Promise.all([mkdir(agent), mkdir(cwd)])
  const fixture = new SteeringFixture('terminal')
  const server = await startFixture(fixture)
  await writeProfile(agent, server)

  const pty = await import('node-pty')
  let terminal: import('node-pty').IPty | undefined
  let output = ''
  try {
    terminal = pty.spawn(installedOmp!, [
      '--model', `aio-loopback/${MODEL}`,
      '--no-extensions', '--no-session', '--no-title', '--offline', '--no-lsp', '--prepaint=off',
    ], {
      name: 'xterm-256color', cols: 120, rows: 36, cwd,
      env: terminalEnvironment(root, agent),
    })
    terminal.onData((data) => { output = (output + data).slice(-16_000) })
    await delay(3_500)
    terminal.write(TASK)
    await delay(120)
    terminal.write('\r')
    await withTimeout(fixture.firstStarted, 15_000, 'OMP terminal first request: ' + visibleText(output))
    await delay(350)
    terminal.write(STEER)
    await delay(120)
    terminal.write('\r')
    await delay(300)
    terminal.write(STEER2)
    await delay(120)
    terminal.write('\r')
    await delay(500)
    console.info('[steering-comparison:omp] terminal hint after steer: ' + JSON.stringify(visibleText(output).slice(-800)))
    await withTimeout(releaseAfterSteer(fixture), 20_000, 'OMP terminal steering request: ' + visibleText(output))
    const finalTextSeen = await pollFor(() => visibleText(output).includes(FINAL_TEXT), 15_000)
    if (!finalTextSeen) throw new Error('OMP terminal did not render the steering answer: ' + visibleText(output).slice(-4_000))
    return {
      summary: fixture.summary(),
      taskRequestSeen: fixture.captures.some(({ kind }) => kind === 'task'),
      steerRequestSeen: fixture.captures.some(({ kind }) => kind === 'steer'),
      finalTextSeen,
      steerAccepted: true,
      steerAccepted2: true,
    }
  } finally {
    console.info('[steering-comparison:omp] terminal cleanup start')
    terminal?.kill()
    await withTimeout(closeFixture(server), 10_000, 'close terminal fixture').catch(() => undefined)
    console.info('[steering-comparison:omp] terminal cleanup done')
  }
}

async function runHeadlessSide(root: string): Promise<SideResult> {
  const agent = join(root, 'headless-agent')
  const cwd = join(root, 'headless-workspace')
  await Promise.all([mkdir(agent), mkdir(cwd)])
  const fixture = new SteeringFixture('headless')
  const server = await startFixture(fixture)
  await writeProfile(agent, server)
  const environment = terminalEnvironment(root, agent)
  const instance = new AgentRpcManager(
    installedOmp!, async (path) => resolve(path), async (path) => resolve(path),
    undefined, () => new Set(), OMP_RPC_ADAPTER, () => 'yolo',
  )
  instance.setRuntimeEnvironmentProvider(() => environment)
  try {
    const runtime = await withTimeout(instance.startUnattended(
      { cwd, model: `aio-loopback/${MODEL}` }, 'yolo',
      { evictIdle: false, promptOnly: true, noTitle: true, environment },
    ), 20_000, 'OMP RPC handshake')
    const execution = new OmpHeadlessExecution({
      smoke: false,
      agents: instance,
      requireSessionPath: async (path) => path,
      publishText: () => undefined,
    })
    const prompt = instance.runPromptWithOutcome(runtime.runtimeId, TASK, 60_000)
    await withTimeout(fixture.firstStarted, 20_000, 'OMP RPC first request')
    await pollFor(() => instance.list().find((entry) => entry.runtimeId === runtime.runtimeId)?.isStreaming === true, 10_000)
    const steerAccepted = await execution.steer(runtime.runtimeId, STEER)
    const steerAccepted2 = await execution.steer(runtime.runtimeId, STEER2)
    await withTimeout(releaseAfterSteer(fixture), 20_000, 'OMP RPC steering request')
    const outcome = await withTimeout(prompt, 30_000, 'OMP RPC prompt completion')
    const last = await instance.command(runtime.runtimeId, { type: 'get_last_assistant_text' }).catch(() => ({}))
    const finalTextSeen = outcome.kind === 'success' && JSON.stringify(last).includes(FINAL_TEXT)
    return {
      summary: fixture.summary(),
      taskRequestSeen: fixture.captures.some(({ kind }) => kind === 'task'),
      steerRequestSeen: fixture.captures.some(({ kind }) => kind === 'steer'),
      finalTextSeen,
      steerAccepted,
      steerAccepted2,
    }
  } finally {
    console.info('[steering-comparison:omp] headless cleanup start')
    await withTimeout(instance.stopAll(), 15_000, 'stop OMP runtimes').catch(() => undefined)
    await withTimeout(closeFixture(server), 10_000, 'close headless fixture').catch(() => undefined)
    console.info('[steering-comparison:omp] headless cleanup done')
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
}

interface Capture { text: string; kind: 'task' | 'steer' | 'aux'; steerBeforeFirstFinish: boolean }

class SteeringFixture {
  readonly captures: Capture[] = []
  readonly mode: 'terminal' | 'headless'
  private readonly started: Deferred<void>
  private readonly steerSeen: Deferred<void>
  private readonly steerSeen2: Deferred<void>
  private endFirst?: () => void
  private firstFinished = false

  constructor(mode: 'terminal' | 'headless') {
    this.mode = mode
    this.started = deferred()
    this.steerSeen = deferred()
    this.steerSeen2 = deferred()
  }

  get firstStarted(): Promise<void> { return this.started.promise }
  get steerRequested(): Promise<void> { return this.steerSeen.promise }
  get steer2Requested(): Promise<void> { return this.steerSeen2.promise }
  get steerBeforeFirstFinish(): boolean {
    return this.captures.some(({ kind, steerBeforeFirstFinish }) => kind === 'steer' && steerBeforeFirstFinish)
  }

  finishFirst(): void {
    if (this.firstFinished) return
    this.firstFinished = true
    this.endFirst?.()
  }

  summary() {
    return {
      mode: this.mode,
      requests: this.captures.length,
      firstRequestSeen: this.captures.some(({ kind }) => kind === 'task'),
      steerRequestSeen: this.captures.some(({ kind }) => kind === 'steer'),
      steer2RequestSeen: this.captures.some(({ text }) => text.includes('STEER2-MARKER')),
      steerBeforeFirstFinish: this.steerBeforeFirstFinish,
    }
  }

  handle(request: IncomingMessage, response: ServerResponse): void {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    if (path.endsWith('/models')) {
      request.resume()
      jsonResponse(response, {
        object: 'list',
        data: [{ id: MODEL, object: 'model', owned_by: 'loopback' }],
      })
      return
    }
    if (!path.endsWith('/chat/completions')) {
      request.resume()
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    request.on('end', () => {
      let text = ''
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages?: Array<{ role?: string; content?: unknown }>
        }
        text = (parsed.messages ?? []).filter(({ role }) => role === 'user')
          .map(({ content }) => JSON.stringify(content ?? '')).join('\n')
      } catch {
        return textResponse(response, 'AUXILIARY-REQUEST')
      }
      const kind = text.includes('STEER-MARKER') || text.includes('STEER2-MARKER')
        ? 'steer' : text.includes('TASK-MARKER') ? 'task' : 'aux'
      this.captures.push({ text, kind, steerBeforeFirstFinish: kind === 'steer' && !this.firstFinished })
      if (kind === 'aux') {
        textResponse(response, 'AUXILIARY-REQUEST')
        return
      }
      if (kind === 'steer') {
        if (text.includes('STEER-MARKER')) this.steerSeen.resolve(undefined)
        if (text.includes('STEER2-MARKER')) this.steerSeen2.resolve(undefined)
        textResponse(response, FINAL_TEXT)
        return
      }
      this.streamInitial(response)
    })
  }

  private streamInitial(response: ServerResponse): void {
    if (response.destroyed) return
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    const chunk = (delta: object, finishReason: null | string) => ({
      id: 'chatcmpl-loopback', object: 'chat.completion.chunk', created: 1, model: MODEL,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })
    const write = (value: object) => {
      if (response.destroyed || response.writableEnded) return
      response.write(`data: ${JSON.stringify(value)}\n\n`)
    }
    write(chunk({ role: 'assistant', content: INITIAL_TEXT }, null))
    let released = false
    this.endFirst = () => {
      if (released) return
      released = true
      if (response.destroyed || response.writableEnded) return
      write(chunk({}, 'stop'))
      response.end('data: [DONE]\n\n')
    }
    this.started.resolve(undefined)
  }
}

function startFixture(fixture: SteeringFixture): Promise<Server> {
  return new Promise((resolveListen, reject) => {
    const server = createServer((request, response) => fixture.handle(request, response))
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolveListen(server))
  })
}

async function closeFixture(server: Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
}

async function writeProfile(agent: string, server: Server): Promise<void> {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Loopback fixture did not bind')
  await writeFile(join(agent, 'models.yml'), [
    'providers:',
    '  aio-loopback:',
    `    baseUrl: http://127.0.0.1:${address.port}/v1`,
    '    api: openai-completions',
    '    apiKey: loopback-only-test-key',
    '    models:',
    `      - { id: ${MODEL}, name: AIO steering fixture, reasoning: false, input: [text], contextWindow: 32000, maxTokens: 1024 }`,
    '',
  ].join('\n'))
  await writeFile(join(agent, 'config.yml'), 'lsp:\n  shared: false\nmcp:\n  shared: false\n')
}

function terminalEnvironment(root: string, agent: string): NodeJS.ProcessEnv {
  return {
    ...withoutModelCredentials(process.env),
    PI_CODING_AGENT_DIR: agent,
    USERPROFILE: root,
    APPDATA: join(root, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(root, 'AppData', 'Local'),
    OMP_DAEMON_DIR: join(root, '.omp', 'run', 'daemon'),
    OMP_DAEMON_IDLE_EXIT_GRACE_MS: '100',
    OMP_DAEMON_RESUME_LEASE_GRACE_MS: '100',
    OMP_SKIP_SETUP: '1',
    NODE_OPTIONS: '', NODE_PATH: '',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '',
    http_proxy: '', https_proxy: '', all_proxy: '',
  }
}

function withoutModelCredentials(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(source)) {
    if (!/^(?:ANTHROPIC|CLAUDE|OPENAI|OMP|OLLAMA|GEMINI|GOOGLE|OPENROUTER|GROQ|MISTRAL|DEEPSEEK|XAI|AZURE|AWS)_/i.test(key)
      && !/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET|PROXY)$/i.test(key)) result[key] = value
  }
  return result
}

function visibleText(value: string): string {
  return stripVTControlCharacters(value)
}

async function releaseAfterSteer(fixture: SteeringFixture): Promise<void> {
  await Promise.race([fixture.steerRequested, delay(8_000)])
  fixture.finishFirst()
  await fixture.steerRequested
  await fixture.steer2Requested
}

async function pollFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    await delay(100)
  }
  return check()
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, stage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${stage} timed out after ${timeoutMs} ms`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function jsonResponse(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
  response.end(JSON.stringify(value))
}

function textResponse(response: ServerResponse, text: string): void {
  if (response.destroyed) return
  response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
  response.write(`data: ${JSON.stringify({
    id: 'chatcmpl-loopback', object: 'chat.completion.chunk', created: 1, model: MODEL,
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
  })}\n\n`)
  response.write(`data: ${JSON.stringify({
    id: 'chatcmpl-loopback', object: 'chat.completion.chunk', created: 1, model: MODEL,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  })}\n\n`)
  response.end('data: [DONE]\n\n')
}

/**
 * OMP keeps native worker daemons alive after their RPC client goes away, and
 * those daemons hold the isolated profile's database and native module open.
 * Only stop processes that prove ownership by loading a module from this
 * test's unique temp root.
 */
function stopIsolatedDaemons(root: string): void {
  if (process.platform !== 'win32') return
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      '$root = $env:AIO_STEERING_CLEANUP_ROOT',
      'Get-Process omp -ErrorAction SilentlyContinue | ForEach-Object {',
      '  $item = $_',
      '  try { $loaded = $item.Modules | Where-Object { $_.FileName -and $_.FileName.StartsWith($root) } } catch { $loaded = @() }',
      '  if ($loaded) { Stop-Process -Id $item.Id -Force -ErrorAction SilentlyContinue }',
      '}',
    ].join('\n')], {
      env: { ...process.env, AIO_STEERING_CLEANUP_ROOT: root },
      stdio: 'ignore',
      timeout: 15_000,
    })
  } catch {
    // Best effort: the unique temp profile is left for the OS to clean up.
  }
}

function commandPath(command: string): string | undefined {
  try {
    const located = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', [command], {
      encoding: 'utf8', timeout: 5_000,
    }).split(/\r?\n/).find(Boolean)
    return located ? resolve(located) : undefined
  } catch {
    return undefined
  }
}