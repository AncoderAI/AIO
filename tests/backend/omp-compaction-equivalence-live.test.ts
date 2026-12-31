import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentRpcManager, OMP_RPC_ADAPTER } from '../../electron/main/agent-rpc'
import { TerminalService, type TerminalOwner } from '../../electron/main/terminal'
import type { TerminalDataEvent } from '../../src/types/api'
import { BotControlService } from '../../research/tauri-spike/bots/bot-control'
import { ompAdapter } from '../../research/tauri-spike/cli-plugins/omp/adapter'
import { OmpHeadlessExecution } from '../../research/tauri-spike/cli-plugins/omp/headless'
import { NamedBotTaskService, type NamedBotTaskRunner } from '../../research/tauri-spike/bots/named-bot-tasks'

const enabled = process.env.AIO_RUN_REAL_OMP_COMPACTION_COMPARE === '1'
const suite = enabled ? describe : describe.skip
const roots: string[] = []

interface CapturedRequest { arm: 'direct' | 'bot'; body: string }

suite('real OMP TUI versus Bot named-task compaction equivalence', () => {
  let closeServer: (() => Promise<void>) | undefined

  beforeAll(() => {
    if (!enabled) return
    const version = execFileSync(realOmpBinary(), ['--version'], { encoding: 'utf8', timeout: 5_000 }).replace(/^omp\//, '')
    if (!/^19\.4\.1(?:\s|$)/.test(version)) throw new Error('This comparison requires OMP 19.4.1')
  })

  afterAll(async () => {
    await closeServer?.()
    for (const root of roots.splice(0)) await removeIsolatedProfile(root)
  })

  it('preserves the same task result after two native automatic compactions', async () => {
    const captured: CapturedRequest[] = []
    const highUsageIssued = new Set<string>()
    const anchor = `AIO-OMP-COMPACTION-${Date.now()}`
    const finalText = `FINAL-EQUIVALENT:${anchor}`
    const server = createServer((request, response) => void handleModelRequest(request, response, captured, highUsageIssued, anchor, finalText))
    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolveListen)
    })
    closeServer = () => new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Loopback fixture did not expose a TCP port')

    const root = mkdtempSync(join(tmpdir(), 'aio-omp-compaction-compare-'))
    roots.push(root)
    const direct = makeArm(root, 'direct', address.port)
    const bot = makeArm(root, 'bot', address.port)
    const prompts = [
      `STEP-ONE remember the exact anchor ${anchor}`,
      'STEP-TWO retain the earlier anchor through another compression boundary',
      'FINAL-CHECK return the exact remembered anchor',
    ]

    const directResult = await runInteractiveArm(direct, prompts, finalText, captured)
    const botResult = await runBotArm(bot, prompts)

    expect(directResult.text).toContain(finalText)
    expect(botResult.text).toBe(finalText)
    expect(directResult.compactions).toBe(2)
    expect(directResult.processes).toBe(1)
    expect(botResult.compactions).toBe(2)
    expect(botResult.processes).toBe(3)
    expect(new Set(botResult.sessionFiles)).toEqual(new Set([botResult.sessionFiles[0]]))
    expect(captured.filter(({ arm }) => arm === 'direct').at(-1)?.body).toContain(anchor)
    expect(captured.filter(({ arm }) => arm === 'bot').at(-1)?.body).toContain(anchor)
    const summaryCalls = new Map<'direct' | 'bot', number>()
    for (const arm of ['direct', 'bot'] as const) {
      const bodies = captured.filter((request) => request.arm === arm).map((request) => request.body)
      summaryCalls.set(arm, bodies.filter(isCompactionRequest).length)
      expect(summaryCalls.get(arm)).toBeGreaterThanOrEqual(2)
      expect(bodies.filter(isCompactionRequest).every((body) => body.includes(anchor))).toBe(true)
      expect(isSubsequence(bodies.map(requestPhase), ['STEP-ONE', 'COMPACTION', 'STEP-TWO', 'COMPACTION', 'FINAL-CHECK'])).toBe(true)
    }
    expect(summaryCalls.get('direct')).toBe(summaryCalls.get('bot'))
  }, 120_000)
})

