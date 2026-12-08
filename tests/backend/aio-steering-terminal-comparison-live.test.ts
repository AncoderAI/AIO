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

const MP_TASK = 'MP-TASK-MARKER: start the first slow answer.'
const MP_STEER1 = 'MP-STEER1-MARKER: steer the first follow-up turn.'
const MP_STEER2 = 'MP-STEER2-MARKER: steer the second follow-up turn.'
const PHASE1_TEXT = 'PHASE1-STREAM'
const PHASE2_TEXT = 'PHASE2-STREAM'
const PHASE3_TEXT = 'PHASE3-STREAM'
const TOOL_TASK = 'TOOL-TASK-MARKER: run the Bash tool and wait for it.'
const TOOL_STEER = 'TOOL-STEER-MARKER: include this input after the tool result.'
const TOOL_TEXT = 'TOOL-FINAL'
const TOOL_STEER_TEXT = 'TOOL-STEER-FINAL'

it.skipIf(!enabled || !installedClaude || !existsSync(installedClaude))(
  'compares multi-phase steering across follow-up turns with the terminal',
  async () => {
    const tempRoot = await realpath(tmpdir())
    const root = await mkdtemp(join(tempRoot, 'aio-steering-multiphase-claude-'))
    try {
      const terminalResult = await runPhasedTerminalSide(root)
      const headlessResult = await runPhasedHeadlessSide(root)
      const summary = { terminal: terminalResult, headless: headlessResult }
      console.info('[steering-comparison:claude:multiphase] ' + JSON.stringify(summary))
      for (const [mode, result] of [['terminal', terminalResult], ['headless', headlessResult]] as const) {
        expect(result.taskSeen, `${mode} task request`).toBe(true)
        expect(result.phase2Seen, `${mode} first follow-up request`).toBe(true)
        expect(result.phase3Seen, `${mode} second follow-up request`).toBe(true)
        expect(result.steer1InPhase2, `${mode} first steer carried into the first follow-up`).toBe(true)
        expect(result.steer2InPhase3, `${mode} second steer carried into the second follow-up`).toBe(true)
        expect(result.finalTextSeen, `${mode} final answer`).toBe(true)
      }
      expect(headlessResult.steerAccepted).toBe(true)
      expect(headlessResult.steer2Accepted).toBe(true)
    } finally {
      if (dirname(root) === tempRoot && await realpath(root).catch(() => '') === root) {
        await withTimeout(rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }), 15_000, 'remove Claude multiphase profile')
          .catch(() => undefined)
      }
    }
  },
  180_000,
)

