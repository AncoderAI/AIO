import { open } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { codingCliAdapter, isTerminalAgent } from './cli-plugins/adapters'
import type { BotQueueAgent } from './bot-task-queue'

type BotCommand = 'list' | 'create' | 'send' | 'close' | 'events' | 'report' | 'task-list' | 'task-start' | 'task-continue' | 'queue-start' | 'queue-status' | 'queue-wait' | 'queue-resume' | 'queue-pause'

const MAX_QUEUE_MANIFEST_BYTES = 8 * 1024 * 1024
const MAX_QUEUE_WAIT_MS = 24 * 60 * 60 * 1000
const NAMED_TASK_POLL_MS = 500
const MAX_REPORT_BODY_BYTES = 128 * 1024
const BATCH_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const TASK_NAME = BATCH_ID

interface ParsedCommand {
  command: BotCommand
  args: Record<string, unknown>
  json: boolean
}

const HELP = `AIO Bot terminal controller

Usage:
  aio-bot list [--json]
  aio-bot create <omp|claude|codex|grok-build> [--model <model-id>] [--stdin] [--json]
  aio-bot send <terminal-id> <prompt>|--stdin [--json]
  aio-bot close <terminal-id> [--json]
  aio-bot events [--wait <milliseconds>] [--json]
  aio-bot report <status> <summary>|--stdin [--json]
  aio-bot task-list [--json]
  aio-bot task-start <task> <omp|claude|codex|grok-build> <prompt>|--stdin [--model <model-id>] [--json]
  aio-bot task-continue <task> <prompt>|--stdin [--json]
  aio-bot queue-start <batch-id> <manifest.json> [--json]
  aio-bot queue-status <batch-id> [--task-id <task-id>] [--json]
  aio-bot queue-wait <batch-id> --timeout-ms <milliseconds> [--json]
  aio-bot queue-resume <batch-id> [--json]
  aio-bot queue-pause <batch-id> [--json]

Commands operate only on terminals owned by the current AIO Bot session.`

function fail(message: string): never {
  throw new Error(message)
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127
  })
}

