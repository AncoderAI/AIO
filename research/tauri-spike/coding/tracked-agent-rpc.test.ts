import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OMP_RPC_ADAPTER } from '../../../electron/main/agent-rpc/harness-adapter'
import type { CodingCliLaunchLedger } from './launch-ledger'
import { TrackedAgentRpcManager } from './tracked-agent-rpc'

const roots: string[] = []
const managers: TrackedAgentRpcManager[] = []
type Ledger = Pick<CodingCliLaunchLedger, 'record'>

function fakeOmp(statsDelay = 0): { cwd: string; script: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'aio-tracked-omp-'))
  roots.push(cwd)
  const script = join(cwd, 'fake-omp.cjs')
  writeFileSync(script, `#!/usr/bin/env node
const readline = require('node:readline')
const fs = require('node:fs')
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line)
  if (command.type === 'negotiate_protocol') send({ id: command.id, type: 'response', command: command.type, success: true })
  else if (command.type === 'get_state') send({ id: command.id, type: 'response', command: command.type, success: true, data: {
    sessionId: 'tracked-session', isStreaming: false,
  } })
  else if (command.type === 'get_session_stats') {
    fs.appendFileSync('stats-requests.txt', 'stats\\n')
    setTimeout(() => send({ id: command.id, type: 'response', command: command.type, success: true, data: {} }), ${statsDelay})
  }
  else if (command.type === 'abort') send({ id: command.id, type: 'response', command: command.type, success: true })
})
`)
  chmodSync(script, 0o755)
  return { cwd, script }
}

function ledger(): Ledger & { record: ReturnType<typeof vi.fn> } {
  return { record: vi.fn(async () => ({ launchId: 41 })) }
}

function manager(script: string, launchLedger: Ledger): TrackedAgentRpcManager {
  const adapter = { ...OMP_RPC_ADAPTER, buildStartArgs: () => [script] }
  const instance = new TrackedAgentRpcManager(
    launchLedger, process.execPath, async (cwd) => cwd, async (path) => path,
    undefined, undefined, adapter,
  )
  managers.push(instance)
  return instance
}

afterEach(async () => {
  await Promise.all(managers.splice(0).map((instance) => instance.stopAll()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('TrackedAgentRpcManager', () => {
  it('skips UI statistics before prompt-only startup while preserving the full handshake elsewhere', async () => {
    const fake = fakeOmp(200)
    const agents = manager(fake.script, ledger())
    const startAt = performance.now()
    await agents.startUnattended({ cwd: fake.cwd }, undefined, { evictIdle: false })
    const baseline = performance.now() - startAt
    const promptOnlyAt = performance.now()
    await agents.startUnattended({ cwd: fake.cwd }, undefined, { evictIdle: false, promptOnly: true })
    const promptOnly = performance.now() - promptOnlyAt
    expect(readFileSync(join(fake.cwd, 'stats-requests.txt'), 'utf8')).toBe('stats\n')
    console.info('OMP startup with delayed stats fixture', { baselineMs: Math.round(baseline), promptOnlyMs: Math.round(promptOnly) })
  })

  it('records each successful interactive and unattended OMP runtime with only its cwd', async () => {
    const fake = fakeOmp()
    const launchLedger = ledger()
    const agents = manager(fake.script, launchLedger)

    await agents.start({ cwd: fake.cwd })
    await agents.startUnattended({ cwd: fake.cwd }, 'yolo', { evictIdle: false })

    expect(launchLedger.record).toHaveBeenNthCalledWith(1, { agent: 'omp', cwd: fake.cwd })
    expect(launchLedger.record).toHaveBeenNthCalledWith(2, { agent: 'omp', cwd: fake.cwd })
  })

  it('does not return an unrecorded runtime when durable persistence fails', async () => {
    const fake = fakeOmp()
    const launchLedger = ledger()
    launchLedger.record.mockRejectedValueOnce(new Error('launch database is unavailable'))
    const agents = manager(fake.script, launchLedger)

    await expect(agents.start({ cwd: fake.cwd })).rejects.toThrow('launch database is unavailable')
    expect(agents.list()).toEqual([])
  })

  it('does not record a process that fails before OMP admission completes', async () => {
    const launchLedger = ledger()
    const agents = manager(join(tmpdir(), 'missing-aio-omp.cjs'), launchLedger)

    await expect(agents.start({ cwd: tmpdir() })).rejects.toThrow()
    expect(launchLedger.record).not.toHaveBeenCalled()
  })
})
