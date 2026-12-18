import { lstat, realpath, stat } from 'node:fs/promises'
import { resolve } from 'node:path'

import type { PersistedProject } from '../../electron/main/store'
import { isPathWithin } from '../../electron/main/validation'

type ProjectStore = { getProjects(): PersistedProject[] }

export async function authorizedCwd(context: { store: ProjectStore }, value: string, projectId?: string): Promise<string> {
  const wanted = await realpath(resolve(value))
  const candidates = context.store.getProjects()
    .filter((project) => project.harness === 'omp' && (projectId === undefined || project.id === projectId))
    .flatMap((project) => project.folders.map((folder) => ({ project, configured: resolve(folder) })))
  const direct = candidates.filter(({ configured }) => configured === wanted || isPathWithin(configured, wanted))
  const aliases = candidates.filter((candidate) => !direct.includes(candidate))
  for (const { project, configured } of [...direct, ...aliases]) {
    const root = await realpath(configured).catch(() => '')
    if (!root || (!isPathWithin(root, wanted) && root !== wanted)) continue
    const info = await lstat(root, { bigint: true })
    const identity = project.folderIdentities?.[configured] ?? project.folderIdentities?.[root]
    if (!identity || identity.dev !== info.dev.toString() || identity.ino !== info.ino.toString()) {
      throw new TypeError('Project folder identity changed after it was granted')
    }
    if (identity.birthtimeNs !== undefined && identity.birthtimeNs !== info.birthtimeNs.toString()) {
      throw new TypeError('Project folder identity changed after it was granted')
    }
    return wanted
  }
  throw new TypeError('Working directory is outside the authorized projects')
}

/** Resolves a path only when it is inside an authorized project folder and is itself a directory. */
export async function resolveAuthorizedFolder(store: ProjectStore, value: string): Promise<string> {
  const path = await authorizedCwd({ store }, value)
  if (!(await stat(path)).isDirectory()) throw new TypeError('Only folders can be opened')
  return path
}