export function parseBotCliArgs(argv: string[]): ParsedCommand | { help: true } {
  const values = [...argv]
  const jsonIndex = values.indexOf('--json')
  const json = jsonIndex >= 0
  if (json) values.splice(jsonIndex, 1)
  if (values.includes('--help') || values.includes('-h') || values.length === 0) return { help: true }
  const command = values.shift()
  if (command === 'queue-start' || command === 'queue-status' || command === 'queue-wait' || command === 'queue-resume' || command === 'queue-pause') {
    const batchId = values.shift()
    if (!batchId || !BATCH_ID.test(batchId)) fail('Queue commands require a valid batch id')
    if (command === 'queue-start') {
      const manifestPath = values.shift()
      if (!manifestPath || values.length || manifestPath.startsWith('--')) fail('queue-start requires one manifest path')
      return { command, args: { batchId, manifestPath }, json }
    }
    if (command === 'queue-wait') {
      const timeoutMs = Number(values[1])
      if (values.length !== 2 || values[0] !== '--timeout-ms' || !/^\d+$/.test(values[1]) || timeoutMs < 1 || timeoutMs > MAX_QUEUE_WAIT_MS) {
        fail('queue-wait requires --timeout-ms between 1 and 86400000')
      }
      return { command, args: { batchId, timeoutMs }, json }
    }
    if (command === 'queue-status' && values.length) {
      const [flag, taskId] = values
      if (values.length !== 2 || flag !== '--task-id' || !taskId || taskId.startsWith('--') || hasControlCharacter(taskId)) {
        fail('queue-status accepts only --task-id <task-id>')
      }
      return { command, args: { batchId, taskId }, json }
    }
    if (values.length) fail(`${command} accepts one batch id`)
    return { command, args: { batchId }, json }
  }
  if (command === 'list') {
    if (values.length) fail('list does not accept positional arguments')
    return { command, args: {}, json }
  }
  if (command === 'task-list') {
    if (values.length) fail('task-list does not accept positional arguments')
    return { command, args: {}, json }
  }
  if (command === 'task-start') {
    const stdinIndex = values.indexOf('--stdin')
    const stdin = stdinIndex >= 0
    if (stdin) values.splice(stdinIndex, 1)
    const modelIndex = values.indexOf('--model')
    let model: string | undefined
    if (modelIndex >= 0) {
      model = values[modelIndex + 1]
      if (!model || model.length > 256 || hasControlCharacter(model)) fail('task-start --model requires a valid model id')
      values.splice(modelIndex, 2)
    }
    const task = values.shift()
    const agent = values.shift()
    if (!task || !TASK_NAME.test(task)) fail('task-start requires a valid task name')
    if (!isTerminalAgent(agent) && agent !== 'grok-build') fail('task-start requires omp, claude, codex, or grok-build')
    const prompt = values.join(' ')
    if (stdin ? values.length : !prompt) fail('task-start requires a prompt or --stdin')
    return { command, args: { task, agent, ...(stdin ? { stdin: true } : { prompt }), ...(model ? { model } : {}) }, json }
  }
  if (command === 'task-continue') {
    const task = values.shift()
    if (!task || !TASK_NAME.test(task)) fail('task-continue requires a valid task name')
    if (values.length === 1 && values[0] === '--stdin') return { command, args: { task, stdin: true }, json }
    const prompt = values.join(' ')
    if (!prompt) fail('task-continue requires a prompt or --stdin')
    return { command, args: { task, prompt }, json }
  }
  if (command === 'create') {
    const stdinIndex = values.indexOf('--stdin')
    const stdin = stdinIndex >= 0
    if (stdin) values.splice(stdinIndex, 1)
    const modelIndex = values.indexOf('--model')
    let model: string | undefined
    if (modelIndex >= 0) {
      model = values[modelIndex + 1]
      if (!model || model.length > 256 || hasControlCharacter(model)) fail('create --model requires a valid model id')
      values.splice(modelIndex, 2)
    }
    const agent = values.shift()
    if (!isTerminalAgent(agent) && agent !== 'grok-build') fail('create requires omp, claude, codex, or grok-build')
    if (stdin && (agent === 'grok-build' || !codingCliAdapter(agent).supportsInitialPrompt)) fail('create --stdin is supported only for Claude Code and Codex')
    if (values.length) fail('create accepts one agent name')
    return { command, args: { agent, ...(model ? { model } : {}), ...(stdin ? { stdin: true } : {}) }, json }
  }
  if (command === 'send') {
    const terminalId = values.shift()
    if (terminalId && values.length === 1 && values[0] === '--stdin') {
      return { command, args: { terminalId, stdin: true }, json }
    }
    const prompt = values.join(' ')
    if (!terminalId || !prompt) fail('send requires a terminal id and prompt')
    return { command, args: { terminalId, prompt }, json }
  }
  if (command === 'close') {
    const terminalId = values.shift()
    if (!terminalId || values.length) fail('close requires one terminal id')
    return { command, args: { terminalId }, json }
  }
  if (command === 'events') {
    const waitIndex = values.indexOf('--wait')
    let waitMs = 0
    if (waitIndex >= 0) {
      const value = values[waitIndex + 1]
      if (!value || !/^\d+$/.test(value)) fail('events --wait requires a non-negative integer')
      waitMs = Number(value)
      if (waitMs > 25_000) fail('events --wait cannot exceed 25000 milliseconds')
      values.splice(waitIndex, 2)
    }
    if (values.length) fail('events accepts only --wait')
    return { command, args: { waitMs }, json }
  }
  if (command === 'report') {
    const status = values.shift()
    const stdin = values.length === 1 && values[0] === '--stdin'
    const summary = values.join(' ')
    if (!status || (!stdin && !summary)) fail('report requires a status and summary or --stdin')
    if (status.length > 64) fail('report status is too long')
    return { command, args: { status, ...(stdin ? { stdin: true } : { summary }) }, json }
  }
  fail(`Unknown command: ${command}`)
}

