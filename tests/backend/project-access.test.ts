import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { FolderIdentity, PersistedProject } from '../../electron/main/store'
import { AgentWorktreeManager } from '../../research/tauri-spike/worktrees/agent-worktrees'
import { agentWorktreeOwner, authorizedCwd, readTranscriptFile, resolveAuthorizedDocument, resolveAuthorizedFolder } from '../../research/tauri-spike/projects/project-access'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, realpath: vi.fn(fs.realpath), lstat: vi.fn(fs.lstat) }
})

const roots: string[] = []

afterEach(async () => {
  while (roots.length) {
    const root = roots.pop()
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

async function folderIdentity(path: string): Promise<FolderIdentity> {
  const info = await lstat(path, { bigint: true })
  return { dev: info.dev.toString(), ino: info.ino.toString(), birthtimeNs: info.birthtimeNs.toString() }
}

function projectFor(root: string, identity: FolderIdentity): PersistedProject {
  const now = new Date().toISOString()
  return {
    id: 'project-1', harness: 'omp', name: 'project', path: root, folders: [root], primaryFolder: root,
    pinned: false, createdAt: now, lastOpenedAt: now, folderIdentities: { [root]: identity },
  }
}

function storeFor(project: PersistedProject) {
  return { getProjects: () => [project] }
}

describe('agent worktree owner', () => {
  it('lists cached records with one realpath and one identity check across 461 grants', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'aio-owner-')))
    roots.push(base)
    const projects = await Promise.all(Array.from({ length: 461 }, async (_, i) => {
      const folder = join(base, String(i))
      const identity = i < 298 ? { dev: '0', ino: String(i) } : await mkdir(folder).then(() => folderIdentity(folder))
      return { ...projectFor(folder, identity), id: String(i) }
    }))
    const cwd = join(base, '460')
    const statePath = join(base, 'ledger.json')
    const now = new Date().toISOString()
    const record = {
      id: 'session', ownerProjectId: '460', projectId: 'child', cwd: join(base, 'child'),
      branch: 'test', baseCommit: 'a'.repeat(40), kind: 'headless', agent: 'codex',
      status: 'ready', createdAt: now, updatedAt: now,
    }
    await writeFile(statePath, JSON.stringify({ version: 1, worktrees: [record] }))
    const store = { getProjects: () => projects }
    const manager = new AgentWorktreeManager({
      statePath, authorizeOwner: path => agentWorktreeOwner({ store }, path),
      registerProject: async () => { throw new Error('unexpected registration') },
      status: async () => { throw new Error('unexpected status refresh') },
    })
    vi.mocked(realpath).mockClear()
    vi.mocked(lstat).mockClear()
    await expect(manager.list(cwd, false)).resolves.toMatchObject([record])
    expect(realpath).toHaveBeenCalledExactlyOnceWith(cwd)
    expect(lstat).toHaveBeenCalledTimes(1)
    expect(projects).toHaveLength(461)
  })

  it('rejects an explicit retargeted alias but allows its canonical target through a valid parent', async () => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), 'aio-owner-')))
    roots.push(parent)
    const original = join(parent, 'A')
    const target = join(parent, 'B')
    const alias = join(parent, 'alias')
    const cwd = join(target, 'src')
    const explicit = join(alias, 'src')
    await mkdir(original)
    await mkdir(cwd, { recursive: true })
    await symlink(original, alias, 'junction')
    const aliasProject = { ...projectFor(alias, await folderIdentity(original)), id: 'alias' }
    const owner = projectFor(parent, await folderIdentity(parent))
    const missing = Array.from({ length: 459 }, (_, i) => ({
      ...projectFor(join(parent, String(i)), { dev: '0', ino: String(i) }), id: String(i),
    }))
    const context = { store: { getProjects: () => [...missing, owner, aliasProject] } }
    await rm(alias, { recursive: true })
    await symlink(target, alias, 'junction')

    vi.mocked(realpath).mockClear()
    await expect(agentWorktreeOwner(context, explicit)).rejects.toThrow('identity changed')
    expect(realpath).toHaveBeenCalledTimes(2)
    await expect(authorizedCwd(context, explicit)).rejects.toThrow('identity changed')
    await expect(authorizedCwd(context, explicit, owner.id)).rejects.toThrow('identity changed')
    vi.mocked(realpath).mockClear()
    await expect(agentWorktreeOwner(context, cwd)).resolves.toEqual({ cwd, ownerProjectId: owner.id })
    expect(realpath).toHaveBeenCalledExactlyOnceWith(cwd)
    await expect(authorizedCwd(context, cwd)).resolves.toBe(cwd)
    await expect(agentWorktreeOwner({ store: storeFor(aliasProject) }, cwd)).rejects.toThrow('outside')
    await expect(authorizedCwd(context, cwd, aliasProject.id)).rejects.toThrow()
    owner.folderIdentities = {}
    await expect(agentWorktreeOwner(context, cwd)).rejects.toThrow('identity changed')
    await expect(authorizedCwd(context, cwd)).rejects.toThrow('identity changed')
  })

  it('selects the deepest live alias in store order and rechecks it after removal', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'aio-owner-')))
    roots.push(root)
    const nested = join(root, 'nested')
    const cwd = join(nested, 'src')
    const alias = join(root, 'alias')
    await mkdir(cwd, { recursive: true })
    await symlink(nested, alias, 'junction')
    const identity = await folderIdentity(nested)
    const aliasProject = { ...projectFor(alias, identity), id: 'alias' }
    const projects = [
      projectFor(root, await folderIdentity(root)),
      aliasProject,
      { ...projectFor(nested, identity), id: 'nested' },
    ]
    const context = { store: { getProjects: () => projects } }
    await expect(agentWorktreeOwner(context, cwd)).resolves.toEqual({ cwd, ownerProjectId: 'alias' })
    await rm(alias, { recursive: true })
    await expect(agentWorktreeOwner({ store: storeFor(aliasProject) }, cwd)).rejects.toThrow('outside')
    await expect(agentWorktreeOwner(context, cwd)).resolves.toEqual({ cwd, ownerProjectId: 'nested' })
    projects[2].folderIdentities = { [nested]: { ...identity, birthtimeNs: '-1' } }
    await expect(agentWorktreeOwner(context, nested)).rejects.toThrow('identity changed')
  })
})

