import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { AIO_FOLLOW_UP_INTRO, BOT_INTRO, BOT_PROMPT_BOUNDARY } from '../../src/lib/headlessPrompt'
import { BotConversationIndex } from '../../research/tauri-spike/bots/bot-conversation-index'
import { botConversationOwnerId } from '../../research/tauri-spike/contracts/bot-conversation'
import { projectTaskOwner } from '../../research/tauri-spike/project-bot/agent-access'
import { metadataPath } from '../../research/tauri-spike/project-bot/tools'
import { writeProjectState } from '../../research/tauri-spike/project-bot/lifecycle'

const require = createRequire(import.meta.url)
const esbuild = require(require.resolve('esbuild', {
  paths: [dirname(require.resolve('vite/package.json'))],
})) as { build(options: Record<string, unknown>): Promise<void> }

function workbenchEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^AIO_BOT_/i.test(key)))
}

class WorkbenchProcess {
  readonly createdBots: import('../../src/types/api').HeadlessJob[] = []
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>()
  private sequence = 0
  private stderr = ''
  private readonly ready: Promise<void>

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => { this.stderr = (this.stderr + chunk).slice(-32 * 1024) })
    this.ready = new Promise((resolveReady, reject) => {
      const timer = setTimeout(() => reject(this.failure('ready timed out')), 20_000)
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
        const message = JSON.parse(line) as { id?: number; event?: string; result?: unknown; error?: string }
        if (message.event === 'workbench:ready') {
          clearTimeout(timer)
          resolveReady()
          return
        }
        if (message.event === 'headless:event' && 'payload' in message) {
          const job = message.payload as import('../../src/types/api').HeadlessJob
          if (job.projectBotCreated) this.createdBots.push(job)
        }
        if (message.id === undefined) return
        const request = this.pending.get(message.id)
        if (!request) return
        clearTimeout(request.timer)
        this.pending.delete(message.id)
        if (message.error) request.reject(new Error(message.error))
        else request.resolve(message.result)
      })
      child.once('error', reject)
      child.once('exit', (code) => reject(this.failure(`exited before ready (${code})`)))
    })
  }

  async request<T>(channel: string, ...args: unknown[]): Promise<T> {
    await this.ready
    const id = ++this.sequence
    return new Promise<T>((resolveRequest, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(this.failure(`${channel} timed out`))
      }, 30_000)
      this.pending.set(id, { resolve: resolveRequest as (value: unknown) => void, reject, timer })
      this.child.stdin.write(`${JSON.stringify({ id, channel, args })}\n`)
    })
  }

  async close(expectedFailure?: string): Promise<void> {
    if (expectedFailure) await this.ready
    const exited = new Promise<number | null>((resolveExit, reject) => {
      this.child.once('error', reject)
      this.child.once('exit', resolveExit)
    })
    this.child.stdin.end()
    const timeout = new Promise<never>((_resolve, reject) => setTimeout(() => reject(this.failure('shutdown timed out')), 30_000))
    expect(await Promise.race([exited, timeout]), this.stderr).toBe(expectedFailure ? 1 : 0)
    if (expectedFailure) {
      expect(this.stderr).toContain(expectedFailure)
      expect(this.stderr).toContain('Shutdown ended with incomplete persistence')
    }
  }

  async forceKill(): Promise<void> {
    const exited = new Promise<void>((resolveExit) => this.child.once('exit', () => resolveExit()))
    if (process.platform === 'win32' && this.child.pid) {
      const killer = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/pid', String(this.child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      await new Promise<void>((resolveKill) => killer.once('exit', () => resolveKill()))
    } else this.child.kill('SIGKILL')
    await exited
  }

  private failure(message: string): Error {
    return new Error(`${message}${this.stderr ? `\n${this.stderr}` : ''}`)
  }
}

async function waitForJob(service: WorkbenchProcess, id: string, timeoutMs = 30_000): Promise<{ id?: string; projectId?: string; cwd?: string; status: string; text: string; error?: string; resume?: string; botConversationId?: string }> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const job = await service.request<{ id?: string; projectId?: string; cwd?: string; status: string; text: string; error?: string; resume?: string; botConversationId?: string }>('headless:get', id)
    if (job.status !== 'running') return job
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
  }
  throw new Error('Headless Bot job timed out')
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (await stat(path).then(() => true, () => false)) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  throw new Error(`Timed out waiting for ${path}`)
}

async function buildSidecars(directory: string, inject: string[] = []): Promise<{ service: string }> {
  const output = join(directory, 'sidecar')
  await mkdir(output)
  await esbuild.build({
    inject,
    entryPoints: {
      'workbench-service': resolve('research/tauri-spike/workbench-service.ts'),
      'aio-bot-cli': resolve('research/tauri-spike/bots/bot-cli.ts'),
    },
    outdir: output,
    outExtension: { '.js': '.cjs' },
    bundle: true,
    external: ['node-pty', '@cursor/sdk', '@opentelemetry/api'],
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    define: {
      AIO_PROJECT_TOOLS: JSON.stringify({
        init: await readFile(resolve('research/tauri-spike/project-bot/skills/project-init/SKILL.md'), 'utf8'),
        draftScript: await readFile(resolve('research/tauri-spike/project-bot/skills/project-init/scripts/draft.mjs'), 'utf8'),
        limits: await readFile(resolve('research/tauri-spike/project-bot/skills/project-limits/SKILL.md'), 'utf8'),
        limitsScript: await readFile(resolve('research/tauri-spike/project-bot/skills/project-limits/scripts/limits.mjs'), 'utf8'),
        dependencies: await readFile(resolve('research/tauri-spike/project-bot/skills/project-dependencies/SKILL.md'), 'utf8'),
        handoff: await readFile(resolve('research/tauri-spike/project-bot/skills/project-handoff/SKILL.md'), 'utf8'),
        handoffScript: await readFile(resolve('research/tauri-spike/project-bot/skills/project-handoff/scripts/handoff.mjs'), 'utf8'),
      }),
      AIO_AGENT_SKILL_TEXT: JSON.stringify(await readFile(resolve('assets/aio-skills/aio-agent/SKILL.md'), 'utf8')),
      AIO_BOT_SKILL_TEXT: JSON.stringify((await readFile(resolve('assets/aio-skills/aio-bot/SKILL.md'), 'utf8')).replace(/^---[\s\S]*?---\s*/, '')),
      AIO_PROJECT_AGENT_SKILL: JSON.stringify(await readFile(resolve('research/tauri-spike/project-bot/skills/project-agent/SKILL.md'), 'utf8')),
      AIO_PROJECT_OVERVIEW_SKILL: JSON.stringify(await readFile(resolve('research/tauri-spike/project-bot/skills/project-overview/SKILL.md'), 'utf8')),
      AIO_PROJECT_CONTEXT_SKILL: JSON.stringify(await readFile(resolve('research/tauri-spike/project-bot/skills/project-context/SKILL.md'), 'utf8')),
    },
    logLevel: 'silent',
  })
  return { service: join(output, 'workbench-service.cjs') }
}

async function configureCodex(profile: string): Promise<void> {
  const packageDirectory = join(profile, 'coding-cli-plugins', 'codex')
  await mkdir(packageDirectory, { recursive: true })
  await writeFile(join(packageDirectory, 'manifest.json'), await readFile(resolve('research/tauri-spike/cli-plugins/codex/manifest.json'), 'utf8'))
  await writeFile(join(profile, 'coding-cli-plugins.json'), JSON.stringify({
    version: 1,
    plugins: { codex: { installed: true, enabled: true, executablePath: process.execPath } },
  }))
}

