import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RpcRuntime } from '../../electron/main/agent-rpc/runtime'
import { openLogger, type AppLogger } from '../../electron/main/logging'
import { waitUntil } from '../helpers/wait'

const dirs: string[] = []
const runtimes: RpcRuntime[] = []
const loggers: AppLogger[] = []

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.stop()))
  for (const logger of loggers.splice(0)) logger.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

/** Handshakes, then answers a prompt with the given turn event script. */
function scriptedAgent(cwd: string, turnEvents: string): string {
  const executable = join(cwd, 'scripted-agent.cjs')
  writeFileSync(executable, `#!/usr/bin/env node
const readline = require('node:readline')
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line)
  if (command.type === 'negotiate_protocol') { send({ id: command.id, type: 'response', command: 'negotiate_protocol', success: true }); return }
  if (command.type === 'get_state') {
    send({ id: command.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 'turn-session', isStreaming: false } })
  } else if (command.type === 'prompt') {
    send({ id: command.id, type: 'response', command: 'prompt', success: true })
    ${turnEvents}
  } else if (command.type === 'abort') {
    send({ id: command.id, type: 'response', command: 'abort', success: true })
  }
})
`)
  chmodSync(executable, 0o755)
  return executable
}

async function runTurn(turnEvents: string): Promise<{ content: string; logger: AppLogger }> {
  const cwd = temp('ancoderwork-rpc-turn-')
  const logsDir = temp('ancoderwork-rpc-turn-logs-')
  const logger = openLogger({ directory: logsDir, level: 'info' })
  loggers.push(logger)
  const runtime = new RpcRuntime(
    process.execPath, [scriptedAgent(cwd, turnEvents)], cwd,
    () => undefined,
    () => undefined,
    {}, {}, undefined, undefined,
    logger.child('agent-rpc'),
  )
  runtimes.push(runtime)
  await runtime.handshake()
  await runtime.command({ type: 'prompt', message: 'go' })
  await logger.flush()
  await waitUntil(() => {
    const files = logger.files()
    return files.length > 0 && /turn (end|ended)/.test(readFileSync(files[0].path, 'utf8'))
  })
  await logger.flush()
  return { content: readFileSync(logger.files()[0].path, 'utf8'), logger }
}

describe('turn diagnostics', () => {
  it('records a productive turn with sizes and counts, never the turn content', async () => {
    const { content } = await runTurn(`
    send({ type: 'agent_start' })
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hello there secret-plan-details' } })
    send({ type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'Read', args: { path: 'notes.txt' } })
    send({ type: 'tool_execution_end', toolCallId: 'read-1', toolName: 'Read', result: 'file body' })
    send({ type: 'agent_end' })
    `)

    expect(content).toContain('turn start')
    expect(content).toContain('turn end')
    expect(content).toMatch(/"textChars":3\d/)
    expect(content).toMatch(/"toolCalls":1/)
    // The assistant text and the tool result are diagnostics-invisible.
    expect(content).not.toContain('secret-plan-details')
    expect(content).not.toContain('file body')
    expect(content).not.toContain('notes.txt')
  })

  it('flags a turn that ended without any assistant output at warn level', async () => {
    const { content } = await runTurn(`
    send({ type: 'agent_start' })
    send({ type: 'agent_end' })
    `)

    expect(content).toContain('WARN')
    expect(content).toContain('turn ended with no assistant output')
    expect(content).toMatch(/"textChars":0/)
    expect(content).toMatch(/"toolCalls":0/)
  })

  it('counts thinking separately so a reasoning-only turn is still reported as empty output', async () => {
    const { content } = await runTurn(`
    send({ type: 'agent_start' })
    send({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'pondering' } })
    send({ type: 'agent_end' })
    `)

    expect(content).toContain('turn ended with no assistant output')
    expect(content).toMatch(/"thinkingChars":9/)
    expect(content).toMatch(/"textChars":0/)
    expect(content).not.toContain('pondering')
  })

  it('records an expected runtime exit so a stopped runtime is distinguishable from a hung one', async () => {
    const cwd = temp('ancoderwork-rpc-exit-')
    const logsDir = temp('ancoderwork-rpc-exit-logs-')
    const logger = openLogger({ directory: logsDir, level: 'info' })
    loggers.push(logger)
    const runtime = new RpcRuntime(
      process.execPath, [scriptedAgent(cwd, '')], cwd,
      () => undefined,
      () => undefined,
      {}, {}, undefined, undefined,
      logger.child('agent-rpc'),
    )
    await runtime.handshake()
    await runtime.stop()

    await waitUntil(() => {
      const files = logger.files()
      return files.length > 0 && readFileSync(files[0].path, 'utf8').includes('runtime exit')
    })
    await logger.flush()
    const content = readFileSync(logger.files()[0].path, 'utf8')
    expect(content).toContain('INFO agent-rpc: runtime exit')
    expect(content).toMatch(/"expected":true/)
    expect(content).toMatch(/"uptimeMs":\d+/)
  })
})
