import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isBroadProjectRoot, ProjectService } from '../../electron/main/projects'
import { JsonStateStore } from '../../electron/main/store'
import type { SessionRecord } from '../../src/types/api'

const electronMocks = vi.hoisted(() => ({
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
}))
vi.mock('electron', () => electronMocks)

// chmod cannot deny directory reads on Windows or when running as root.
let deniedDirectory: string | undefined
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    readdir: async (...args: Parameters<typeof fs.readdir>) => {
      if (args[0] === deniedDirectory) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
      return fs.readdir(...args)
    },
  }
})

const stores: JsonStateStore[] = []
const dirs: string[] = []
function identity(path: string): { dev: string; ino: string; birthtimeNs?: string } {
  const info = lstatSync(path, { bigint: true })
  return {
    dev: info.dev.toString(),
    ino: info.ino.toString(),
    birthtimeNs: info.birthtimeNs > 0n ? info.birthtimeNs.toString() : undefined,
  }
}
const identities = (...paths: string[]) => Object.fromEntries(paths.map((path) => [realpathSync(path), identity(path)]))
afterEach(async () => {
  electronMocks.dialog.showOpenDialog.mockReset()
  electronMocks.dialog.showSaveDialog.mockReset()
  // Even read-only tests start an asynchronous state file initialization.
  for (const store of stores.splice(0)) await store.beginShutdown()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

function setup(): { root: string; service: ProjectService; store: JsonStateStore } {
  const dir = mkdtempSync(join(tmpdir(), 'prime-work-files-')); dirs.push(dir)
  const root = join(dir, 'project'); mkdirSync(root)
  const store = new JsonStateStore(join(dir, 'state.json'))
  stores.push(store)
  const service = new ProjectService(store, () => null)
  return { root, service, store }
}

function session(id: string, projectPath: string, createdAt: string, updatedAt: string): SessionRecord {
  return {
    id,
    harness: 'omp',
    filePath: join(projectPath, `${id}.jsonl`),
    projectPath,
    title: id,
    createdAt,
    updatedAt,
    status: 'idle',
    depth: 0,
    archived: false,
  }
}

function deferred<T>() {
  let resolvePromise!: (value: T | PromiseLike<T>) => void
  let rejectPromise!: (reason?: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  return { promise, resolve: resolvePromise, reject: rejectPromise }
}

describe('ProjectService list enrichment', () => {
  it('aggregates canonical session metadata once for persisted and inferred projects', async () => {
    const { root, service, store } = setup()
    const projectAlias = `${root}-alias`
    const additionalFolder = `${root}-additional`
    const inferred = `${root}-inferred`
    const dismissed = `${root}-dismissed`
    const missing = `${root}-missing`
    symlinkSync(root, projectAlias, 'junction')
    mkdirSync(additionalFolder)
    mkdirSync(inferred)
    mkdirSync(dismissed)
    const sessions = [
      session('persisted-newer', root, '2026-02-03T00:00:00.000Z', '2026-02-04T00:00:00.000Z'),
      session('persisted-alias', projectAlias, '2026-02-01T00:00:00.000Z', '2026-02-06T00:00:00.000Z'),
      session('persisted-additional', additionalFolder, '2026-02-02T00:00:00.000Z', '2026-02-05T00:00:00.000Z'),
      session('inferred-newer', inferred, '2026-03-03T00:00:00.000Z', '2026-03-04T00:00:00.000Z'),
      session('inferred-older', inferred, '2026-03-01T00:00:00.000Z', '2026-03-07T00:00:00.000Z'),
      session('dismissed', dismissed, '2026-04-01T00:00:00.000Z', '2026-04-02T00:00:00.000Z'),
      session('missing', missing, '2026-05-01T00:00:00.000Z', '2026-05-02T00:00:00.000Z'),
    ]
    const filterSpy = vi.spyOn(sessions, 'filter')
    const now = '2026-01-01T00:00:00.000Z'
    await store.update((state) => {
      state.projects.push({
        id: 'persisted', harness: 'omp', name: 'Persisted', path: root,
        // Canonical aliases and repeated folders must not multiply counts.
        folders: [root, projectAlias, additionalFolder, additionalFolder], primaryFolder: root, pinned: true,
        createdAt: now, lastOpenedAt: '2026-05-01T00:00:00.000Z', folderIdentities: identities(root, additionalFolder),
      })
      state.dismissedProjectPaths.push(dismissed)
    })
    service.bindProviders({ sessions: async () => sessions, branch: async () => undefined })

    const records = await service.list()

    expect(filterSpy).not.toHaveBeenCalled()
    expect(records.map((record) => record.id)).toEqual([
      'persisted',
      expect.stringMatching(/^inferred-/),
    ])
    expect(records[0]).toMatchObject({
      id: 'persisted',
      createdAt: now,
      lastOpenedAt: '2026-05-01T00:00:00.000Z',
      sessionCount: 3,
    })
    expect(records[1]).toMatchObject({
      path: realpathSync(inferred),
      createdAt: '2026-03-01T00:00:00.000Z',
      lastOpenedAt: '2026-03-07T00:00:00.000Z',
      sessionCount: 2,
      inferred: true,
    })
    expect(records.some((record) => record.path === realpathSync(dismissed))).toBe(false)
    expect(records.some((record) => record.path === resolve(missing))).toBe(false)
  })

  it('bounds overlapping branch enrichment without changing record order or undefined branches', async () => {
    const { root, service, store } = setup()
    const concurrencyLimit = 4
    const projectRoots = [root]
    for (let index = 1; index < concurrencyLimit + 2; index += 1) {
      const path = `${root}-${index}`
      mkdirSync(path)
      projectRoots.push(path)
    }
    const now = '2026-01-01T00:00:00.000Z'
    await store.update((state) => {
      for (const [index, path] of projectRoots.entries()) state.projects.push({
        id: `project-${index}`, harness: 'omp', name: `Project ${index}`, path,
        folders: [path], primaryFolder: path, pinned: false,
        createdAt: now, lastOpenedAt: now, folderIdentities: identities(path),
      })
    })

    const gates = projectRoots.map(() => deferred<string | undefined>())
    const firstStarted = deferred<void>()
    const nextStarted = deferred<void>()
    const started: string[] = []
    let active = 0
    let maximumActive = 0
    service.bindProviders({ sessions: async () => [], branch: async (cwd) => {
      const index = projectRoots.indexOf(cwd)
      started.push(cwd)
      active += 1
      maximumActive = Math.max(maximumActive, active)
      if (started.length === 1) firstStarted.resolve()
      if (started.length === concurrencyLimit + 1) nextStarted.resolve()
      try { return await gates[index].promise }
      finally { active -= 1 }
    } })

    const listing = service.list()
    await firstStarted.promise
    try {
      expect(started).toEqual(projectRoots.slice(0, concurrencyLimit))
      expect(maximumActive).toBe(concurrencyLimit)

      gates[0].resolve('branch-0')
      await nextStarted.promise
      expect(active).toBe(concurrencyLimit)

      for (let index = 1; index < gates.length; index += 1) {
        gates[index].resolve(index === gates.length - 1 ? undefined : `branch-${index}`)
      }
      const records = await listing
      expect(records.map((record) => record.id)).toEqual(projectRoots.map((_path, index) => `project-${index}`))
      expect(records.map((record) => record.gitBranch)).toEqual([
        'branch-0', 'branch-1', 'branch-2', 'branch-3', 'branch-4', undefined,
      ])
      expect(maximumActive).toBe(concurrencyLimit)
    } finally {
      for (const gate of gates) gate.resolve(undefined)
      await listing.catch(() => undefined)
    }
  })

  it('publishes authorization before enrichment and still propagates branch failures', async () => {
    const { root, service, store } = setup()
    const now = new Date().toISOString()
    await store.update((state) => { state.projects.push({
      id: 'project', harness: 'omp', name: 'Project', path: root, folders: [root], primaryFolder: root,
      pinned: false, createdAt: now, lastOpenedAt: now, folderIdentities: identities(root),
    }) })
    service.bindProviders({ sessions: async () => [], branch: async (cwd) => {
      await expect(service.authorizeCwd(cwd)).resolves.toBe(realpathSync(root))
      throw new Error('branch inspection failed')
    } })

    await expect(service.list()).rejects.toThrow('branch inspection failed')
    await expect(service.authorizeCwd(root)).resolves.toBe(realpathSync(root))
  })

  it('does not start queued branch lookups after a concurrent lookup fails', async () => {
    const { root, service, store } = setup()
    const concurrencyLimit = 4
    const projectRoots = [root]
    for (let index = 1; index <= concurrencyLimit; index += 1) {
      const path = `${root}-failure-${index}`
      mkdirSync(path)
      projectRoots.push(path)
    }
    const now = new Date().toISOString()
    await store.update((state) => {
      for (const [index, path] of projectRoots.entries()) state.projects.push({
        id: `failure-${index}`, harness: 'omp', name: `Failure ${index}`, path,
        folders: [path], primaryFolder: path, pinned: false,
        createdAt: now, lastOpenedAt: now, folderIdentities: identities(path),
      })
    })

    const gates = projectRoots.map(() => deferred<string | undefined>())
    const saturated = deferred<void>()
    const initialSettled = deferred<void>()
    const started: string[] = []
    let settled = 0
    service.bindProviders({ sessions: async () => [], branch: async (cwd) => {
      const index = projectRoots.indexOf(cwd)
      started.push(cwd)
      if (started.length === concurrencyLimit) saturated.resolve()
      try { return await gates[index].promise }
      finally {
        settled += 1
        if (settled === concurrencyLimit) initialSettled.resolve()
      }
    } })

    const listing = service.list()
    await saturated.promise
    const primaryFailure = new Error('primary branch failure')
    gates[0].reject(primaryFailure)
    await expect(listing).rejects.toBe(primaryFailure)

    // A second in-flight rejection is still owned by mapLimit's workers. The
    // remaining active calls settle, but the fifth lookup must stay queued.
    gates[1].reject(new Error('secondary branch failure'))
    gates[2].resolve('branch-2')
    gates[3].resolve('branch-3')
    await initialSettled.promise
    await Promise.resolve()
    await Promise.resolve()

    expect(started).toEqual(projectRoots.slice(0, concurrencyLimit))
    await expect(service.authorizeCwd(projectRoots.at(-1)!)).resolves.toBe(realpathSync(projectRoots.at(-1)!))
  })
})

describe('broad project root authorization', () => {
  it.each([
    ['POSIX filesystem root', '/', { platform: 'linux', homePath: '/Users/alice' }],
    ['POSIX home directory', '/Users/alice', { platform: 'darwin', homePath: '/Users/alice' }],
    ['Windows system drive root', 'C:\\', { platform: 'win32', homePath: 'C:\\Users\\Alice' }],
    ['Windows secondary drive root', 'D:/', { platform: 'win32', homePath: 'C:\\Users\\Alice' }],
    ['Windows UNC share root', '\\\\server\\share', { platform: 'win32', homePath: 'C:\\Users\\Alice' }],
    ['Windows extended UNC share root', '\\\\?\\UNC\\server\\share\\', { platform: 'win32', homePath: 'C:\\Users\\Alice' }],
    ['Windows home directory case-insensitively', 'c:\\users\\alice', { platform: 'win32', homePath: 'C:\\Users\\Alice' }],
  ] as const)('classifies %s as too broad', (_label, path, options) => {
    expect(isBroadProjectRoot(path, options)).toBe(true)
  })

  it.each([
    ['POSIX project', '/Users/alice/work/app', { platform: 'darwin', homePath: '/Users/alice' }],
    ['POSIX home-name sibling', '/Users/alice-other', { platform: 'darwin', homePath: '/Users/alice' }],
    ['Windows project', 'C:\\Users\\Alice\\work\\app', { platform: 'win32', homePath: 'C:\\Users\\Alice' }],
    ['Windows UNC project', '\\\\server\\share\\work\\app', { platform: 'win32', homePath: 'C:\\Users\\Alice' }],
  ] as const)('allows %s', (_label, path, options) => {
    expect(isBroadProjectRoot(path, options)).toBe(false)
  })

  it.each([
    ['filesystem root', parse(realpathSync(tmpdir())).root],
    ['home directory', realpathSync(homedir())],
  ])('rejects a direct grant for the %s before persisting it', async (_label, path) => {
    const { service, store } = setup()
    electronMocks.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [path] })

    await expect(service.add()).rejects.toThrow(/Broad filesystem roots cannot be added as projects/)
    expect(store.snapshot().projects).toEqual([])
  })

  it.each([
    ['filesystem root', parse(realpathSync(tmpdir())).root],
    ['home directory', realpathSync(homedir())],
  ])('keeps a persisted %s visible but quarantined from authorization', async (_label, path) => {
    const { root, service, store } = setup()
    const now = new Date().toISOString()
    await store.update((state) => { state.projects.push({
      id: 'broad-project', harness: 'omp', name: 'Broad project', path, folders: [path], primaryFolder: path,
      pinned: false, createdAt: now, lastOpenedAt: now, folderIdentities: identities(path),
    }) })

    expect((await service.list()).map((project) => project.id)).toEqual(['broad-project'])
    await expect(service.authorizeCwd(path === parse(root).root ? root : path)).rejects.toThrow(/unsafe broad.*remove it and add a narrower project folder/i)
  })

  it('does not reauthorize a quarantined broad grant while rebuilding after removal', async () => {
    const { root, service, store } = setup()
    const filesystemRoot = parse(realpathSync(tmpdir())).root
    const now = new Date().toISOString()
    await store.update((state) => { state.projects.push(
      {
        id: 'broad-project', harness: 'omp', name: 'Broad project', path: filesystemRoot, folders: [filesystemRoot], primaryFolder: filesystemRoot,
        pinned: false, createdAt: now, lastOpenedAt: now, folderIdentities: identities(filesystemRoot),
      },
      {
        id: 'narrow-project', harness: 'omp', name: 'Narrow project', path: root, folders: [root], primaryFolder: root,
        pinned: false, createdAt: now, lastOpenedAt: now, folderIdentities: identities(root),
      },
    ) })

    await service.list()
    await expect(service.authorizeCwd(root)).resolves.toBe(realpathSync(root))
    await expect(service.remove('narrow-project')).resolves.toBe(true)
    await expect(service.authorizeCwd(root)).rejects.toThrow(/unsafe broad.*remove it and add a narrower project folder/i)
  })
})

describe('ProjectService file listing', () => {
  it('lists project files while excluding generated trees and symlinks', async () => {
    const { root, service, store } = setup()
    mkdirSync(join(root, 'src')); mkdirSync(join(root, '.git')); mkdirSync(join(root, 'node_modules')); mkdirSync(join(root, 'vendor')); mkdirSync(join(root, 'release'))
    writeFileSync(join(root, 'README.md'), 'read me')
    writeFileSync(join(root, 'src', 'index.ts'), 'export {}')
    writeFileSync(join(root, '.git', 'config'), 'private metadata')
    writeFileSync(join(root, 'node_modules', 'dependency.js'), 'generated')
    writeFileSync(join(root, 'vendor', 'autoload.php'), 'generated vendor file')
    writeFileSync(join(root, 'release', 'Prime Work.dmg'), 'generated')
    symlinkSync(join(root, 'src'), join(root, 'src-link'), 'junction')
    await store.update((state) => { state.projects.push({ id: 'project', harness: 'omp', name: 'Project', path: root, folders: [root], primaryFolder: root, pinned: false, createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(), folderIdentities: identities(root) }) })

    await service.list()
    expect(await service.listFiles(root)).toEqual({
      entries: [
        { path: 'src', type: 'directory' },
        { path: 'src/index.ts', type: 'file' },
        { path: 'README.md', type: 'file' },
      ],
      skipped: 0,
      truncated: false,
    })
  })

  it('skips unreadable directories and reports how many were skipped', async () => {
    const { root, service, store } = setup()
    mkdirSync(join(root, 'readable'))
    writeFileSync(join(root, 'readable', 'kept.txt'), 'kept')
    mkdirSync(join(root, 'unreadable'))
    writeFileSync(join(root, 'unreadable', 'hidden.txt'), 'hidden')
    deniedDirectory = realpathSync(join(root, 'unreadable'))
    await store.update((state) => { state.projects.push({ id: 'project', harness: 'omp', name: 'Project', path: root, folders: [root], primaryFolder: root, pinned: false, createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(), folderIdentities: identities(root) }) })
    await service.list()
    try {
      const listing = await service.listFiles(root)
      expect(listing.entries).toContainEqual({ path: 'readable/kept.txt', type: 'file' })
      expect(listing.entries.some((entry) => entry.path === 'unreadable/hidden.txt')).toBe(false)
      expect(listing.skipped).toBe(1)
    } finally {
      deniedDirectory = undefined
    }
  })

  it('rejects paths that have not been added as projects', async () => {
    const { root, service } = setup()
    await expect(service.listFiles(root)).rejects.toThrow(/not inside an added OMP Work project/)
  })

  it('listDirectory lists only the immediate children of the requested directory', async () => {
    const { root, service, store } = setup()
    mkdirSync(join(root, 'src')); mkdirSync(join(root, '.git')); mkdirSync(join(root, 'node_modules'))
    writeFileSync(join(root, 'README.md'), 'read me')
    writeFileSync(join(root, 'src', 'index.ts'), 'export {}')
    writeFileSync(join(root, '.git', 'config'), 'private metadata')
    symlinkSync(join(root, 'src'), join(root, 'src-link'), 'junction')
    await store.update((state) => { state.projects.push({ id: 'project', harness: 'omp', name: 'Project', path: root, folders: [root], primaryFolder: root, pinned: false, createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(), folderIdentities: identities(root) }) })
    await service.list()

    expect(await service.listDirectory(root, root)).toEqual({
      entries: [
        { path: 'src', type: 'directory' },
        { path: 'README.md', type: 'file' },
      ],
      skipped: 0,
      truncated: false,
    })

    expect(await service.listDirectory(root, join(root, 'src'))).toEqual({
      entries: [{ path: 'src/index.ts', type: 'file' }],
      skipped: 0,
      truncated: false,
    })
  })

  it('listDirectory reports an unreadable target directory as skipped instead of throwing', async () => {
    const { root, service, store } = setup()
    mkdirSync(join(root, 'unreadable'))
    writeFileSync(join(root, 'unreadable', 'hidden.txt'), 'hidden')
    deniedDirectory = realpathSync(join(root, 'unreadable'))
    await store.update((state) => { state.projects.push({ id: 'project', harness: 'omp', name: 'Project', path: root, folders: [root], primaryFolder: root, pinned: false, createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(), folderIdentities: identities(root) }) })
    await service.list()
    try {
      expect(await service.listDirectory(root, join(root, 'unreadable'))).toEqual({ entries: [], skipped: 1, truncated: false })
    } finally {
      deniedDirectory = undefined
    }
  })

  it('listDirectory rejects a directory belonging to a different authorized project', async () => {
    const { root, service, store } = setup()
    const other = join(root, '..', 'other-project'); mkdirSync(other)
    await store.update((state) => { state.projects.push(
      { id: 'project', harness: 'omp', name: 'Project', path: root, folders: [root], primaryFolder: root, pinned: false, createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(), folderIdentities: identities(root) },
      { id: 'other', harness: 'omp', name: 'Other', path: other, folders: [other], primaryFolder: other, pinned: false, createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(), folderIdentities: identities(other) },
    ) })
    await service.list()

    await expect(service.listDirectory(root, other)).rejects.toThrow(/directory must be inside root/)
  })

  it.skipIf(process.platform === 'win32')('preserves backslashes in POSIX filenames', async () => {
    const { root, service, store } = setup()
    writeFileSync(join(root, 'weird\\name.txt'), 'posix filename with a backslash')
    await store.update((state) => { state.projects.push({ id: 'project', harness: 'omp', name: 'Project', path: root, folders: [root], primaryFolder: root, pinned: false, createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(), folderIdentities: identities(root) }) })

    await service.list()
    expect(await service.listFiles(root)).toEqual({ entries: [{ path: 'weird\\name.txt', type: 'file' }], skipped: 0, truncated: false })
  })

  it('migrates explicit project grants created before folder identities were persisted', async () => {
    const { root, service, store } = setup()
    writeFileSync(join(root, 'README.md'), 'read me')
    await store.update((state) => { state.projects.push({
      id: 'legacy-project', harness: 'omp', name: 'Legacy project', path: root, folders: [root], primaryFolder: root, pinned: false,
      createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(),
    }) })

    expect(await service.listFiles(root)).toEqual({ entries: [{ path: 'README.md', type: 'file' }], skipped: 0, truncated: false })
    expect(store.snapshot().projects[0].folderIdentities).toEqual(identities(root))
  })

  it('upgrades a legacy grant after a remount renumbers the filesystem device', async () => {
    const { root, service, store } = setup()
    const current = identity(root)
    expect(current.birthtimeNs).toBeDefined()
    const legacy = { dev: (BigInt(current.dev) + 1n).toString(), ino: current.ino }
    await store.update((state) => { state.projects.push({
      id: 'legacy-remount', harness: 'omp', name: 'Legacy remount', path: root, folders: [root], primaryFolder: root,
      pinned: false, createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(), folderIdentities: { [realpathSync(root)]: legacy },
    }) })

    await expect(service.authorizeCwd(root)).resolves.toBe(realpathSync(root))
    expect(store.snapshot().projects[0].folderIdentities?.[realpathSync(root)]).toEqual(current)
  })

  it('does not migrate a legacy cross-device identity when the folder postdates the grant', async () => {
    const { root, service, store } = setup()
    const current = identity(root)
    expect(current.birthtimeNs).toBeDefined()
    const legacy = { dev: (BigInt(current.dev) + 1n).toString(), ino: current.ino }
    await store.update((state) => { state.projects.push({
      id: 'legacy-replacement', harness: 'omp', name: 'Legacy replacement', path: root, folders: [root], primaryFolder: root,
      pinned: false, createdAt: new Date(0).toISOString(), lastOpenedAt: new Date().toISOString(), folderIdentities: { [realpathSync(root)]: legacy },
    }) })

    await expect(service.authorizeCwd(root)).rejects.toThrow(/identity changed/)
    expect(store.snapshot().projects[0].folderIdentities?.[realpathSync(root)]).toEqual(legacy)
  })

  it('does not migrate a legacy same-device identity when the folder postdates the grant', async () => {
    const { root, service, store } = setup()
    const current = identity(root)
    expect(current.birthtimeNs).toBeDefined()
    const legacy = { dev: current.dev, ino: current.ino }
    await store.update((state) => { state.projects.push({
      id: 'legacy-same-device-replacement', harness: 'omp', name: 'Legacy same-device replacement', path: root, folders: [root], primaryFolder: root,
      pinned: false, createdAt: new Date(0).toISOString(), lastOpenedAt: new Date().toISOString(), folderIdentities: { [realpathSync(root)]: legacy },
    }) })

    await expect(service.authorizeCwd(root)).rejects.toThrow(/identity changed/)
    expect(store.snapshot().projects[0].folderIdentities?.[realpathSync(root)]).toEqual(legacy)
  })

  it('rejects a project folder swapped while its canonical path is being resolved', async () => {
    const { root, store } = setup()
    const original = `${root}-original`
    const replacement = `${root}-replacement`
    mkdirSync(replacement)
    let swapped = false
    const service = new ProjectService(store, () => null, 'omp', {
      lstat: (path) => lstat(path, { bigint: true }),
      realpath: async (path) => {
        if (!swapped) {
          swapped = true
          renameSync(root, original)
          symlinkSync(replacement, root, 'junction')
        }
        return realpath(path)
      },
    })
    const captureFolderIdentity = (service as unknown as {
      captureFolderIdentity(path: string): Promise<unknown>
    }).captureFolderIdentity.bind(service)

    await expect(captureFolderIdentity(root)).rejects.toThrow(/identity changed while it was being verified/)
  })

  it('keeps a fingerprinted grant across a filesystem device renumber', async () => {
    const { root, service, store } = setup()
    const current = identity(root)
    expect(current.birthtimeNs).toBeDefined()
    const beforeRemount = { ...current, dev: (BigInt(current.dev) + 1n).toString() }
    await store.update((state) => { state.projects.push({
      id: 'fingerprinted-remount', harness: 'omp', name: 'Fingerprinted remount', path: root, folders: [root], primaryFolder: root,
      pinned: false, createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(), folderIdentities: { [realpathSync(root)]: beforeRemount },
    }) })

    await expect(service.authorizeCwd(root)).resolves.toBe(realpathSync(root))
    expect(store.snapshot().projects[0].folderIdentities?.[realpathSync(root)]).toEqual(current)
  })

  it('rejects a same-inode folder whose persisted birth time does not match', async () => {
    const { root, service, store } = setup()
    const current = identity(root)
    expect(current.birthtimeNs).toBeDefined()
    const replaced = { ...current, birthtimeNs: (BigInt(current.birthtimeNs!) + 1n).toString() }
    await store.update((state) => { state.projects.push({
      id: 'replaced', harness: 'omp', name: 'Replaced', path: root, folders: [root], primaryFolder: root,
      pinned: false, createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(), folderIdentities: { [realpathSync(root)]: replaced },
    }) })

    await expect(service.authorizeCwd(root)).rejects.toThrow(/identity changed/)
    expect(store.snapshot().projects[0].folderIdentities?.[realpathSync(root)]).toEqual(replaced)
  })

  it('revokes a grant when its directory is replaced by a symlink, including after restart', async () => {
    const { root, service, store } = setup()
    const original = `${root}-original`
    const unrelated = `${root}-unrelated`
    mkdirSync(unrelated)
    await store.update((state) => { state.projects.push({
      id: 'project', harness: 'omp', name: 'Project', path: root, folders: [root], primaryFolder: root, pinned: false,
      createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(), folderIdentities: identities(root),
    }) })
    await service.list()
    expect(await service.authorizeCwd(root)).toBe(realpathSync(root))

    renameSync(root, original)
    symlinkSync(unrelated, root, 'junction')
    await expect(service.authorizeCwd(root)).rejects.toThrow(/identity changed/)
    await expect(service.listFiles(root)).rejects.toThrow(/identity changed/)

    const restarted = new ProjectService(new JsonStateStore(resolve(root, '..', 'state.json')), () => null)
    restarted.bindProviders({ sessions: async () => [], branch: async () => undefined })
    await restarted.list()
    await expect(restarted.authorizeCwd(root)).rejects.toThrow(/identity changed/)
  })

  it('revokes a grant when its directory is replaced by a regular file', async () => {
    const { root, service, store } = setup()
    await store.update((state) => { state.projects.push({
      id: 'project', harness: 'omp', name: 'Project', path: root, folders: [root], primaryFolder: root, pinned: false,
      createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(), folderIdentities: identities(root),
    }) })
    await service.list()
    expect(await service.authorizeCwd(root)).toBe(realpathSync(root))

    rmSync(root, { recursive: true })
    writeFileSync(root, 'not a directory')
    await expect(service.authorizeCwd(root)).rejects.toThrow(/cwd must be a directory|identity changed/)
  })

  it('serves authorization from the previous complete map while a list refresh is in flight', async () => {
    const { root, service, store } = setup()
    const second = `${root}-second`
    mkdirSync(second)
    const now = new Date().toISOString()
    await store.update((state) => { state.projects.push(
      { id: 'project-a', harness: 'omp', name: 'A', path: root, folders: [root], primaryFolder: root, pinned: false, createdAt: now, lastOpenedAt: now, folderIdentities: identities(root) },
      { id: 'project-b', harness: 'omp', name: 'B', path: second, folders: [second], primaryFolder: second, pinned: false, createdAt: now, lastOpenedAt: now, folderIdentities: identities(second) },
    ) })
    let armed = false
    let markEntered!: () => void
    let releaseBranch!: () => void
    const entered = new Promise<void>((resolveEntered) => { markEntered = resolveEntered })
    const release = new Promise<void>((resolveRelease) => { releaseBranch = resolveRelease })
    service.bindProviders({ sessions: async () => [], branch: async (cwd) => {
      if (armed && cwd === root) { markEntered(); await release }
      return 'main'
    } })

    await service.list()
    armed = true
    const refresh = service.list()
    await entered
    // The refresh is parked inside branch enrichment: lookups must keep
    // resolving against a complete authorization map.
    await expect(service.authorizeCwd(second)).resolves.toBe(realpathSync(second))
    await expect(service.authorizeCwd(root)).resolves.toBe(realpathSync(root))
    releaseBranch()
    const records = await refresh
    expect(records.find((record) => record.id === 'project-a')?.gitBranch).toBe('main')
  })

  it('revokes a grant when a different directory is recreated at the same path', async () => {
    const { root, service, store } = setup()
    await store.update((state) => { state.projects.push({
      id: 'project', harness: 'omp', name: 'Project', path: root, folders: [root], primaryFolder: root, pinned: false,
      createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(), folderIdentities: identities(root),
    }) })
    await service.list()
    const replacement = `${root}-replacement`
    // Allocate while the original exists so the replacement cannot reuse its inode.
    mkdirSync(replacement)
    rmSync(root, { recursive: true })
    renameSync(replacement, root)
    await expect(service.authorizeCwd(root)).rejects.toThrow(/identity changed/)
  })

})

describe('ProjectService worktrees', () => {
  it('returns no checkout choices for an authorized non-Git project', async () => {
    const { root, service, store } = setup()
    const now = new Date().toISOString()
    await store.update((state) => { state.projects.push({
      id: 'plain-project', harness: 'omp', name: 'Plain project', path: root, folders: [root], primaryFolder: root,
      pinned: false, createdAt: now, lastOpenedAt: now, folderIdentities: identities(root),
    }) })
    await service.list()

    await expect(service.listWorktrees(root)).resolves.toEqual([])
  })

  it('lists linked worktrees and grants only paths registered to the authorized repository', async () => {
    const { root, service, store } = setup()
    const runGit = (...args: string[]): void => {
      const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
      if (result.status !== 0) throw new Error(result.stderr)
    }
    runGit('init', '-q')
    runGit('config', 'user.name', 'Prime Work Test')
    runGit('config', 'user.email', 'test@example.com')
    writeFileSync(join(root, 'file.txt'), 'base\n')
    runGit('add', 'file.txt')
    runGit('commit', '-qm', 'base')
    const linked = join(resolve(root, '..'), 'linked-worktree')
    const outsider = join(resolve(root, '..'), 'not-a-worktree')
    dirs.push(linked, outsider)
    runGit('worktree', 'add', '-qb', 'linked-test', linked)
    mkdirSync(outsider)
    const now = new Date().toISOString()
    await store.update((state) => { state.projects.push({
      id: 'project', harness: 'omp', name: 'Project', path: root, folders: [root], primaryFolder: root,
      pinned: false, createdAt: now, lastOpenedAt: now, folderIdentities: identities(root),
    }) })
    await service.list()

    expect(await service.listWorktrees(root)).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: realpathSync(root), current: true }),
      expect.objectContaining({ path: realpathSync(linked), branch: 'linked-test', current: false }),
    ]))
    const opened = await service.openWorktree(root, realpathSync(linked))
    expect(opened.path).toBe(realpathSync(linked))
    await expect(service.authorizeCwd(linked)).resolves.toBe(realpathSync(linked))
    await expect(service.openWorktree(root, outsider)).rejects.toThrow(/not linked to the authorized Git repository/i)
    expect(store.snapshot().projects.some((project) => resolve(project.path) === resolve(outsider))).toBe(false)
  })
})
