import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PluginOperations } from '../../research/tauri-spike/integrations/omp/plugin-operations'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PluginService } from '../../electron/main/plugins'
import { acquireSettingsLock } from '../../electron/main/plugins/mcp'
import { runProcess } from '../../electron/main/process-utils'

vi.mock('../../electron/main/plugins/mcp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../electron/main/plugins/mcp')>()),
  prepareProjectSettingsPath: async (path: string) => ({ path: join(path, 'settings.json') }),
  acquireSettingsLock: vi.fn(),
}))
vi.mock('../../electron/main/process-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../electron/main/process-utils')>()),
  runProcess: vi.fn(),
}))

const spawned = vi.fn()
const source = 'npm:aio-baseline'
const bridgeMs = 90_000
const processMs = 600_000
const release = vi.fn(async () => {})

function simulateInstall(durationMs: number) {
  vi.mocked(runProcess).mockImplementationOnce(async (_file, _args, options) => {
    await options?.beforeSpawn?.()
    spawned()
    const limit = options?.timeoutMs
    if (limit !== processMs) throw new Error('Unexpected OMP install timeout')
    const timedOut = durationMs > limit
    const stdout = timedOut ? '' : 'installed'
    return new Promise<Awaited<ReturnType<typeof runProcess>>>((resolve) => {
      setTimeout(
        () =>
          resolve({
            code: timedOut ? -1 : 0,
            signal: timedOut ? 'SIGTERM' : null,
            stdout,
            stderr: '',
            stdoutBytes: stdout.length,
            stderrBytes: 0,
            timedOut,
            outputExceeded: false,
          }),
        Math.min(durationMs, limit),
      )
    })
  })
}

