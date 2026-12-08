import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { expect, it } from 'vitest'

import { runClaude } from '../../research/tauri-spike/cli-plugins/claude/coding'

/**
 * Compares interactive-terminal steering with the AIO headless stream-json
 * steering path. Both sides talk to the same deterministic loopback model, so
 * the only difference under test is where the follow-up input enters.
 *
 * Run with AIO_RUN_STEERING_COMPARISON=1. The test never contacts a real model.
 */
const enabled = process.env.AIO_RUN_STEERING_COMPARISON === '1'
const installedClaude = commandPath('claude')
const TASK = 'TASK-MARKER: start a slow answer and keep the turn open.'
const STEER = 'STEER-MARKER: include this steering input in the current turn.'
const STEER2 = 'STEER2-MARKER: include this second steering input in the current turn.'
const INITIAL_TEXT = 'INITIAL-STREAM'
const FINAL_TEXT = 'STEER-SEEN'

it.skipIf(!enabled || !installedClaude || !existsSync(installedClaude))(
  'compares Claude Code terminal steering with the headless stream-json steering path',
  async () => {
    const tempRoot = await realpath(tmpdir())
    const root = await mkdtemp(join(tempRoot, 'aio-steering-compare-claude-'))
    const terminalConfig = join(root, 'terminal-config')
    const headlessConfig = join(root, 'headless-config')
    const terminalCwd = join(root, 'terminal-workspace')
    const headlessCwd = join(root, 'headless-workspace')
    const terminalFixture = new SteeringFixture('terminal')
    const headlessFixture = new SteeringFixture('headless')
    const server = createServer((request, response) => {
      const fixture = request.url?.startsWith('/terminal/') ? terminalFixture : headlessFixture
      fixture.handle(request, response)
    })
    let terminal: import('node-pty').IPty | undefined
    const headlessController = new AbortController()
    try {
      await Promise.all([mkdir(terminalConfig), mkdir(headlessConfig), mkdir(terminalCwd), mkdir(headlessCwd)])
      await writeFile(join(terminalConfig, '.claude.json'), JSON.stringify({
        hasCompletedOnboarding: true,
        theme: 'dark',
        customApiKeyResponses: { approved: ['loopback-only'], rejected: [] },
        projects: { [terminalCwd.replaceAll('\\', '/')]: { hasTrustDialogAccepted: true } },
      }))
      server.listen(0, '127.0.0.1')
      await onceListening(server)
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Loopback fixture address unavailable')
      const environment = (config: string, mode: 'terminal' | 'headless'): NodeJS.ProcessEnv => ({
        ...withoutModelCredentials(process.env),
        CLAUDE_CONFIG_DIR: config,
        ANTHROPIC_API_KEY: 'loopback-only',
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}/${mode}`,
        ANTHROPIC_API_HOST: `http://127.0.0.1:${address.port}`,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_DISABLE_STARTUP_WORK_GATE: '1',
        CLAUDE_CODE_TEST_ALLOW_REAL_NETWORK: '1',
        DISABLE_TELEMETRY: '1',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
        HTTP_PROXY: 'http://127.0.0.1:9',
        HTTPS_PROXY: 'http://127.0.0.1:9',
        ALL_PROXY: 'http://127.0.0.1:9',
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '95',
      })

      const pty = await import('node-pty')
      let output = ''
      terminal = pty.spawn(installedClaude!, terminalArgs(), {
        cwd: terminalCwd,
        env: environment(terminalConfig, 'terminal') as Record<string, string>,
        cols: 120,
        rows: 40,
        name: 'xterm-256color',
      })
      terminal.onData((data) => { output = (output + data).slice(-16_000) })

      await waitForTerminalReady(terminal, () => output)
      terminal.write(bracketed(TASK))
      await withTimeout(terminalFixture.firstStarted, 20_000, 'Claude terminal first request: ' + tail(output))
      await delay(350)
      terminal.write(bracketed(STEER))
      await delay(300)
      terminal.write(bracketed(STEER2))
      await delay(500)
      console.info('[steering-comparison:claude] terminal hint after steer: ' + JSON.stringify(tail(output)))

      let steerAccepted = false
      let steerAccepted2 = false
      let headlessText = ''
      // The runner resolves bot settings through the host process environment,
      // so isolate it from the developer's real Claude gateway configuration.
      const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = headlessConfig
      const restoreConfigDir = () => {
        if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
      }
      const headless = runClaude({
        executable: installedClaude!,
        cwd: headlessCwd,
        prompt: TASK,
        role: 'bot',
        environment: environment(headlessConfig, 'headless'),
        signal: headlessController.signal,
        onDelta: (text) => { headlessText += text },
        onNativeSession: () => undefined,
        onSteerReady: (send) => {
          void (async () => {
            await headlessFixture.firstStarted
            steerAccepted = await send(STEER)
            steerAccepted2 = await send(STEER2)
          })()
        },
      }).finally(restoreConfigDir)

      await withTimeout(releaseAfterSteer(terminalFixture), 25_000, 'Claude terminal steering requests: ' + JSON.stringify({
        terminal: terminalFixture.summary(),
        terminalTail: tail(output),
      }))
      await Promise.race([
        withTimeout(headlessFixture.firstStarted, 20_000, 'Headless Claude first request: ' + JSON.stringify(headlessFixture.summary())),
        headless.then((receipt) => {
          throw new Error('Headless Claude ended before its first stream started: ' + JSON.stringify({
            receipt: { text: receipt.text, nativeId: receipt.nativeId },
            streamedText: headlessText,
            terminalTail: stripAnsi(output).slice(-2_000),
            terminal: terminalFixture.summary(),
            headless: headlessFixture.summary(),
            headlessCaptures: headlessFixture.captures.map(({ kind, text }) => ({ kind, text: text.slice(0, 300) })),
          }))
        }),
      ])
      await withTimeout(releaseAfterSteer(headlessFixture), 25_000, 'Headless Claude steering requests: ' + JSON.stringify(headlessFixture.summary()))
      console.info('[steering-comparison:claude] waiting for headless receipt: ' + JSON.stringify({
        summary: headlessFixture.summary(),
        captureKinds: headlessFixture.captures.map(({ kind, text }) => ({
          kind, hasSteer1: text.includes('STEER-MARKER'), hasSteer2: text.includes('STEER2-MARKER'),
        })),
      }))
      const receipt = await withTimeout(headless, 45_000, 'Headless Claude receipt: ' + JSON.stringify({
        summary: headlessFixture.summary(),
        streamedText: headlessText.slice(-1_000),
      }))
      await pollFor(() => stripAnsi(output).includes(FINAL_TEXT), 'terminal final steering answer', 20_000)

      for (const fixture of [terminalFixture, headlessFixture]) {
        const requests = fixture.captures
        expect(requests.some(({ text }) => text.includes('TASK-MARKER')), `${fixture.mode} initial request`).toBe(true)
        expect(requests.some(({ text }) => text.includes('TASK-MARKER') && text.includes('STEER-MARKER')),
          `${fixture.mode} delivered steering into the running turn`).toBe(true)
        expect(requests.some(({ text }) => text.includes('STEER2-MARKER')),
          `${fixture.mode} delivered the second steering input`).toBe(true)
      }
      expect(steerAccepted, 'AIO headless stream-json accepted the first steering input').toBe(true)
      expect(steerAccepted2, 'AIO headless stream-json accepted the second steering input').toBe(true)
      expect(receipt.text).toContain(FINAL_TEXT)

      // Report, rather than silently hide, whether each surface preempted the
      // open response. Both are valid steering points; the difference matters
      // when comparing perceived latency with the terminal.
      const summary = {
        terminal: terminalFixture.summary(),
        headless: headlessFixture.summary(),
      }
      console.info('[steering-comparison:claude] ' + JSON.stringify(summary))
      expect(summary.headless.steerBeforeFirstFinish).toBe(summary.terminal.steerBeforeFirstFinish)
    } finally {
      headlessController.abort()
      if (terminal) await withTimeout(closeTerminal(terminal), 5_000, 'close Claude terminal').catch(() => undefined)
      server.closeAllConnections()
      await withTimeout(new Promise<void>((resolveClose) => server.close(() => resolveClose())), 5_000, 'close Claude fixture')
        .catch(() => undefined)
      if (dirname(root) === tempRoot && await realpath(root).catch(() => '') === root) {
        await withTimeout(rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }), 15_000, 'remove Claude profile')
          .catch(() => undefined)
      }
    }
  },
  180_000,
)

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
  get steerBeforeFirstFinish(): boolean { return this.captures.some(({ kind, steerBeforeFirstFinish }) => kind === 'steer' && steerBeforeFirstFinish) }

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

  handle(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse): void {
    if (request.url?.includes('/messages/count_tokens')) {
      request.resume()
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ input_tokens: 1 }))
      return
    }
    if (!request.url?.includes('/messages')) {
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
      console.info('[steering-comparison:claude] capture ' + JSON.stringify({
        mode: this.mode, kind, firstFinished: this.firstFinished,
        hasSteer1: text.includes('STEER-MARKER'), hasSteer2: text.includes('STEER2-MARKER'),
      }))
      if (kind === 'aux') return textResponse(response, 'AUXILIARY-REQUEST')
      if (kind === 'steer') {
        if (text.includes('STEER-MARKER')) this.steerSeen.resolve(undefined)
        if (text.includes('STEER2-MARKER')) this.steerSeen2.resolve(undefined)
        return textResponse(response, FINAL_TEXT)
      }
      this.streamInitial(response)
    })
  }

  private streamInitial(response: import('node:http').ServerResponse): void {
    if (response.destroyed) return
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'request-id': 'req_fixture',
    })
    const write = (event: object) => {
      if (response.destroyed || response.writableEnded) return
      response.write(`event: ${String(Reflect.get(event, 'type'))}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    write({
      type: 'message_start',
      message: {
        id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-local-fixture',
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
      },
    })
    write({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    write({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: INITIAL_TEXT } })
    let released = false
    this.endFirst = () => {
      if (released) return
      released = true
      if (response.destroyed || response.writableEnded) return
      write({ type: 'content_block_stop', index: 0 })
      write({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
      write({ type: 'message_stop' })
      response.end()
    }
    this.started.resolve(undefined)
  }
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

async function releaseAfterSteer(fixture: SteeringFixture): Promise<void> {
  await Promise.race([fixture.steerRequested, delay(8_000)])
  fixture.finishFirst()
  await fixture.steerRequested
  await fixture.steer2Requested
}

function terminalArgs(): string[] {
  return [
    '--model', 'claude-local-fixture', '--permission-mode', 'acceptEdits',
    '--tools', 'Read,Write', '--allowedTools', 'Read,Write',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--settings', '{"hooks":{}}',
  ]
}

async function waitForTerminalReady(terminal: import('node-pty').IPty, output: () => string): Promise<void> {
  let theme = false
  let key = false
  let trust = false
  try {
    await pollFor(() => {
      const screen = stripAnsi(output()).replace(/\s/g, '')
      if (!theme && /Choosethetextstyle/i.test(screen)) {
        theme = true
        terminal.write('\r')
      } else if (!key && /DetectedacustomAPIkey/i.test(screen)) {
        key = true
        terminal.write('\x1b[A\r')
      } else if (!trust && /Doyoutrust|trustthisfolder|Yes,Itrust/i.test(screen)) {
        trust = true
        terminal.write('\r')
      }
      return /❯|accepteditson/i.test(screen)
    }, 'interactive Claude startup', 25_000)
  } catch (error) {
    throw new Error(`${String(error)}; PTY output=${JSON.stringify(stripAnsi(output()).slice(-3_000))}`)
  }
  await delay(1_500)
}

function bracketed(text: string): string {
  return `\x1b[200~${text}\x1b[201~\x1b[C\r`
}

async function closeTerminal(terminal: import('node-pty').IPty): Promise<void> {
  terminal.write('\x03')
  await Promise.race([
    new Promise<void>((resolveExit) => {
      const disposable = terminal.onExit(() => { disposable.dispose(); resolveExit() })
    }),
    delay(1_000),
  ])
  try { terminal.kill() } catch { /* already closed */ }
}

function textResponse(response: import('node:http').ServerResponse, text: string): void {
  if (response.destroyed) return
  const events = [
    { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-local-fixture', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]
  response.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_fixture' })
  for (const event of events) response.write(`event: ${String(Reflect.get(event, 'type'))}\ndata: ${JSON.stringify(event)}\n\n`)
  response.end()
}

function commandPath(name: string): string | undefined {
  const result = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', [name], { encoding: 'utf8', windowsHide: true })
  return result.status === 0 ? result.stdout.split(/\r?\n/).find(Boolean) : undefined
}

function withoutModelCredentials(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment).filter(([name, value]) =>
    typeof value === 'string' && !/(?:ANTHROPIC|CLAUDE|OPENAI|API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET|PROXY)/i.test(name)))
}

function tail(output: string): string {
  return stripAnsi(output).slice(-2_000)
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

function stripAnsi(text: string): string {
  return stripVTControlCharacters(text)
}

async function pollFor(check: () => boolean | Promise<boolean>, label: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await delay(50)
  }
  throw new Error(`${label} timed out`)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

function onceListening(server: Server): Promise<void> {
  return new Promise((resolveListen, reject) => {
    server.once('error', reject)
    server.once('listening', resolveListen)
  })
}