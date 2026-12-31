import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BotConversationIndex } from '../../research/tauri-spike/bots/bot-conversation-index'
import { CodingCliPluginRegistry } from '../../research/tauri-spike/cli-plugins/registry'
import type { CodingCliPluginId } from '../../src/types/api'

const directories: string[] = []

async function setup(detect: ConstructorParameters<typeof CodingCliPluginRegistry>[1] = async () => process.execPath) {
  const directory = await mkdtemp(join(tmpdir(), 'aio-cli-plugins-'))
  directories.push(directory)
  const statePath = join(directory, 'plugins.json')
  const reopen = () => new CodingCliPluginRegistry(statePath, detect)
  return { statePath, registry: reopen(), reopen }
}

async function setupOverride() {
  const fixture = await setup(async (_id, options) => options?.explicitPath
    ? { path: options.explicitPath, source: 'configured' }
    : { path: process.execPath, source: 'path' })
  const selected = join(dirname(fixture.statePath), 'custom claude.exe')
  await writeFile(selected, 'fixture', { mode: 0o700 })
  return { ...fixture, selected: await realpath(selected) }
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

  describe.each(['install', 'disable', 'enable', 'uninstall'] as const)('%s with a Claude override', (action) => {
    it('preserves the configured path across restart', async () => {
      const { registry, reopen, selected, statePath } = await setupOverride()
      if (action !== 'install') await registry.set('claude', 'install')
      if (action === 'enable') await registry.set('claude', 'disable')
      await registry.setExecutable('claude', selected)

      const result = await registry.set('claude', action)
      const saved = JSON.parse(await readFile(statePath, 'utf8')).plugins.claude
      const restarted = reopen()
      const enabled = action === 'install' || action === 'enable'
      const flags = { installed: action !== 'uninstall', enabled }
      const status = { ...flags, ready: enabled, executablePath: selected, executableSource: 'configured' }
      expect({
        saved,
        immediate: result.find(({ id }) => id === 'claude'),
        restarted: (await restarted.list()).find(({ id }) => id === 'claude'),
      }).toMatchObject({ saved: { ...flags, executablePath: selected }, immediate: status, restarted: status })
      if (enabled) await expect(restarted.requireReady('claude')).resolves.toBe(selected)
      else await expect(restarted.requireReady('claude')).rejects.toThrow(/disabled|not installed/)
    })
  })

  it('keeps the override through disable, restart, enable and reinstall', async () => {
    const { registry, reopen, selected, statePath } = await setupOverride()
    await registry.set('claude', 'install')
    await registry.setExecutable('claude', selected)
    await registry.set('claude', 'disable')

    const restarted = reopen()
    await restarted.set('claude', 'enable')
    await expect(restarted.requireReady('claude')).resolves.toBe(selected)
    await restarted.set('claude', 'uninstall')
    const snapshot = await readFile(statePath, 'utf8')
    await expect(restarted.set('claude', 'enable')).rejects.toThrow('Install the coding CLI plugin')
    expect(await readFile(statePath, 'utf8')).toBe(snapshot)

    const uninstalled = reopen()
    await uninstalled.set('claude', 'install')
    await expect(uninstalled.requireReady('claude')).resolves.toBe(selected)
  })

  it('reads a disabled v1 override without migrating historical profiles or granting launch access', async () => {
    const { registry, reopen, selected, statePath } = await setupOverride()
    await registry.set('claude', 'install')
    const legacy = JSON.stringify({
      version: 1,
      plugins: { claude: { installed: true, enabled: false, executablePath: selected } },
    })
    await writeFile(statePath, legacy)

    const restarted = reopen()
    const migrate = vi.fn(async (): Promise<CodingCliPluginId[]> => ['claude', 'codex'])
    const statuses = await restarted.initialize(migrate)
    expect(migrate).not.toHaveBeenCalled()
    expect(statuses.find(({ id }) => id === 'claude')).toMatchObject({
      installed: true, enabled: false, ready: false, executablePath: selected, executableSource: 'configured',
    })
    await expect(restarted.requireReady('claude')).rejects.toThrow('disabled')
    expect(await readFile(statePath, 'utf8')).toBe(legacy)
  })

  it('only clears the override on explicit reset and resumes automatic detection after restart', async () => {
    const { registry, reopen, selected, statePath } = await setupOverride()
    await registry.set('claude', 'install')
    await registry.setExecutable('claude', selected)
    await expect(reopen().requireReady('claude')).resolves.toBe(selected)
    await expect(registry.setExecutable('claude', '  ')).rejects.toThrow()
    await expect(registry.requireReady('claude')).resolves.toBe(selected)

    const automatic = await registry.setExecutable('claude', null)
    const expected = { ready: true, executablePath: await realpath(process.execPath), executableSource: 'path' }
    expect(automatic.find(({ id }) => id === 'claude')).toMatchObject(expected)
    expect(JSON.parse(await readFile(statePath, 'utf8')).plugins.claude).toEqual({ installed: true, enabled: true })
    const restarted = reopen()
    expect((await restarted.list()).find(({ id }) => id === 'claude')).toMatchObject(expected)
    await expect(restarted.requireReady('claude')).resolves.toBe(expected.executablePath)
  })

  it('isolates Claude configuration from other plugins and their lifecycle changes', async () => {
    const { registry, reopen, selected } = await setupOverride()
    await registry.set('claude', 'install')
    await registry.setExecutable('claude', selected)
    for (const id of ['omp', 'codex', 'pi'] as const) {
      await registry.set(id, 'install')
      await expect(registry.setExecutable(id, selected)).rejects.toThrow(/automatically|cannot be configured/)
      await expect(registry.requireReady(id)).resolves.toBe(await realpath(process.execPath))
      await registry.set(id, 'disable')
      await registry.set(id, 'uninstall')
    }
    await expect(reopen().requireReady('claude')).resolves.toBe(selected)
  })

  it('keeps five provider histories distinct after disable and uninstall without restoring launch access', async () => {
    const { registry, reopen, statePath } = await setup()
    const root = dirname(statePath)
    const path = join(root, 'bot-conversations-v1.json')
    const index = new BotConversationIndex(path)
    const providers = ['omp', 'claude', 'codex', 'pi', 'grok-build'] as const
    const resume = join(root, 'shared-session')
    for (const id of providers) await index.bind(id, resume, 'project', root, `history-${id}`)
    await registry.set('claude', 'install')
    await registry.set('codex', 'install')
    await registry.set('claude', 'disable')
    await registry.set('codex', 'uninstall')

    const restored = new BotConversationIndex(path)
    for (const id of providers) {
      await expect(restored.find(id, resume, root, 'project')).resolves.toBe(`history-${id}`)
      await expect(restored.find(id, resume, root, 'other')).resolves.toBeUndefined()
    }
    const restarted = reopen()
    await expect(restarted.requireReady('claude')).rejects.toThrow('disabled')
    await expect(restarted.requireReady('codex')).rejects.toThrow('not installed')
    await expect(restarted.requireReady('grok-build')).rejects.toThrow('Unknown coding CLI plugin')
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
