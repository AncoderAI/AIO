import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import * as pty from 'node-pty'

import { createClaudeRunner } from '../../research/tauri-spike/cli-plugins/claude/coding'
import {
  NamedBotTaskService,
  type NamedBotTaskRun,
  type NamedBotTaskRunner,
} from '../../research/tauri-spike/bots/named-bot-tasks'

const PHASES = [
  'COMPARISON_PHASE_1: create comparison.txt with exactly phase-1\\n',
  '/compact',
  'COMPARISON_PHASE_2: update comparison.txt to exactly phase-1\\nphase-2\\n',
  '/compact',
  'COMPARISON_PHASE_3: read comparison.txt and report its exact contents.',
] as const
const EXPECTED_FILE = 'phase-1\nphase-2\n'
const EXPECTED_RESULT = 'FINAL:phase-1|phase-2'

function commandPath(name: string): string | undefined {
  const configured = process.env.AIO_CLAUDE_COMPACTION_TEST_EXE
  if (configured) return configured
  const result = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', [name], {
    encoding: 'utf8', windowsHide: true,
  })
  return result.status === 0 ? result.stdout.split(/\r?\n/).find(Boolean) : undefined
}

const installedClaude = commandPath('claude')
const enabled = process.env.AIO_RUN_CLAUDE_COMPACTION_COMPARISON === '1'

it.skipIf(!enabled || !installedClaude || !existsSync(installedClaude) || process.platform !== 'win32')(
  'matches one interactive Claude process with repeated Bot Claude calls across two native compactions',
  async () => {
    const tempRoot = await realpath(tmpdir())
    const root = await mkdtemp(join(tempRoot, 'aio-claude-compaction-compare-'))
    const directConfig = join(root, 'direct-config')
    const botConfig = join(root, 'bot-config')
    const directCwd = join(root, 'direct-workspace')
    const botCwd = join(root, 'bot-workspace')
    const requests: CapturedRequest[] = []
    const phases = new Map<string, string>()
    const server = createServer((request, response) => {
      const cwd = request.url?.startsWith('/direct/') ? directCwd
        : request.url?.startsWith('/bot/') ? botCwd : undefined
      void respond(request, response, requests, cwd, cwd && phases.get(cwd))
    })
    let directTerminal: pty.IPty | undefined
    try {
      await Promise.all([mkdir(directConfig), mkdir(botConfig), mkdir(directCwd), mkdir(botCwd)])
      await writeFile(join(directConfig, '.claude.json'), JSON.stringify({
        hasCompletedOnboarding: true,
        theme: 'dark',
        customApiKeyResponses: { approved: ['loopback-only'], rejected: [] },
        projects: { [directCwd.replaceAll('\\', '/')]: { hasTrustDialogAccepted: true } },
      }))
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Loopback fixture address unavailable')
      const environment = (config: string): NodeJS.ProcessEnv => ({
        ...Object.fromEntries(Object.entries(process.env).filter(([name, value]) =>
          typeof value === 'string' && !/(?:ANTHROPIC|CLAUDE|OPENAI|API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET|PROXY)/i.test(name))),
        CLAUDE_CONFIG_DIR: config,
        ANTHROPIC_API_KEY: 'loopback-only',
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}/${config === directConfig ? 'direct' : 'bot'}`,
        ANTHROPIC_API_HOST: `http://127.0.0.1:${address.port}`,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_DISABLE_STARTUP_WORK_GATE: '1',
        CLAUDE_CODE_TEST_ALLOW_REAL_NETWORK: '1',
        DISABLE_TELEMETRY: '1',
        NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
        HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9',
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '95',
      })

      const [directRun, botRun] = await Promise.allSettled([
        runInteractive(installedClaude!, directCwd, environment(directConfig), directConfig,
          (terminal) => { directTerminal = terminal }, (phase) => phases.set(directCwd, phase)),
        runNamedBot(installedClaude!, botCwd, environment(botConfig), join(root, 'named-tasks.json'),
          (phase) => phases.set(botCwd, phase)),
      ])
      if (directRun.status === 'rejected' || botRun.status === 'rejected') {
        throw new Error(`Terminal: ${directRun.status === 'fulfilled' ? directRun.value.compactions + ' compactions' : directRun.reason}; Bot: ${botRun.status === 'fulfilled' ? botRun.value.compactions + ' compactions' : botRun.reason}`)
      }
      const direct = directRun.value
      const bot = botRun.value
      expect(direct.compactions).toBe(2)
      await closeTerminal(directTerminal!)
      directTerminal = undefined

      const directFile = await readFile(join(directCwd, 'comparison.txt'), 'utf8')
      const botFile = await readFile(join(botCwd, 'comparison.txt'), 'utf8')
      expect(directFile).toBe(EXPECTED_FILE)
      expect(botFile).toBe(EXPECTED_FILE)
      expect(direct.finalText).toContain(EXPECTED_RESULT)
      expect(bot.finalText).toContain(EXPECTED_RESULT)
      expect(bot.compactions).toBe(2)
      expect(new Set(bot.nativeIds)).toEqual(new Set([bot.nativeIds[0]]))

      const directRequests = requests.filter(({ cwd }) => cwd === directCwd)
      const botRequests = requests.filter(({ cwd }) => cwd === botCwd)
      expect(directRequests.some(({ tool }) => tool === 'Write')).toBe(true)
      expect(directRequests.some(({ tool }) => tool === 'Read')).toBe(true)
      expect(botRequests.some(({ tool }) => tool === 'Write')).toBe(true)
      expect(botRequests.some(({ tool }) => tool === 'Read')).toBe(true)
      expect(directRequests.filter(({ compact }) => compact)).toHaveLength(2)
      expect(botRequests.filter(({ compact }) => compact)).toHaveLength(2)
    } finally {
      if (directTerminal) await closeTerminal(directTerminal)
      server.closeAllConnections()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      if (dirname(root) === tempRoot && await realpath(root).catch(() => '') === root) {
        await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
      }
    }
  },
  120_000,
)

