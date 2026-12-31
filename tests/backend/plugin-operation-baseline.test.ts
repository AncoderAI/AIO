import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PluginService } from '../../electron/main/plugins'
import { acquireSettingsLock } from '../../electron/main/plugins/mcp'
import { runProcess } from '../../electron/main/process-utils'

vi.mock('../../electron/main/plugins/mcp', () => ({
  acquireSettingsLock: vi.fn(),
}))
vi.mock('../../electron/main/process-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../electron/main/process-utils')>()),
  runProcess: vi.fn(),
}))

const source = 'npm:aio-baseline'
const bridgeMs = 90_000
const processMs = 600_000
const release = vi.fn(async () => {})

function simulateInstall(durationMs: number) {
  vi.mocked(runProcess).mockImplementationOnce((_file, _args, options) => {
    const limit = options?.timeoutMs
    if (limit !== processMs) throw new Error('Unexpected OMP install timeout')
    const timedOut = durationMs > limit
    const stdout = timedOut ? '' : 'installed'
    return new Promise((resolve) => {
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
  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(acquireSettingsLock).mockResolvedValue(release)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.resetAllMocks()
  })

  it('routes to PluginService with the default Rust deadline, separate from CLI installation', () => {
    const root = 'research/tauri-spike/'
    const service = readFileSync(`${root}workbench-service.ts`, 'utf8')
    const rust = readFileSync(`${root}src-tauri/src/workbench.rs`, 'utf8')
    expect(service).toMatch(/case 'plugins:install':\s*return context\.plugins\.install\(first\)/)
    const routing = rust.match(/let routed_channel = match channel\.as_str\(\) \{([\s\S]*?)\};\s*let service =/)?.[1]
    expect(routing).toContain('other => other')
    expect(routing).not.toContain('"plugins:install"')
    const deadlines = rust.match(/let timeout = match routed_channel \{([\s\S]*?)\};/)?.[1]
    expect(deadlines).not.toContain('"plugins:install"')
    expect(deadlines).toContain('"coding-plugins:install-cli" => Duration::from_secs(480)')
    expect(deadlines).toContain(`_ => Duration::from_secs(${bridgeMs / 1000})`)
    expect(rust).toMatch(
      /response\.recv_timeout\(timeout\)[\s\S]*?Err\(err\) => \{\s*pending\.lock\(\).*\.remove\(&id\);\s*Err\(format!\("No response from AIO service/,
    )
  })

  // P1: replace the lost reply and duplicate execution with a queryable receipt
  // and one effect per scoped request key. The legacy API takes only a source.
  it('P0 gap: a 91s success outlives the bridge and an identical retry runs again', async () => {
    const service = new PluginService('fake-omp', async (path) => path)
    simulateInstall(91_000)
    simulateInstall(10)
    const first = service.install(source)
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

    const retry = service.install(source)
    await vi.advanceTimersByTimeAsync(999)
    expect(release).not.toHaveBeenCalled()
    expect(runProcess).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await first).toEqual({ ok: true, output: 'installed' })
    expect(release).toHaveBeenCalledTimes(1)
    expect(runProcess).toHaveBeenCalledTimes(2)
    expect(vi.mocked(runProcess).mock.calls[1]).toEqual(vi.mocked(runProcess).mock.calls[0])
    await vi.advanceTimersByTimeAsync(10)
    expect(await retry).toEqual({ ok: true, output: 'installed' })
    expect(release).toHaveBeenCalledTimes(2)
  })

  it('P0 gap: a process timeout releases the lock and permits replay without reconciliation', async () => {
    const service = new PluginService('fake-omp', async (path) => path)
    simulateInstall(processMs + 1)
    const first = service.install(source)
    await vi.advanceTimersByTimeAsync(processMs - 1)
    expect(runProcess).toHaveBeenCalledTimes(1)
    expect(release).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await first).toEqual({ ok: false, reason: 'timeout', output: '' })
    expect(release).toHaveBeenCalledTimes(1)

    // P1 (§13.2): block replay until the external effect can be established.
    simulateInstall(10)
    const retry = service.install(source)
    await vi.advanceTimersByTimeAsync(10)
    expect(await retry).toEqual({ ok: true, output: 'installed' })
    expect(runProcess).toHaveBeenCalledTimes(2)
    expect(release).toHaveBeenCalledTimes(2)
  })
})