function makeArm(root: string, arm: 'direct' | 'bot', port: number) {
  const armRoot = join(root, arm)
  const workspace = join(armRoot, 'workspace')
  const agentDirectory = join(armRoot, 'agent')
  const sessionDirectory = join(agentDirectory, 'sessions')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(sessionDirectory, { recursive: true })
  writeFileSync(join(agentDirectory, 'models.yml'), [
    'providers:',
    '  aio-loopback:',
    `    baseUrl: http://127.0.0.1:${port}/${arm}/v1`,
    '    api: openai-completions',
    '    apiKey: loopback-only-test-key',
    '    models:',
    '      - id: continuity-model',
    '        name: AIO compaction fixture',
    '        reasoning: false',
    '        input: [text]',
    '        contextWindow: 32000',
    '        maxTokens: 1024',
    '',
  ].join('\n'))
  writeFileSync(join(agentDirectory, 'config.yml'), [
    'lsp:', '  shared: false', 'mcp:', '  shared: false',
    'setupVersion: 3',
    'compaction:', '  enabled: true', '  thresholdTokens: 16000', '  keepRecentTokens: 1000', '  remoteEnabled: false', '',
  ].join('\n'))
  const environment: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    PI_CODING_AGENT_DIR: agentDirectory,
    USERPROFILE: armRoot,
    APPDATA: join(armRoot, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(armRoot, 'AppData', 'Local'),
    OMP_DAEMON_DIR: join(armRoot, '.omp', 'run', 'daemon'),
    OMP_DAEMON_IDLE_EXIT_GRACE_MS: '100',
    OMP_DAEMON_RESUME_LEASE_GRACE_MS: '100',
    NODE_OPTIONS: '', NODE_PATH: '',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9',
  }
  return { arm, workspace, agentDirectory, sessionDirectory, environment }
}

async function runInteractiveArm(
  arm: ReturnType<typeof makeArm>,
  prompts: string[],
  finalText: string,
  captured: CapturedRequest[],
): Promise<{ text: string; compactions: number; processes: 1 }> {
  let output = ''
  const owner: TerminalOwner = {
    id: 301,
    isDestroyed: () => false,
    send(channel, payload) {
      if (channel === 'terminal:data') output = (output + (payload as TerminalDataEvent).data).slice(-4 * 1024 * 1024)
    },
  }
  const service = new TerminalService(async () => arm.workspace, () => process.env.ComSpec ?? 'cmd.exe')
  const receipt = await service.create(owner, { cwd: arm.workspace, cols: 120, rows: 40 }, {
    executable: realOmpBinary(),
    args: ['--approval-mode', 'yolo', '--model', 'aio-loopback/continuity-model', '--session-dir', arm.sessionDirectory, '--no-title'],
    label: 'OMP', agent: 'omp', env: arm.environment, interaction: ompAdapter.interaction,
  })
  let sessionFile = ''
  try {
    await waitFor(() => stripVTControlCharacters(output).includes('exit setup') || stripVTControlCharacters(output).includes('╰─'), 10_000,
      () => `direct TUI startup; screen=${JSON.stringify(stripVTControlCharacters(output).slice(-2000))}`)
    if (stripVTControlCharacters(output).includes('exit setup')) {
      service.input(owner, receipt.terminalId, '\x1b')
    }
    await service.submitTask(owner, receipt.terminalId, prompts[0])
    await waitFor(() => captured.some(({ arm, body }) => arm === 'direct' && body.includes('STEP-ONE')), 20_000, () => `first direct request; screen=${JSON.stringify(stripVTControlCharacters(output).slice(-2000))}`)
    sessionFile = await waitForSessionFile(arm.sessionDirectory)
    await waitFor(() => countSessionCompactions(sessionFile) >= 1, 30_000, () => `first automatic direct compaction; screen=${JSON.stringify(stripVTControlCharacters(output).slice(-2000))}`)
    await service.submitTask(owner, receipt.terminalId, prompts[1])
    await waitFor(() => countSessionCompactions(sessionFile) >= 2, 30_000, () => `second automatic direct compaction; screen=${JSON.stringify(stripVTControlCharacters(output).slice(-2000))}`)
    await service.submitTask(owner, receipt.terminalId, prompts[2])
    await waitFor(() => stripVTControlCharacters(output).includes(finalText), 20_000, () => `final direct result; screen=${JSON.stringify(stripVTControlCharacters(output).slice(-2000))}`)
  } finally {
    await service.kill(owner, receipt.terminalId)
  }
  return { text: stripVTControlCharacters(output), compactions: countSessionCompactions(sessionFile), processes: 1 }
}