interface CapturedRequest { cwd?: string; tool?: string; compact: boolean }

async function runInteractive(
  executable: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
  config: string,
  onStart: (terminal: pty.IPty) => void,
  onPhase: (phase: string) => void,
): Promise<{ finalText: string; compactions: number }> {
  let output = ''
  const terminal = pty.spawn(executable, [
    '--model', 'claude-local-fixture', '--permission-mode', 'acceptEdits',
    '--tools', 'Read,Write', '--allowedTools', 'Read,Write',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--settings', '{"hooks":{}}',
  ], {
    cwd, env: environment as Record<string, string>, cols: 120, rows: 40,
  })
  onStart(terminal)
  terminal.onData((data) => { output += data })
  try {
    let handledTheme = false
    let handledKey = false
    let handledTrust = false
    await waitFor(() => {
      const screen = stripAnsi(output).replace(/\s/g, '')
      if (!handledTheme && /Choosethetextstyle/i.test(screen)) {
        handledTheme = true
        terminal.write('\r')
      } else if (!handledKey && /DetectedacustomAPIkey/i.test(screen)) {
        handledKey = true
        terminal.write('\x1b[A\r')
      } else if (!handledTrust && /Doyoutrust|trustthisfolder|Yes,Itrust/i.test(screen)) {
        handledTrust = true
        terminal.write('\r')
      }
      return /❯|accepteditson/i.test(screen)
    }, 'interactive Claude startup')
  } catch (error) {
    throw new Error(`${String(error)}; PTY output=${JSON.stringify(stripAnsi(output).slice(-2000))}`)
  }
  await new Promise((resolveReady) => setTimeout(resolveReady, 2_000))
  for (const phase of PHASES) {
    onPhase(phase)
    const previousCompactions = phase === '/compact' ? await countCompactions(config) : 0
    terminal.write(`\x1b[200~${phase}\x1b[201~\x1b[C\r`)
    try {
      if (phase === '/compact') {
        const wanted = previousCompactions + 1
        await waitFor(async () => await countCompactions(config) >= wanted, `interactive compaction ${wanted}`, 30_000)
      } else if (phase.includes('PHASE_1')) {
        await waitFor(async () => stripAnsi(output).includes('PHASE_1_OK')
          && await fileEquals(join(cwd, 'comparison.txt'), 'phase-1\n'), 'interactive phase 1')
      } else if (phase.includes('PHASE_2')) {
        await waitFor(async () => stripAnsi(output).includes('PHASE_2_OK')
          && await fileEquals(join(cwd, 'comparison.txt'), EXPECTED_FILE), 'interactive phase 2')
      } else {
        await waitFor(() => stripAnsi(output).includes(EXPECTED_RESULT), 'interactive final result')
      }
    } catch (error) {
      throw new Error(`${String(error)}; PTY output=${JSON.stringify(stripAnsi(output).slice(-4000))}`)
    }
  }
  return { finalText: stripAnsi(output), compactions: await countCompactions(config) }
}

