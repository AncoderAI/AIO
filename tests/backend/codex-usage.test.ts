import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { listSubscriptionUsage, mergeSubscriptionUsage, readCodexUsage } from '../../research/tauri-spike/usage/codex-usage'
import type { SubscriptionUsage } from '../../src/types/api'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))

function startProbe(executable = 'codex', signal?: AbortSignal) {
  const stdin = Object.assign(new EventEmitter(), { write: vi.fn(), destroy: vi.fn() })
  const stdout = Object.assign(new EventEmitter(), { destroy: vi.fn() })
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    exitCode: null as number | null,
    signalCode: null,
    kill: vi.fn(),
  })
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>)
  const usage = readCodexUsage(executable, signal)
  const data = (value: string | Buffer) => stdout.emit('data', Buffer.from(value))
  const send = (value: unknown) => data(`${JSON.stringify(value)}\r\n`)
  const initialize = () => send({ id: 1, result: { userAgent: 'private-client' } })
  const reply = (result: unknown) => send({ id: 2, result })
  return { child, stdin, stdout, usage, data, send, initialize, reply }
}

afterEach(() => {
  vi.useRealTimers()
  vi.resetAllMocks()
})

describe('listSubscriptionUsage', () => {
  const direct = { provider: 'Codex', limits: [{ label: 'Direct' }] }

  it('starts both reads and returns OMP results while the redundant fallback is still pending', async () => {
    let resolveReports!: (usage: SubscriptionUsage[]) => void
    const readReports = vi.fn(() => new Promise<SubscriptionUsage[]>(resolve => { resolveReports = resolve }))
    const readFallback = vi.fn((_signal: AbortSignal) => new Promise<SubscriptionUsage>(() => {}))
    const usage = listSubscriptionUsage(readReports, readFallback)
    expect(readReports).toHaveBeenCalledOnce()
    expect(readFallback).toHaveBeenCalledOnce()

    resolveReports([
      { provider: 'openai-codex', accountIndex: 1, limits: [{ label: 'OMP' }] },
      { provider: 'Cursor', limits: [{ label: 'Monthly' }] },
    ])
    await expect(usage).resolves.toEqual([
      { provider: 'Codex', accountIndex: 1, limits: [{ label: 'OMP' }] },
      { provider: 'Cursor', limits: [{ label: 'Monthly' }], accountIndex: undefined },
    ])
    expect(readFallback.mock.calls[0][0].aborted).toBe(true)
  })

  it('uses direct Codex when OMP has an empty Codex report or fails', async () => {
    const readFallback = vi.fn().mockResolvedValue(direct)
    const readReports = vi.fn().mockResolvedValueOnce([
      { provider: 'openai-codex', limits: [] },
      { provider: 'Cursor', limits: [{ label: 'Monthly' }] },
    ]).mockRejectedValueOnce(new Error('OMP failed'))
    await expect(listSubscriptionUsage(readReports, readFallback)).resolves.toEqual([
      { ...direct, accountIndex: undefined },
      { provider: 'Cursor', limits: [{ label: 'Monthly' }], accountIndex: undefined },
    ])
    await expect(listSubscriptionUsage(readReports, readFallback)).resolves.toEqual([{ ...direct, accountIndex: undefined }])
  })
})