async function runBotArm(
  arm: ReturnType<typeof makeArm>,
  prompts: string[],
): Promise<{ text: string; compactions: number; processes: number; sessionFiles: string[] }> {
  let processes = 0
  const sessionFiles: string[] = []
  const runner: NamedBotTaskRunner = async (turn) => {
    processes += 1
    const manager = makeManager(arm.environment)
    const execution = new OmpHeadlessExecution({
      smoke: false, agents: manager,
      requireSessionPath: async (path) => resolve(path),
      summaryReader: async () => ({ projectPath: arm.workspace }),
      publishText: () => undefined,
    })
    try {
      const receipt = await execution.start(arm.workspace, turn.prompt, undefined, 'aio-loopback/continuity-model', turn.resume, arm.environment,
        (runtime) => { if (runtime.sessionFile) turn.onResume(runtime.sessionFile) })
      if (!receipt.runtime.sessionFile) throw new Error('OMP returned no session file')
      turn.onResume(receipt.runtime.sessionFile)
      sessionFiles.push(receipt.runtime.sessionFile)
      const { outcome, text } = await receipt.done
      if (outcome.kind !== 'success') throw new Error(outcome.message ?? outcome.kind)
      return { resume: receipt.runtime.sessionFile, text }
    } finally {
      await manager.stopAll()
    }
  }
  const tasks = new NamedBotTaskService(join(arm.agentDirectory, 'named-tasks.json'), {
    omp: runner, claude: runner, codex: runner, pi: runner, 'grok-build': runner,
  })
  const control = new BotControlService({ create: async () => { throw new Error('unused') }, submit: () => undefined, kill: async () => true }, {
    directory: join(arm.agentDirectory, 'queues'), createWorkspace: async () => ({ cwd: arm.workspace, projectId: 'bot-project' }), namedTasks: tasks,
  })
  try {
    const owner = 'comparison-owner'
    const first = await control.prepare(arm.workspace, 'bot-project', owner)
    await post(first.env, '/v1/tasks', { task: 'comparison', agent: 'omp', prompt: prompts[0] })
    await waitHttpTask(first.env, 1)
    await control.close(first.id)
    const second = await control.prepare(arm.workspace, 'bot-project', owner)
    await post(second.env, '/v1/tasks/comparison/input', { prompt: prompts[1] })
    await waitHttpTask(second.env, 2)
    await control.close(second.id)
    const third = await control.prepare(arm.workspace, 'bot-project', owner)
    await post(third.env, '/v1/tasks/comparison/input', { prompt: prompts[2] })
    const final = await waitHttpTask(third.env, 3)
    await control.close(third.id)
    return { text: String(final.lastResult), compactions: countSessionCompactions(sessionFiles[0]), processes, sessionFiles }
  } finally {
    await control.stop()
  }
}

function makeManager(environment: NodeJS.ProcessEnv): AgentRpcManager {
  const manager = new AgentRpcManager(realOmpBinary(), async (cwd) => resolve(cwd), async (path) => resolve(path), undefined, () => new Set(), OMP_RPC_ADAPTER, () => 'yolo')
  manager.setRuntimeEnvironmentProvider(() => environment)
  return manager
}