async function runNamedBot(
  executable: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
  statePath: string,
  onPhase: (phase: string) => void,
): Promise<{ finalText: string; compactions: number; nativeIds: string[] }> {
  const nativeIds: string[] = []
  const taskEnvironment = Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  const runner: NamedBotTaskRunner = async (turn: NamedBotTaskRun) => {
    const claude = createClaudeRunner()
    try {
      const receipt = await claude.run({
        executable, cwd: turn.cwd, prompt: turn.prompt, nativeId: turn.resume, role: 'bot',
        environment: turn.environment, signal: turn.signal, onDelta: () => undefined,
        onNativeSession: turn.onResume,
      })
      nativeIds.push(receipt.nativeId)
      return { resume: receipt.nativeId, text: receipt.text }
    } finally {
      await claude.close()
    }
  }
  const service = new NamedBotTaskService(statePath, { omp: runner, claude: runner, codex: runner, pi: runner, 'grok-build': runner })
  try {
    onPhase(PHASES[0])
    await service.start('comparison-owner', cwd, 'comparison-project', {
      task: 'comparison', agent: 'claude', prompt: PHASES[0], environment: taskEnvironment,
    })
    await waitForTask(service, 1)
    for (let index = 1; index < PHASES.length; index += 1) {
      onPhase(PHASES[index])
      await service.continue('comparison-owner', 'comparison', PHASES[index], { environment: taskEnvironment })
      await waitForTask(service, index + 1)
    }
    const final = await service.get('comparison-owner', 'comparison')
    return { finalText: final?.lastResult ?? '', compactions: await countCompactions(String(environment.CLAUDE_CONFIG_DIR)), nativeIds }
  } finally {
    await service.close()
  }
}

async function waitForTask(service: NamedBotTaskService, generation: number): Promise<void> {
  await waitFor(async () => {
    const task = await service.get('comparison-owner', 'comparison')
    if (task?.generation === generation && task.status === 'failed') throw new Error(task.error)
    return task?.generation === generation && task.status === 'idle'
  }, `Bot generation ${generation}`, 30_000)
}

