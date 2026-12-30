#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { createAioClient } from './index.mjs'

const HELP = `AIO desktop and Bot command line

Usage:
  aio <command> [arguments...]
  aio --help

Desktop pairing (outside Bot):
  connect --stdin [--json]
  status [--json]
  disconnect [--json]

Desktop and Bot commands (optional --json):
  Desktop scripts can add --expected-project-id <id> to require a matching pairing.
  agent list
  model list <agent>
  task list
  task start <task> <agent> <prompt>|--stdin [--model <id>] [--timeout-ms <ms>]
  task continue <task> <prompt>|--stdin [--request-id <id>] [--timeout-ms <ms>]
  task wait <task> [--timeout-ms <ms>]
  task start|continue|wait --json-stdin

Legacy commands (Bot required except agent-* and task-list/start/continue/wait):
  list [--json]
  events [--wait <milliseconds|next>] [--json]
  report <status> <summary>|--stdin [--json]
  input-list [--json]
  input-handled <input-id> [--json]
  input-next-turn <input-id> [--json]
  project-status [--json]
  project-changes [--since <cursor>] [--limit <n>] [--json]
  project-board|project-sessions|project-worktrees|project-terminals [--offset <n>] [--limit <n>] [--json]
  project-read --id <id> [--before <cursor>] [--limit <n>] [--json]
  agent-list [--json]
  agent-models <omp|claude|codex|grok-build|pi> [--json]
  task-plan --stdin [--json]
  task-team --stdin [--json]
  task-list [--json]
  task-wait <task> [--timeout-ms <milliseconds>] [--json]
  task-start <task> <omp|claude|codex|grok-build|pi> <prompt>|--stdin [--model <model-id>] [--timeout-ms <milliseconds>] [--json]
  task-continue <task> <prompt>|--stdin [--request-id <id>] [--timeout-ms <milliseconds>] [--json]
  queue-start <batch-id> <manifest.json> [--json]
  queue-status <batch-id> [--task-id <task-id>] [--json]
  queue-wait <batch-id> --timeout-ms <milliseconds> [--json]
  queue-resume <batch-id> [--json]
  queue-pause <batch-id> [--json]

Examples:
  aio task-list --json
  aio task-start review codex --model gpt-6-luna --stdin --json < prompt.txt
  aio task-continue review --stdin --json < follow-up.txt

Pipe a one-time desktop code to aio connect --stdin outside Bot.`

const args = process.argv.slice(2)
const wantsHelp = args.length === 0 || args.includes('--help') || args.includes('-h')

function legacy() {
  const cli = process.env.AIO_BOT_CLI
  if (!cli) {
    process.stderr.write(
      'aio: AIO_BOT_CLI is not set; run this command inside an AIO Bot session.\n',
    )
    process.exitCode = 1
  } else {
    const result = spawnSync(process.env.AIO_BOT_NODE || process.execPath, [cli, ...args], {
      stdio: 'inherit',
      shell: false,
    })

    if (result.error) {
      process.stderr.write(`aio: could not start AIO Bot CLI: ${result.error.message}\n`)
      process.exitCode = 1
    } else if (result.signal) {
      process.stderr.write(`aio: AIO Bot CLI terminated by ${result.signal}\n`)
      process.exitCode = 1
    } else {
      process.exitCode = result.status ?? 1
    }
  }
}

async function stdin() {
  if (process.stdin.isTTY) throw new Error('Pipe UTF-8 input to stdin')
  process.stdin.setEncoding('utf8')
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return text
}

function jsonInput(text) {
  try {
    const value = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {
    // Do not echo input or secrets in parse errors.
  }
  throw new Error('Expected a JSON object on stdin')
}

async function main() {
  const grouped = ['agent', 'model', 'task'].includes(args[0])
  const command = grouped ? args.slice(0, 2).join('-') : args[0]
  const start = command === 'task-start'
  const wait = command === 'task-wait'
  const taskCommand = start || wait || command === 'task-continue'
  const connect = command === 'connect'
  const models = command === 'agent-models' || command === 'model-list'
  if (
    !taskCommand &&
    !connect &&
    !models &&
    !['status', 'disconnect', 'agent-list', 'task-list'].includes(command)
  ) {
    if (grouped) throw new Error('Unknown command')
    return legacy()
  }
  const flag = { type: 'boolean' }
  const string = { type: 'string' }
  const { values, positionals } = parseArgs({
    args: args.slice(grouped ? 2 : 1),
    allowPositionals: true,
    options: {
      json: flag,
      'expected-project-id': string,
      ...((connect || taskCommand) && { stdin: flag }),
      ...(taskCommand && {
        'json-stdin': flag,
        'stdin-json': flag,
        'timeout-ms': string,
      }),
      ...(start && { model: string }),
      ...(command === 'task-continue' && { 'request-id': { ...string, multiple: true } }),
    },
  })
  const client = createAioClient({
    expectedProjectId: values['expected-project-id'],
  })
  const count = positionals.length
  const invalid = new Error('Invalid arguments. See aio --help')
  if (connect) {
    if (count || !values.stdin) throw invalid
    const code = (await stdin()).trim()
    return client.connect(code.startsWith('{') ? jsonInput(code).code : code)
  }
  if (!taskCommand) {
    if (count !== Number(models)) throw invalid
    if (models) return client.listModels(positionals[0])
    if (command === 'agent-list') return client.listAgents()
    if (command === 'task-list') return client.listTasks()
    return client[command]()
  }
  let input
  if (values['json-stdin'] || values['stdin-json'] || (!count && values.stdin)) {
    if (count) throw invalid
    input = jsonInput(await stdin())
  } else {
    if (wait && values.stdin) throw invalid
    const required = start ? 2 : 1
    const positionalPrompt = !wait && !values.stdin
    if (
      positionalPrompt && !grouped
        ? count <= required
        : count !== required + Number(positionalPrompt)
    )
      throw invalid
    input = { task: positionals[0], agent: positionals[1] }
    if (!wait) input.prompt = values.stdin ? await stdin() : positionals.slice(required).join(' ')
  }
  if (values['request-id']) {
    if (values['request-id'].length !== 1 || input.requestId !== undefined) throw invalid
    input.requestId = values['request-id'][0]
  }
  if (values.model !== undefined) input.model = values.model
  if (values['timeout-ms'] !== undefined) {
    if (!/^\d+$/.test(values['timeout-ms'])) throw invalid
    input.timeoutMs = Number(values['timeout-ms'])
  }
  if (wait) return client.waitTask(input.task, input.timeoutMs)
  return start ? client.startTask(input) : client.continueTask(input)
}

try {
  if (wantsHelp) process.stdout.write(`${HELP}\n`)
  else {
    const result = await main()
    if (result !== undefined) process.stdout.write(`${JSON.stringify(result)}\n`)
  }
} catch (error) {
  process.stderr.write(`aio: ${error.message}\n`)
  process.exitCode = 1
}
