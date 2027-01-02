import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { Readable } from 'node:stream'
import { isContinuationId } from '../contracts/continuation-id'
import { isTerminalAgent } from '../cli-plugins/adapters'
import type { BotQueueAgent } from './bot-task-queue'
import type { NamedBotTaskAgent } from './named-bot-tasks'
import { isProjectBotCommand, isProjectSessionId, projectBotQuery } from '../project-bot/commands'
import { projectAttachmentIds } from '../project-bot/management'
import type { ProjectBotCommand } from '../project-bot/commands'

type ProjectTaskCommand = 'project-agent-list' | 'project-agent-models' | 'project-task-plan' | 'project-task-list' | 'project-task-wait' | 'project-task-continue'
type BotCommand = 'list' | 'create' | 'send' | 'close' | 'events' | 'report' | 'input-list' | 'input-handled' | 'input-next-turn' | 'agent-list' | 'agent-models' | 'task-plan' | 'task-team' | 'task-list' | 'task-wait' | 'task-start' | 'task-continue' | ProjectTaskCommand | 'queue-start' | 'queue-status' | 'queue-wait' | 'queue-resume' | 'queue-pause' | 'workflow-list' | 'workflow-start' | 'workflow-resume'

const MAX_QUEUE_MANIFEST_BYTES = 8 * 1024 * 1024
const MAX_QUEUE_WAIT_MS = 24 * 60 * 60 * 1000
const DEFAULT_TASK_WAIT_MS = 15 * 60_000
const MAX_BODY_BYTES = 128 * 1024
const MAX_EVENT_RESPONSE_BYTES = 32 * 1024 * 1024
const BATCH_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const TASK_NAME = BATCH_ID

interface ParsedCommand {
  command: BotCommand | ProjectBotCommand | 'project-send' | 'project-memory' | 'project-bot-manage' | 'project-task-manage' | 'project-control' | 'project-accept' | 'project-tool'
  args: Record<string, unknown>
  json: boolean
}

const HELP = `AIO Bot headless task controller

Usage:
  aio-bot list [--json]
  aio-bot events [--wait <milliseconds|next>] [--json]
  aio-bot report <status> <summary>|--stdin [--json]
  aio-bot input-list [--json]
  aio-bot input-handled <input-id> [--json]
  aio-bot input-next-turn <input-id> [--json]
  aio-bot project-status [--json]
  aio-bot project-context [--json]
  aio-bot project-changes [--since <cursor>] [--limit <n>] [--json]
  aio-bot project-overview [--offset <n> --snapshot <snapshot>] [--limit <n>] [--json]
  aio-bot project-board|project-sessions|project-worktrees|project-terminals [--offset <n>] [--limit <n>] [--json]
  aio-bot project-send --id <session-id> <prompt>|--stdin [--attachments <json-string-array>] [--depends-on <json>] [--json]
  aio-bot project-bot-manage|project-task-manage|project-control|project-accept|project-tool --stdin [--json]
  aio-bot project-memory --help
  aio-bot project-read --id <id> [--before <cursor>] [--limit <n>] [--json]
  aio-bot project-agent-list [--json]
  aio-bot project-agent-models <omp|claude|codex|grok-build|pi> [--json]
  aio-bot project-task-plan --stdin [--request-id <id>] [--json]
  aio-bot project-task-list [--json]
  aio-bot project-task-wait <task> [--timeout-ms <milliseconds>] [--json]
  aio-bot project-task-continue <task> <prompt>|--stdin [--depends-on <json>] [--request-id <id>] [--timeout-ms <milliseconds>] [--json]
  aio-bot agent-list [--json]
  aio-bot agent-models <omp|claude|codex|grok-build|pi> [--json]
  aio-bot task-plan --stdin [--request-id <id>] [--json]
  aio-bot task-team --stdin [--request-id <id>] [--json]
  aio-bot task-list [--json]
  aio-bot task-wait <task> [--timeout-ms <milliseconds>] [--json]
  aio-bot task-start <task> <omp|claude|codex|grok-build|pi> <prompt>|--stdin [--model <model-id>] [--timeout-ms <milliseconds>] [--json]
  aio-bot task-continue <task> <prompt>|--stdin [--request-id <id>] [--timeout-ms <milliseconds>] [--json]
  aio-bot queue-start <batch-id> <manifest.json> [--json]
  aio-bot queue-status <batch-id> [--task-id <task-id>] [--json]
  aio-bot queue-wait <batch-id> --timeout-ms <milliseconds> [--json]
  aio-bot queue-resume <batch-id> [--json]
  aio-bot queue-pause <batch-id> [--json]
  aio-bot workflow-list [--json]
  aio-bot workflow-start <omp|claude|codex|grok-build> <prompt>|--stdin [--json]
  aio-bot workflow-resume <run-id> <continue|retry> <attempt-id> [--json]

The default wait for task-start, task-continue and task-wait is 15 minutes.
Use --timeout-ms 0 to wait indefinitely or 1 to 86400000 for a bounded wait.
A timeout returns the running task with timedOut=true and leaves it running.
Commands operate within the current AIO Bot session.`

