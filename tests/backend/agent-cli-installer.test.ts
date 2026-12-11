import { access, writeFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { AgentCliInstaller, runAgentCliInstaller } from '../../research/tauri-spike/cli-plugins/install-cli'
import type { CodingCliPluginStatus, TerminalAgent } from '../../src/types/api'

const status = (patch: Partial<CodingCliPluginStatus> = {}): CodingCliPluginStatus => ({
  id: 'claude', name: 'Claude Code', version: '1.0.0', compatible: true,
  installed: false, enabled: false, available: false, ready: false, ...patch,
})

const result = (stdout = '') => ({
  code: 0, signal: null, stdout, stderr: '', stdoutBytes: Buffer.byteLength(stdout), stderrBytes: 0,
  outputExceeded: false, timedOut: false,
})

describe('Agent CLI installation', () => {
  it.each([
    ['omp', 'https://omp.sh/install.ps1'],
    ['claude', 'https://claude.ai/install.ps1'],
    ['codex', 'https://chatgpt.com/codex/install.ps1'],
    ['pi', 'https://pi.dev/install.ps1'],
  ] as const)('runs only the fixed HTTPS installer for %s on Windows', async (id, url) => {
    const run = vi.fn().mockResolvedValueOnce(result('official fixture script')).mockResolvedValueOnce(result())
    await runAgentCliInstaller(id, run, 'win32', async () => undefined)
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[0][0]).toMatch(/System32\\curl\.exe$/i)
    expect(run.mock.calls[0][1]).toEqual(expect.arrayContaining(['--proto-redir', '=https', url]))
    expect(run.mock.calls[1][0]).toMatch(/System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i)
    expect(run.mock.calls[1][1]).not.toContain('-ExecutionPolicy')
    expect(run.mock.calls[1][2]).toMatchObject({ input: 'official fixture script' })
    if (id === 'codex') expect(run.mock.calls[1][2].env.CODEX_NON_INTERACTIVE).toBe('1')
  })

  it('places Pi’s temporary Node.js first in the installer PATH and removes it after a failure', async () => {
    const dispose = vi.fn(async () => undefined)
    const prepare = vi.fn(async () => ({ bin: 'C:\\temp\\verified-node', dispose }))
    const run = vi.fn().mockResolvedValueOnce(result('official fixture script')).mockResolvedValueOnce({ ...result(), code: 1 })
    await expect(runAgentCliInstaller('pi', run, 'win32', prepare)).rejects.toThrow(/exited with code 1/)
    expect(prepare).toHaveBeenCalledOnce()
    expect(run.mock.calls[1][2].env.PATH).toMatch(/^C:\\temp\\verified-node(?:;|$)/)
    expect(dispose).toHaveBeenCalledOnce()
  })

  it.skipIf(!['x64', 'arm64'].includes(process.arch))('refuses a corrupted Node.js prerequisite before extracting it', async () => {
    let downloadedPath = ''
    const run = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args.includes('--version')) return { ...result(), code: 1 }
      const outputIndex = args.indexOf('--output')
      if (outputIndex < 0) return result('official fixture script')
      downloadedPath = args[outputIndex + 1]
      await writeFile(downloadedPath, 'corrupted archive')
      return result()
    })
    await expect(runAgentCliInstaller('pi', run, 'win32')).rejects.toThrow(/checksum did not match/)
    expect(run).toHaveBeenCalledTimes(4)
    expect(downloadedPath).not.toBe('')
    await expect(access(downloadedPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not execute a failed download or accept an unsupported Agent ID', async () => {
    const run = vi.fn().mockResolvedValue({ ...result('partial script'), code: 22 })
    await expect(runAgentCliInstaller('claude', run, 'darwin')).rejects.toThrow(/download failed/i)
    await expect(runAgentCliInstaller('custom-command' as TerminalAgent, run, 'linux')).rejects.toThrow(/unavailable/i)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('installs and enables a missing plugin only after its CLI is detected', async () => {
    const ready = status({ installed: true, enabled: true, available: true, ready: true })
    const detect = vi.fn().mockResolvedValueOnce([status()]).mockResolvedValueOnce([status({ available: true })])
    const installPlugin = vi.fn().mockResolvedValue([ready])
    const run = vi.fn().mockResolvedValue(undefined)
    const installer = new AgentCliInstaller({ detect, installPlugin, run })
    await expect(installer.install(['claude'])).resolves.toEqual([ready])
    expect(run).toHaveBeenCalledExactlyOnceWith('claude')
    expect(detect).toHaveBeenCalledTimes(2)
    expect(installPlugin).toHaveBeenCalledExactlyOnceWith('claude')
  })

  it('does not execute renderer-supplied arguments or reinstall an existing CLI', async () => {
    const installed = status({ installed: true, available: true, enabled: false })
    const detect = vi.fn().mockResolvedValue([installed])
    const installPlugin = vi.fn()
    const run = vi.fn()
    const installer = new AgentCliInstaller({ detect, installPlugin, run })
    await expect(installer.install(['claude', 'https://example.org/installer'])).rejects.toThrow(/supported coding agent/)
    await expect(installer.install(['toString'])).rejects.toThrow(/supported coding agent/)
    await expect(installer.install(['claude'])).resolves.toEqual([installed])
    expect(detect).toHaveBeenCalledTimes(1)
    expect(run).not.toHaveBeenCalled()
    expect(installPlugin).not.toHaveBeenCalled()
  })

  it('rejects a concurrent install and unlocks after a failure', async () => {
    const missing = status()
    let fail!: (error: Error) => void
    const run = vi.fn().mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject })).mockResolvedValue(undefined)
    const installPlugin = vi.fn()
    const installer = new AgentCliInstaller({ detect: async () => [missing], installPlugin, run })
    const pending = installer.install(['claude'])
    await expect(installer.install(['codex'])).rejects.toThrow(/in progress/)
    fail(new Error('installer did not complete'))
    await expect(pending).rejects.toThrow(/did not complete/)
    await expect(installer.install(['claude'])).resolves.toEqual([missing])
    expect(installPlugin).not.toHaveBeenCalled()
  })
})