it.skipIf(!enabled || !installedClaude || !existsSync(installedClaude))(
  'compares steering during a Bash tool call with the terminal',
  async () => {
    const tempRoot = await realpath(tmpdir())
    const root = await mkdtemp(join(tempRoot, 'aio-steering-tool-claude-'))
    try {
      const terminalResult = await runToolTerminalSide(root)
      const headlessResult = await runToolHeadlessSide(root)
      const summary = { terminal: terminalResult, headless: headlessResult }
      console.info('[steering-comparison:claude:tool] ' + JSON.stringify(summary))
      for (const [mode, result] of [['terminal', terminalResult], ['headless', headlessResult]] as const) {
        expect(result.toolRequestSeen, `${mode} emitted the tool call`).toBe(true)
        expect(result.postToolSeen, `${mode} continued after the tool result`).toBe(true)
        expect(result.steerSeen, `${mode} delivered the steering input`).toBe(true)
        expect(result.finalTextSeen, `${mode} produced the final answer`).toBe(true)
      }
      // Record, rather than require equality of, the delivery point. The
      // terminal merges the input into the post-tool response; stream-json
      // drops frames sent while a tool runs, so AIO safely defers it to the
      // coalesced follow-up turn that starts right after the root result.
      console.info('[steering-comparison:claude:tool] delivery points ' + JSON.stringify({
        terminalInPostTool: terminalResult.steerInPostTool,
        headlessInPostTool: headlessResult.steerInPostTool,
      }))
      expect(headlessResult.steerAccepted).toBe(true)
      expect(headlessResult.steerSeen).toBe(true)
    } finally {
      if (dirname(root) === tempRoot && await realpath(root).catch(() => '') === root) {
        await withTimeout(rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }), 15_000, 'remove Claude tool profile')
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
      let model: string | undefined
      let maxTokens: number | undefined
      let systemHead = ''
      let toolsCount = 0
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          max_tokens?: number; model?: string; system?: unknown; tools?: unknown[]
          messages?: Array<{ role?: string; content?: unknown }>
        }
        model = parsed.model
        maxTokens = parsed.max_tokens
        systemHead = (typeof parsed.system === 'string' ? parsed.system : JSON.stringify(parsed.system ?? '')).slice(0, 80)
        toolsCount = Array.isArray(parsed.tools) ? parsed.tools.length : 0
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
        model, maxTokens, toolsCount, systemHead,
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

function terminalArgs(withBash = false): string[] {
  const tools = withBash ? 'Read,Write,Bash' : 'Read,Write'
  return [
    '--model', 'claude-local-fixture', '--permission-mode', 'acceptEdits',
    '--tools', tools, '--allowedTools', tools,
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

interface PhasedSummary {
  mode: 'terminal' | 'headless'
  taskSeen: boolean
  phase2Seen: boolean
  phase3Seen: boolean
  steer1InPhase2: boolean
  steer2InPhase3: boolean
  finalTextSeen: boolean
  steerAccepted: boolean
  steer2Accepted: boolean
}

class PhasedClaudeFixture {
  readonly mode: 'terminal' | 'headless'
  readonly captures: Array<{ kind: 'task' | 'phase2' | 'phase3' | 'aux'; text: string }> = []
  private readonly starts = {
    task: deferred<void>(), phase2: deferred<void>(), phase3: deferred<void>(),
  }
  private readonly releases = new Map<'task' | 'phase2', Set<() => void>>()
  private readonly released = new Set<'task' | 'phase2'>()

  constructor(mode: 'terminal' | 'headless') {
    this.mode = mode
  }

  get taskStarted(): Promise<void> { return this.starts.task.promise }
  get phase2Started(): Promise<void> { return this.starts.phase2.promise }
  get phase3Started(): Promise<void> { return this.starts.phase3.promise }

  release(phase: 'task' | 'phase2'): void {
    this.released.add(phase)
    const pending = this.releases.get(phase)
    if (!pending) return
    this.releases.delete(phase)
    for (const end of pending) end()
  }

  summary(): PhasedSummary {
    const phase2 = this.captures.find(({ kind }) => kind === 'phase2')
    const phase3 = this.captures.find(({ kind }) => kind === 'phase3')
    return {
      mode: this.mode,
      taskSeen: this.captures.some(({ kind }) => kind === 'task'),
      phase2Seen: phase2 !== undefined,
      phase3Seen: phase3 !== undefined,
      steer1InPhase2: phase2?.text.includes(MP_STEER1) ?? false,
      steer2InPhase3: phase3?.text.includes(MP_STEER2) ?? false,
      finalTextSeen: this.captures.some(({ kind, text }) => kind === 'phase3' && text.includes(PHASE3_TEXT)),
      steerAccepted: true,
      steer2Accepted: true,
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
      let model: string | undefined
      let maxTokens: number | undefined
      let systemHead = ''
      let toolsCount = 0
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          max_tokens?: number; model?: string; system?: unknown; tools?: unknown[]
          messages?: Array<{ role?: string; content?: unknown }>
        }
        model = parsed.model
        maxTokens = parsed.max_tokens
        systemHead = (typeof parsed.system === 'string' ? parsed.system : JSON.stringify(parsed.system ?? '')).slice(0, 80)
        toolsCount = Array.isArray(parsed.tools) ? parsed.tools.length : 0
        text = (parsed.messages ?? []).filter(({ role }) => role === 'user')
          .map(({ content }) => JSON.stringify(content ?? '')).join('\n')
      } catch {
        return textResponse(response, 'AUXILIARY-REQUEST')
      }
      const kind: 'task' | 'phase2' | 'phase3' | 'aux' = text.includes(MP_STEER2)
        ? 'phase3' : text.includes(MP_STEER1) ? 'phase2' : text.includes(MP_TASK) ? 'task' : 'aux'
      this.captures.push({ kind, text })
      console.info('[steering-comparison:claude:multiphase] capture ' + JSON.stringify({
        mode: this.mode, kind, model, maxTokens, toolsCount, systemHead,
        hasSteer1: text.includes(MP_STEER1), hasSteer2: text.includes(MP_STEER2),
      }))
      if (kind === 'aux') return textResponse(response, 'AUXILIARY-REQUEST')
      if (kind === 'task') return this.streamHeld(response, 'task', PHASE1_TEXT)
      if (kind === 'phase2') return this.streamHeld(response, 'phase2', PHASE2_TEXT)
      textResponse(response, PHASE3_TEXT)
      this.starts.phase3.resolve(undefined)
    })
  }

  private streamHeld(response: import('node:http').ServerResponse, phase: 'task' | 'phase2', text: string): void {
    if (response.destroyed) return
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'request-id': `req_${phase}`,
    })
    const write = (event: object) => {
      if (response.destroyed || response.writableEnded) return
      response.write(`event: ${String(Reflect.get(event, 'type'))}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    write({
      type: 'message_start',
      message: {
        id: `msg_${phase}`, type: 'message', role: 'assistant', model: 'claude-local-fixture',
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
      },
    })
    write({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    write({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
    let released = false
    const end = () => {
      if (released) return
      released = true
      if (response.destroyed || response.writableEnded) return
      write({ type: 'content_block_stop', index: 0 })
      write({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
      write({ type: 'message_stop' })
      response.end()
    }
    // Claude Code may issue the same phase more than once (for example an
    // auxiliary request that repeats the conversation). Release every held
    // response, and end late arrivals immediately, so a duplicate can never
    // keep the real turn blocked.
    if (this.released.has(phase)) end()
    else {
      const pending = this.releases.get(phase) ?? new Set<() => void>()
      pending.add(end)
      this.releases.set(phase, pending)
    }
    this.starts[phase].resolve(undefined)
  }
}

async function runPhasedTerminalSide(root: string): Promise<PhasedSummary & { output: string }> {
  const config = join(root, 'multiphase-terminal-config')
  const cwd = join(root, 'multiphase-terminal-workspace')
  await Promise.all([mkdir(config), mkdir(cwd)])
  await writeClaudeProfile(config, cwd)
  const fixture = new PhasedClaudeFixture('terminal')
  const server = createServer((request, response) => fixture.handle(request, response))
  server.listen(0, '127.0.0.1')
  await onceListening(server)
  const pty = await import('node-pty')
  let terminal: import('node-pty').IPty | undefined
  let output = ''
  try {
    terminal = pty.spawn(installedClaude!, terminalArgs(), {
      cwd, env: claudeEnvironment(server, config, 'terminal') as Record<string, string>,
      cols: 120, rows: 40, name: 'xterm-256color',
    })
    terminal.onData((data) => { output = (output + data).slice(-16_000) })
    await waitForTerminalReady(terminal, () => output)

    terminal.write(bracketed(MP_TASK))
    await withTimeout(fixture.taskStarted, 20_000, 'Claude multiphase terminal task request')
    terminal.write(bracketed(MP_STEER1))
    await delay(800)
    fixture.release('task')
    await withTimeout(fixture.phase2Started, 20_000, 'Claude multiphase terminal first follow-up')
    terminal.write(bracketed(MP_STEER2))
    await delay(800)
    fixture.release('phase2')
    await withTimeout(fixture.phase3Started, 20_000, 'Claude multiphase terminal second follow-up')
    await pollFor(() => stripAnsi(output).includes(PHASE3_TEXT), 'terminal final phase answer', 20_000)
    return { ...fixture.summary(), finalTextSeen: true, output: stripAnsi(output).slice(-2_000) }
  } finally {
    if (terminal) await withTimeout(closeTerminal(terminal), 5_000, 'close multiphase Claude terminal').catch(() => undefined)
    server.closeAllConnections()
    await withTimeout(new Promise<void>((resolveClose) => server.close(() => resolveClose())), 5_000, 'close multiphase terminal fixture')
      .catch(() => undefined)
  }
}

async function runPhasedHeadlessSide(root: string): Promise<PhasedSummary> {
  const config = join(root, 'multiphase-headless-config')
  const cwd = join(root, 'multiphase-headless-workspace')
  await Promise.all([mkdir(config), mkdir(cwd)])
  const fixture = new PhasedClaudeFixture('headless')
  const server = createServer((request, response) => fixture.handle(request, response))
  server.listen(0, '127.0.0.1')
  await onceListening(server)
  const controller = new AbortController()
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = config
  const restoreConfigDir = () => {
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  }
  let steer: ((text: string) => Promise<boolean>) | undefined
  try {
    const running = runClaude({
      executable: installedClaude!, cwd, prompt: MP_TASK, role: 'bot',
      environment: claudeEnvironment(server, config, 'headless'),
      signal: controller.signal, onDelta: () => undefined,
      onSteerReady: (send) => { steer = send },
    }).finally(restoreConfigDir)
    await withTimeout(fixture.taskStarted, 20_000, 'Claude multiphase headless task request')
    await viWaitForSend(() => steer)
    const steerAccepted = await steer!(MP_STEER1)
    fixture.release('task')
    await withTimeout(fixture.phase2Started, 20_000, 'Claude multiphase headless first follow-up')
    const steer2Accepted = await steer!(MP_STEER2)
    fixture.release('phase2')
    await withTimeout(fixture.phase3Started, 20_000, 'Claude multiphase headless second follow-up')
    const receipt = await withTimeout(running, 45_000, 'Claude multiphase headless receipt')
    const summary = fixture.summary()
    expect(receipt.text).toContain(PHASE2_TEXT)
    expect(receipt.finalText).toContain(PHASE3_TEXT)
    return { ...summary, steerAccepted, steer2Accepted, finalTextSeen: summary.finalTextSeen || receipt.finalText.includes(PHASE3_TEXT) }
  } finally {
    controller.abort()
    restoreConfigDir()
    server.closeAllConnections()
    await withTimeout(new Promise<void>((resolveClose) => server.close(() => resolveClose())), 5_000, 'close multiphase headless fixture')
      .catch(() => undefined)
  }
}

interface ToolSummary {
  mode: 'terminal' | 'headless'
  toolRequestSeen: boolean
  postToolSeen: boolean
  steerSeen: boolean
  finalTextSeen: boolean
  steerInPostTool: boolean
  steerAccepted: boolean
}

class ToolClaudeFixture {
  readonly mode: 'terminal' | 'headless'
  readonly captures: Array<{ kind: 'task' | 'post-tool' | 'steer' | 'aux'; text: string; hasSteer: boolean }> = []
  private readonly tool = deferred<void>()
  private readonly postTool = deferred<void>()
  private readonly steer = deferred<void>()
  private postToolHadSteer = false
  private postToolObserved = false

  constructor(mode: 'terminal' | 'headless') {
    this.mode = mode
  }

  get toolStarted(): Promise<void> { return this.tool.promise }
  get postToolStarted(): Promise<void> { return this.postTool.promise }
  get steerSeen(): Promise<void> { return this.steer.promise }
  get steerInPostTool(): boolean { return this.postToolHadSteer }

  summary(): ToolSummary {
    return {
      mode: this.mode,
      toolRequestSeen: this.captures.some(({ kind }) => kind === 'task'),
      postToolSeen: this.captures.some(({ kind }) => kind === 'post-tool'),
      steerSeen: this.captures.some(({ hasSteer }) => hasSteer),
      finalTextSeen: this.captures.some(({ kind, hasSteer }) => kind === 'post-tool' && hasSteer)
        || this.captures.some(({ kind }) => kind === 'steer'),
      steerInPostTool: this.postToolHadSteer,
      steerAccepted: true,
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
      const raw = Buffer.concat(chunks).toString('utf8')
      let text = ''
      let model: string | undefined
      let maxTokens: number | undefined
      try {
        const parsed = JSON.parse(raw) as {
          max_tokens?: number; model?: string; messages?: Array<{ role?: string; content?: unknown }>
        }
        model = parsed.model
        maxTokens = parsed.max_tokens
        text = (parsed.messages ?? []).filter(({ role }) => role === 'user')
          .map(({ content }) => JSON.stringify(content ?? '')).join('\n')
      } catch {
        return textResponse(response, 'AUXILIARY-REQUEST')
      }
      const hasSteer = text.includes(TOOL_STEER)
      const hasToolResult = raw.includes('tool_result')
      // Only the first request after the tool result is the post-tool
      // response. A later request that carries the steer (and still has the
      // tool result in history) is the coalesced follow-up turn.
      const kind: 'task' | 'post-tool' | 'steer' | 'aux' = hasToolResult && !this.postToolObserved
        ? 'post-tool' : hasSteer ? 'steer' : hasToolResult ? 'post-tool' : text.includes(TOOL_TASK) ? 'task' : 'aux'
      this.captures.push({ kind, text, hasSteer })
      console.info('[steering-comparison:claude:tool] capture ' + JSON.stringify({
        mode: this.mode, kind, model, maxTokens, hasSteer, hasToolResult,
      }))
      if (kind === 'aux') return textResponse(response, 'AUXILIARY-REQUEST')
      if (kind === 'task') return this.toolUseResponse(response)
      if (kind === 'post-tool') {
        this.postToolObserved = true
        this.postToolHadSteer ||= hasSteer
        if (hasSteer) this.steer.resolve(undefined)
        this.postTool.resolve(undefined)
        return textResponse(response, hasSteer ? TOOL_STEER_TEXT : TOOL_TEXT)
      }
      this.steer.resolve(undefined)
      textResponse(response, TOOL_STEER_TEXT)
    })
  }

  private toolUseResponse(response: import('node:http').ServerResponse): void {
    if (response.destroyed) return
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'request-id': 'req_tool',
    })
    const write = (event: object) => {
      if (response.destroyed || response.writableEnded) return
      response.write(`event: ${String(Reflect.get(event, 'type'))}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    write({
      type: 'message_start',
      message: {
        id: 'msg_tool', type: 'message', role: 'assistant', model: 'claude-local-fixture',
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
      },
    })
    write({
      type: 'content_block_start', index: 0,
      content_block: { type: 'tool_use', id: 'toolu_fixture_1', name: 'Bash', input: {} },
    })
    write({
      type: 'content_block_delta', index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify({ command: 'sleep 3', description: 'wait for steering' }),
      },
    })
    write({ type: 'content_block_stop', index: 0 })
    write({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 10 } })
    write({ type: 'message_stop' })
    response.end()
    this.tool.resolve(undefined)
  }
}

