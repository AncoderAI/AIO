import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { FolderIdentity, PersistedProject } from '../../electron/main/store'
import { authorizedCwd, resolveAuthorizedDocument, resolveAuthorizedFolder, readTranscriptFile } from '../../research/tauri-spike/project-access'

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