describe('project folder access', () => {
  it('resolves a directory inside an authorized project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-project-access-'))
    roots.push(root)
    const folder = join(root, 'src')
    await mkdir(folder)

    await expect(resolveAuthorizedFolder(storeFor(projectFor(root, await folderIdentity(root))), folder))
      .resolves.toBe(folder)
  })

  it('rejects files, paths outside the project, and replaced project roots', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-project-access-'))
    const outside = await mkdtemp(join(tmpdir(), 'aio-project-outside-'))
    roots.push(root, outside)
    const file = join(root, 'README.md')
    await writeFile(file, 'readme')
    const project = projectFor(root, await folderIdentity(root))
    const store = storeFor(project)

    await expect(resolveAuthorizedFolder(store, file)).rejects.toThrow('Only folders can be opened')
    await expect(resolveAuthorizedFolder(store, outside)).rejects.toThrow('outside the authorized projects')

    const current = await folderIdentity(root)
    const replaced = projectFor(root, { ...current, ino: (BigInt(current.ino) + 1n).toString() })
    await expect(authorizedCwd({ store: storeFor(replaced) }, root))
      .rejects.toThrow('Project folder identity changed after it was granted')
  })

  it('rejects a symlink that escapes the authorized project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-project-access-'))
    const outside = await mkdtemp(join(tmpdir(), 'aio-project-outside-'))
    roots.push(root, outside)
    const link = join(root, 'escape')
    try {
      await symlink(outside, link, 'junction')
    } catch {
      return
    }

    await expect(resolveAuthorizedFolder(storeFor(projectFor(root, await folderIdentity(root))), link))
      .rejects.toThrow('outside the authorized projects')
  })
})