describe('readCodexUsage', () => {
  it('stops a redundant probe and skips spawning if cancellation came first', async () => {
    const controller = new AbortController()
    const probe = startProbe('codex', controller.signal)
    controller.abort()

    await expect(probe.usage).resolves.toBeUndefined()
    expect(probe.child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    await expect(readCodexUsage('codex', controller.signal)).resolves.toBeUndefined()
    expect(spawn).toHaveBeenCalledOnce()
  })

  it('canonicalizes provider aliases before assigning unique account positions', () => {
    const direct = { provider: 'Codex', limits: [{ label: 'Direct' }] }
    expect(mergeSubscriptionUsage([
      { provider: 'openai-codex', accountIndex: 1, limits: [{ label: 'First' }] },
      { provider: 'codex', accountIndex: 1, limits: [{ label: 'Second' }] },
      { provider: 'CURSOR', accountIndex: 4, limits: [] },
    ], direct)).toEqual([
      { provider: 'Codex', accountIndex: 1, limits: [{ label: 'First' }] },
      { provider: 'Codex', accountIndex: 2, limits: [{ label: 'Second' }] },
      { provider: 'Cursor', accountIndex: 1, limits: [] },
    ])
    expect(mergeSubscriptionUsage([{ provider: 'codex', accountIndex: 3, limits: [] }], direct)).toEqual([
      { provider: 'Codex', limits: [{ label: 'Direct' }], accountIndex: undefined },
    ])
  })

  it('uses a hidden read-only JSONL session and returns all quota windows without identity fields', async () => {
    const probe = startProbe('D:\\configured\\codex.exe')
    expect(spawn).toHaveBeenCalledExactlyOnceWith('D:\\configured\\codex.exe', ['app-server'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    })
    expect(probe.stdin.write).toHaveBeenCalledTimes(1)
    probe.reply({ rateLimits: { primary: { usedPercent: 0 } } })
    probe.data('{"id":1,')
    expect(probe.stdin.write).toHaveBeenCalledTimes(1)
    probe.data('"result":{}}\r\n{"method":"account/rateLimits/updated"}\r\n')
    expect(probe.stdin.write.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      { id: 1, method: 'initialize', params: { clientInfo: { name: 'aio', version: '0.1.0' } } },
      { method: 'initialized', params: {} },
      { id: 2, method: 'account/rateLimits/read', params: {} },
    ])

    const codex = {
      limitId: 'codex',
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_798_046_400 },
      secondary: { usedPercent: 114, windowDurationMins: 10_080, resetsAt: null },
      credits: { hasCredits: true, unlimited: false, balance: '12.50' },
    }
    probe.reply({
      accountId: 'private-account-id',
      rateLimits: codex,
      rateLimitsByLimitId: {
        codex,
        'private@example.test': {
          limitName: 'Private Workspace',
          primary: { usedPercent: -5, windowDurationMins: 45, resetsAt: 1_798_047_000 },
        },
      },
      rateLimitResetCredits: { availableCount: 2, credits: [{ id: 'private-credit-id' }] },
    })
    await expect(probe.usage).resolves.toEqual({ provider: 'Codex', limits: [
      { label: '5 Hour', remainingPercent: 75, resetsAt: 1_798_046_400_000 },
      { label: '7 Day', remainingPercent: 0 },
      { label: 'Credits', remaining: 12.5, unit: 'credits' },
      { label: 'Limit 2 · 45 Minute', remainingPercent: 100, resetsAt: 1_798_047_000_000 },
      { label: 'Rate-limit reset credits', remaining: 2, unit: 'credits' },
    ] })
    expect(probe.child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    expect(probe.stdin.destroy).toHaveBeenCalledTimes(1)
    expect(probe.stdout.destroy).toHaveBeenCalledTimes(1)
  })

  it('supports the legacy response and omits invalid window fields', async () => {
    const probe = startProbe()
    probe.initialize()
    probe.reply({ rateLimits: {
      primary: { usedPercent: '25' },
      secondary: { usedPercent: 35, windowDurationMins: null, resetsAt: -1 },
      credits: { hasCredits: true, unlimited: true, balance: 'private-value' },
    } })
    await expect(probe.usage).resolves.toEqual({ provider: 'Codex', limits: [
      { label: 'Secondary window', remainingPercent: 65 },
      { label: 'Unlimited credits' },
    ] })
  })

  it('falls back to the legacy bucket fields when the matching map entry is sparse', async () => {
    const probe = startProbe()
    probe.initialize()
    probe.reply({
      rateLimits: {
        primary: { usedPercent: 40 },
        credits: { hasCredits: false, unlimited: false, balance: null },
      },
      rateLimitsByLimitId: { codex: { secondary: { usedPercent: 50 } } },
    })
    await expect(probe.usage).resolves.toEqual({ provider: 'Codex', limits: [
      { label: 'Primary window', remainingPercent: 60 },
      { label: 'Secondary window', remainingPercent: 50 },
      { label: 'Credits', remaining: 0, unit: 'credits' },
    ] })
  })

  it('returns undefined for an unreadable response', async () => {
    const probe = startProbe()
    probe.initialize()
    probe.reply({ rateLimits: { credits: { hasCredits: true, balance: 'private-value' } } })
    await expect(probe.usage).resolves.toBeUndefined()
    expect(probe.child.kill).toHaveBeenCalledTimes(1)
  })

  it.each([1, 2])('returns undefined for an RPC error on request %s', async id => {
    const probe = startProbe()
    if (id === 2) probe.initialize()
    probe.send({ id, error: { message: 'private diagnostic' } })
    await expect(probe.usage).resolves.toBeUndefined()
    expect(probe.child.kill).toHaveBeenCalledTimes(1)
  })

  it('returns undefined if Codex cannot be spawned', async () => {
    const probe = startProbe()
    probe.child.emit('error', new Error('ENOENT'))
    await expect(probe.usage).resolves.toBeUndefined()
  })

  it('returns undefined when the process exits before replying', async () => {
    const probe = startProbe()
    probe.child.exitCode = 1
    probe.child.emit('close', 1)
    await expect(probe.usage).resolves.toBeUndefined()
    expect(probe.child.kill).not.toHaveBeenCalled()
  })

  it('times out a stalled query and cleans up the process', async () => {
    vi.useFakeTimers()
    const probe = startProbe()
    await vi.advanceTimersByTimeAsync(14_000)
    probe.initialize()
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(probe.usage).resolves.toBeUndefined()
    expect(probe.child.kill).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('caps cumulative stdout by bytes, including processed lines and incomplete output', async () => {
    const probe = startProbe()
    probe.data(`${'é'.repeat(64 * 1024 - 1)}\n`)
    expect(probe.child.kill).not.toHaveBeenCalled()
    probe.data('é'.repeat(64 * 1024 + 1))
    await expect(probe.usage).resolves.toBeUndefined()
    expect(probe.child.kill).toHaveBeenCalledTimes(1)
  })
})
