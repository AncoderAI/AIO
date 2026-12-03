import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { expect, it } from 'vitest'
import { AgentRpcManager } from '../../electron/main/agent-rpc/manager'
import { TerminalService, type TerminalOwner } from '../../electron/main/terminal'
import { codingCliAdapter } from '../../research/tauri-spike/cli-plugins/adapters'
import { createBotClient } from '../../research/tauri-spike/bot-cli'
import { BotControlService } from '../../research/tauri-spike/bot-control'
import { OmpHeadlessExecution } from '../../research/tauri-spike/cli-plugins/omp/headless'
import { runOmpQueueTask } from '../../research/tauri-spike/cli-plugins/omp/queue-runner'
import { systemProxyEnvironment } from '../../research/tauri-spike/system-proxy'

// Set AIO_TERMINAL_REPLAY_QUEUE to a historical queue JSON and set
// AIO_TERMINAL_REPLAY_CODEX / AIO_TERMINAL_REPLAY_OMP to absolute native executables.
const queueFile = process.env.AIO_TERMINAL_REPLAY_QUEUE
const agents = [
  ['codex', process.env.AIO_TERMINAL_REPLAY_CODEX],
  ['omp', process.env.AIO_TERMINAL_REPLAY_OMP],
] as const
const sidecar = resolve(process.env.AIO_TERMINAL_REPLAY_SIDECAR ?? 'research/tauri-spike/sidecar')
const reply = 'AIO-LAUNCH-READY'
const prompt = 'For this startup test, reply with exactly AIO-LAUNCH-READY. Do not use tools or modify any files.'
const systemPrompt = 'You are a worker terminal owned by an AIO Bot. Complete the bounded task sent to this terminal. Report meaningful progress, blockers, and completion by running the controller named by AIO_BOT_NODE and AIO_BOT_CLI with the report command. For multiline reports, redirect a UTF-8 file into report <status> --stdin so the shell does not parse the report text. Never print or disclose AIO_BOT_CAPABILITY.'

function safeErrorLines(value: string): string[] {
  return stripVTControlCharacters(value).split(/[\r\n]+/)
    .filter(line => /\b(error|panic|failed|denied|reject|sandbox|input|tty|terminal|workspace|trust|argument|console|SQLiteError|SQLITE_CANTOPEN)\b|unable to open database|local database/i.test(line))
    .slice(-10).map(line => line
      .replace(/https?:\/\/\S+/g, '<url>')
      .replace(/(?:bearer\s+\S+|(?:api[_ -]?key|token|authorization)\s*[:=]\s*\S+)/gi, '<redacted>')
      .replace(/\b(?:sk|ghp|github_pat|xox[baprs])[-_][a-z\d_-]+\b/gi, '<redacted>')
      .trim().slice(0, 400))
}

const ompExecutable = process.env.AIO_TERMINAL_REPLAY_OMP
for (const [agent, executable] of agents) {
  it.skipIf(process.platform !== 'win32' || !queueFile || !executable)(`reproduces ${agent} queue exit code 1 when the worker cannot open its database`, async () => {
    const historical = JSON.parse(await readFile(queueFile!, 'utf8')) as {
      tasks: Array<{ agent: string; workspace?: { cwd: string } }>
    }
    const source = historical.tasks.find(task => task.agent === agent)?.workspace?.cwd
    if (!source || !isAbsolute(source)) throw new Error('The replay requires the original worker worktree')
    const cwd = await realpath(source)
    const host = await realpath(join(sidecar, 'aio-terminal-host.exe'))
    const tempRoot = await realpath(tmpdir())
    const directory = await mkdtemp(join(tempRoot, 'aio-worker-db-repro-'))
    const adapter = codingCliAdapter(agent)
    const terminal = new TerminalService(async path => path, () => '', undefined, host)
    let output = ''
    let exitCode: number | undefined
    const owner: TerminalOwner = {
      id: 1, isDestroyed: () => false,
      send(channel, event) {
        if (channel === 'terminal:data' && 'data' in event) output = (output + event.data).slice(-24 * 1024)
        if (channel === 'terminal:exit' && 'exitCode' in event) {
          exitCode = event.exitCode
          service.onTerminalExit(event)
        }
      },
    }
    const agentDir = join(directory, 'agent')
    const service = new BotControlService({
      create: async ({ environment, initialPrompt }) => terminal.create(owner, { cwd }, {
        executable: executable!, label: adapter.label, agent, interaction: adapter.interaction, diagnoseCodexStartup: agent === 'codex',
        args: [...adapter.launch({ fresh: true, restoring: false }).args, ...adapter.workerArgs({ systemPrompt, initialPrompt })],
        env: { ...environment, ...(agent === 'omp' ? { OMP_PROFILE: '', PI_CODING_AGENT_DIR: agentDir } : { CODEX_HOME: agentDir }) },
      }),
      submit: (id, data) => terminal.submitTask(owner, id, data),
      kill: id => terminal.kill(owner, id),
    }, {
      directory: join(directory, 'queues'),
      createWorkspace: async () => ({ cwd, projectId: 'historical-worktree' }),
    })
    try {
      // The isolated path exists but cannot be opened as a SQLite file.
      await mkdir(join(agentDir, agent === 'omp' ? 'agent.db' : 'state_5.sqlite'), { recursive: true })
      const bot = createBotClient((await service.prepare(cwd, 'replay-project')).env)
      const id = 'worker-db-repro'
      await bot.queueStart(id, { tasks: [{ id: agent, agent, workflow: 'single', prompt }] })
      await bot.queueWait(id, 15_000)
      const task = await bot.queueStatus(id, agent)
      const evidence = { agent, exitCode, queueStatus: task.status, queueSummary: task.summary, errors: safeErrorLines(output) }
      process.stdout.write(JSON.stringify(evidence) + '\n')
      expect(exitCode).toBe(1)
      expect(evidence.errors.join('\n')).toMatch(/SQLITE_CANTOPEN|unable to open database|local database appears to be damaged/i)
      expect(task.status).toBe('failed')
      if (agent === 'codex') {
        expect(task.summary).toContain('Codex could not open its local state database')
        expect(task.summary).not.toContain(agentDir)
      }
    } finally {
      await service.stop()
      await terminal.killAll()
      if (dirname(directory) === tempRoot && await realpath(directory) === directory) {
        await rm(directory, { recursive: true, force: true })
      }
    }
  }, 30_000)
}