const MEMORY_HELP = `Usage: aio-bot project-memory <command> [--json]
  list [--path <prefix>] [--offset N]
  search --query <text> [--offset N]
  read --path <path>
  put --path <path> --stdin [--expected-version N]    Pipe UTF-8 content. Omit N only to create.
  delete --path <path> --expected-version N
  history --path <path> [--offset N]    List version summaries
  history --path <path> --version N     Read one full version
  restore --path <path> --version N --expected-version CURRENT
  Use version from read or currentVersion from history. On conflict, read again and merge.
  sync    Sync project memory files`

function fail(message: string): never {
  throw new Error(message)
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127
  })
}

function workflowResumeInput(action: unknown, attemptId: unknown) {
  if (action !== 'continue' && action !== 'retry') {
    fail('workflow-resume only supports continue or retry; resolve uncertain results in the AIO desktop app')
  }
  if (typeof attemptId !== 'string' || !/^[\da-f-]{36}$/i.test(attemptId)) {
    fail('workflow-resume requires a valid attempt id')
  }
  return { action, attemptId }
}

export function parseBotCliArgs(argv: string[]): ParsedCommand | { help: true; topic?: 'project-memory' } {
  const values = [...argv]
  const jsonIndex = values.indexOf('--json')
  const json = jsonIndex >= 0
  if (json) values.splice(jsonIndex, 1)
  if (values.includes('--help') || values.includes('-h') || values.length === 0) {
    return values[0] === 'project-memory' ? { help: true, topic: 'project-memory' } : { help: true }
  }
  const command = values.shift()
  const dependencies: Record<string, unknown> = {}
  if (command === 'project-task-continue' && values.includes('--repository')) {
    const index = values.indexOf('--repository')
    if (values.lastIndexOf('--repository') !== index) fail('Duplicate --repository')
    dependencies.repository = JSON.parse(values[index + 1])
    values.splice(index, 2)
  }
  if (command === 'project-send' || command === 'project-task-continue') {
    const index = values.indexOf('--depends-on')
    if (index >= 0) {
      if (values.lastIndexOf('--depends-on') !== index) fail('Duplicate --depends-on')
      dependencies.dependsOn = JSON.parse(values[index + 1])
      values.splice(index, 2)
    }
  }
  if (command === 'project-bot-manage' || command === 'project-task-manage' || command === 'project-control' || command === 'project-accept' || command === 'project-tool') {
    if (values.length !== 1 || values[0] !== '--stdin') fail(`${command} requires --stdin`)
    return { command, json, args: { stdin: true } }
  }
  if (command === 'project-memory') {
    const action = values.shift()
    if (!action || !['list', 'search', 'read', 'put', 'delete', 'history', 'restore', 'sync'].includes(action)) {
      fail('project-memory requires list, search, read, put, delete, history, restore or sync')
    }
    const flags = action === 'history' ? ['--path', '--offset', '--version']
      : action === 'restore' ? ['--path', '--version', '--expected-version']
      : action === 'put' || action === 'delete' ? ['--path', '--expected-version']
      : action === 'sync' ? []
      : ['--path', '--query', '--offset']
    const args: Record<string, unknown> = { action }
    for (let index = 0; index < values.length; index++) {
      const flag = values[index]
      if (flag === '--stdin' && !args.stdin) {
        args.stdin = true
        continue
      }
      const key = flag === '--expected-version' ? 'expectedVersion' : flag.slice(2)
      const value = values[++index]
      if (!flags.includes(flag) || key in args || value === undefined || value.startsWith('--')) {
        fail('Invalid option for project-memory')
      }
      if (key === 'offset' || key === 'version' || key === 'expectedVersion') {
        const number = Number(value)
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || (key === 'version' && number < 1)) {
          fail(`Invalid project-memory ${key}`)
        }
        args[key] = number
      } else {
        args[key] = value
      }
    }
    if ((action === 'history' || action === 'restore') && !args.path) fail(`project-memory ${action} requires --path`)
    if (action === 'history' && 'version' in args && 'offset' in args) fail('Use either --version or --offset')
    if (action === 'restore' && !args.version) fail('project-memory restore requires --version')
    if (action === 'put' && !args.stdin) fail('project-memory put requires --stdin')
    if (action !== 'put' && args.stdin) fail('Only project-memory put accepts --stdin')
    return { command, args, json }
  }
  if (command === 'project-send') {
    const index = values.indexOf('--attachments')
    if (index >= 0) {
      if (values.lastIndexOf('--attachments') !== index) fail('Duplicate --attachments')
      dependencies.attachments = projectAttachmentIds(JSON.parse(values[index + 1]))
      values.splice(index, 2)
    }
    const [flag, id, prompt] = values
    if (values.length !== 3 || flag !== '--id' || !isProjectSessionId(id)
      || !prompt.trim() || (prompt.startsWith('--') && prompt !== '--stdin')) {
      fail('project-send requires --id <session-id> and a prompt or --stdin')
    }
    return { command, args: { ...dependencies, id, ...(prompt === '--stdin' ? { stdin: true } : { prompt }) }, json }
  }
  if (isProjectBotCommand(command)) {
    const params = new URLSearchParams()
    for (let index = 0; index < values.length; index += 2) {
      const flag = values[index]
      const value = values[index + 1]
      if (!flag.startsWith('--') || !value || value.startsWith('--')) fail(`Invalid option for ${command}`)
      params.append(flag.slice(2), value)
    }
    projectBotQuery(command, params)
    return { command, args: { query: params.toString() }, json }
  }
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
      if (values.length !== 2 || values[0] !== '--timeout-ms' || !/^\d+$/.test(values[1]) || timeoutMs < 0 || timeoutMs > MAX_QUEUE_WAIT_MS) {
        fail('queue-wait requires --timeout-ms between 0 and 86400000')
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
  if (command === 'workflow-list') {
    if (values.length) fail('workflow-list accepts no arguments')
    return { command, args: {}, json }
  }
  if (command === 'workflow-start') {
    const agent = values.shift()
    if (agent !== 'omp' && agent !== 'claude' && agent !== 'codex' && agent !== 'grok-build') {
      fail('workflow-start requires omp, claude, codex, or grok-build')
    }
    if (values.length === 1 && values[0] === '--stdin') return { command, args: { agent, stdin: true }, json }
    const prompt = values.join(' ')
    if (!prompt || prompt.startsWith('--')) fail('workflow-start requires a prompt or --stdin')
    return { command, args: { agent, prompt }, json }
  }
  if (command === 'workflow-resume') {
    const [id, action, attemptId, ...extra] = values
    if (!id || !/^[\da-f-]{36}$/i.test(id)) fail('workflow-resume requires a valid workflow id')
    const input = workflowResumeInput(action, attemptId)
    if (extra.length) fail('workflow-resume accepts only a run id, action, and attempt id')
    return { command, args: { id, ...input }, json }
  }
  if (command === 'list') {
    if (values.length) fail('list does not accept positional arguments')
    return { command, args: {}, json }
  }
  if (command === 'task-list' || command === 'project-task-list') {
    if (values.length) fail(`${command} does not accept positional arguments`)
    return { command, args: {}, json }
  }
  if (command === 'task-wait' || command === 'project-task-wait') {
    const [task, flag, value] = values
    if (!task || !TASK_NAME.test(task)) fail(`${command} requires a valid task name`)
    if (values.length !== 1 && (values.length !== 3 || flag !== '--timeout-ms' || !/^\d+$/.test(value))) {
      fail(`${command} accepts only --timeout-ms <milliseconds>`)
    }
    const timeoutMs = namedTaskWaitTimeout(Number(value ?? (command === 'task-wait' ? DEFAULT_TASK_WAIT_MS : 0)))
    return { command, args: { task, timeoutMs }, json }
  }
  if (command === 'agent-list' || command === 'project-agent-list') {
    if (values.length) fail(`${command} accepts no arguments`)
    return { command, args: {}, json }
  }
  if (command === 'agent-models' || command === 'project-agent-models') {
    const [agent] = values
    if (values.length !== 1 || (!isTerminalAgent(agent) && agent !== 'grok-build')) fail(`${command} requires a supported agent`)
    return { command, args: { agent }, json }
  }
  if (command === 'task-plan' || command === 'task-team' || command === 'project-task-plan') {
    const index = values.indexOf('--request-id')
    const requestId = values[index + 1]
    if (index >= 0) {
      if (!isContinuationId(requestId) || values.lastIndexOf('--request-id') !== index) fail('Invalid --request-id')
      values.splice(index, 2)
    }
    if (values.length !== 1 || values[0] !== '--stdin') fail(`${command} requires a JSON plan on --stdin`)
    return { command, args: { stdin: true, ...(index >= 0 ? { requestId } : {}) }, json }
  }
  if (command === 'input-list') {
    if (values.length) fail('input-list accepts no arguments')
    return { command, args: {}, json }
  }
  if (command === 'input-handled' || command === 'input-next-turn') {
    const [id] = values
    if (values.length !== 1 || !id || !TASK_NAME.test(id)) fail(`${command} requires a valid input id`)
    return { command, args: { id }, json }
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
    const timeoutIndex = values.indexOf('--timeout-ms')
    let timeoutMs = DEFAULT_TASK_WAIT_MS
    if (timeoutIndex >= 0) {
      const value = values[timeoutIndex + 1]
      timeoutMs = Number(value)
      if (!value || !/^\d+$/.test(value) || timeoutMs > MAX_QUEUE_WAIT_MS) fail('task-start --timeout-ms must be between 0 and 86400000')
      values.splice(timeoutIndex, 2)
    }
    const task = values.shift()
    const agent = values.shift()
    if (!task || !TASK_NAME.test(task)) fail('task-start requires a valid task name')
    if (!isTerminalAgent(agent) && agent !== 'grok-build') fail('task-start requires omp, claude, codex, grok-build, or pi')
    const prompt = values.join(' ')
    if (stdin ? values.length : !prompt) fail('task-start requires a prompt or --stdin')
    return { command, args: { task, agent, ...(stdin ? { stdin: true } : { prompt }), ...(model ? { model } : {}), timeoutMs }, json }
  }
  if (command === 'task-continue' || command === 'project-task-continue') {
    const index = values.indexOf('--request-id')
    const requestId = values[index + 1]
    if (index >= 0) {
      if (!isContinuationId(requestId) || values.lastIndexOf('--request-id') !== index) fail('Invalid --request-id')
      values.splice(index, 2)
    }
    const id = { ...dependencies, ...(index >= 0 ? { requestId } : {}) }
    const timeoutIndex = values.indexOf('--timeout-ms')
    let timeoutMs = command === 'task-continue' ? DEFAULT_TASK_WAIT_MS : 0
    if (timeoutIndex >= 0) {
      const value = values[timeoutIndex + 1]
      timeoutMs = Number(value)
      if (!value || !/^\d+$/.test(value) || timeoutMs > MAX_QUEUE_WAIT_MS) fail(`${command} --timeout-ms must be between 0 and 86400000`)
      values.splice(timeoutIndex, 2)
    }
    const task = values.shift()
    if (!task || !TASK_NAME.test(task)) fail(`${command} requires a valid task name`)
    if (values.length === 1 && values[0] === '--stdin') return { command, args: { task, stdin: true, timeoutMs, ...id }, json }
    const prompt = values.join(' ')
    if (!prompt) fail(`${command} requires a prompt or --stdin`)
    return { command, args: { task, prompt, timeoutMs, ...id }, json }
  }
  if (command === 'create' || command === 'send' || command === 'close') {
    fail('Bot delegation is headless only. Use task-start or task-continue')
  }
  if (command === 'events') {
    const waitIndex = values.indexOf('--wait')
    let wait: number | 'next' = 0
    if (waitIndex >= 0) {
      const value = values[waitIndex + 1]
      if (value === 'next') wait = value
      else {
        if (!value || !/^\d+$/.test(value)) fail('events --wait requires next or a non-negative integer')
        wait = Number(value)
        if (wait > 25_000) fail('events --wait cannot exceed 25000 milliseconds')
      }
      values.splice(waitIndex, 2)
    }
    if (values.length) fail('events accepts only --wait')
    return { command, args: { wait }, json }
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

async function requestMemoryHistory(baseUrl: string, token: string, args: ParsedCommand['args']) {
  const { version, ...query } = args
  // The shared UI endpoint returns full revisions, newest first.
  for (;;) {
    const { items, hasMore, currentVersion } = await request(baseUrl, token, '/v1/project-memory', 'POST', query, 0)
    if (!Array.isArray(items)) fail('Invalid project memory history')
    if (version === undefined) {
      return {
        currentVersion,
        items: items.map(({ version, updatedAt, content }) => ({
          version, updatedAt, deleted: content === null,
          summary: content === null ? '' : Array.from(String(content).replace(/\s+/g, ' ').trim()).slice(0, 120).join(''),
        })),
        hasMore,
      }
    }
    const match = items.find((item) => item.version === version)
    if (match) return match
    if (!hasMore || !items.length || items.at(-1).version < Number(version)) fail('Project memory version not found')
    query.offset = Number(query.offset ?? 0) + items.length
  }
}

export async function requestBotControl(baseUrl: string, token: string, parsed: ParsedCommand, timeoutMs = 10_000): Promise<unknown> {
  if (parsed.command === 'project-memory' && parsed.args.action === 'history') {
    return requestMemoryHistory(baseUrl, token, parsed.args)
  }
  if (parsed.command === 'project-send' || parsed.command === 'project-memory'
    || parsed.command === 'project-bot-manage' || parsed.command === 'project-task-manage' || parsed.command === 'project-control' || parsed.command === 'project-accept' || parsed.command === 'project-tool') {
    return request(baseUrl, token, `/v1/${parsed.command}`, 'POST', parsed.args, 0)
  }
  if (isProjectBotCommand(parsed.command)) {
    return request(baseUrl, token, `/v1/${parsed.command}?${parsed.args.query}`, 'GET', undefined, timeoutMs)
  }
  const terminalId = typeof parsed.args.terminalId === 'string' ? encodeURIComponent(parsed.args.terminalId) : ''
  let path = '/v1/terminals'
  let method = 'GET'
  let body: Record<string, unknown> | undefined
  if (parsed.command === 'create') { method = 'POST'; body = parsed.args }
  if (parsed.command === 'send') { path += `/${terminalId}/input`; method = 'POST'; body = { data: parsed.args.prompt } }
  if (parsed.command === 'close') { path += `/${terminalId}`; method = 'DELETE' }
  if (parsed.command === 'events') path = parsed.args.wait === 'next' ? '/v1/events?wait=next' : `/v1/events?waitMs=${parsed.args.wait}`
  if (parsed.command === 'report') { path = '/v1/events'; method = 'POST'; body = { status: parsed.args.status, summary: parsed.args.summary } }
  if (parsed.command === 'input-list') path = '/v1/inputs'
  if (parsed.command === 'input-handled' || parsed.command === 'input-next-turn') {
    path = parsed.command === 'input-handled' ? '/v1/inputs/handled' : '/v1/inputs/next-turn'
    method = 'POST'
    body = { id: parsed.args.id }
  }
  if (parsed.command === 'task-list') path = '/v1/tasks'
  if (parsed.command === 'project-task-list') path = '/v1/project-tasks'
  if (parsed.command === 'workflow-list') path = '/v1/workflows'
  if (parsed.command === 'workflow-start') {
    path = '/v1/workflows'; method = 'POST'; body = { agent: parsed.args.agent, prompt: parsed.args.prompt }
  }
  if (parsed.command === 'workflow-resume') {
    path = `/v1/workflows/${encodeURIComponent(String(parsed.args.id))}/resume`; method = 'POST'
    body = { action: parsed.args.action, attemptId: parsed.args.attemptId }
  }
  if (parsed.command === 'task-wait' || parsed.command === 'project-task-wait') {
    const taskPath = parsed.command === 'project-task-wait' ? '/v1/project-tasks' : '/v1/tasks'
    return waitForCurrentTask(baseUrl, token, taskPath, String(parsed.args.task), namedTaskWaitTimeout(parsed.args.timeoutMs), timeoutMs)
  }
  if (parsed.command === 'agent-list') path = '/v1/agents'
  if (parsed.command === 'project-agent-list') path = '/v1/project-agents'
  if (parsed.command === 'agent-models' || parsed.command === 'project-agent-models') {
    const agentsPath = parsed.command === 'project-agent-models' ? '/v1/project-agents' : '/v1/agents'
    return request(baseUrl, token, `${agentsPath}/${encodeURIComponent(String(parsed.args.agent))}/models`, 'GET', undefined, Math.max(timeoutMs, 30_000))
  }
  if (parsed.command === 'task-plan' || parsed.command === 'task-team' || parsed.command === 'project-task-plan') {
    const plansPath = parsed.command === 'project-task-plan' ? '/v1/project-task-plans' : '/v1/task-plans'
    const requestId = parsed.args.requestId === undefined ? randomUUID() : parsed.args.requestId
    if (!isContinuationId(requestId)) fail('Invalid --request-id')
    const send = () => request(baseUrl, token, plansPath, 'POST',
      { tasks: parsed.args.tasks, requestId, dependsOn: parsed.args.dependsOn, repository: parsed.args.repository }, Math.max(timeoutMs, 30_000))
    const result = await send().catch((error) => {
      if (!(error instanceof TypeError) && error.name !== 'TimeoutError') throw error
      return send()
    })
    if (!isContinuationId(result.id) || result.id !== requestId
      || (result.status !== 'started' && result.status !== 'failed')) {
      fail('AIO Bot control returned an invalid dispatch result')
    }
    if (parsed.command === 'task-plan' || parsed.command === 'project-task-plan') return result
    if (!Array.isArray(result.tasks)) fail('AIO Bot control returned invalid team receipts')
    // Members run concurrently, but the parent can yield its capacity lease only once at a time.
    const tasks: Record<string, unknown>[] = []
    let inputPending = false
    for (const receipt of result.tasks) {
      if (typeof receipt?.task !== 'string' || !TASK_NAME.test(receipt.task)) fail('Invalid team task name')
      let member: Record<string, unknown> = receipt
      if (!inputPending && receipt.status !== 'idle' && receipt.status !== 'failed') {
        try {
          member = await waitForNamedTask(baseUrl, token, receipt.task, receipt, 0)
        } catch (error) {
          tasks.push({
            ...receipt,
            waitError: error instanceof Error ? error.message : String(error),
            resultConfirmed: false,
            recoveryHint: `Check task-list --json for generation ${receipt.generation}, then run task-wait ${receipt.task} --json for that same generation. Do not redispatch.`,
          })
          continue
        }
      }
      if (member.inputPending === true) inputPending = true
      tasks.push({ ...member, resultConfirmed: member.status !== 'running' && member.unconfirmed !== true })
    }
    const nativeSteered = tasks.some((task) => task.nativeSteered === true)
    const failed = result.status === 'failed' || tasks.some((task) => task.status === 'failed')
    const resultsConfirmed = tasks.every((task) => task.resultConfirmed === true)
    const status = failed ? 'failed' : resultsConfirmed ? 'completed' : 'running'
    return { ...result, dispatchStatus: result.status, status, tasks, resultsConfirmed,
      ...(inputPending ? { inputPending } : {}), ...(nativeSteered ? { nativeSteered } : {}) }
  }
  if (parsed.command === 'task-start') {
    const { timeoutMs: waitMs, ...input } = parsed.args
    return startNamedTask(baseUrl, token, input, namedTaskWaitTimeout(waitMs), Math.max(timeoutMs, 30_000))
  }
  if (parsed.command === 'task-continue' || parsed.command === 'project-task-continue') {
    const taskPath = parsed.command === 'project-task-continue' ? '/v1/project-tasks' : '/v1/tasks'
    return continueTask(baseUrl, token, taskPath, String(parsed.args.task), parsed.args.prompt, parsed.args.requestId,
      namedTaskWaitTimeout(parsed.args.timeoutMs), timeoutMs, parsed.args.dependsOn, parsed.args.repository)
  }
  if (typeof parsed.args.batchId === 'string') {
    path = `/v1/queues/${encodeURIComponent(parsed.args.batchId)}`
    if (parsed.command === 'queue-start') { method = 'POST'; body = await readQueueManifest(String(parsed.args.manifestPath)) }
    if (parsed.command === 'queue-resume') { path += '/resume'; method = 'POST'; body = {} }
    if (parsed.command === 'queue-pause') { path += '/pause'; method = 'POST'; body = {} }
    if (parsed.command === 'queue-status' && typeof parsed.args.taskId === 'string') path += `?taskId=${encodeURIComponent(parsed.args.taskId)}`
    if (parsed.command === 'queue-wait') return waitForQueue(baseUrl, token, path, Number(parsed.args.timeoutMs))
  }
  if (parsed.command === 'events' && parsed.args.wait === 'next') return requestBotEvent(baseUrl, token, path, 0)
  const requestTimeout = parsed.command === 'events' && parsed.args.wait === 'next'
    ? 0
    : parsed.command === 'events' ? Math.max(timeoutMs, Number(parsed.args.wait) + 2_000) : timeoutMs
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
  const workflowPath = (id: string) => {
    if (!/^[\da-f-]{36}$/i.test(id)) fail('Workflows require a valid run id')
    return '/v1/workflows/' + encodeURIComponent(id)
  }
  return {
    async create(agent: BotQueueAgent, options: { model?: string; initialPrompt?: string; fallbackTask?: string } = {}) {
      const receipt = await call('/v1/terminals', 'POST', { agent, ...options })
      if (typeof receipt.terminalId !== 'string') fail('AIO Bot control returned an invalid worker receipt')
      return { terminalId: receipt.terminalId }
    },
    send: (id: string, prompt: string) => call(terminalPath(id) + '/input', 'POST', { data: prompt }),
    close: (id: string) => call(terminalPath(id), 'DELETE'),
    async events(wait: number | 'next' = 0): Promise<BotEvent[]> {
      if (wait !== 'next' && (!Number.isInteger(wait) || wait < 0 || wait > 25_000)) fail('events wait must be next or between 0 and 25000 ms')
      const result = wait === 'next'
        ? await requestBotEvent(baseUrl, token, '/v1/events?wait=next', 0)
        : await call('/v1/events?waitMs=' + wait, 'GET', undefined, wait + 2_000)
      if (!Array.isArray(result.events)) fail('AIO Bot control returned an invalid event response')
      const events = result.events as BotEvent[]
      return result.inputPending === true ? [...events, { type: 'input_pending' }] : events
    },
    report: (status: string, summary: string) => call('/v1/events', 'POST', { status, summary }),
    async startTask(options: { task: string; agent: NamedBotTaskAgent; prompt: string; model?: string; timeoutMs?: number; requestId?: string }) {
      taskPath(options.task)
      const { timeoutMs = DEFAULT_TASK_WAIT_MS, ...input } = options
      if (input.requestId !== undefined && !isContinuationId(input.requestId)) fail('Invalid --request-id')
      namedTaskWaitTimeout(timeoutMs)
      return startNamedTask(baseUrl, token, input, timeoutMs, 30_000)
    },
    async continueTask(taskOrOptions: string | { task: string; prompt: string; timeoutMs?: number; requestId?: string }, prompt?: string) {
      const task = typeof taskOrOptions === 'string' ? taskOrOptions : taskOrOptions.task
      const turnPrompt = typeof taskOrOptions === 'string' ? prompt : taskOrOptions.prompt
      const timeoutMs = namedTaskWaitTimeout(typeof taskOrOptions === 'string' ? DEFAULT_TASK_WAIT_MS : taskOrOptions.timeoutMs ?? DEFAULT_TASK_WAIT_MS)
      return continueTask(baseUrl, token, '/v1/tasks', task, turnPrompt,
        typeof taskOrOptions === 'string' ? undefined : taskOrOptions.requestId, timeoutMs, 10_000)
    },
    listTasks: () => call('/v1/tasks'),
    waitTask(task: string, timeoutMs = DEFAULT_TASK_WAIT_MS) {
      taskPath(task)
      return waitForCurrentTask(baseUrl, token, '/v1/tasks', task, namedTaskWaitTimeout(timeoutMs))
    },
    inputList: () => call('/v1/inputs'),
    inputHandled: (id: string) => call('/v1/inputs/handled', 'POST', { id }),
    inputNextTurn: (id: string) => call('/v1/inputs/next-turn', 'POST', { id }),
    queueStart: (batchId: string, manifest: BotQueueManifest) => call(queuePath(batchId), 'POST', { ...manifest }),
    queueStatus: (batchId: string, taskId?: string) =>
      call(queuePath(batchId) + (taskId ? '?taskId=' + encodeURIComponent(taskId) : '')),
    queuePause: (batchId: string) => call(queuePath(batchId) + '/pause', 'POST', {}),
    queueResume: (batchId: string) => call(queuePath(batchId) + '/resume', 'POST', {}),
    queueWait(batchId: string, timeoutMs: number) {
      if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_QUEUE_WAIT_MS) fail('Invalid queue wait timeout')
      return waitForQueue(baseUrl, token, queuePath(batchId), timeoutMs)
    },
    listWorkflows: () => call('/v1/workflows'),
    startWorkflow: (input: { agent: BotQueueAgent; prompt: string }) => call('/v1/workflows', 'POST', input),
    async resumeWorkflow(id: string, input: { action: 'continue' | 'retry'; attemptId: string }) {
      const body = workflowResumeInput(input?.action, input?.attemptId)
      if (Reflect.ownKeys(input).some((key) => key !== 'action' && key !== 'attemptId')) {
        fail('workflow-resume accepts only action and attemptId')
      }
      return call(workflowPath(id) + '/resume', 'POST', body)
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
  const query = timeoutMs === 0 ? '?waitUntil=terminal' : `?waitUntil=terminal&timeoutMs=${timeoutMs}`
  const summary = await requestBotEvent(baseUrl, token, `${path}${query}`, timeoutMs === 0 ? 0 : timeoutMs + 2_000)
  if (summary.status === 'completed' || summary.status === 'failed' || summary.status === 'blocked') return summary
  if (summary.status !== 'running' && summary.status !== 'queued') fail('AIO Bot control returned an invalid queue status')
  return summary.inputPending === true ? summary : { ...summary, timedOut: true }
}

export function requestBotEvent(baseUrl: string, token: string, path: string, timeoutMs: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const target = new URL(path, baseUrl)
    const request = httpRequest(target, { method: 'GET', headers: { authorization: `Bearer ${token}` } }, (response) => {
      const chunks: Buffer[] = []
      let length = 0
      response.on('data', (chunk: Buffer) => {
        length += chunk.length
        if (length > MAX_EVENT_RESPONSE_BYTES) {
          request.destroy(new Error('AIO Bot event response exceeds 32 MiB'))
          return
        }
        chunks.push(chunk)
      })
      response.on('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
          if ((response.statusCode ?? 500) >= 400) fail(typeof result.error === 'string' ? result.error : `AIO Bot control request failed (${response.statusCode})`)
          resolve(result)
        } catch (error) { reject(error) }
      })
      response.on('aborted', () => reject(new Error('AIO Bot event response was aborted')))
      response.on('error', reject)
    })
    request.on('error', reject)
    if (timeoutMs > 0) request.setTimeout(timeoutMs, () => request.destroy(new DOMException('Request timed out', 'TimeoutError')))
    request.end()
  })
}

