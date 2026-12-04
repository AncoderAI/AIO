import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodingCliPluginRegistry } from '../../research/tauri-spike/cli-plugins/registry'
import type { CodingCliPluginId } from '../../src/types/api'

const directories: string[] = []

async function setup(detect: (id: CodingCliPluginId) => Promise<string | null | undefined> = async () => process.execPath) {
  const directory = await mkdtemp(join(tmpdir(), 'aio-cli-plugins-'))
  directories.push(directory)
  const statePath = join(directory, 'plugins.json')
  return { statePath, registry: new CodingCliPluginRegistry(statePath, detect) }
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe('CodingCliPluginRegistry', () => {
  it('starts with no installed plugins and reports independently detected CLIs', async () => {
    const detect = vi.fn(async (id: CodingCliPluginId) => id === 'claude' ? process.execPath : undefined)
    const { registry } = await setup(detect)

    expect(await registry.list()).toEqual([
      { id: 'omp', name: 'OMP', version: '1.0.0', installed: false, enabled: false, compatible: true, available: false, ready: false },
      { id: 'claude', name: 'Claude Code', version: '1.0.0', installed: false, enabled: false, compatible: true, available: true, ready: false },
      { id: 'codex', name: 'Codex', version: '1.0.0', installed: false, enabled: false, compatible: true, available: false, ready: false },
      { id: 'pi', name: 'PI', version: '1.0.0', installed: false, enabled: false, compatible: true, available: false, ready: false },
    ])
    expect(detect).toHaveBeenCalledTimes(4)
  })

  it('persists install, disable, enable and uninstall transitions atomically', async () => {
    const { registry, statePath } = await setup()
    await registry.set('claude', 'install')
    const manifestPath = join(statePath, '..', 'coding-cli-plugins', 'claude', 'manifest.json')
    expect(JSON.parse(await readFile(manifestPath, 'utf8'))).toMatchObject({ id: 'claude', adapter: 'claude', kind: 'coding-cli' })
    expect((await registry.list()).find(({ id }) => id === 'claude')).toMatchObject({ installed: true, enabled: true, ready: true })
    await registry.set('claude', 'disable')
    expect((await registry.list()).find(({ id }) => id === 'claude')).toMatchObject({ installed: true, enabled: false, ready: false })

    const reopened = new CodingCliPluginRegistry(statePath, async () => process.execPath)
    expect((await reopened.list()).find(({ id }) => id === 'claude')).toMatchObject({ installed: true, enabled: false })
    await reopened.set('claude', 'enable')
    await reopened.set('claude', 'uninstall')
    expect((await reopened.list()).find(({ id }) => id === 'claude')).toMatchObject({ installed: false, enabled: false })
    expect(JSON.parse(await readFile(statePath, 'utf8'))).toEqual({
      version: 1,
      plugins: { claude: { installed: false, enabled: false } },
    })
    await expect(stat(manifestPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('validates and persists a Claude executable override without replacing it after a failed choice', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-cli-plugins-'))
    directories.push(directory)
    const statePath = join(directory, 'plugins.json')
    const selected = join(directory, 'claude.exe')
    await writeFile(selected, 'fixture')
    let moved = false
    const detect = vi.fn(async (_id: CodingCliPluginId, options?: { refresh?: boolean; explicitPath?: string }) => {
      if (options?.explicitPath === selected && !moved) return { path: selected, version: '2.1.321', source: 'configured' as const }
      if (options?.explicitPath) return { issue: 'invalid-path' as const }
      return { path: process.execPath, version: '2.1.321', source: 'path' as const }
    })
    const registry = new CodingCliPluginRegistry(statePath, detect)

    const configured = await registry.setExecutable('claude', selected)
    expect(configured.find(({ id }) => id === 'claude')).toMatchObject({
      executablePath: await realpath(selected),
      executableVersion: '2.1.321',
      executableSource: 'configured',
    })
    await expect(registry.setExecutable('claude', join(directory, 'missing.exe'))).rejects.toThrow('invalid')
    expect(JSON.parse(await readFile(statePath, 'utf8')).plugins.claude.executablePath).toBe(selected)

    const reopened = new CodingCliPluginRegistry(statePath, detect)
    expect((await reopened.list()).find(({ id }) => id === 'claude')).toMatchObject({
      executablePath: await realpath(selected),
      executableSource: 'configured',
    })
    moved = true
    expect((await reopened.list()).find(({ id }) => id === 'claude')).toMatchObject({
      available: false, executablePath: selected, executableIssue: 'invalid-path', executableSource: 'configured',
    })
    const automatic = await reopened.setExecutable('claude', null)
    expect(automatic.find(({ id }) => id === 'claude')).toMatchObject({ executableSource: 'path' })
    expect(JSON.parse(await readFile(statePath, 'utf8')).plugins.claude).not.toHaveProperty('executablePath')
  })

  it('serializes concurrent updates without dropping either plugin', async () => {
    const { registry, statePath } = await setup()
    await Promise.all([
      registry.set('omp', 'install'),
      registry.set('claude', 'install'),
      registry.set('codex', 'install'),
    ])
    const reopened = new CodingCliPluginRegistry(statePath, async () => process.execPath)
    expect((await reopened.list()).filter(({ installed }) => installed).map(({ id }) => id)).toEqual(['omp', 'claude', 'codex'])
  })

  it('serializes install and uninstall of the same package in call order', async () => {
    const { registry, statePath } = await setup()
    const manifestPath = join(statePath, '..', 'coding-cli-plugins', 'omp', 'manifest.json')
    await registry.set('omp', 'install')

    await Promise.all([registry.set('omp', 'uninstall'), registry.set('omp', 'install')])
    expect((await registry.list()).find(({ id }) => id === 'omp')).toMatchObject({ installed: true, enabled: true })
    await expect(stat(manifestPath)).resolves.toMatchObject({ isFile: expect.any(Function) })

    await Promise.all([registry.set('omp', 'install'), registry.set('omp', 'uninstall')])
    expect((await registry.list()).find(({ id }) => id === 'omp')).toMatchObject({ installed: false, enabled: false })
    await expect(stat(manifestPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('migrates existing profiles only when no registry state exists', async () => {
    const { registry, statePath } = await setup()
    await registry.initialize(['omp', 'claude'])
    expect((await registry.list()).filter(({ installed }) => installed).map(({ id }) => id)).toEqual(['omp', 'claude'])

    const reopened = new CodingCliPluginRegistry(statePath, async () => process.execPath)
    await reopened.initialize(['codex'])
    expect((await reopened.list()).filter(({ installed }) => installed).map(({ id }) => id)).toEqual(['omp', 'claude'])
  })

  it('fails closed for malformed state and does not treat it as a first-run migration', async () => {
    const { registry, statePath } = await setup()
    await writeFile(statePath, '{invalid', 'utf8')
    expect((await registry.list()).every(({ installed }) => !installed)).toBe(true)
    await registry.initialize(['omp'])
    expect((await registry.list()).every(({ installed }) => !installed)).toBe(true)
  })

  it('fails closed for a missing or tampered installed package and reinstall repairs it', async () => {
    const { registry, statePath } = await setup()
    const manifestPath = join(statePath, '..', 'coding-cli-plugins', 'codex', 'manifest.json')
    await registry.set('codex', 'install')
    await writeFile(manifestPath, JSON.stringify({ id: 'codex', adapter: 'codex', malicious: true }), 'utf8')
    expect((await registry.list()).find(({ id }) => id === 'codex')).toMatchObject({ installed: false, enabled: false, ready: false })
    await expect(registry.requireReady('codex')).rejects.toThrow('Codex plugin is not installed')

    await registry.set('codex', 'install')
    expect((await registry.list()).find(({ id }) => id === 'codex')).toMatchObject({ installed: true, enabled: true, ready: true })
    await rm(manifestPath)
    expect((await registry.list()).find(({ id }) => id === 'codex')).toMatchObject({ installed: false, ready: false })
  })

  it('rolls back tentative state when persistence fails and remains migratable', async () => {
    const { registry, statePath } = await setup()
    expect((await registry.list()).every(({ installed }) => !installed)).toBe(true)
    await mkdir(statePath)
    await expect(registry.set('claude', 'install')).rejects.toThrow()
    expect((await registry.list()).every(({ installed }) => !installed)).toBe(true)
    await expect(registry.set('claude', 'enable')).rejects.toThrow('Install the coding CLI plugin before enabling it')

    await rm(statePath, { recursive: true })
    await registry.initialize(['omp'])
    expect((await registry.list()).filter(({ installed }) => installed).map(({ id }) => id)).toEqual(['omp'])
  })

  it('requires an installed, enabled, compatible plugin with a real executable', async () => {
    const missing = join(tmpdir(), 'aio-missing-cli-executable')
    const detect = vi.fn(async (id: CodingCliPluginId) => id === 'omp' ? process.execPath : missing)
    const { registry } = await setup(detect)
    await registry.set('omp', 'install')
    await registry.set('claude', 'install')

    await expect(registry.requireReady('omp')).resolves.toMatch(/node(?:\.exe)?$/i)
    await expect(registry.requireReady('claude')).rejects.toThrow('Claude Code CLI is not installed or configured')
    await registry.set('omp', 'disable')
    await expect(registry.requireReady('omp')).rejects.toThrow('OMP plugin is disabled')
  })

  it('rejects unknown IDs, actions and enabling before installation', async () => {
    const { registry } = await setup()
    await expect(registry.set('unknown', 'install')).rejects.toThrow('Unknown coding CLI plugin')
    await expect(registry.set('omp', 'broken')).rejects.toThrow('Unknown coding CLI plugin action')
    await expect(registry.set('omp', 'enable')).rejects.toThrow('Install the coding CLI plugin')
    await expect(registry.requireReady('unknown')).rejects.toThrow('Unknown coding CLI plugin')
  })
})
