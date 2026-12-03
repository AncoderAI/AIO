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

/** Handshakes normally, writes a fake secret to stderr, then exits non-zero on a prompt command without responding. */
function crashingAgent(cwd: string): string {
  const executable = join(cwd, 'crashing-agent.cjs')
  writeFileSync(executable, `#!/usr/bin/env node
const readline = require('node:readline')
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line)
  if (command.type === 'negotiate_protocol') { send({ id: command.id, type: 'response', command: 'negotiate_protocol', success: true }); return }
  if (command.type === 'get_state') {
    send({ id: command.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 'crash-session', isStreaming: false } })
  } else if (command.type === 'prompt') {
    process.stderr.write('connecting to relay https://user:s3cr3tpass@relay.example.com/v1\\n')
    process.stderr.write('fatal: invalid api_key=sk-ant-abc123abc123abc123abc123\\n')
    process.exit(9)
  }
})
`)
  chmodSync(executable, 0o755)
  return executable
}

function databaseFailureAgent(cwd: string): string {
  const executable = join(cwd, 'database-failure-agent.cjs')
  writeFileSync(executable, `#!/usr/bin/env node
const readline = require('node:readline')
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line)
  if (command.type === 'negotiate_protocol') { send({ id: command.id, type: 'response', command: 'negotiate_protocol', success: true }); return }
  if (command.type === 'get_state') {
    send({ id: command.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 'database-failure', isStreaming: false } })
  } else if (command.type === 'prompt') {
    process.stderr.write('SQLiteError: Database C:\\\\Users\\\\fixture\\\\.omp\\\\agent\\\\agent.db: unable to open database file (SQLITE_CANTOPEN)\\n')
    process.exit(1)
  }
})
`)
  chmodSync(executable, 0o755)
  return executable
}

describe('RPC stderr capture', () => {
  it('returns a safe classified OMP database failure without exposing its path', async () => {
    const cwd = temp('ancoderwork-rpc-sqlite-')
    const executable = databaseFailureAgent(cwd)
    const runtime = new RpcRuntime(process.execPath, [executable], cwd, () => undefined, () => undefined)
    runtimes.push(runtime)
    await runtime.handshake()
    const failure = runtime.command({ type: 'prompt', message: 'go' })
    await expect(failure).rejects.toThrow('OMP RPC could not open its local agent database (SQLITE_CANTOPEN)')
    await expect(failure).rejects.not.toThrow('C:\\Users\\fixture')
  })

  it('logs stderr locally on abnormal exit, redacted, and never forwards it as an agent event', async () => {
    const cwd = temp('ancoderwork-rpc-stderr-')
    const logsDir = temp('ancoderwork-rpc-stderr-logs-')
    const logger = openLogger({ directory: logsDir, level: 'debug' })
    loggers.push(logger)
    const executable = crashingAgent(cwd)
    const events: Array<Record<string, unknown>> = []
    const runtime = new RpcRuntime(
      process.execPath, [executable], cwd,
      ({ event }) => events.push(event),
      () => undefined,
      {}, {}, undefined, undefined,
      logger.child('agent-rpc'),
    )
    runtimes.push(runtime)
    await runtime.handshake()
    // The fake agent exits without responding to this command; the pending
    // request eventually rejects once the transport observes the exit.
    await runtime.command({ type: 'prompt', message: 'go' }).catch(() => undefined)

    await waitUntil(() => events.some((event) => event.type === 'runtime_exit'))
    const exitEvent = events.find((event) => event.type === 'runtime_exit') as { expected?: boolean } | undefined
    expect(exitEvent?.expected).toBe(false)

    await logger.flush()
    const content = readFileSync(logger.files()[0].path, 'utf8')

    // The raw secret never reaches the disk log (redacted) ...
    expect(content).not.toContain('s3cr3tpass')
    expect(content).not.toContain('sk-ant-abc123abc123abc123abc123')
    // ... but the fact that a stderr tail was captured, and its redacted shape, do.
    expect(content).toContain('runtime exited unexpectedly')
    expect(content).toContain('relay.example.com/v1')
    expect(content).toContain('api_key=[REDACTED]')

    // And none of it ever reached the renderer-facing event stream.
    const serializedEvents = JSON.stringify(events)
    expect(serializedEvents).not.toContain('s3cr3tpass')
    expect(serializedEvents).not.toContain('sk-ant-abc123abc123abc123abc123')
    expect(serializedEvents).not.toContain('relay.example.com')
  })
})