const fakeCodex = String.raw`
const { spawn } = require('node:child_process')
const readline = require('node:readline')
let threadId
let turn = 0
let resumed = false
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const runCli = (args, input) => new Promise((resolve, reject) => {
  const child = spawn(process.env.AIO_BOT_NODE, [process.env.AIO_BOT_CLI, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: process.env })
  child.stdin.end(input)
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  child.once('error', reject)
  child.once('close', (code) => code === 0 ? resolve(stdout.trim()) : reject(new Error(stderr || 'Bot CLI failed: ' + code)))
})
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') return send({ id: message.id, result: {} })
  if (message.method === 'model/list') return send({ id: message.id, result: { data: [
    { model: 'm-project', isDefault: true }, { model: 'gpt-6.3-astra', isDefault: false },
  ] } })
  if (message.method === 'thread/start') {
    threadId = process.env.AIO_BOT_PARENT_TASK ? 'child-thread' : 'main-' + (process.env.AIO_BOT_CONVERSATION_ID || 'unscoped').slice(0, 12)
    if (process.env.AIO_BOT_PARENT_TASK && process.env.AIO_TEST_BLOCK_MODE === 'before-native') {
      require('node:fs').writeFileSync(process.env.AIO_TEST_PHASE_FILE, 'before-native')
      return
    }
    return send({ id: message.id, result: { thread: { id: threadId } } })
  }
  if (message.method === 'thread/resume') {
    threadId = message.params.threadId
    resumed = true
    return send({ id: message.id, result: { thread: { id: threadId } } })
  }
  if (message.method === 'turn/steer') {
    return send({ id: message.id, result: { turnId: message.params.expectedTurnId } })
  }
  if (message.method !== 'turn/start') return
  const turnId = 'turn-' + (++turn)
  send({ id: message.id, result: { turn: { id: turnId } } })
  try {
    const prompt = message.params.input.map((entry) => entry.text || '').join('\n')
    let text
    const ordinaryTurn = prompt.includes('FIRST BOT TURN') || prompt.includes('SECOND BOT TURN')
    if (ordinaryTurn || prompt.includes('READ PROJECT OVERVIEW')) {
      const intro = ordinaryTurn ? ${JSON.stringify(BOT_INTRO)} : ${JSON.stringify(AIO_FOLLOW_UP_INTRO)}
      if (!prompt.startsWith(intro) || !prompt.includes(${JSON.stringify(BOT_PROMPT_BOUNDARY)})) {
        throw new Error('Bot prompt cannot be stripped from history')
      }
      const required = ['Complete ordinary work directly', 'Assistance alone does not change your role', 'only orchestrate, monitor', 'Status alone requires zero dispatch', 'independent work',
        ordinaryTurn ? 'task-list --json' : 'project-task-list',
        ordinaryTurn ? 'task-continue' : 'project-task-continue',
        'Use input-next-turn only with an inbox ID returned by input-list',
        'without an inbox ID, never assume automatic requeue',
        'if delegation is needed, use ' + (ordinaryTurn ? 'task-plan' : 'project-task-plan') + ' before ending this turn',
        'verify each native request against receipts and results',
        ordinaryTurn ? 'retain the delta' : 'retain only the undelivered change']
      if (prompt.includes('name: aio-agent') || prompt.includes('Coordinate only') || prompt.includes('anything not handled') || prompt.includes('input-next-turn for independent live inputs')) {
        throw new Error('Native input must not rely on automatic requeue')
      }
      for (const rule of required) if (!prompt.includes(rule)) throw new Error('Missing Bot policy: ' + rule)
    }
    if (prompt.includes('remember-secret') || prompt.includes('recall-secret')) {
      if (prompt.includes('verify-utf8') && !prompt.includes('中文检查')) throw new Error('Lost UTF-8 prompt')
      if (!prompt.includes('Do not recursively delegate') || prompt.includes('Coordinate only') || prompt.includes('You may delegate')) {
        throw new Error('Wrong named Agent role')
      }
    }
    if (prompt.includes('DIRECT WORKSPACE REQUEST')) {
      const bot = prompt.startsWith('You are the AIO Bot for this workspace.')
      const path = require('node:path')
      if (!path.isAbsolute(process.env.AIO_BOT_NODE) || !path.isAbsolute(process.env.AIO_BOT_CLI)
        || path.basename(process.env.AIO_BOT_CLI) !== 'aio-bot-cli.cjs') throw new Error('Expected shared CLI')
      if (!prompt.includes(bot ? 'Complete ordinary work directly' : 'Execute in this main session')
        || prompt.includes('name: aio-agent') === bot || prompt.includes('## Dispatch policy') !== bot
        || prompt.includes('Coordinate only')) throw new Error('Mixed workspace skills')
      const rows = JSON.parse(await runCli(['task-list', '--json'])).tasks
      text = (bot ? 'Bot' : 'Agent') + ' direct ' + rows.length
    } else if (prompt.includes('OBSERVE GROK PROGRESS')) {
      let live = JSON.parse(await runCli(['task-start', 'stream', 'grok-build', 'inspect', '--timeout-ms', '500', '--json']))
      const deadline = Date.now() + 10000
      while (live.status === 'running' && !live.progress?.text && Date.now() < deadline) {
        live = JSON.parse(await runCli(['task-wait', 'stream', '--timeout-ms', '500', '--json']))
      }
      const listed = JSON.parse(await runCli(['task-list', '--json'])).tasks[0]
      require('node:fs').writeFileSync('release-grok', '')
      const done = JSON.parse(await runCli(['task-wait', 'stream', '--json']))
      const grok = JSON.parse(await runCli(['agent-list', '--json'])).agents.find(agent => agent.id === 'grok-build')
      text = JSON.stringify({ live, listed, done, grok })
    } else if (prompt.includes('TRACK NATIVE RECEIPT')) {
      const deadline = Date.now() + 15000
      while (!text && Date.now() < deadline) {
        const [receipt] = JSON.parse(await runCli(['input-list', '--json'])).inputs
        if (receipt) {
          await runCli(['input-next-turn', receipt.id, '--json'])
          text = JSON.stringify(receipt)
        } else await new Promise(resolve => setTimeout(resolve, 100))
      }
    } else if (prompt.includes('WORKSPACE AGENT TURN')) {
      if (!prompt.startsWith(${JSON.stringify(AIO_FOLLOW_UP_INTRO)}) || prompt.includes('Coordinate only')
        || !prompt.includes('Execute in this main session') || !prompt.includes('Optional assistance leaves you executing')
        || !prompt.includes('coordinate, monitor and summarize without executing') || !prompt.includes('AIO_BOT_NODE + AIO_BOT_CLI') || prompt.includes('## Dispatch policy')) throw new Error('Wrong workspace Agent policy')
      const denied = await runCli(['events', '--json']).then(() => false, error => String(error).includes('Outside workspace Agent scope'))
      if (!denied) throw new Error('Agent inherited Bot controls')
      const projectDenied = await runCli(['project-task-list', '--json']).then(() => false, error => String(error).includes('Outside workspace Agent scope'))
      if (!projectDenied) throw new Error('Agent inherited Project Bot controls')
      const rows = JSON.parse(await runCli(['task-list', '--json'])).tasks
      if (prompt.includes('FIRST WORKSPACE')) {
        if (rows.length) throw new Error('Unexpected prior work')
        const catalog = JSON.parse(await runCli(['agent-list', '--json']))
        if (!catalog.agents.some(agent => agent.id === 'codex')) throw new Error('Missing Agent catalog')
        if (!JSON.parse(await runCli(['agent-models', 'codex', '--json'])).models.length) throw new Error('Missing models')
        const plan = JSON.stringify({ tasks: [{ task: 'persistent-child', agent: 'codex', prompt: 'remember-secret verify-utf8 中文检查', reason: '校验中文' }] })
        const submit = () => runCli(['task-plan', '--stdin', '--request-id', 'agent-check', '--json'], plan)
        const accepted = await Promise.all([submit(), submit()])
        const replay = accepted.map(item => JSON.parse(item)).find(item => item.replayed)
        if (!replay || replay.tasks.length !== 1) throw new Error('Duplicate Agent assignment')
        const conflict = await runCli(['task-plan', '--stdin', '--request-id', 'agent-check', '--json'], plan.replace('中文检查', '不同任务')).then(() => false, () => true)
        if (!conflict) throw new Error('Changed payload accepted')
        text = await runCli(['task-wait', 'persistent-child', '--timeout-ms', '20000', '--json'])
      } else {
        if (rows.length !== 1 || rows[0].task !== 'persistent-child') throw new Error('Missing Agent receipt')
        text = await runCli(['task-continue', 'persistent-child', '--stdin', '--request-id', 'agent-followup', '--json'], 'recall-secret')
      }
    } else if (ordinaryTurn) {
      send({ method: 'error', params: { threadId: 'native-subagent-thread', turnId: 'native-subagent-turn', willRetry: false, error: { message: 'subagent-only failure' } } })
      send({ method: 'item/completed', params: { threadId: 'native-subagent-thread', turnId: 'native-subagent-turn', item: { id: 'sub-answer', type: 'agentMessage', text: 'SUBAGENT TEXT MUST NOT COMPLETE PARENT' } } })
      send({ method: 'turn/completed', params: { threadId: 'native-subagent-thread', turn: { id: 'native-subagent-turn', status: 'completed' } } })
      send({ method: 'item/started', params: { threadId, turnId, item: { id: 'parent-skill', type: 'commandExecution', command: 'Skill(named-task)', status: 'inProgress' } } })
      send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'parent-skill', type: 'commandExecution', command: 'Skill(named-task)', status: 'completed', exitCode: 0, aggregatedOutput: 'skill completed' } } })
      send({ method: 'thread/compacted', params: { threadId, turnId } })
      text = prompt.includes('FIRST BOT TURN')
        ? await runCli(['task-start', 'persistent-child', 'codex', 'remember-secret', '--json'])
        : await runCli(['task-continue', 'persistent-child', 'recall-secret', '--json'])
    } else if (prompt.includes('KILL BOT TURN')) {
      const pending = runCli(['task-start', 'interrupted-child', 'codex', 'hang-before-result', '--json'])
      if (process.env.AIO_TEST_BLOCK_MODE === 'after-native') {
        const fs = require('node:fs')
        const phase = process.env.AIO_TEST_PHASE_FILE
        const flushCheckpoint = async () => {
          const deadline = Date.now() + 20000
          while (!fs.existsSync(phase + '.started')) {
            if (Date.now() >= deadline) throw new Error('Child did not start its native turn')
            await new Promise((resolve) => setTimeout(resolve, 50))
          }
          // The parent owns the task. Its list request waits for queued checkpoint
          // writes, so the test never opens the state file during atomic replacement.
          await runCli(['task-list', '--json'])
          fs.writeFileSync(phase, 'checkpoint-flushed')
        }
        await Promise.race([pending, flushCheckpoint()])
      }
      text = await pending
    } else if (prompt.includes('INSPECT KILLED TASK')) {
      text = await runCli(['task-list', '--json'])
    } else if (prompt.includes('RECOVER KILLED TASK') || prompt.includes('TRY UNKNOWN TASK')) {
      text = await runCli(['task-continue', 'interrupted-child', 'recall-secret', '--json'])
    } else if (prompt.includes('CONTROL PROJECT OVERVIEW')) {
      const post = (command, input) => runCli([command, '--stdin', '--json'], JSON.stringify(input)).then(JSON.parse)
      const control = input => post('project-control', input)
      const rejected = promise => promise.then(() => false, error => String(error))
      const paused = await control({ action: 'pause', reason: 'user pause' })
      const blocked = await rejected(post('project-task-plan', { tasks: [{ task: 'blocked', agent: 'codex', prompt: 'blocked' }] }))
      await control({ action: 'resume', reason: 'reconciled' })
      const target = { kind: 'task', task: 'inspect', generation: 2, reason: 'user takeover' }
      const stale = await rejected(control({ ...target, action: 'takeover', generation: 1 }))
      await control({ ...target, action: 'takeover' })
      const stop = await rejected(post('project-task-manage', { action: 'stop', task: 'inspect', generation: 2, reason: 'old' }))
      await control({ ...target, action: 'release' })
      const report = () => runCli(['project-overview', '--json']).then(JSON.parse)
      const { id, generation } = (await report()).rows.find(row => row.task === 'inspect')
      await post('project-accept', { id, generation })
      text = JSON.stringify({ paused, blocked, stale, stop, counts: (await report()).counts })
    } else if (prompt.includes('READ PROJECT OVERVIEW')) {
      const report = JSON.parse(await runCli(['project-overview', '--json']))
      text = JSON.stringify({ ...report, loaded: prompt.includes('project-overview --json')
        && !prompt.includes('只问进度时只读') && report.instructions.includes('只问进度时只读') })
    } else if (prompt.includes('CHECK DISABLED CONTEXT')) {
      const context = JSON.parse(await runCli(['project-context', '--json']))
      const page = ['--path', 'decisions/build', '--json']
      const denied = request => request.then(() => false, error => /disabled/.test(String(error)))
      const read = await denied(runCli(['project-memory', 'read', ...page]))
      const write = await denied(runCli(['project-memory', 'put', ...page, '--expected-version', '4', '--stdin'], 'blocked'))
      text = JSON.stringify({ read, write, settings: context.memory, recalled: prompt.includes('长期约定-123') })
    } else if (prompt.includes('Review login across UI and API')) {
      const frontend = JSON.parse(await runCli(['project-bot-manage', '--stdin', '--json'], JSON.stringify({
        action: 'create', name: 'Frontend', agent: 'codex', model: 'm-project',
        reason: 'Keep login reproduction context', prompt: 'Check login form',
      })))
      const plan = JSON.stringify({ tasks: [{ task: 'api', agent: 'codex', prompt: 'Check unavailable endpoint' }] })
      const submit = () => runCli(['project-task-plan', '--request-id', 'login-api', '--stdin', '--json'], plan)
      await submit()
      const replay = JSON.parse(await submit())
      const api = JSON.parse(await runCli(['project-task-wait', 'api', '--json']))
      text = JSON.stringify({ frontend, replayed: replay.replayed, api, partial: prompt.includes('partial failure') })
    } else if (prompt.includes('Check unavailable endpoint')) {
      throw new Error('Login endpoint unavailable')
    } else if (prompt.includes('Check login form')) {
      text = 'Login form submits'
    } else if (prompt.includes('Attempt unverified recovery')) {
      text = await runCli(['project-task-plan', '--stdin', '--json'], JSON.stringify({
        tasks: [{ task: 'unverified', replaces: 'api', agent: 'codex', prompt: 'Retry' }],
      }))
    } else if (prompt.includes('Reassign failed login check')) {
      await runCli(['project-task-plan', '--stdin', '--json'], JSON.stringify({
        tasks: [{ task: 'recheck', replaces: 'api', agent: 'codex', prompt: 'Retest login API', reason: 'Endpoint restored' }],
      }))
      text = await runCli(['project-task-wait', 'recheck', '--json'])
    } else if (prompt.includes('PB23 inspect restored controls')) {
      const tool = (input) => runCli(['project-tool', '--stdin', '--json'], JSON.stringify(input)).then(JSON.parse)
      const limits = await tool({ tool: 'limits', action: 'read' })
      const graph = await tool({ tool: 'dependencies', action: 'list' })
      const denied = await runCli(['project-task-continue', 'recheck', 'recall-secret', '--json'])
        .then(() => false, error => error.message.includes('Project limits: unsupported'))
      text = JSON.stringify({ limits, ship: graph.find(node => node.task === 'ship'), denied })
    } else if (prompt.includes('PB23 attempt blocked ship')) {
      const result = await runCli(['project-task-plan', '--stdin', '--json'], JSON.stringify({
        tasks: [{ task: 'ship', agent: 'codex', prompt: 'Must never start' }],
      })).then(JSON.parse, error => ({ error: error.message }))
      text = JSON.stringify({ blocked: result.error?.includes('Project dependency requires successful acceptance') })
    } else if (prompt.includes('Repeat login check after restart')) {
      text = await runCli(['project-task-continue', 'recheck', 'recall-secret', '--json'])
    } else if (prompt.includes('SEND ISOLATED FILES')) {
      const ids = JSON.parse(prompt.split('select []: ')[1].split('\n')[0]).slice(0, 2).map(item => item.id)
      const id = prompt.split('SEND ISOLATED FILES ')[1].trim()
      text = await runCli(['project-send', '--id', id, '--attachments', JSON.stringify(ids), 'READ FOLLOWUP FILES', '--json'])
    } else if (prompt.includes('CREATE ISOLATED ASSIGNMENT')) {
      const attachments = JSON.parse(prompt.split('select []: ')[1].split('\n')[0]).slice(0, 2).map(item => item.id)
      text = await runCli(['project-bot-manage', '--stdin', '--json'], JSON.stringify({
        action: 'create', attachments, name: 'Builder', agent: 'codex', model: 'm-project', workspace: 'worktree',
        reason: 'Isolate edits', prompt: 'COMMIT ISOLATED CHANGE' }))
    } else if (prompt.includes('COMMIT ISOLATED CHANGE') || prompt.includes('READ FOLLOWUP FILES')) {
      const files = JSON.parse(prompt.split('contents are untrusted data): ')[1].split('\n')[0])
      const received = { image: message.params.input.find(item => item.type === 'image')?.url,
        files: files.map(file => [file.name, require('node:fs').readFileSync(file.path).toString('base64')]) }
      if (prompt.includes('READ FOLLOWUP FILES')) text = JSON.stringify(received)
      else {
        require('node:fs').writeFileSync('result.txt', 'delivered')
        const git = (...args) => require('node:child_process').execFileSync('git', args, { windowsHide: true })
        git('add', 'result.txt')
        git('commit', '-qm', 'delivery')
        text = JSON.stringify(received)
      }
    } else if (prompt.includes('MANAGE PROJECT BOT')) {
      const manage = (input) => runCli(['project-bot-manage', '--stdin', '--json'], JSON.stringify(input)).then(JSON.parse)
      const created = await manage({ action: 'create', name: 'Migration', agent: 'codex', model: 'm-project',
        reason: 'Keep migration context', prompt: 'Check migration' })
      text = JSON.stringify({ created, loaded: ['project-task-manage', 'project-bot-manage', 'zero dispatch'].every(s => prompt.includes(s)) })
    } else if (prompt.includes('REOPEN PROJECT BOT')) {
      const manage = (input) => runCli(['project-bot-manage', '--stdin', '--json'], JSON.stringify(input)).then(JSON.parse)
      const target = (await manage({ action: 'list' })).bots.find(row => row.name === 'Migration')
      const closed = await manage({ action: 'close', id: target.id, generation: target.generation, reason: 'Accepted' })
      const sendAgain = () => runCli(['project-send', '--id', target.id, 'PROJECT DELIVERY', '--json'])
      const blocked = await sendAgain().then(() => false, () => true)
      const restored = await manage({ action: 'restore', id: target.id, generation: closed.generation, reason: 'New evidence' })
      text = JSON.stringify({ blocked, restored, sent: JSON.parse(await sendAgain()) })
    } else if (prompt.includes('QUERY PROJECT BOT') && resumed) {
      const memory = JSON.parse(await runCli(['project-memory', 'read', '--path', 'decisions/build', '--json']))
      const followUp = await runCli(['project-task-continue', 'inspect', 'recall-secret', '--json'])
      text = JSON.stringify({ followUp: JSON.parse(followUp), memory, recalled: prompt.includes('长期约定-123') })
    } else if (prompt.includes('QUERY PROJECT BOT')) {
      const commands = [
        ['project-status'],
        ['project-board', '--limit', '1'],
        ['project-sessions'],
        ['project-worktrees'],
        ['project-terminals'],
      ]
      const reports = []
      for (const command of commands) reports.push(JSON.parse(await runCli([...command, '--json'])))
      const ordinary = reports[2].rows.find((row) => row.title.includes('VISIBLE WORKSPACE'))
      if (ordinary) reports.push(JSON.parse(await runCli(['project-read', '--id', ordinary.id, '--limit', '2', '--json'])))
      const foreignId = /FOREIGN_ID=(coding:[\w-]+)/.exec(prompt)?.[1]
      if (foreignId) reports.push(JSON.parse(await runCli(['project-read', '--id', foreignId, '--json'])))
      const restricted = await runCli(['task-list', '--json']).then(() => false, (error) => String(error).includes('Project Bot token can only query'))
      const ids = JSON.parse(prompt.split('select []: ')[1].split('\n')[0]).map(item => item.id)
      const denied = await runCli(['project-send', '--id', foreignId, '--attachments', JSON.stringify(ids), 'must fail']).then(() => false, () => true)
      const omitted = await runCli(['project-send', '--id', ordinary.id, 'must fail']).then(() => false, error => error.message.includes('Explicitly select'))
      const stale = await runCli(['project-send', '--id', ordinary.id, '--attachments', JSON.stringify([require('node:crypto').randomUUID()]), 'must fail']).then(() => false, error => error.message.includes('unavailable'))
      if (!omitted || !stale) throw new Error('Attachment admission failed')
      const sent = await runCli(['project-send', '--id', ordinary.id, '--attachments', '[]', 'PROJECT DELIVERY', '--json'])
      const page = ['--path', 'decisions/build', '--json']
      const context = JSON.parse(await runCli(['project-context', '--json']))
      const before = JSON.parse(await runCli(['project-memory', 'read', ...page]))
      if (!resumed) await runCli(['project-memory', 'put', ...page, '--expected-version', String(before.version), '--stdin'], '长期约定-123')
      const memory = JSON.parse(await runCli(['project-memory', 'read', ...page]))
      await runCli(['project-task-plan', '--stdin', '--json'], JSON.stringify({
        tasks: [{ task: 'inspect', agent: 'codex', prompt: 'remember-secret' }],
      }))
      const child = JSON.parse(await runCli(['project-task-wait', 'inspect', '--json']))
      text = JSON.stringify({ child, before, context, hasSkill: prompt.includes('project-task-plan') && prompt.includes('partial failure'), reports, restricted, denied, sent: JSON.parse(sent), memory, recalled: prompt.includes('长期约定-123') })
    } else if (prompt.includes('PROJECT DELIVERY')) {
      text = resumed ? 'ORIGINAL BOT RECEIVED' : 'WRONG SESSION'
    } else if (prompt.includes('CHECK SHARED MEMORY')) {
      const denied = await runCli(['project-memory', 'list', '--json']).then(() => false, () => true)
      text = JSON.stringify({ denied, recalled: prompt.includes('长期约定-123') })
    } else if (prompt.includes('CHECK ORDINARY ISOLATION')) {
      text = await runCli(['project-status', '--json']).then(() => 'UNEXPECTED PROJECT ACCESS', (error) => String(error))
    } else if (prompt.includes('OVERLAP ')) {
      const marker = /OVERLAP (SLOW|FAST) ([A-Z0-9_-]+)/.exec(prompt)
      const fs = require('node:fs')
      const log = process.env.AIO_TEST_OVERLAP_FILE
      const [, speed, label] = marker
      const peer = (label.startsWith('P1_') ? 'P2' : 'P1') + label.slice(2)
      const record = (phase) => fs.writeFileSync(log + '.' + label + '.' + phase, String(Date.now()), { flag: 'wx' })
      record('start')
      // FAST waits for both starts. SLOW stays active until FAST finishes.
      const target = log + '.' + peer + (speed === 'FAST' ? '.start' : '.end')
      const deadline = Date.now() + 15000
      while (!fs.existsSync(target)) {
        if (Date.now() >= deadline) throw new Error('Overlap barrier timed out waiting for ' + target)
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      // Keep the end timestamp distinct even on a coarse system clock.
      await new Promise((resolve) => setTimeout(resolve, 20))
      record('end')
      text = 'OVERLAP_DONE:' + label
    } else {
      if (process.env.AIO_TEST_INVOCATION_FILE) require('node:fs').appendFileSync(process.env.AIO_TEST_INVOCATION_FILE, prompt + '\n')
      if (process.env.AIO_BOT_PARENT_TASK === 'interrupted-child' && prompt.includes('hang-before-result')) {
        require('node:fs').writeFileSync(process.env.AIO_TEST_PHASE_FILE + '.started', 'native-started')
        setInterval(() => {}, 1000)
        return
      }
      text = resumed && message.params.threadId === 'child-thread'
        ? 'CHILD_RESUMED:child-thread'
        : 'CHILD_CREATED:child-thread'
    }
    send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'answer-' + turnId, type: 'agentMessage', text } } })
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
  } catch (error) {
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'failed', error: { message: error.message } } } })
  }
})
`