async function respond(request: IncomingMessage, response: ServerResponse, captured: CapturedRequest[], cwd: string | undefined, phase: string | undefined): Promise<void> {
  if (request.url?.includes('/messages/count_tokens')) {
    for await (const _chunk of request) { /* consume */ }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ input_tokens: 1 }))
    return
  }
  if (!cwd || !request.url?.includes('/messages')) return void response.writeHead(404).end()
  let body = ''
  for await (const chunk of request) body += String(chunk)
  const parsed = JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }>; tools?: Array<{ name?: string }> }
  if (phase === '/compact') {
    captured.push({ cwd, compact: true })
    return textResponse(response, 'The comparison task updates comparison.txt in two phases and reads its exact contents after compaction.')
  }
  const marker = phase?.match(/COMPARISON_PHASE_[123]/)?.[0]
  const toolId = 'toolu_comparison_' + marker?.at(-1)
  const messages = (parsed.messages ?? []).filter(({ role }) => role === 'user')
  const content = messages.map((message) => JSON.stringify(message.content ?? '')).join('\n')
  if (!marker || !content.includes(marker)) return textResponse(response, 'AUXILIARY-REQUEST')
  const expectedTool = marker.endsWith('3') ? 'Read' : 'Write'
  if (!(parsed.tools ?? []).some(({ name }) => name === expectedTool)) return textResponse(response, 'AUXILIARY-REQUEST')
  const tool = captured.filter((entry) => entry.cwd === cwd && entry.tool).length
  const toolResult = messages.map((message) => JSON.stringify(message.content ?? ''))
    .find((message) => message.includes('tool_result') && message.includes(toolId))
  if (toolResult) {
    if (phase?.includes('PHASE_3') && tool === 3) {
      const file = await readFile(join(cwd, 'comparison.txt'), 'utf8').catch(() => '')
      return textResponse(response, file === EXPECTED_FILE && !/"is_error":true/.test(toolResult)
        ? 'FINAL:' + file.trimEnd().split('\n').join('|') : 'FINAL:read-mismatch')
    }
    if (phase?.includes('PHASE_2') && tool === 2) return textResponse(response, 'PHASE_2_OK')
    if (phase?.includes('PHASE_1') && tool === 1) return textResponse(response, 'PHASE_1_OK')
  }
  if (phase?.includes('PHASE_1') && tool === 0) {
    captured.push({ cwd, tool: 'Write', compact: false })
    return toolResponse(response, toolId, 'Write', { file_path: join(cwd, 'comparison.txt'), content: 'phase-1\n' })
  }
  if (phase?.includes('PHASE_2') && tool === 1) {
    captured.push({ cwd, tool: 'Write', compact: false })
    return toolResponse(response, toolId, 'Write', { file_path: join(cwd, 'comparison.txt'), content: EXPECTED_FILE })
  }
  if (phase?.includes('PHASE_3') && tool === 2) {
    captured.push({ cwd, tool: 'Read', compact: false })
    return toolResponse(response, toolId, 'Read', { file_path: join(cwd, 'comparison.txt') })
  }
  const artifact = await readFile(join(cwd, 'comparison.txt'), 'utf8').catch(() => '')
  if (phase?.includes('PHASE_1') && artifact === 'phase-1\n') return textResponse(response, 'PHASE_1_OK')
  if (phase?.includes('PHASE_2') && artifact === EXPECTED_FILE) return textResponse(response, 'PHASE_2_OK')
  return textResponse(response, 'UNEXPECTED-REQUEST')
}

function messageStart() {
  return { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-local-fixture', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }
}

function toolResponse(response: ServerResponse, id: string, name: string, input: object): void {
  stream(response, [messageStart(),
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ])
}

function textResponse(response: ServerResponse, text: string): void {
  stream(response, [messageStart(),
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ])
}

function stream(response: ServerResponse, events: object[]): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_fixture' })
  for (const event of events) response.write(`event: ${Reflect.get(event, 'type')}\ndata: ${JSON.stringify(event)}\n\n`)
  response.end()
}

async function countCompactions(config: string): Promise<number> {
  const files = await jsonlFiles(config)
  let count = 0
  for (const file of files) count += ((await readFile(file, 'utf8')).match(/"subtype":"compact_boundary"/g) ?? []).length
  return count
}

async function jsonlFiles(root: string): Promise<string[]> {
  const result: string[] = []
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile() && path.endsWith('.jsonl')) result.push(path)
    }
  }
  await visit(root)
  return result
}

async function fileEquals(path: string, expected: string): Promise<boolean> {
  return await readFile(path, 'utf8').then((text) => text === expected, () => false)
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
  }
  throw new Error(`${label} timed out`)
}

function stripAnsi(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences begin with ESC.
  return text.replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '')
}

async function closeTerminal(terminal: pty.IPty): Promise<void> {
  terminal.write('\x03')
  await Promise.race([
    new Promise<void>((resolveExit) => {
      const disposable = terminal.onExit(() => { disposable.dispose(); resolveExit() })
    }),
    new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, 1_000)),
  ])
  try { terminal.kill() } catch { /* The PTY may already have closed. */ }
}