it.skipIf(process.platform !== 'win32' || !queueFile || !ompExecutable)('settles the real OMP RPC queue with final text or a database diagnosis', async () => {
  const historical = JSON.parse(await readFile(queueFile!, 'utf8')) as {
    tasks: Array<{ agent: string; workspace?: { cwd: string } }>
  }
  const source = historical.tasks.find(task => task.agent === 'omp')?.workspace?.cwd
  if (!source || !isAbsolute(source)) throw new Error('The replay requires the original OMP worktree')
  const cwd = await realpath(source)
  const tempRoot = await realpath(tmpdir())
  const directory = await mkdtemp(join(tempRoot, 'aio-omp-headless-replay-'))
  const agents = new AgentRpcManager(ompExecutable!, async path => path, async path => path)
  const execution = new OmpHeadlessExecution({
    smoke: false, agents, requireSessionPath: async path => path, publishText: () => undefined,
  })
  let blockedDb: string | undefined
  const noTerminal = async () => { throw new Error('OMP queue attempted to use a terminal') }
  const service = new BotControlService({ create: noTerminal, submit: noTerminal, kill: noTerminal }, {
    directory: join(directory, 'queues'),
    createWorkspace: async () => ({ cwd, projectId: 'historical-worktree' }),
    runOmp: task => runOmpQueueTask(execution, {
      ...task, environment: { ...task.environment, ...(blockedDb ? { OMP_PROFILE: '', PI_CODING_AGENT_DIR: blockedDb } : {}) },
    }),
  })
  try {
    const bot = createBotClient((await service.prepare(cwd, 'replay-project')).env)
    const check = async (id: string) => {
      await bot.queueStart(id, { tasks: [{ id: 'omp', agent: 'omp', workflow: 'single', prompt }] })
      await bot.queueWait(id, 40_000)
      const { status, summary } = await bot.queueStatus(id, 'omp')
      process.stdout.write(JSON.stringify({ id, status, ready: typeof summary === 'string' && summary.includes(reply),
        databaseDiagnosis: typeof summary === 'string' && summary.includes('SQLITE_CANTOPEN') }) + '\n')
      return { status, summary }
    }
    expect(await check('omp-headless-ready')).toMatchObject({ status: 'completed', summary: expect.stringContaining(reply) })
    blockedDb = join(directory, 'agent')
    await mkdir(join(blockedDb, 'agent.db'), { recursive: true })
    expect(await check('omp-headless-db-error')).toMatchObject({
      status: 'failed', summary: expect.stringContaining('SQLITE_CANTOPEN'),
    })
  } finally {
    await service.stop()
    await agents.stopAll()
    if (dirname(directory) === tempRoot && await realpath(directory) === directory) {
      await rm(directory, { recursive: true, force: true })
    }
  }
}, 90_000)