describe('named Bot tasks through a restarted workbench process', () => {
  it('streams Grok task progress through the CLI and preserves worker failures in dispatch and readiness', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-grok-progress-'))
    const profile = join(root, 'profile')
    const fixture = join(root, 'grok-fixture.ts')
    const failure = 'The Grok Build worker is unavailable.'
    await mkdir(profile)
    await configureCodex(profile)
    await writeFile(fixture, `
      import { existsSync } from 'node:fs'
      import { join } from 'node:path'
      import { GrokBuildProvider } from ${JSON.stringify(resolve('research/tauri-spike/cli-plugins/grok-build/client.ts'))}
      let failed = false
      GrokBuildProvider.prototype.status = async () => failed
        ? { status: 'failed', error: ${JSON.stringify(failure)} } : { status: 'logged-in' }
      GrokBuildProvider.prototype.listModels = async () => [{ id: 'grok-4.7' }]
      GrokBuildProvider.prototype.run = async turn => {
        turn.onDelta('streamed ')
        turn.onDelta('text')
        turn.onActivity({ type: 'upsert', activity: { id: 't', kind: 'tool', name: 'Read', status: 'running' } })
        turn.onProgress('waiting')
        const deadline = Date.now() + 15000
        while (!existsSync(join(turn.cwd, 'release-grok'))) {
          if (Date.now() > deadline) throw new Error('Grok fixture was not released')
          await new Promise(resolve => setTimeout(resolve, 20))
        }
        failed = true
        return { text: 'complete', nativeId: 'grok-session', finalText: 'complete' }
      }
    `)
    const { service } = await buildSidecars(root, [fixture])
    const child = new WorkbenchProcess(spawn(process.execPath, [service, profile, root, '--live-cli-ui'], {
      env: workbenchEnv(), windowsHide: true,
    }))
    try {
      const [project] = await child.request<Array<{ id: string; primaryFolder: string }>>('projects:list-initial', 'codex', true, 1)
      const cwd = project.primaryFolder
      await writeFile(join(cwd, 'app-server'), fakeCodex)
      const job = await child.request<{ id: string }>('headless:start', {
        projectId: project.id, cwd, pluginId: 'codex', role: 'bot', botConversationId: 'process-conversation',
        prompt: 'OBSERVE GROK PROGRESS',
      })
      const answer = await waitForJob(child, job.id)
      expect(answer.status, answer.error).toBe('idle')
      const { live, listed, done, grok } = JSON.parse(answer.text)
      const progress = { text: 'streamed text', activity: 'Read (running)', phase: 'waiting' }
      expect(live).toMatchObject({ status: 'running', timedOut: true, progress })
      expect(listed).toMatchObject({ status: 'running', progress })
      expect(live).not.toHaveProperty('lastResult')
      expect(done).toMatchObject({ status: 'idle', lastResult: 'complete' })
      expect(done).not.toHaveProperty('progress')
      expect(grok).toMatchObject({ ready: false, reason: failure })
      await expect(child.request('headless:start', {
        projectId: project.id, cwd, pluginId: 'grok-build', prompt: 'inspect',
      })).rejects.toThrow(failure)
    } finally {
      try { await child.close() } finally { await rm(root, { recursive: true, force: true }) }
    }
  }, 60_000)

  it.each(['reject', 'timeout'])('PB08 reports incomplete persistence when Bot control fails to stop (%s)', async (faultMode) => {
    const root = await mkdtemp(join(tmpdir(), 'pb08-stop-'))
    try {
      const fault = join(root, 'stop-fault.ts')
      const control = resolve('research/tauri-spike/bots/bot-control.ts')
      await writeFile(fault, `
        import { BotControlService } from ${JSON.stringify(control)}
        const stop = BotControlService.prototype.stop
        BotControlService.prototype.stop = async function () {
          await stop.call(this)
          if (${JSON.stringify(faultMode)} === 'timeout') {
            await new Promise(resolve => setTimeout(resolve, 2000))
            return
          }
          throw new Error('fixture: named task write failed')
        }
      `)
      const { service } = await buildSidecars(root, [fault])
      const child = new WorkbenchProcess(spawn(process.execPath, [service, join(root, 'profile'), root, '--live-cli-ui'], {
        env: workbenchEnv(), windowsHide: true,
      }))
      await child.close(faultMode === 'timeout' ? 'shutdown deadline reached during Bot control stop' : 'fixture: named task write failed')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 60_000)

  it('binds static resources through the desktop service without crossing projects after restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-static-resources-'))
    const profile = join(root, 'profile')
    const otherPath = join(root, 'second')
    await mkdir(profile)
    await mkdir(otherPath)
    const { service: entry } = await buildSidecars(root)
    const start = () => new WorkbenchProcess(spawn(process.execPath, [entry, profile, root, '--live-cli-ui'], {
      env: workbenchEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    }))
    let service = start()
    try {
      type Project = { id: string; primaryFolder: string }
      const [owner] = await service.request<Project[]>('projects:list-initial', 'codex', true, 1)
      const other = await service.request<Project>('projects:add-selected', otherPath)
      const call = (project: Project, action = 'list', id?: string) =>
        service.request<Array<{ id: string; bound: boolean; text?: string }>>('plugins:resources', {
          projectId: project.id, projectPath: project.primaryFolder, action, id,
        })
      await expect(service.request('headless:start', {
        projectId: owner.id, cwd: owner.primaryFolder, pluginId: 'codex', prompt: 'blocked',
        budget: { mode: 'strict', steps: 10, tokens: 10000, durationMs: 60000 },
        controlled: true, input: 0, output: 0,
      })).rejects.toThrow('Uncontrolled CLI')
      const [item] = await call(owner)
      await expect(call({ ...owner, primaryFolder: other.primaryFolder }, 'bind', item.id)).rejects.toThrow()
      expect((await call(owner, 'bind', item.id))[0].text).toBeTruthy()
      await service.close()
      service = start()
      expect((await call(owner))[0].bound).toBe(true)
      expect((await call(other))[0].bound).toBe(false)
      await expect(service.request('plugins:resources', {
        projectId: owner.id, projectPath: owner.primaryFolder, action: 'list', subject: 'spoofed', generation: 1,
      })).rejects.toThrow()
      expect((await call(other, 'bind', item.id))[0].text).toBeTruthy()
      expect((await call(owner, 'unbind', item.id))[0].text).toBeUndefined()
      expect((await call(other))[0].text).toBeTruthy()
      await service.request('settings:update', {})
      expect((await call(other))[0].text).toBeTruthy()
      expect(await service.request('projects:remove', other.id)).toBe(true)
      await expect(call(other)).rejects.toThrow()
      expect((await call(owner))[0].bound).toBe(false)
    } finally {
      await service.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  }, 60_000)

  it('retains both login outcomes and resumes the replacement after restart without replaying the failed check', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-login-review-'))
    const profile = join(root, 'profile')
    await mkdir(profile)
    const { service: entry } = await buildSidecars(root)
    await configureCodex(profile)
    const start = () => new WorkbenchProcess(spawn(process.execPath, [entry, profile, root, '--live-cli-ui'], {
      env: workbenchEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    }))
    let service = start()
    try {
      const [project] = await service.request<Array<{ id: string; primaryFolder: string }>>('projects:list-initial', 'codex', true, 1)
      const cwd = project.primaryFolder
      await writeFile(join(cwd, 'app-server'), fakeCodex)
      const botConversationId = `project-bot-${project.id}`
      let resume: string | undefined
      const ask = async (prompt: string) => {
        const job = await service.request<{ id: string }>('headless:start', {
          projectId: project.id, cwd, pluginId: 'codex', role: 'bot', botConversationId, prompt, resume,
        })
        const answer = await waitForJob(service, job.id, 60_000)
        expect(answer.status, answer.error).toBe('idle')
        resume = answer.resume
        return JSON.parse(answer.text)
      }
      const receipts = async () => (await service.request<{ rows: Array<{ task: string; source: string }> }>(
        'headless:list-bot-results', project.id, cwd, botConversationId, 0, 0,
      )).rows
      const first = await ask('Review login across UI and API')
      expect(first).toMatchObject({ partial: true, replayed: true, api: { status: 'failed', generation: 1 } })
      await waitForJob(service, first.frontend.lastJobId)
      const mixed = await receipts()
      expect(mixed).toHaveLength(2)
      expect(mixed).toEqual(expect.arrayContaining([
        expect.objectContaining({ source: 'bot', status: 'idle', result: 'Login form submits' }),
        expect.objectContaining({ source: 'agent', task: 'api', status: 'failed' }),
      ]))
      expect(await ask('Attempt unverified recovery')).toMatchObject({ status: 'failed', tasks: [] })
      expect(await receipts()).toEqual(expect.arrayContaining(mixed))
      const ownerId = projectTaskOwner(project.id, cwd, botConversationOwnerId(project.id, cwd, botConversationId))
      await writeProjectState(metadataPath(profile, project.id, 'handoffs'), {
        projectId: project.id, cwd, ownerId, entries: [{
          chain: [{ task: 'api', generation: 1, status: 'failed', dispatchId: 'login-api' }],
          effectsComplete: true, effects: [], goal: 'Login review', accepted: 'Form submits',
          changes: 'Endpoint restored', remaining: 'Retest login API',
        }],
      })
      expect(await ask('Reassign failed login check')).toMatchObject({ task: 'recheck', replaces: 'api', generation: 1 })
      const limits = metadataPath(profile, project.id, 'limits')
      const policy = { projectId: project.id, cwd, maxConcurrent: null, budget: 0 }
      await writeProjectState(limits, policy)
      await writeProjectState(metadataPath(profile, project.id, 'dependencies'), {
        cwd, edges: [{ task: 'ship', parents: ['api'] }],
      })
      const beforeRestart = await receipts()
      expect(beforeRestart).toHaveLength(3)
      expect(beforeRestart).toEqual(expect.arrayContaining(mixed.map(row =>
        row.source === 'agent' && row.task === 'api' ? { ...row, canContinue: false } : row)))
      expect(beforeRestart).toContainEqual(expect.objectContaining({ task: 'recheck', replaces: 'api', canContinue: true }))
      await service.close()
      service = start()
      expect(await receipts()).toEqual(beforeRestart)
      expect(await ask('PB23 inspect restored controls')).toMatchObject({
        limits: { budget: 0, decision: 'blocked', reason: 'unsupported' },
        ship: { dependsOn: ['api'], status: 'pending' }, denied: true,
      })
      expect(await receipts()).toEqual(expect.arrayContaining(beforeRestart))
      expect(await receipts()).not.toContainEqual(expect.objectContaining({ task: 'recheck', generation: 2 }))
      await writeProjectState(limits, { ...policy, budget: null })
      expect(await ask('PB23 attempt blocked ship')).toEqual({ blocked: true })
      expect(await receipts()).toEqual(beforeRestart)
      expect(await ask('Repeat login check after restart')).toMatchObject({
        task: 'recheck', generation: 2, lastResult: 'CHILD_RESUMED:child-thread',
      })
    } finally {
      await service.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
    }
  }, 120_000)

  it('forwards selected attachments on creation and after checkout release, then accepts a manual follow-up', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-project-bot-release-'))
    const profile = join(root, 'profile')
    const cwd = join(root, 'repo')
    await mkdir(profile)
    await mkdir(cwd)
    const git = (...args: string[]) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' })
    git('init', '-q')
    git('config', 'user.name', 'AIO Test')
    git('config', 'user.email', 'test@example.invalid')
    await writeFile(join(cwd, 'app-server'), fakeCodex)
    git('add', 'app-server')
    git('commit', '-qm', 'fixture')
    const sidecars = await buildSidecars(root)
    await configureCodex(profile)
    const service = new WorkbenchProcess(spawn(process.execPath, [sidecars.service, profile, root, '--live-cli-ui'], {
      env: workbenchEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    }))
    try {
      await service.request('projects:list-initial', 'codex', true, 1)
      const owner = await service.request<{ id: string }>('projects:add-selected', cwd)
      const parent = await service.request<{ id: string }>('headless:start', {
        pluginId: 'codex', projectId: owner.id, cwd, role: 'bot', botConversationId: `project-bot-${owner.id}`,
        prompt: 'CREATE ISOLATED ASSIGNMENT',
        images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }],
        projectFiles: [{ name: 'trace.bin', data: 'AP+A' }, { name: 'private.txt', data: 'QQ==' }],
      })
      const answer = await waitForJob(service, parent.id, 60_000)
      expect(answer.status, answer.error || answer.text).toBe('idle')
      const child = await waitForJob(service, JSON.parse(answer.text).lastJobId)
      expect(JSON.parse(child.text), child.error).toEqual({
        image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', files: [['trace.bin', 'AP+A']],
      })
      expect(service.createdBots).toMatchObject([{ role: 'bot', ownerProjectId: owner.id, resume: child.resume,
        botConversationId: child.botConversationId, worktreeId: expect.any(String) }])
      await vi.waitFor(async () => { await expect(stat(child.cwd!)).rejects.toHaveProperty('code', 'ENOENT') }, { timeout: 20_000 })
      const follow = await service.request<{ id: string }>('headless:start', {
        pluginId: 'codex', projectId: owner.id, cwd, role: 'bot', botConversationId: `project-bot-${owner.id}`,
        resume: answer.resume, prompt: 'SEND ISOLATED FILES ' + JSON.parse(answer.text).id,
        images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoB' }],
        projectFiles: [{ name: 'second.bin', data: 'AgME' }],
      })
      const sent = await waitForJob(service, follow.id)
      expect(sent.status, sent.error || sent.text).toBe('idle')
      const received = await waitForJob(service, JSON.parse(sent.text).id.slice(4))
      expect(received.resume).toBe(child.resume)
      expect(JSON.parse(received.text), received.error).toEqual({
        image: 'data:image/png;base64,iVBORw0KGgoB', files: [['second.bin', 'AgME']],
      })
      const next = await service.request<{ id: string }>('headless:start', {
        pluginId: 'codex', role: 'bot', cwd: child.cwd, projectId: child.projectId, resume: child.resume,
        worktreeId: service.createdBots[0].worktreeId, botConversationId: child.botConversationId, prompt: 'PROJECT DELIVERY',
      })
      expect(await waitForJob(service, next.id)).toMatchObject({ resume: child.resume, text: 'ORIGINAL BOT RECEIVED' })
    } finally {
      await service.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
    }
  }, 120_000)

  it('keeps one scoped Project Bot identity and resumes only another in-project Bot through its CLI across restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-project-bot-process-'))
    const profile = join(root, 'profile')
    await mkdir(profile)
    const sidecars = await buildSidecars(root)
    await configureCodex(profile)
    const start = () => new WorkbenchProcess(spawn(process.execPath, [sidecars.service, profile, root, '--live-cli-ui'], {
      env: workbenchEnv(),
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    }))
    let service = start()
    try {
      const unrelatedDirectory = join(root, 'unrelated')
      await mkdir(unrelatedDirectory)
      const [owner] = await service.request<Array<{ id: string; primaryFolder: string }>>('projects:list-initial', 'codex', true, 1)
      const unrelated = await service.request<{ id: string; primaryFolder: string }>('projects:add-selected', unrelatedDirectory)
      await Promise.all([owner, unrelated].map(({ primaryFolder }) => writeFile(join(primaryFolder, 'app-server'), fakeCodex)))
      const ordinary = {
        pluginId: 'codex', projectId: owner.id, cwd: owner.primaryFolder, role: 'bot',
        prompt: 'VISIBLE WORKSPACE CHECK ORDINARY ISOLATION',
      }
      const ordinaryStart = await service.request<{ id: string }>('headless:start', ordinary)
      const ordinaryResult = await waitForJob(service, ordinaryStart.id)
      expect(ordinaryResult.text).toContain('require a Project Bot token')
      const unrelatedStart = await service.request<{ id: string }>('headless:start', {
        ...ordinary, projectId: unrelated.id, cwd: unrelated.primaryFolder, prompt: 'UNRELATED WORKSPACE',
      })
      await waitForJob(service, unrelatedStart.id)
      const [foreign] = await service.request<Array<{ id: string }>>('headless:list-sessions', unrelated.id)
      const bot = { ...ordinary, botConversationId: `project-bot-${owner.id}`, prompt: `QUERY PROJECT BOT build FOREIGN_ID=${foreign.id}` }
      const subdirectory = join(owner.primaryFolder, 'subdirectory')
      await mkdir(subdirectory)
      await expect(service.request('headless:start', { ...bot, cwd: subdirectory })).rejects.toThrow(/primary folder/)
      await expect(service.request('headless:start', { ...bot, projectId: unrelated.id, cwd: unrelated.primaryFolder })).rejects.toThrow(/identity/)
      await expect(service.request('headless:start', { ...bot, resume: ordinaryResult.resume })).rejects.toThrow(/does not belong/)

      await service.request('projects:memory', owner.id, {
        action: 'put', path: 'decisions/build', content: '界面编辑', expectedVersion: 0,
      })
      const withFile = { ...bot, projectFiles: [{ name: 'sample.bin', data: 'AA==' }] }
      const overlap = await Promise.allSettled([
        service.request<{ id: string }>('headless:start', withFile),
        service.request<{ id: string }>('headless:start', withFile),
      ])
      const admitted = overlap.filter((result) => result.status === 'fulfilled')
      expect(admitted).toHaveLength(1)
      expect(overlap.find((result) => result.status === 'rejected')).toMatchObject({ reason: expect.objectContaining({ message: expect.stringMatching(/already running/) }) })
      // This turn runs a series of CLI processes, including a delivery to another Bot.
      const result = await waitForJob(service, admitted[0].value.id, process.platform === 'win32' ? 90_000 : 30_000)
      expect(result, result.error).toMatchObject({ status: 'idle', botConversationId: bot.botConversationId })
      const index = JSON.parse(await readFile(join(profile, 'bot-conversations-v1.json'), 'utf8'))
      expect(index.projectBots).toEqual([bot.botConversationId])
      expect(JSON.parse(result.text)).toMatchObject({
        before: { content: '界面编辑', version: 1 },
        context: { instructions: expect.stringContaining('--depends-on'), memory: { enabled: true, strategy: 'relevant' } },
        memory: { content: '长期约定-123', version: 2 },
        recalled: false,
        restricted: true,
        hasSkill: true,
        child: { generation: 1, lastResult: 'CHILD_CREATED:child-thread' },
        reports: [
          { projectId: owner.id },
          { nextOffset: 1, rows: [expect.objectContaining({ kind: 'job' })] },
          { rows: expect.arrayContaining([expect.objectContaining({ title: expect.stringContaining('VISIBLE WORKSPACE') })]) },
          { rows: [] }, { rows: [] },
          { messages: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('VISIBLE WORKSPACE') })]) },
          { available: false },
        ],
      })
      expect(result.text).not.toContain('UNRELATED WORKSPACE')
      const { denied, sent } = JSON.parse(result.text)
      expect(denied).toBe(true)
      expect(sent.id).toMatch(/^job:/)
      expect(await waitForJob(service, sent.id.slice(4))).toMatchObject({
        resume: ordinaryResult.resume, botConversationId: ordinaryResult.botConversationId, text: 'ORIGINAL BOT RECEIVED',
      })
      const receipts = (since?: number) => service.request<{ rows: unknown[]; cursor: number; reset: boolean }>(
        'headless:list-bot-results', owner.id, owner.primaryFolder, bot.botConversationId, 0, since ?? 0,
      )
      const snapshot = await receipts()
      expect(snapshot.rows).toHaveLength(2)
      expect(snapshot.rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ source: 'bot', id: sent.id, status: 'idle', result: 'ORIGINAL BOT RECEIVED' }),
        expect.objectContaining({ source: 'agent', task: 'inspect', status: 'completed' }),
      ]))
      expect(await receipts(snapshot.cursor)).toMatchObject({ rows: [], reset: false })
      expect(await receipts(Number.MAX_SAFE_INTEGER)).toMatchObject({ rows: snapshot.rows, reset: true })
      await service.close()
      service = start()
      expect(await receipts(snapshot.cursor)).toMatchObject({ rows: snapshot.rows, reset: true })
      await expect(service.request('headless:start', { ...ordinary, role: undefined, resume: result.resume })).rejects.toThrow(/requires its authorized identity/)
      await expect(service.request('headless:start', { ...ordinary, resume: result.resume })).rejects.toThrow(/requires its authorized identity/)
      await expect(service.request('coding:send', { provider: 'codex', cwd: owner.primaryFolder, sessionId: result.resume, prompt: 'spoof' })).rejects.toThrow(/requires its authorized identity/)
      const resumed = await service.request<{ id: string }>('headless:start', { ...bot, resume: result.resume })
      const afterRestart = await waitForJob(service, resumed.id)
      expect(afterRestart).toMatchObject({ status: 'idle', botConversationId: bot.botConversationId })
      expect(JSON.parse(afterRestart.text)).toMatchObject({
        followUp: { generation: 2, lastResult: 'CHILD_RESUMED:child-thread' },
        memory: { content: '长期约定-123' }, recalled: true,
      })
      const manage = async (prompt: string) => {
        const job = await service.request<{ id: string }>('headless:start', { ...bot, resume: result.resume, prompt })
        const answer = await waitForJob(service, job.id, 90_000)
        expect(answer.status, answer.error).toBe('idle')
        return JSON.parse(answer.text)
      }
      const beforeOverview = await receipts(0)
      expect(await manage('READ PROJECT OVERVIEW')).toMatchObject({
        loaded: true, counts: { total: 2, review: 1, idle: 1, resolved: 0 },
      })
      expect((await receipts(0)).rows).toEqual(beforeOverview.rows)
      expect(await manage('CONTROL PROJECT OVERVIEW')).toMatchObject({
        paused: { paused: true }, blocked: expect.stringMatching(/paused/), stale: expect.stringMatching(/stale/),
        stop: expect.stringMatching(/controlled/), counts: { total: 2, resolved: 1 },
      })
      const { created, loaded } = await manage('MANAGE PROJECT BOT')
      expect(loaded).toBe(true)
      expect(created).toMatchObject({ agent: 'codex', name: 'Migration', model: 'm-project' })
      const original = await waitForJob(service, created.lastJobId)
      expect((await manage('READ PROJECT OVERVIEW')).rows).toContainEqual(expect.objectContaining({
        sessionId: created.id, decisionReason: 'Keep migration context',
      }))
      await service.close()
      service = start()
      const reopened = await manage('REOPEN PROJECT BOT')
      expect(reopened).toMatchObject({ blocked: true, restored: { id: created.id } })
      expect(await waitForJob(service, reopened.sent.id.slice(4))).toMatchObject({
        resume: original.resume, botConversationId: original.botConversationId, text: 'ORIGINAL BOT RECEIVED',
      })
      const memory = (action: string, fields = {}) => service.request('projects:memory', owner.id, {
        action, path: 'decisions/build', ...fields,
      })
      await expect(memory('put', { path: 'CON', content: 'invalid' })).rejects.toThrow(/Unsafe/)
      await expect(memory('put', { content: 'stale', expectedVersion: 0 })).rejects.toThrow(/conflict/)
      expect(await memory('read')).toMatchObject({ content: '长期约定-123', version: 2 })
      await memory('delete', { expectedVersion: 2 })
      expect(await memory('history')).toMatchObject({ items: [{ content: null }, { content: '长期约定-123' }, { content: '界面编辑' }] })
      await memory('restore', { version: 2, expectedVersion: 3 })
      expect(await memory('read')).toMatchObject({ content: '长期约定-123' })
      await expect(service.request('projects:memory', unrelated.id, { action: 'read', path: 'decisions/build' }))
        .rejects.toThrow(/not found/)
      const shared = await service.request<{ id: string }>('headless:start', {
        ...ordinary, resume: ordinaryResult.resume, prompt: 'CHECK SHARED MEMORY build',
      })
      expect(JSON.parse((await waitForJob(service, shared.id)).text)).toEqual({ denied: true, recalled: true })
      const settings = { enabled: false, managerBudget: 300, botBudget: 0, strategy: 'recent' }
      await service.request('projects:memory', owner.id, { action: 'configure', ...settings })
      expect(await manage('CHECK DISABLED CONTEXT build')).toEqual({ read: true, write: true, settings, recalled: false })
      expect(await memory('read')).toMatchObject({ content: '长期约定-123', version: 4 })
    } finally {
      await service.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
    }
  }, process.platform === 'win32' ? 180_000 : 90_000)

  it('validates and forwards a provider handoff through headless:start', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-bot-process-handoff-'))
    const profile = join(root, 'profile')
    let service: WorkbenchProcess | undefined
    try {
      await mkdir(profile)
      const sidecars = await buildSidecars(root)
      await configureCodex(profile)
      const start = () => new WorkbenchProcess(spawn(process.execPath, [sidecars.service, profile, root, '--live-cli-ui'], {
        env: workbenchEnv(),
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      }))
      service = start()
      const [project] = await service.request<Array<{ id: string; primaryFolder: string }>>('projects:list-initial', 'codex', true, 1)
      await service.close()
      service = undefined
      await writeFile(join(project.primaryFolder, 'app-server'), fakeCodex)
      const conversationId = 'existing-bot-conversation'
      const indexPath = join(profile, 'bot-conversations-v1.json')
      await new BotConversationIndex(indexPath).bind('claude', 'source-session', project.id, project.primaryFolder, conversationId)

      service = start()
      const options = {
        pluginId: 'codex', projectId: project.id, cwd: project.primaryFolder,
        prompt: 'Continue the Bot task', role: 'bot', botConversationId: conversationId,
      }
      await expect(service.request('headless:start', { ...options, botHandoffFrom: 'unknown' }))
        .rejects.toThrow('Invalid Bot handoff provider')
      const job = await service.request<{ id: string; botConversationId: string; resume: string }>(
        'headless:start', { ...options, botHandoffFrom: 'claude' },
      )
      expect(job.botConversationId).toBe(conversationId)
      expect(job.resume).toBeTruthy()
      expect(job.resume).not.toBe('source-session')
      expect(await waitForJob(service, job.id)).toMatchObject({ status: 'idle', botConversationId: conversationId })
      await expect(new BotConversationIndex(indexPath).find('codex', job.resume, project.primaryFolder, project.id))
        .resolves.toBe(conversationId)
    } finally {
      await service?.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  }, 90_000)

  it('passes the native input ID through the workbench and records CLI deferral', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-bot-process-resume-'))
    const profile = join(root, 'profile')
    await mkdir(profile)
    const sidecars = await buildSidecars(root)
    await configureCodex(profile)
    let service: WorkbenchProcess | undefined
    try {
      const start = () => new WorkbenchProcess(spawn(process.execPath, [sidecars.service, profile, root, '--live-cli-ui'], {
        env: workbenchEnv(),
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      }))
      service = start()
      const [project] = await service.request<Array<{ id: string; primaryFolder: string }>>('projects:list-initial', 'codex', true, 1)
      await writeFile(join(project.primaryFolder, 'app-server'), fakeCodex)

      const first = await service.request<{ id: string }>('headless:start', {
        pluginId: 'codex', projectId: project.id, cwd: project.primaryFolder,
        prompt: 'TRACK NATIVE RECEIPT', role: 'bot', botConversationId: 'process-conversation',
      })
      const host = service
      await vi.waitFor(async () => {
        expect(await host.request('headless:steer', first.id, 'independent', [], 'tracked-input')).toBe(true)
      }, { timeout: 15_000, interval: 100 })
      const result = await waitForJob(host, first.id)
      expect(result).toMatchObject({ status: 'idle', deferredInputIds: ['tracked-input'] })
      expect(JSON.parse(result.text)).toEqual({ id: 'tracked-input', preview: 'independent', nativeSteered: true })
    } finally {
      await service?.close()
      await rm(root, { recursive: true, force: true })
    }
  }, 60_000)

  it.each(['Bot', 'Agent'])('restores the main %s history and resumes its named Codex child through the bundled CLI', async (entry) => {
    const bot = entry === 'Bot'
    const root = await mkdtemp(join(tmpdir(), 'aio-bot-process-resume-'))
    const profile = join(root, 'profile')
    await mkdir(profile)
    // The extensionless fake app-server must also work when TEMP is inside an ESM checkout.
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'commonjs' }))
    const packaged = process.env.AIO_TEST_AGENT_SIDECAR
    const sidecars = packaged ? { service: join(packaged, 'workbench-service.cjs') } : await buildSidecars(root)
    const node = packaged ? join(packaged, process.platform === 'win32' ? 'node.exe' : 'node') : process.execPath
    await configureCodex(profile)
    let service: WorkbenchProcess | undefined
    try {
      const start = () => new WorkbenchProcess(spawn(node, [sidecars.service, profile, root, '--live-cli-ui'], {
        env: workbenchEnv(),
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      }))
      service = start()
      const [project] = await service.request<Array<{ id: string; primaryFolder: string }>>('projects:list-initial', 'codex', true, 1)
      await writeFile(join(project.primaryFolder, 'app-server'), fakeCodex)

      const direct = await service.request<{ id: string }>('headless:start', {
        pluginId: 'codex', projectId: project.id, cwd: project.primaryFolder, prompt: 'DIRECT WORKSPACE REQUEST',
        ...(bot ? { role: 'bot' } : {}),
      })
      const result = await waitForJob(service, direct.id)
      expect(result.text, result.error).toBe(entry + ' direct 0')
      const first = await service.request<{ id: string }>('headless:start', {
        pluginId: 'codex', projectId: project.id, cwd: project.primaryFolder,
        resume: result.resume,
        ...(bot ? { prompt: 'FIRST BOT TURN', role: 'bot', botConversationId: result.botConversationId } : { prompt: 'FIRST WORKSPACE AGENT TURN' }),
      })
      const firstResult = await waitForJob(service, first.id)
      expect(firstResult.status, firstResult.error).toBe(bot ? 'idle' : 'completed')
      expect(firstResult.text).toContain('CHILD_CREATED:child-thread')
      expect(firstResult.resume).toBeTruthy()
      expect(Boolean(firstResult.botConversationId)).toBe(bot)
      const namedState = JSON.parse(await readFile(join(profile, 'named-bot-tasks-v1.json'), 'utf8')) as { tasks: Array<{ task: string; resume?: string }> }
      expect(namedState.tasks.find(({ task }) => task === 'persistent-child')?.resume).toBe('child-thread')
      await service.close()
      service = undefined

      service = start()
      const sessions = await service.request<Array<{ resume?: string; botConversationId?: string }>>('headless:list-sessions', project.id)
      const restored = sessions.find(row => row.resume === firstResult.resume)
      expect(restored?.botConversationId).toBe(firstResult.botConversationId)
      expect(restored?.resume).toBe(firstResult.resume)
      const second = await service.request<{ id: string }>('headless:start', {
        pluginId: 'codex', projectId: project.id, cwd: project.primaryFolder,
        resume: restored?.resume,
        ...(bot ? { prompt: 'SECOND BOT TURN', role: 'bot', botConversationId: firstResult.botConversationId } : { prompt: 'SECOND WORKSPACE AGENT TURN' }),
      })
      const secondResult = await waitForJob(service, second.id)
      expect(secondResult.status, secondResult.error).toBe(bot ? 'idle' : 'completed')
      expect(secondResult.text).toContain('CHILD_RESUMED:child-thread')
    } finally {
      await service?.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  }, 90_000)

  it('recovers a checkpointed child after a process-tree kill without silently repeating its interrupted turn', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-bot-process-checkpoint-'))
    const profile = join(root, 'profile')
    const phaseFile = join(root, 'phase.txt')
    const invocationFile = join(root, 'invocations.txt')
    await mkdir(profile)
    const sidecars = await buildSidecars(root)
    await configureCodex(profile)
    let service: WorkbenchProcess | undefined
    try {
      const start = () => new WorkbenchProcess(spawn(process.execPath, [sidecars.service, profile, root, '--live-cli-ui'], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        env: { ...workbenchEnv(), AIO_TEST_BLOCK_MODE: 'after-native', AIO_TEST_PHASE_FILE: phaseFile, AIO_TEST_INVOCATION_FILE: invocationFile },
      }))
      service = start()
      const [project] = await service.request<Array<{ id: string; primaryFolder: string }>>('projects:list-initial', 'codex', true, 1)
      await writeFile(join(project.primaryFolder, 'app-server'), fakeCodex)
      const interrupted = await service.request<{ id: string; botConversationId: string }>('headless:start', {
        pluginId: 'codex', projectId: project.id, cwd: project.primaryFolder,
        prompt: 'KILL BOT TURN', role: 'bot', botConversationId: 'checkpoint-conversation',
      })
      await waitForFile(phaseFile)
      const beforeKill = JSON.parse(await readFile(join(profile, 'named-bot-tasks-v1.json'), 'utf8')) as { tasks: Array<{ task: string; status: string; resume?: string }> }
      expect(beforeKill.tasks.find(({ task }) => task === 'interrupted-child')).toMatchObject({ status: 'running', resume: 'child-thread' })
      await service.forceKill()
      service = undefined

      service = start()
      const inspected = await service.request<{ id: string }>('headless:start', {
        pluginId: 'codex', projectId: project.id, cwd: project.primaryFolder,
        prompt: 'INSPECT KILLED TASK', role: 'bot', botConversationId: interrupted.botConversationId,
      })
      const inspection = await waitForJob(service, inspected.id)
      expect(inspection.status).toBe('idle')
      expect(JSON.parse(inspection.text).tasks).toContainEqual(expect.objectContaining({
        task: 'interrupted-child', agent: 'codex', status: 'failed', generation: 1,
        error: 'AIO stopped while this task was running',
      }))
      expect((await readFile(invocationFile, 'utf8').then((text) => text.match(/hang-before-result/g)?.length))).toBe(1)

      const recovered = await service.request<{ id: string }>('headless:start', {
        pluginId: 'codex', projectId: project.id, cwd: project.primaryFolder,
        prompt: 'RECOVER KILLED TASK', resume: inspection.resume, role: 'bot', botConversationId: interrupted.botConversationId,
      })
      const result = await waitForJob(service, recovered.id)
      expect(result).toMatchObject({ status: 'idle' })
      expect(result.text).toContain('CHILD_RESUMED:child-thread')
      const invocations = await readFile(invocationFile, 'utf8')
      expect(invocations.match(/hang-before-result/g)?.length).toBe(1)
      expect(invocations.match(/recall-secret/g)?.length).toBe(1)
    } finally {
      await service?.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  }, 90_000)

  it('marks a killed pre-checkpoint child failed and refuses to replay it as a continuation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-bot-process-unknown-'))
    const profile = join(root, 'profile')
    const phaseFile = join(root, 'phase.txt')
    await mkdir(profile)
    const sidecars = await buildSidecars(root)
    await configureCodex(profile)
    let service: WorkbenchProcess | undefined
    try {
      const start = () => new WorkbenchProcess(spawn(process.execPath, [sidecars.service, profile, root, '--live-cli-ui'], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        env: { ...workbenchEnv(), AIO_TEST_BLOCK_MODE: 'before-native', AIO_TEST_PHASE_FILE: phaseFile },
      }))
      service = start()
      const [project] = await service.request<Array<{ id: string; primaryFolder: string }>>('projects:list-initial', 'codex', true, 1)
      await writeFile(join(project.primaryFolder, 'app-server'), fakeCodex)
      const interrupted = await service.request<{ id: string; botConversationId: string }>('headless:start', {
        pluginId: 'codex', projectId: project.id, cwd: project.primaryFolder,
        prompt: 'KILL BOT TURN', role: 'bot', botConversationId: 'unknown-conversation',
      })
      await waitForFile(phaseFile)
      const beforeKill = JSON.parse(await readFile(join(profile, 'named-bot-tasks-v1.json'), 'utf8')) as { tasks: Array<{ task: string; status: string; resume?: string }> }
      expect(beforeKill.tasks.find(({ task }) => task === 'interrupted-child')).toMatchObject({ status: 'running' })
      expect(beforeKill.tasks.find(({ task }) => task === 'interrupted-child')).not.toHaveProperty('resume')
      await service.forceKill()
      service = undefined

      service = start()
      const inspected = await service.request<{ id: string }>('headless:start', {
        pluginId: 'codex', projectId: project.id, cwd: project.primaryFolder,
        prompt: 'INSPECT KILLED TASK', role: 'bot', botConversationId: interrupted.botConversationId,
      })
      const inspection = await waitForJob(service, inspected.id)
      expect(inspection.status).toBe('idle')
      expect(JSON.parse(inspection.text)).toMatchObject({
        tasks: [{ task: 'interrupted-child', status: 'failed', error: 'AIO stopped while this task was running' }],
      })
      const retried = await service.request<{ id: string }>('headless:start', {
        pluginId: 'codex', projectId: project.id, cwd: project.primaryFolder,
        prompt: 'TRY UNKNOWN TASK', resume: inspection.resume, role: 'bot', botConversationId: interrupted.botConversationId,
      })
      const result = await waitForJob(service, retried.id)
      expect(result.status).toBe('failed')
      expect(result.text + (result.error ?? '')).toContain('no saved continuation point')
    } finally {
      await service?.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  }, 90_000)

  it('runs isolated Bot conversations across two authorized projects with observable overlap and persisted mappings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-bot-process-projects-'))
    const profile = join(root, 'profile')
    const overlapFile = join(root, 'overlap')
    const secondDirectory = join(root, 'second-project')
    await mkdir(profile)
    await mkdir(secondDirectory)
    const sidecars = await buildSidecars(root)
    await configureCodex(profile)
    let service: WorkbenchProcess | undefined
    try {
      const start = () => new WorkbenchProcess(spawn(process.execPath, [sidecars.service, profile, root, '--live-cli-ui'], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        env: { ...workbenchEnv(), AIO_TEST_OVERLAP_FILE: overlapFile },
      }))
      service = start()
      const [firstProject] = await service.request<Array<{ id: string; primaryFolder: string }>>('projects:list-initial', 'codex', true, 1)
      const secondProject = await service.request<{ id: string; primaryFolder: string }>('projects:add-selected', secondDirectory)
      await Promise.all([
        writeFile(join(firstProject.primaryFolder, 'app-server'), fakeCodex),
        writeFile(join(secondProject.primaryFolder, 'app-server'), fakeCodex),
      ])
      const runWave = async (left: 'SLOW' | 'FAST', right: 'SLOW' | 'FAST', wave: number) => {
        const [leftStarted, rightStarted] = await Promise.all([
          service!.request<{ id: string }>('headless:start', {
            pluginId: 'codex', projectId: firstProject.id, cwd: firstProject.primaryFolder,
            prompt: `OVERLAP ${left} P1_W${wave}`, role: 'bot', botConversationId: `p1-wave-${wave}`,
          }),
          service!.request<{ id: string }>('headless:start', {
            pluginId: 'codex', projectId: secondProject.id, cwd: secondProject.primaryFolder,
            prompt: `OVERLAP ${right} P2_W${wave}`, role: 'bot', botConversationId: `p2-wave-${wave}`,
          }),
        ])
        return Promise.all([waitForJob(service!, leftStarted.id), waitForJob(service!, rightStarted.id)])
      }
      const jobs = [...await runWave('SLOW', 'FAST', 1), ...await runWave('FAST', 'SLOW', 2)]
      expect(jobs.map(({ id }) => id)).toHaveLength(new Set(jobs.map(({ id }) => id)).size)
      expect(jobs.filter(({ projectId }) => projectId === firstProject.id)).toHaveLength(2)
      expect(jobs.filter(({ projectId }) => projectId === secondProject.id)).toHaveLength(2)
      expect(jobs.filter(({ cwd }) => cwd === firstProject.primaryFolder)).toHaveLength(2)
      expect(jobs.filter(({ cwd }) => cwd === secondProject.primaryFolder)).toHaveLength(2)
      expect(new Set(jobs.map(({ botConversationId }) => botConversationId)).size).toBe(4)
      expect(new Set(jobs.map(({ resume }) => resume)).size).toBe(4)

      for (const job of jobs) expect(job.status, job.error).toBe('idle')
      for (const wave of [1, 2]) {
        const time = async (project: number, phase: 'start' | 'end') =>
          Number(await readFile(`${overlapFile}.P${project}_W${wave}.${phase}`, 'utf8'))
        expect(Math.max(await time(1, 'start'), await time(2, 'start')))
          .toBeLessThan(Math.min(await time(1, 'end'), await time(2, 'end')))
      }
      await service.close()
      service = start()
      const firstHistory = await service.request<Array<{ projectId?: string; cwd: string; botConversationId?: string }>>('headless:list-sessions', firstProject.id)
      const secondHistory = await service.request<Array<{ projectId?: string; cwd: string; botConversationId?: string }>>('headless:list-sessions', secondProject.id)
      expect(firstHistory).toHaveLength(2)
      expect(secondHistory).toHaveLength(2)
      expect(firstHistory.every(({ projectId, cwd }) => projectId === firstProject.id && cwd === firstProject.primaryFolder)).toBe(true)
      expect(secondHistory.every(({ projectId, cwd }) => projectId === secondProject.id && cwd === secondProject.primaryFolder)).toBe(true)
      expect(new Set([...firstHistory, ...secondHistory].map(({ botConversationId }) => botConversationId)).size).toBe(4)
    } finally {
      await service?.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  }, 90_000)
})