export async function requestBotControl(baseUrl: string, token: string, parsed: ParsedCommand, timeoutMs = 10_000): Promise<unknown> {
  const terminalId = typeof parsed.args.terminalId === 'string' ? encodeURIComponent(parsed.args.terminalId) : ''
  let path = '/v1/terminals'
  let method = 'GET'
  let body: Record<string, unknown> | undefined
  if (parsed.command === 'create') { method = 'POST'; body = parsed.args }
  if (parsed.command === 'send') { path += `/${terminalId}/input`; method = 'POST'; body = { data: parsed.args.prompt } }
  if (parsed.command === 'close') { path += `/${terminalId}`; method = 'DELETE' }
  if (parsed.command === 'events') path = `/v1/events?waitMs=${parsed.args.waitMs}`
  if (parsed.command === 'report') { path = '/v1/events'; method = 'POST'; body = { status: parsed.args.status, summary: parsed.args.summary } }
  if (parsed.command === 'task-list') path = '/v1/tasks'
  if (parsed.command === 'task-start') { path = '/v1/tasks'; method = 'POST'; body = parsed.args }
  if (parsed.command === 'task-continue') { path = `/v1/tasks/${encodeURIComponent(String(parsed.args.task))}/input`; method = 'POST'; body = { prompt: parsed.args.prompt } }
  if (typeof parsed.args.batchId === 'string') {
    path = `/v1/queues/${encodeURIComponent(parsed.args.batchId)}`
    if (parsed.command === 'queue-start') { method = 'POST'; body = await readQueueManifest(String(parsed.args.manifestPath)) }
    if (parsed.command === 'queue-resume') { path += '/resume'; method = 'POST'; body = {} }
    if (parsed.command === 'queue-pause') { path += '/pause'; method = 'POST'; body = {} }
    if (parsed.command === 'queue-status' && typeof parsed.args.taskId === 'string') path += `?taskId=${encodeURIComponent(parsed.args.taskId)}`
    if (parsed.command === 'queue-wait') return waitForQueue(baseUrl, token, path, Number(parsed.args.timeoutMs))
  }
  if (parsed.command === 'task-start' || parsed.command === 'task-continue') {
    const admitted = await request(baseUrl, token, path, method, body, timeoutMs)
    return waitForNamedTask(baseUrl, token, String(parsed.args.task), admitted)
  }
  const requestTimeout = parsed.command === 'events' ? Math.max(timeoutMs, Number(parsed.args.waitMs) + 2_000) : timeoutMs
  return request(baseUrl, token, path, method, body, requestTimeout)
}

export interface BotQueueManifest {
  tasks: Array<{ id: string; prompt: string; agent?: BotQueueAgent; reviewer?: BotQueueAgent; workflow?: 'single' | 'review' }>
  ompConcurrency?: number
  codexConcurrency?: number
  maxRevisions?: number
}

interface BotEvent {
  type: string
  terminalId?: string
  event?: { status?: string; summary?: string }
}