async function runToolTerminalSide(root: string): Promise<ToolSummary & { output: string }> {
  const config = join(root, 'tool-terminal-config')
  const cwd = join(root, 'tool-terminal-workspace')
  await Promise.all([mkdir(config), mkdir(cwd)])
  await writeClaudeProfile(config, cwd)
  const fixture = new ToolClaudeFixture('terminal')
  const server = createServer((request, response) => fixture.handle(request, response))
  server.listen(0, '127.0.0.1')
  await onceListening(server)
  const pty = await import('node-pty')
  let terminal: import('node-pty').IPty | undefined
  let output = ''
  try {
    terminal = pty.spawn(installedClaude!, terminalArgs(true), {
      cwd, env: claudeEnvironment(server, config, 'terminal') as Record<string, string>,
      cols: 120, rows: 40, name: 'xterm-256color',
    })
    terminal.onData((data) => { output = (output + data).slice(-16_000) })
    await waitForTerminalReady(terminal, () => output)
    terminal.write(bracketed(TOOL_TASK))
    await withTimeout(fixture.toolStarted, 20_000, 'Claude tool terminal initial tool call')
    await delay(800)
    terminal.write(bracketed(TOOL_STEER))
    await withTimeout(fixture.steerSeen, 30_000, 'Claude tool terminal steering request')
    await pollFor(() => stripAnsi(output).includes(TOOL_STEER_TEXT), 'terminal tool final answer', 25_000)
    return { ...fixture.summary(), finalTextSeen: true, output: stripAnsi(output).slice(-2_000) }
  } finally {
    if (terminal) await withTimeout(closeTerminal(terminal), 5_000, 'close tool Claude terminal').catch(() => undefined)
    server.closeAllConnections()
    await withTimeout(new Promise<void>((resolveClose) => server.close(() => resolveClose())), 5_000, 'close tool terminal fixture')
      .catch(() => undefined)
  }
}

