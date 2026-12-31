import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Readable } from 'node:stream'
import { expect, it } from 'vitest'
import { GatewayAgentConfig } from '../../research/tauri-spike/gateway/gateway-agent-config'
import { OmpTerminalModelSwitch } from '../../research/tauri-spike/cli-plugins/omp/omp-terminal-model-switch'
import { detectPi, piAdapter, runPi } from '../../research/tauri-spike/cli-plugins/pi/adapter'
import { createBotClient, runBotCli } from '../../research/tauri-spike/bots/bot-cli'
import { BotControlService } from '../../research/tauri-spike/bots/bot-control'
import { NamedBotTaskService, type NamedBotTaskRunner } from '../../research/tauri-spike/bots/named-bot-tasks'
import { TerminalService, type TerminalOwner } from '../../electron/main/terminal'
import type { LlmGatewayConfig, LlmGatewayStatus } from '../../src/types/api'

it.runIf(process.env.AIO_RUN_PI_GATEWAY === '1')('uses PI gateway models in RPC and switches a running PI terminal', async () => {
  const executable = await detectPi()
  if (!executable) throw new Error('PI installation was not found')
  const root = await mkdtemp(join(tmpdir(), 'aio-pi-model-switch-'))
  const agentDir = join(root, 'agent')
  const requested: string[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    if (request.method !== 'POST') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: 'list', data: [] }))
      return
    }
    const { model, messages } = JSON.parse(Buffer.concat(chunks).toString())
    if (JSON.stringify(messages)?.includes('verify PI')) requested.push(model)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const packet = (delta: object, stop: string | null) => JSON.stringify({
      id: 'pi-fixture', object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta, finish_reason: stop }],
    })
    response.write('data: ' + packet({ role: 'assistant', content: 'fixture reply' }, null) + '\n\n')
    response.write('data: ' + packet({}, 'stop') + '\n\n')
    response.end('data: [DONE]\n\n')
  })
  await new Promise<void>((ready, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', ready) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('PI fixture did not bind')
  const url = 'http://127.0.0.1:' + address.port
  const config: LlmGatewayConfig = {
    upstreams: [{ id: 'local', baseURL: url + '/v1', driver: 'openai-compatible' }],
    routes: { 'pi-route-a': [{ provider: 'local', model: 'model-a' }] },
  }
  const gateway = new GatewayAgentConfig({
    appDataPath: root, home: root, env: { PI_CODING_AGENT_DIR: agentDir },
    connection: async () => ({
      config, status: { phase: 'running', url } as LlmGatewayStatus,
      token: { tokenEnv: 'TEST_ONLY', source: 'environment', value: 'loopback-fixture' },
    }),
  })
  const source = await readFile(resolve('research/tauri-spike/cli-plugins/omp/model-switch-extension.mjs'), 'utf8')
  const channel = await OmpTerminalModelSwitch.create(source, 'pi')
  const terminals = new TerminalService(async (path) => path, () => process.execPath)
  let output = ''
  const owner: TerminalOwner = {
    id: 1, isDestroyed: () => false,
    send: (_event, payload) => { if ('data' in payload) output = (output + payload.data).slice(-3000) },
  }
  const env = { PI_CODING_AGENT_DIR: agentDir, NO_PROXY: '127.0.0.1,localhost' }
  try {
    await expect(gateway.apply('pi', 'pi-route-a')).resolves.toMatchObject({ pi: { applied: true, model: 'pi-route-a' } })
    const sessionDirectory = join(root, 'terminal-sessions')
    await mkdir(sessionDirectory)
    const launch = piAdapter.launch({ sessionDirectory, restoring: false, model: 'magpie/pi-route-a' })
    const switches = [...launch.args, '--extension', channel.extension]
    const useNode = /\.[cm]?js$/i.test(executable)
    const terminal = await terminals.create(owner, { cwd: root, cols: 120, rows: 38 }, {
      executable: useNode ? process.execPath : executable,
      args: useNode ? [executable, ...switches] : switches,
      label: 'PI', agent: 'pi', interaction: piAdapter.interaction,
      env: { ...env, AIO_OMP_MODEL_SWITCH_DIR: channel.directory },
    })
    await expect.poll(() => readFile(join(channel.directory, 'ready')).then(() => true, () => false), { timeout: 12_000 }).toBe(true)
    config.routes['pi-route-b'] = [{ provider: 'local', model: 'model-b' }]
    await gateway.apply('pi', 'pi-route-b')
    await channel.switchTo('pi-route-b')
    terminals.input(owner, terminal.terminalId, 'verify PI terminal')
    await delay(150)
    terminals.input(owner, terminal.terminalId, '\r')
    await expect.poll(() => [...new Set(requested)], { timeout: 12_000 }).toEqual(['pi-route-b'])
    requested.length = 0
    const firstTurn = await runPi({
      executable, cwd: root, prompt: 'verify PI headless', model: 'magpie/pi-route-a', environment: env,
      signal: new AbortController().signal, onDelta: () => undefined,
    })
    expect([...new Set(requested)]).toEqual(['pi-route-a'])
    requested.length = 0
    const nextTurn = await runPi({
      executable, cwd: root, prompt: 'verify PI headless second', model: 'magpie/pi-route-b',
      nativeId: firstTurn.nativeId, environment: env, signal: new AbortController().signal, onDelta: () => undefined,
    })
    expect(nextTurn.nativeId).toBe(firstTurn.nativeId)
    expect([...new Set(requested)]).toEqual(['pi-route-b'])

    const resumeIds: string[] = []
    const runNamedPi: NamedBotTaskRunner = async (turn) => {
      const result = await runPi({
        executable, cwd: turn.cwd, prompt: turn.prompt, model: turn.model,
        nativeId: turn.resume, environment: { ...turn.environment, ...env }, signal: turn.signal, onDelta: () => undefined,
      })
      resumeIds.push(result.nativeId)
      return { text: result.text, resume: result.nativeId }
    }
    const unused: NamedBotTaskRunner = async () => { throw new Error('Unexpected runner') }
    const makeBot = async () => {
      const tasks = new NamedBotTaskService(join(root, 'tasks.json'), {
        omp: unused, codex: unused, claude: unused, 'grok-build': unused, pi: runNamedPi,
      })
      const control = new BotControlService({
        create: async () => { throw new Error('Unexpected interactive terminal') },
        submit: async () => { throw new Error('Unexpected interactive input') },
        kill: async () => false,
      }, {
        directory: root, createWorkspace: async () => { throw new Error('Unexpected worktree') }, namedTasks: tasks,
        catalog: {
          listAgents: async () => [{ id: 'pi', label: 'PI', ready: true }],
          listModels: async () => [{ id: 'magpie/pi-route-a', label: 'Route A' }],
        },
      })
      const { env: botEnv } = await control.prepare(root, undefined, 'pi-fixture')
      return { control, bot: createBotClient(botEnv), env: botEnv }
    }
    requested.length = 0
    const firstBot = await makeBot()
    try {
      const plan = { tasks: [{ task: 'inspect', agent: 'pi', prompt: 'verify PI named first', model: 'magpie/pi-route-a' }] }
      const receipt = await runBotCli(['task-plan', '--stdin', '--json'], firstBot.env, Readable.from([JSON.stringify(plan)]))
      expect(JSON.parse(receipt)).toMatchObject({ status: 'started', tasks: [{ task: 'inspect', model: 'magpie/pi-route-a' }] })
      const result = await runBotCli(['task-wait', 'inspect', '--json'], firstBot.env)
      expect(JSON.parse(result)).toMatchObject({ status: 'idle', lastResult: 'fixture reply', generation: 1 })
    } finally { await firstBot.control.stop() }
    const restoredBot = await makeBot()
    try {
      await expect(restoredBot.bot.continueTask('inspect', 'verify PI named second'))
        .resolves.toMatchObject({ status: 'idle', lastResult: 'fixture reply', generation: 2, model: 'magpie/pi-route-a' })
    } finally { await restoredBot.control.stop() }
    expect(resumeIds).toEqual([expect.any(String), resumeIds[0]])
    expect([...new Set(requested)]).toEqual(['pi-route-a'])
  } catch (error) {
    throw new Error(String(error) + '\n' + output)
  } finally {
    await terminals.killAll().catch(() => undefined)
    await channel.close()
    server.closeAllConnections()
    server.close()
    await gateway.restore('pi').catch(() => undefined)
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => undefined)
  }
}, 60_000)