async function waitForCurrentTask(baseUrl: string, token: string, tasksPath: string, task: string, timeoutMs: number, requestTimeoutMs = 10_000) {
  const summary = await request(baseUrl, token, `${tasksPath}/${encodeURIComponent(task)}`, 'GET', undefined, requestTimeoutMs)
  if (summary.task !== task) fail('AIO Bot control returned a different named task')
  if (summary.status === 'idle' || summary.status === 'failed') return summary
  return waitForNamedTask(baseUrl, token, task, summary, timeoutMs, tasksPath)
}

async function continueTask(baseUrl: string, token: string, tasksPath: string, task: string, prompt: unknown,
  requestId: unknown = randomUUID(), waitMs: number, timeoutMs: number, dependsOn?: unknown, repository?: unknown) {
  if (!TASK_NAME.test(task)) fail('Named tasks require a valid task name')
  if (typeof prompt !== 'string' || !prompt.trim()) fail('Named task continuation requires a prompt')
  if (!isContinuationId(requestId)) fail('Invalid --request-id')
  const path = `${tasksPath}/${encodeURIComponent(task)}/input`
  const send = () => request(baseUrl, token, path, 'POST', { prompt, requestId, dependsOn, repository }, timeoutMs)
  const admitted = await send().catch((error) => {
    if (!(error instanceof TypeError) && error.name !== 'TimeoutError') throw error
    return send()
  })
  if (admitted.task === task && admitted.replayed === true && Number.isSafeInteger(admitted.generation)
    && Number(admitted.generation) > 0 && (admitted.status === 'idle' || admitted.status === 'failed')) return admitted
  return waitForNamedTask(baseUrl, token, task, admitted, waitMs, tasksPath)
}