async function runToolHeadlessSide(root: string): Promise<ToolSummary> {
  const config = join(root, 'tool-headless-config')
  const cwd = join(root, 'tool-headless-workspace')
  await Promise.all([mkdir(config), mkdir(cwd)])
  const fixture = new ToolClaudeFixture('headless')
  const server = createServer((request, response) => fixture.handle(request, response))
  server.listen(0, '127.0.0.1')
  await onceListening(server)
  const controller = new AbortController()
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = config
  const restoreConfigDir = () => {
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  }
  let steer: ((text: string) => Promise<boolean>) | undefined
  try {
    const running = runClaude({
      executable: installedClaude!, cwd, prompt: TOOL_TASK, role: 'bot',
      environment: claudeEnvironment(server, config, 'headless'),
      signal: controller.signal, onDelta: () => undefined,
      onSteerReady: (send) => { steer = send },
    }).finally(restoreConfigDir)
    await withTimeout(fixture.toolStarted, 20_000, 'Claude tool headless initial tool call')
    await viWaitForSend(() => steer)
    await delay(800)
    const steerAccepted = await steer!(TOOL_STEER)
    await withTimeout(fixture.steerSeen, 30_000, 'Claude tool headless steering request')
    const receipt = await withTimeout(running, 45_000, 'Claude tool headless receipt')
    const summary = fixture.summary()
    return { ...summary, steerAccepted, finalTextSeen: receipt.text.includes(TOOL_STEER_TEXT) }
  } finally {
    controller.abort()
    restoreConfigDir()
    server.closeAllConnections()
    await withTimeout(new Promise<void>((resolveClose) => server.close(() => resolveClose())), 5_000, 'close tool headless fixture')
      .catch(() => undefined)
  }
}

async function writeClaudeProfile(config: string, cwd: string): Promise<void> {
  await writeFile(join(config, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true,
    theme: 'dark',
    customApiKeyResponses: { approved: ['loopback-only'], rejected: [] },
    projects: { [cwd.replaceAll('\\', '/')]: { hasTrustDialogAccepted: true } },
  }))
}

function claudeEnvironment(
  server: import('node:http').Server, config: string, mode: 'terminal' | 'headless',
): NodeJS.ProcessEnv {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Loopback fixture address unavailable')
  return {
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
  }
}

async function viWaitForSend(get: () => ((text: string) => Promise<boolean>) | undefined): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (get()) return
    await delay(25)
  }
  throw new Error('Claude steering channel was not exposed')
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