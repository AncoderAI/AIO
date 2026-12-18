import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { FolderIdentity, PersistedProject } from '../../electron/main/store'
import { authorizedCwd, resolveAuthorizedFolder } from '../../research/tauri-spike/project-access'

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