async function post(environment: Record<string, string>, path: string, body: Record<string, unknown>) {
  const response = await fetch(environment.AIO_BOT_API_URL + path, {
    method: 'POST', headers: { authorization: `Bearer ${environment.AIO_BOT_CAPABILITY}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`Bot request failed ${response.status}: ${await response.text()}`)
}

async function waitHttpTask(environment: Record<string, string>, generation: number): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const response = await fetch(environment.AIO_BOT_API_URL + '/v1/tasks/comparison', { headers: { authorization: `Bearer ${environment.AIO_BOT_CAPABILITY}` } })
    const task = await response.json() as Record<string, unknown>
    if (response.ok && task.generation === generation && task.status !== 'running') {
      if (task.status !== 'idle') throw new Error(String(task.error ?? 'Bot task failed'))
      return task
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
  }
  throw new Error(`Timed out waiting for Bot generation ${generation}`)
}

async function findSessionFile(root: string): Promise<string | undefined> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const entry = entries.find((candidate) => candidate.isFile() && candidate.name.endsWith('.jsonl'))
  return entry ? join(entry.parentPath, entry.name) : undefined
}

async function waitForSessionFile(root: string): Promise<string> {
  let found: string | undefined
  await waitFor(async () => {
    found = await findSessionFile(root)
    return Boolean(found)
  }, 10_000, () => 'OMP TUI created no session file')
  return found!
}

function countSessionCompactions(path: string): number {
  return readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as { type?: string })
    .filter(({ type }) => type === 'compaction').length
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs: number, diagnostic: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
  }
  throw new Error(`${diagnostic()} timed out`)
}

function realOmpBinary(): string {
  const configured = process.env.AIO_REAL_OMP_BINARY ?? process.env.OMP_BINARY
  if (configured) return resolve(configured)
  const command = process.platform === 'win32' ? 'where.exe' : 'which'
  const located = execFileSync(command, ['omp'], { encoding: 'utf8', timeout: 5_000 }).split(/\r?\n/).find(Boolean)
  if (!located) throw new Error('OMP executable was not found')
  return resolve(located)
}

async function handleModelRequest(
  request: IncomingMessage,
  response: ServerResponse,
  captured: CapturedRequest[],
  highUsageIssued: Set<string>,
  anchor: string,
  finalText: string,
): Promise<void> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  const body = Buffer.concat(chunks).toString('utf8')
  const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
  const arm = path.includes('/direct/') ? 'direct' : 'bot'
  captured.push({ arm, body })
  if (path.endsWith('/models')) return json(response, { object: 'list', data: [{ id: 'continuity-model', object: 'model', owned_by: 'loopback' }] })
  const compaction = isCompactionRequest(body)
  const step = body.includes('STEP-ONE') ? 'one' : body.includes('STEP-TWO') ? 'two' : 'other'
  const highUsageKey = `${arm}:${step}`
  const highUsage = !compaction && step !== 'other' && !highUsageIssued.has(highUsageKey)
  if (highUsage) highUsageIssued.add(highUsageKey)
  const text = body.includes('FINAL-CHECK')
    ? (body.includes(anchor) ? finalText : 'FINAL-MISSING-ANCHOR')
    : body.includes(anchor) ? `COMPACTED-CONTEXT:${anchor}` : 'CONTEXT-MISSING-ANCHOR'
  const inputTokens = highUsage ? 30_000 : 1_000
  if (path.endsWith('/chat/completions')) return chatCompletion(response, text, inputTokens)
  if (path.endsWith('/responses')) return responsesCompletion(response, text, inputTokens)
  json(response, { error: { message: `Unsupported endpoint ${path}` } }, 404)
}

function isCompactionRequest(body: string): boolean {
  return body.includes('structured handoff summary') || body.includes('previous-summary')
}

function requestPhase(body: string): string {
  if (isCompactionRequest(body)) return 'COMPACTION'
  if (body.includes('FINAL-CHECK')) return 'FINAL-CHECK'
  if (body.includes('STEP-TWO')) return 'STEP-TWO'
  if (body.includes('STEP-ONE')) return 'STEP-ONE'
  return 'OTHER'
}

function isSubsequence(values: string[], expected: string[]): boolean {
  let index = 0
  for (const value of values) if (value === expected[index]) index += 1
  return index === expected.length
}

function chatCompletion(response: ServerResponse, text: string, inputTokens: number): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
  const id = `chatcmpl-${Date.now()}`
  response.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'continuity-model', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`)
  response.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'continuity-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: inputTokens, completion_tokens: 1, total_tokens: inputTokens + 1 } })}\n\n`)
  response.end('data: [DONE]\n\n')
}

function responsesCompletion(response: ServerResponse, text: string, inputTokens: number): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
  const item = { id: `msg-${Date.now()}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
  const completed = { id: `resp-${Date.now()}`, object: 'response', created_at: 1, status: 'completed', model: 'continuity-model', output: [item], usage: { input_tokens: inputTokens, output_tokens: 1, total_tokens: inputTokens + 1 } }
  for (const event of [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: completed },
  ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  response.end()
}

function json(response: ServerResponse, value: unknown, status = 200): void {
  response.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
  response.end(JSON.stringify(value))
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