/** Programmatic entry point for task-specific JavaScript written by the main Bot. */
export function createBotClient(env: NodeJS.ProcessEnv = process.env) {
  const baseUrl = env.AIO_BOT_API_URL
  const token = env.AIO_BOT_CAPABILITY
  if (!baseUrl || !token) fail('This script must run inside an AIO Bot session')
  const base = new URL(baseUrl)
  if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || base.username || base.password) fail('Invalid AIO Bot control address')
  const call = (path: string, method = 'GET', body?: Record<string, unknown>, timeoutMs = 10_000) =>
    request(baseUrl, token, path, method, body, timeoutMs)
  const queuePath = (batchId: string) => {
    if (!BATCH_ID.test(batchId)) fail('Queue commands require a valid batch id')
    return '/v1/queues/' + encodeURIComponent(batchId)
  }
  const terminalPath = (id: string) => '/v1/terminals/' + encodeURIComponent(id)
  const taskPath = (name: string) => {
    if (!TASK_NAME.test(name)) fail('Named tasks require a valid task name')
    return '/v1/tasks/' + encodeURIComponent(name)
  }
  return {
    async create(agent: BotQueueAgent, options: { model?: string; initialPrompt?: string } = {}) {
      const receipt = await call('/v1/terminals', 'POST', { agent, ...options })
      if (typeof receipt.terminalId !== 'string') fail('AIO Bot control returned an invalid worker receipt')
      return { terminalId: receipt.terminalId }
    },
    send: (id: string, prompt: string) => call(terminalPath(id) + '/input', 'POST', { data: prompt }),
    close: (id: string) => call(terminalPath(id), 'DELETE'),
    async events(waitMs = 0): Promise<BotEvent[]> {
      if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 25_000) fail('events wait must be between 0 and 25000 ms')
      const result = await call('/v1/events?waitMs=' + waitMs, 'GET', undefined, waitMs + 2_000)
      if (!Array.isArray(result.events)) fail('AIO Bot control returned an invalid event response')
      return result.events as BotEvent[]
    },
    report: (status: string, summary: string) => call('/v1/events', 'POST', { status, summary }),
    async startTask(options: { task: string; agent: BotQueueAgent; prompt: string; model?: string }) {
      taskPath(options.task)
      const admitted = await call('/v1/tasks', 'POST', { ...options })
      return waitForNamedTask(baseUrl, token, options.task, admitted)
    },
    async continueTask(taskOrOptions: string | { task: string; prompt: string }, prompt?: string) {
      const task = typeof taskOrOptions === 'string' ? taskOrOptions : taskOrOptions.task
      const turnPrompt = typeof taskOrOptions === 'string' ? prompt : taskOrOptions.prompt
      if (typeof turnPrompt !== 'string' || !turnPrompt.trim()) fail('Named task continuation requires a prompt')
      const admitted = await call(taskPath(task) + '/input', 'POST', { prompt: turnPrompt })
      return waitForNamedTask(baseUrl, token, task, admitted)
    },
    listTasks: () => call('/v1/tasks'),
    queueStart: (batchId: string, manifest: BotQueueManifest) => call(queuePath(batchId), 'POST', { ...manifest }),
    queueStatus: (batchId: string, taskId?: string) =>
      call(queuePath(batchId) + (taskId ? '?taskId=' + encodeURIComponent(taskId) : '')),
    queuePause: (batchId: string) => call(queuePath(batchId) + '/pause', 'POST', {}),
    queueResume: (batchId: string) => call(queuePath(batchId) + '/resume', 'POST', {}),
    queueWait(batchId: string, timeoutMs: number) {
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_QUEUE_WAIT_MS) fail('Invalid queue wait timeout')
      return waitForQueue(baseUrl, token, queuePath(batchId), timeoutMs)
    },
  }
}

async function readQueueManifest(path: string): Promise<Record<string, unknown>> {
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > MAX_QUEUE_MANIFEST_BYTES) fail('Queue manifest must be a file of at most 8 MiB')
    const bytes = Buffer.allocUnsafe(MAX_QUEUE_MANIFEST_BYTES + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length > MAX_QUEUE_MANIFEST_BYTES) fail('Queue manifest exceeds 8 MiB')
    const manifest: unknown = JSON.parse(bytes.toString('utf8', 0, length).replace(/^\uFEFF/, ''))
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) fail('Queue manifest must be a JSON object')
    return manifest as Record<string, unknown>
  } finally {
    await file.close()
  }
}

async function waitForQueue(baseUrl: string, token: string, path: string, timeoutMs: number): Promise<unknown> {
  const deadline = performance.now() + timeoutMs
  let summary = await request(baseUrl, token, `${path}?waitMs=0`, 'GET', undefined, 10_000)
  let consecutiveTimeouts = 0
  while (true) {
    if (summary.status === 'completed' || summary.status === 'failed' || summary.status === 'blocked') return summary
    if (summary.status !== 'running' && summary.status !== 'queued') fail('AIO Bot control returned an invalid queue status')
    const remainingMs = Math.floor(deadline - performance.now())
    if (remainingMs <= 0) return { ...summary, timedOut: true }
    const waitMs = Math.min(25_000, remainingMs)
    try {
      summary = await request(baseUrl, token, `${path}?waitMs=${waitMs}`, 'GET', undefined, waitMs + 2_000)
      consecutiveTimeouts = 0
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error
      consecutiveTimeouts += 1
      if (consecutiveTimeouts === 3) {
        return { ...summary, timedOut: true, consecutiveTimeouts, requiresStatusCheck: true }
      }
    }
  }
}