async function startNamedTask(baseUrl: string, token: string, input: Record<string, unknown>, waitMs: number, timeoutMs: number) {
  const body = { ...input, requestId: input.requestId ?? randomUUID() }
  const send = () => request(baseUrl, token, '/v1/tasks', 'POST', body, timeoutMs)
  const admitted = await send().catch((error) => {
    if (!(error instanceof TypeError) && error.name !== 'TimeoutError') throw error
    return send()
  })
  const task = String(input.task)
  if (admitted.task === task && admitted.replayed === true && Number.isSafeInteger(admitted.generation)
    && Number(admitted.generation) > 0 && (admitted.status === 'idle' || admitted.status === 'failed')) return admitted
  return waitForNamedTask(baseUrl, token, task, admitted, waitMs)
}

async function waitForNamedTask(baseUrl: string, token: string, task: string, admitted: Record<string, unknown>, timeoutMs = DEFAULT_TASK_WAIT_MS,
  tasksPath = '/v1/tasks'): Promise<Record<string, unknown>> {
  const generation = admitted.generation
  if (admitted.task !== task || !Number.isInteger(generation) || Number(generation) < 1 || admitted.status !== 'running') {
    fail('AIO Bot control returned an invalid named task receipt')
  }
  const path = `${tasksPath}/${encodeURIComponent(task)}`
  namedTaskWaitTimeout(timeoutMs)
  const summary = await requestBotEvent(
    baseUrl, token, `${path}?generation=${generation}&waitMs=${timeoutMs}`, timeoutMs === 0 ? 0 : timeoutMs + 2_000,
  )
  if (summary.task !== task || summary.generation !== generation) fail('Named Bot task changed while waiting for this turn')
  if (summary.status === 'running' && summary.inputPending === true) return summary
  if (summary.status === 'running' && timeoutMs > 0) return { ...summary, timedOut: true }
  if (summary.status !== 'idle' && summary.status !== 'failed') fail('AIO Bot control returned an invalid named task status')
  return summary
}

function namedTaskWaitTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_QUEUE_WAIT_MS) {
    fail('Invalid named task wait timeout')
  }
  return value
}

async function request(baseUrl: string, token: string, path: string, method: string, body: Record<string, unknown> | undefined, timeoutMs: number): Promise<Record<string, unknown>> {
  const response = await fetch(new URL(path, baseUrl), {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    ...(timeoutMs === 0 ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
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
    return parsed.topic === 'project-memory' ? MEMORY_HELP : HELP
  }
  const baseUrl = env.AIO_BOT_API_URL
  const token = env.AIO_BOT_CAPABILITY
  if (!baseUrl || !token) fail('This command must run inside an AIO Bot session')
  if (parsed.args.stdin && (stdin as Readable & { isTTY?: boolean }).isTTY) fail(`Pipe UTF-8 text to ${parsed.command} --stdin`)
  if (parsed.args.stdin && parsed.command === 'project-memory') {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    let content = ''
    let bytes = 0
    for await (const chunk of stdin) {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      bytes += buffer.byteLength
      if (bytes > MAX_BODY_BYTES) fail('Project memory exceeds the request limit')
      content += decoder.decode(buffer, { stream: true })
    }
    parsed.args.content = content + decoder.decode()
    delete parsed.args.stdin
  } else if (parsed.args.stdin) {
    stdin.setEncoding('utf8')
    let value = ''
    for await (const chunk of stdin) {
      const text = String(chunk)
      value += text
      if (parsed.command !== 'report' && value.length > 64 * 1024) fail('Task text exceeds 64 KiB')
      if (parsed.command === 'report' && Buffer.byteLength(value) > MAX_BODY_BYTES) fail('Report summary exceeds the request limit')
    }
    if (!value.trim()) fail(`No ${parsed.command === 'report' ? 'report summary' : 'task text'} on stdin`)
    delete parsed.args.stdin
    if (parsed.command === 'project-bot-manage' || parsed.command === 'project-task-manage' || parsed.command === 'project-control' || parsed.command === 'project-accept' || parsed.command === 'project-tool') {
      const input = JSON.parse(value)
      if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Expected a management JSON object')
      if (parsed.command === 'project-bot-manage' && 'attachments' in input) {
        if (input.action !== 'create') fail('Only Bot creation accepts attachments')
        projectAttachmentIds(input.attachments)
      }
      parsed.args = input
    } else if (parsed.command === 'task-plan' || parsed.command === 'task-team' || parsed.command === 'project-task-plan') {
      let plan: unknown
      const invalidPlan = `${parsed.command} stdin must contain a JSON object with a tasks array`
      try { plan = JSON.parse(value) } catch { fail(invalidPlan) }
      if (!plan || typeof plan !== 'object' || !('tasks' in plan) || !Array.isArray(plan.tasks)) {
        fail(invalidPlan)
      }
      if (parsed.command === 'project-task-plan' && Reflect.ownKeys(plan).some((key) => key !== 'tasks' && key !== 'dependsOn' && key !== 'repository')) {
        fail('project-task-plan stdin only accepts a tasks array and optional dependsOn and repository')
      }
      if (parsed.command === 'project-task-plan' && 'repository' in plan) parsed.args.repository = plan.repository
      if (parsed.command === 'project-task-plan' && 'dependsOn' in plan) parsed.args.dependsOn = plan.dependsOn
      parsed.args.tasks = plan.tasks
    } else if (parsed.command === 'task-start' || parsed.command === 'task-continue' || parsed.command === 'project-task-continue' || parsed.command === 'project-send'
      || parsed.command === 'workflow-start') parsed.args.prompt = value
    else {
      if (Buffer.byteLength(JSON.stringify({ status: parsed.args.status, summary: value })) > MAX_BODY_BYTES) {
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