describe('P0 OMP plugin installation through plugins:install', () => {
  it('routes to PluginService with the default Rust deadline, separate from CLI installation', () => {
    const root = 'research/tauri-spike/'
    const service = readFileSync(`${root}workbench-service.ts`, 'utf8')
    const rust = readFileSync(`${root}src-tauri/src/workbench.rs`, 'utf8')
    expect(service).toMatch(/case 'plugins:install':\s*return pluginOperations\(context\)\.legacyInstall\(context\.plugins, first\)/)
    expect(service).toMatch(/case 'plugins:mutate-capability':\s*return pluginOperations\(context\)\.legacyMutate\(context\.plugins, first\)/)
    const routing = rust.match(
      /let routed_channel = match channel\.as_str\(\) \{([\s\S]*?)\};\s*(?:let platform_reply = platform_timeout\(routed_channel, &args\);\s*)?let service =/,
    )?.[1]
    expect(routing).toContain('other => other')
    expect(routing).not.toContain('"plugins:install"')
    const deadlines = rust.match(/let timeout = match routed_channel \{([\s\S]*?)\};/)?.[1]
    expect(deadlines).not.toContain('"plugins:install"')
    expect(deadlines).toContain('"coding-plugins:install-cli" => Duration::from_secs(480)')
    expect(deadlines).toContain(`_ => Duration::from_secs(${bridgeMs / 1000})`)
    expect(rust).toMatch(
      /response\.recv_timeout\(timeout\)[\s\S]*?Err\(err\) => \{\s*pending\.lock\(\).*\.remove\(&id\);[\s\S]*?Err\(format!\("No response from AIO service/,
    )
  })
})

describe('P1b durable package operations', () => {
  let directory: string
  let service: PluginService
  let ledger: PluginOperations
  const authorize = vi.fn(async (path: string) => path)
  const request = { type: 'start', requestKey: 'request-1', source, action: 'install', projectPath: 'A' }
  const open = (principal = 'desktop') => new PluginOperations(join(directory, 'ops.db'), principal, authorize)

  beforeEach(() => {
    vi.useFakeTimers()
    directory = mkdtempSync(join(tmpdir(), 'aio-ops-'))
    authorize.mockImplementation(async (path) => path)
    service = new PluginService('fake-omp', authorize, { agentDir: directory })
    ledger = open()
    vi.mocked(acquireSettingsLock).mockResolvedValue(release)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.resetAllMocks()
    rmSync(directory, { recursive: true, force: true })
  })

  it('legacy: a 91s success outlives the bridge without replay during or after completion', async () => {
    simulateInstall(91_000)
    const first = ledger.legacyInstall(service, source)
    // Model only the Rust receiver deadline. Losing the receiver leaves Node running.
    const reply = Promise.race([
      first,
      new Promise<string>((resolve) => setTimeout(() => resolve('receiver expired'), bridgeMs)),
    ])
    await vi.advanceTimersByTimeAsync(bridgeMs)
    expect(await reply).toBe('receiver expired')
    expect(runProcess).toHaveBeenCalledWith(
      'fake-omp',
      ['plugin', 'install', 'aio-baseline', '--json'],
      expect.objectContaining({ timeoutMs: processMs }),
    )

    await expect(ledger.legacyInstall(service, source)).resolves.toMatchObject({ ok: false, reason: 'blocked' })
    await expect(ledger.handle(service, request)).rejects.toThrow(/pending/)
    await vi.advanceTimersByTimeAsync(999)
    expect(release).not.toHaveBeenCalled()
    expect(runProcess).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await first).toEqual({ ok: true, output: 'installed' })
    expect(release).toHaveBeenCalledTimes(1)
    await expect(open().legacyInstall(service, source)).resolves.toMatchObject({ ok: false, reason: 'blocked' })
    expect(runProcess).toHaveBeenCalledTimes(1)
  })

  it('legacy: a timeout releases the lock but remains unresolved after restart', async () => {
    simulateInstall(processMs + 1)
    const first = ledger.legacyInstall(service, source)
    await vi.advanceTimersByTimeAsync(processMs - 1)
    expect(runProcess).toHaveBeenCalledTimes(1)
    expect(release).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await first).toEqual({ ok: false, reason: 'timeout', output: '' })
    expect(release).toHaveBeenCalledTimes(1)

    await expect(open().legacyInstall(service, source)).resolves.toMatchObject({ ok: false, reason: 'blocked' })
    await expect(ledger.handle(service, request)).rejects.toThrow(/pending/)
    expect(runProcess).toHaveBeenCalledTimes(1)
  })

  it('shares project bindings in both directions and preserves mutation results', async () => {
    const mutation = { kind: 'package', action: 'disable', name: 'example', scope: 'project', projectPath: directory, source }
    simulateInstall(10)
    const first = ledger.legacyMutate(service, mutation)
    await vi.advanceTimersByTimeAsync(1)
    await expect(ledger.handle(service, { ...request, ...mutation })).rejects.toThrow(/pending/)
    await vi.advanceTimersByTimeAsync(9)
    expect(await first).toEqual({ ok: true, output: 'installed' })
    simulateInstall(10)
    await ledger.handle(service, { ...request, ...mutation })
    await expect(ledger.legacyMutate(service, mutation)).resolves.toMatchObject({ ok: false, reason: 'blocked' })
    await vi.advanceTimersByTimeAsync(10)
    expect(spawned).toHaveBeenCalledTimes(2)
    authorize.mockRejectedValueOnce(new Error('revoked'))
    await expect(ledger.legacyMutate(service, mutation)).rejects.toThrow('revoked')
  })

  it('passes MCP directly to the service without opening the journal', async () => {
    const input = { kind: 'mcp', action: 'disable', scope: 'user', name: 'example' }
    const mutate = vi.spyOn(service, 'mutateCapability').mockResolvedValue({ ok: true, output: 'updated' })
    const unavailable = new PluginOperations(directory, 'desktop', authorize)
    expect(await unavailable.legacyMutate(service, input)).toEqual({ ok: true, output: 'updated' })
    expect(mutate).toHaveBeenCalledWith(input)
  })

  it('survives a lost reply, scopes reads and accepts late success after a cancel request', async () => {
    simulateInstall(91_000)
    const [first, retry] = await Promise.all([ledger.handle(service, request), ledger.handle(service, request)])
    const [{ operationId }] = first
    const get = { type: 'get', operationId, projectPath: 'A' }
    expect(retry[0].operationId).toBe(operationId)
    await vi.advanceTimersByTimeAsync(bridgeMs)
    expect(await ledger.handle(service, get)).toMatchObject([{ status: 'running' }])
    await expect(ledger.handle(service, { ...request, source: 'npm:other' })).rejects.toThrow(/conflict/)
    await expect(ledger.handle(service, { ...get, projectPath: 'B' })).rejects.toThrow(/not found/)
    await expect(open('other').handle(service, get)).rejects.toThrow(/not found/)
    expect(await ledger.handle(service, { ...get, type: 'cancel' })).toMatchObject([{ status: 'cancelRequested' }])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await open().handle(service, request)).toMatchObject([{ operationId, status: 'succeeded' }])
    await expect(open().legacyInstall(service, source)).resolves.toMatchObject({ ok: false, reason: 'blocked' })
    expect(runProcess).toHaveBeenCalledTimes(1)
    authorize.mockRejectedValueOnce(new Error('revoked'))
    await expect(ledger.handle(service, get)).rejects.toThrow('revoked')
  })

  it('blocks fresh keys after timeout and never replays after restart', async () => {
    simulateInstall(processMs + 1)
    const [{ operationId }] = await ledger.handle(service, request)
    await vi.advanceTimersByTimeAsync(processMs)
    expect(await open().handle(service, request)).toMatchObject([{ operationId, status: 'unknown', reason: 'timeout' }])
    await expect(open().handle(service, { ...request, requestKey: 'fresh' })).rejects.toThrow(/pending/)
    await expect(open().legacyInstall(service, source)).resolves.toMatchObject({ ok: false, reason: 'blocked' })
    expect(runProcess).toHaveBeenCalledTimes(1)
  })

  it('requires explicit scoped reconciliation and never redispatches the old key', async () => {
    simulateInstall(processMs + 1)
    const [{ operationId }] = await ledger.handle(service, request)
    const check = { type: 'reconcile', operationId, projectPath: 'A', confirmedStopped: true }
    await vi.advanceTimersByTimeAsync(1)
    await expect(ledger.handle(service, check)).rejects.toThrow(/unknown/)
    await vi.advanceTimersByTimeAsync(processMs)
    await expect(ledger.handle(service, { ...check, projectPath: 'B' })).rejects.toThrow(/not found/)
    await expect(ledger.handle(service, { ...check, confirmedStopped: false })).rejects.toThrow(/confirmation/)
    await expect(ledger.handle(service, check)).resolves.toMatchObject([{ status: 'reviewed' }])
    expect(await open().handle(service, request)).toMatchObject([{ operationId, status: 'reviewed' }])
    expect(runProcess).toHaveBeenCalledTimes(1)
    simulateInstall(1)
    const [next] = await ledger.handle(service, { ...request, requestKey: 'after-review' })
    expect(next.operationId).not.toBe(operationId)
    await vi.advanceTimersByTimeAsync(2)
    expect(runProcess).toHaveBeenCalledTimes(2)
  })

  it('recovers interrupted work without dispatch and cancels a queued mutation', async () => {
    simulateInstall(91_000)
    await ledger.handle(service, request)
    await vi.advanceTimersByTimeAsync(1)
    simulateInstall(10)
    const mutation = { ...request, source: 'npm:second', action: 'disable', scope: 'user', name: 'second' }
    const [{ operationId }] = await ledger.handle(service, mutation)
    expect(await ledger.handle(service, { type: 'cancel', projectPath: 'A', operationId }))
      .toMatchObject([{ status: 'cancelled' }])
    expect(await open().handle(service, request)).toMatchObject([{ status: 'unknown', reason: 'restart' }])
    await vi.advanceTimersByTimeAsync(91_000)
    expect(spawned).toHaveBeenCalledTimes(1)
    expect(await ledger.handle(service, request)).toMatchObject([{ status: 'succeeded' }])
    expect(await ledger.handle(service, mutation)).toMatchObject([{ status: 'cancelled' }])
  })

  it('isolates identical keys by principal and project and rejects unauthorized cancellation', async () => {
    simulateInstall(10)
    simulateInstall(10)
    simulateInstall(10)
    const [{ operationId }] = await ledger.handle(service, request)
    await vi.advanceTimersByTimeAsync(10)
    const other = open('other')
    await expect(other.handle(service, { type: 'cancel', projectPath: 'A', operationId })).rejects.toThrow(/not found/)
    const [second] = await other.handle(service, request)
    await vi.advanceTimersByTimeAsync(10)
    const [third] = await ledger.handle(service, { ...request, projectPath: 'B' })
    await vi.advanceTimersByTimeAsync(10)
    expect(new Set([operationId, second.operationId, third.operationId]).size).toBe(3)
    expect(spawned).toHaveBeenCalledTimes(3)
  })

  it('uses canonical project scope and the existing package mutation path', async () => {
    simulateInstall(10)
    const mutation = { ...request, action: 'remove', scope: 'project', name: 'example', projectPath: directory }
    await ledger.handle(service, mutation)
    await vi.advanceTimersByTimeAsync(10)
    expect(runProcess).toHaveBeenCalledWith('fake-omp', ['plugin', 'uninstall', 'aio-baseline', '--json', '--scope', 'project'],
      expect.objectContaining({ cwd: directory }))
    expect(await ledger.handle(service, { type: 'list', projectPath: directory })).toMatchObject([{ status: 'succeeded' }])
  })
})