async function waitForNamedTask(baseUrl: string, token: string, task: string, admitted: Record<string, unknown>): Promise<Record<string, unknown>> {
  const generation = admitted.generation
  if (admitted.task !== task || !Number.isInteger(generation) || Number(generation) < 1 || admitted.status !== 'running') {
    fail('AIO Bot control returned an invalid named task receipt')
  }
  const path = `/v1/tasks/${encodeURIComponent(task)}`
  let summary = admitted
  while (summary.status === 'running') {
    await new Promise((resolve) => setTimeout(resolve, NAMED_TASK_POLL_MS))
    summary = await request(baseUrl, token, path, 'GET', undefined, 10_000)
    if (summary.task !== task || summary.generation !== generation) fail('Named Bot task changed while waiting for this turn')
  }
  if (summary.status !== 'idle' && summary.status !== 'failed') fail('AIO Bot control returned an invalid named task status')
  return summary
}

async function request(baseUrl: string, token: string, path: string, method: string, body: Record<string, unknown> | undefined, timeoutMs: number): Promise<Record<string, unknown>> {
  const response = await fetch(new URL(path, baseUrl), {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const result = await response.json() as Record<string, unknown>
  if (!response.ok) fail(typeof result.error === 'string' ? result.error : `AIO Bot control request failed (${response.status})`)
  return result
}

function renderResult(value: unknown): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && 'terminalId' in value) {
    const result = value as { terminalId?: unknown; agent?: unknown; label?: unknown }
    return [result.terminalId, result.agent, result.label].filter(Boolean).join('\t')
  }
  if (Array.isArray(value)) {
    return value.map((entry) => renderResult(entry)).join('\n')
  }
  return value === undefined ? 'ok' : JSON.stringify(value)
}

export async function runBotCli(argv: string[], env: NodeJS.ProcessEnv, stdin: Readable = process.stdin): Promise<string> {
  const parsed = parseBotCliArgs(argv)
  if ('help' in parsed) {
    return HELP
  }
  const baseUrl = env.AIO_BOT_API_URL
  const token = env.AIO_BOT_CAPABILITY
  if (!baseUrl || !token) fail('This command must run inside an AIO Bot terminal')
  if (parsed.args.stdin) {
    if ((stdin as Readable & { isTTY?: boolean }).isTTY) fail(`Pipe UTF-8 text to ${parsed.command} --stdin`)
    stdin.setEncoding('utf8')
    let value = ''
    for await (const chunk of stdin) {
      const text = String(chunk)
      value += text
      if (parsed.command !== 'report' && value.length > 64 * 1024) fail('Task text exceeds 64 KiB')
      if (parsed.command === 'report' && Buffer.byteLength(value) > MAX_REPORT_BODY_BYTES) fail('Report summary exceeds the request limit')
    }
    if (!value.trim()) fail(`No ${parsed.command === 'report' ? 'report summary' : 'task text'} on stdin`)
    delete parsed.args.stdin
    if (parsed.command === 'create') parsed.args.initialPrompt = value
    else if (parsed.command === 'send' || parsed.command === 'task-start' || parsed.command === 'task-continue') parsed.args.prompt = value
    else {
      if (Buffer.byteLength(JSON.stringify({ status: parsed.args.status, summary: value })) > MAX_REPORT_BODY_BYTES) {
        fail('Report summary exceeds the request limit after JSON encoding')
      }
      parsed.args.summary = value
    }
  }
  const result = await requestBotControl(baseUrl, token, parsed)
  return parsed.json ? JSON.stringify(result) : renderResult(result)
}

if (require.main === module) {
  runBotCli(process.argv.slice(2), process.env).then((result) => {
    process.stdout.write(`${result}\n`)
  }).catch((error) => {
    process.stderr.write(`aio-bot: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