describe('project document access', () => {
  async function makeWorkspace() {
    const temporary = await mkdtemp(join(tmpdir(), 'aio-document-access-'))
    roots.push(temporary)
    const base = await realpath(temporary)
    const root = join(base, 'project')
    const outside = join(base, 'project-other')
    await mkdir(root)
    await mkdir(outside)
    const project = projectFor(root, await folderIdentity(root))
    return { root, outside, project, store: storeFor(project) }
  }

  it('reads only the clicked external text file without authorizing its folder', async () => {
    const { outside, store } = await makeWorkspace()
    const file = join(outside, 'history.md')
    await writeFile(file, '# History')
    await expect(readTranscriptFile(file)).resolves.toBe('# History')
    await expect(resolveAuthorizedDocument(store, file)).rejects.toThrow('outside the authorized projects')
    await expect(authorizedCwd({ store }, outside)).rejects.toThrow('outside the authorized projects')
    const folder = join(outside, 'folder.md')
    await mkdir(folder)
    await expect(readTranscriptFile(folder)).rejects.toThrow('regular file')
    const alias = join(outside, 'alias')
    await symlink(folder, alias, 'junction')
    await writeFile(join(folder, 'other.md'), 'redirected')
    await expect(readTranscriptFile(join(alias, 'other.md'))).rejects.toThrow('Redirected files')
    for (const name of ['source.ts', 'script.html', 'run.ps1', 'config.json']) {
      const path = join(outside, name)
      const text = '<script>alert(1)</script>'
      await writeFile(path, text)
      await expect(readTranscriptFile(path)).resolves.toBe(text)
    }
    for (const name of ['run.exe', 'photo.png']) {
      const path = join(outside, name)
      await writeFile(path, 'text')
      await expect(readTranscriptFile(path)).rejects.toThrow('Invalid local file')
    }
    await writeFile(file, Buffer.from([0, 1, 2]))
    await expect(readTranscriptFile(file)).rejects.toThrow(/binary/i)
    await writeFile(file, 'x'.repeat(512 * 1024 + 1))
    await expect(readTranscriptFile(file)).rejects.toThrow('512 KiB')
    for (const path of ['relative.md', '//server/share/file.md', 'C:/a/../b.md', 'C:/a:stream.md', 'C:/NUL.md']) {
      await expect(readTranscriptFile(path)).rejects.toThrow('Invalid local file')
    }
  })

  it('rejects a Markdown alias pointing to an executable', async ({ skip }) => {
    const { outside } = await makeWorkspace()
    const target = join(outside, 'run.exe')
    const link = join(outside, 'history.md')
    await writeFile(target, '')
    try {
      await symlink(target, link, 'file')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return skip()
      throw error
    }
    await expect(readTranscriptFile(link)).rejects.toThrow('Redirected files')
  })

  it('resolves supported extensions case-insensitively and preserves the literal filename', async () => {
    const { root, store } = await makeWorkspace()
    const dotted = join(root, '..notes.pdf')
    await writeFile(dotted, '')
    await expect(resolveAuthorizedDocument(store, dotted)).resolves.toBe(dotted)
    for (const extension of ['MD', 'markdown', 'hTmL', 'htm', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'PdF']) {
      const path = join(root, `Report & notes #1.${extension}`)
      await writeFile(path, '')
      await expect(resolveAuthorizedDocument(store, path)).resolves.toBe(path)
    }
  })

  it('rejects relative paths, URLs, missing documents, unsupported extensions, and directories', async () => {
    const { root, store } = await makeWorkspace()
    const directory = join(root, 'folder.pdf')
    const unsupported = join(root, 'report.pdf.exe')
    await mkdir(directory)
    await writeFile(unsupported, '')

    for (const path of ['report.pdf', 'file:///report.pdf', join(root, 'bad\0.pdf'), join(root, 'missing.pdf'), unsupported, directory]) {
      await expect(resolveAuthorizedDocument(store, path)).rejects.toThrow()
    }
  })

  it('rejects documents outside the workspace, including junction targets', async () => {
    const { root, outside, store } = await makeWorkspace()
    const file = join(outside, 'report.pdf')
    const link = join(root, 'escape')
    await writeFile(file, '')
    await symlink(outside, link, 'junction')

    await expect(resolveAuthorizedDocument(store, file)).rejects.toThrow('outside the authorized projects')
    await expect(resolveAuthorizedDocument(store, join(link, 'report.pdf'))).rejects.toThrow('outside the authorized projects')
  })

  it.skipIf(process.platform === 'win32')('rejects a document link with an unsupported target extension', async () => {
    const { root, store } = await makeWorkspace()
    const unsupported = join(root, 'program')
    const link = join(root, 'report.pdf')
    await writeFile(unsupported, '')
    await symlink(unsupported, link)

    await expect(resolveAuthorizedDocument(store, link)).rejects.toThrow('Only supported regular document files')
  })

  it('rejects a document if the project folder identity has changed', async () => {
    const { root, project } = await makeWorkspace()
    const path = join(root, 'report.pdf')
    await writeFile(path, '')
    const identity = await folderIdentity(root)
    project.folderIdentities = { [root]: { ...identity, ino: (BigInt(identity.ino) + 1n).toString() } }

    await expect(resolveAuthorizedDocument(storeFor(project), path)).rejects.toThrow('Project folder identity changed')
  })
})