function codexEvents(output: string): Array<{ type?: string; message?: string; error?: { message?: string } }> {
  return output.split(/\r?\n/).flatMap(line => {
    if (!line.startsWith('{')) return []
    try { return [JSON.parse(line)] } catch { return [] }
  })
}

for (const [agent, executable] of agents) {
  it.skipIf(process.platform !== 'win32' || !queueFile || !executable)(`compares ${agent} under the AIO ConPTY host and direct CLI in the same worktree`, async () => {
    expect(isAbsolute(executable!)).toBe(true)
    const queue = JSON.parse(await readFile(queueFile!, 'utf8')) as {
      tasks: Array<{ agent: string; workspace?: { cwd: string } }>
    }
    const task = queue.tasks.find(entry => entry.agent === agent)
    if (!task?.workspace || !isAbsolute(task.workspace.cwd)) throw new Error('The queue must contain the worker’s absolute worktree')
    const cwd = await realpath(task.workspace.cwd)
    const terminalHost = await realpath(resolve(sidecar, 'aio-terminal-host.exe'))
    const adapter = codingCliAdapter(agent)
    const launch = adapter.launch({ restoring: false, fresh: true })
    const terminal = new TerminalService(async path => path, () => '', undefined, terminalHost)
    let output = ''
    let exitCode: number | undefined
    let submitError: string | undefined
    let ready = false
    const start = performance.now()
    const owner: TerminalOwner = {
      id: 1, isDestroyed: () => false,
      send(channel, value) {
        if (channel === 'terminal:data' && 'data' in value) output = (output + value.data).slice(-24 * 1024)
        if (channel === 'terminal:exit' && 'exitCode' in value) exitCode = value.exitCode
      },
    }
    let receivedReply = false
    let launchExitCode: number | undefined
    try {
      const { terminalId } = await terminal.create(owner, { cwd }, {
        executable: executable!, agent, label: adapter.label,
        args: [...launch.args, ...adapter.workerArgs({ systemPrompt, ...(agent === 'codex' ? { initialPrompt: prompt } : {}) })],
        interaction: adapter.interaction,
        env: {
          ...(agent === 'codex' ? systemProxyEnvironment() : undefined),
          AIO_BOT_NODE: resolve(sidecar, 'node.exe'), AIO_BOT_CLI: resolve(sidecar, 'aio-bot-cli.cjs'),
          AIO_BOT_API_URL: 'http://127.0.0.1:1', AIO_BOT_CAPABILITY: 'startup-test-placeholder',
        },
      })
      if (agent === 'omp') {
        await terminal.submitTask(owner, terminalId, prompt).then(
          () => { ready = true }, error => { submitError = String(error) },
        )
      }
      while (exitCode === undefined && performance.now() - start < 20_000) {
        const text = stripVTControlCharacters(output)
        ready ||= adapter.interaction?.readyTexts.some(marker => text.includes(marker)) ?? false
        receivedReply = text.split(/[\r\n]+/).some(line => line.trim() === reply)
        if (receivedReply || ready) {
          await delay(2_000)
          break
        }
        await delay(100)
      }
    } catch (error) {
      submitError = String(error)
    } finally {
      launchExitCode = exitCode
      await terminal.killAll()
    }
    const directArgs = agent === 'codex' ? ['exec', '--json', '-s', 'read-only', prompt] : ['-p', '--no-session', prompt]
    const direct = await new Promise<{ code: string | number; started: boolean; matched: boolean; errors: string[] }>(resolveProbe => {
      const child = execFile(executable!, directArgs, { cwd, timeout: 45_000, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        const events = agent === 'codex' ? codexEvents(stdout) : []
        const errors = events.filter(event => event.type === 'turn.failed' || event.type === 'error')
          .map(event => 'error: ' + (event.error?.message ?? event.message ?? 'unspecified'))
        resolveProbe({
          code: error?.code ?? (error ? 'timed-out-or-terminated' : 0),
          started: agent === 'codex' ? events.some(event => event.type === 'thread.started') : stdout.includes(reply),
          matched: stdout.includes(reply),
          errors: safeErrorLines([...errors, stderr].join('\n')),
        })
      })
      child.stdin?.end()
    })
    const evidence = {
      agent, cwd, aio: { ready, receivedReply, exitCode: launchExitCode, submitError: submitError ? safeErrorLines(submitError) : undefined, errors: safeErrorLines(output) },
      direct,
    }
    process.stdout.write(JSON.stringify(evidence) + '\n')
    expect(launchExitCode, JSON.stringify(evidence)).toBeUndefined()
    expect(direct.started, JSON.stringify(evidence)).toBe(true)
    expect(ready || receivedReply, JSON.stringify(evidence)).toBe(true)
  }, 100_000)
}
