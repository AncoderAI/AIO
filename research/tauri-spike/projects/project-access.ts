import type { BigIntStats } from 'node:fs'
import { lstat, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'

import type { PersistedProject } from '../../../electron/main/store'
import { isPathWithin, requireString } from '../../../electron/main/validation'
import { CodeReaderService } from '../../../electron/main/code-reader'
import { canPreviewExternalFile } from '../../../src/lib/code-file-kind'
import { canOpenDocument } from '../../../src/lib/open-document'
import { projectBotConversationId } from '../contracts/bot-conversation'

type ProjectStore = { getProjects(): PersistedProject[] }

export async function authorizeProjectBot(
  context: { store: ProjectStore }, projectId: string, cwd: string, conversationId: string,
): Promise<void> {
  const project = context.store.getProjects().find((entry) => entry.harness === 'omp' && entry.id === projectId)
  if (!project || conversationId !== projectBotConversationId(project.id)) {
    throw new TypeError('Project Bot identity does not match the authorized owner project')
  }
  const [primary, requested] = await Promise.all([
    authorizedCwd(context, project.primaryFolder, project.id),
    authorizedCwd(context, cwd, project.id),
  ])
  if (primary !== requested || !(await stat(primary)).isDirectory()) {
    throw new TypeError('Project Bot must run in the owner project primary folder')
  }
}

function projectFolders(store: ProjectStore, projectId?: string) {
  return store.getProjects()
    .filter((project) => project.harness === 'omp' && (projectId === undefined || project.id === projectId))
    .flatMap((project) => project.folders.map((folder) => ({ project, configured: resolve(folder) })))
}

function verifyFolderIdentity(project: PersistedProject, configured: string, root: string, info: BigIntStats) {
  const identity = project.folderIdentities?.[configured] ?? project.folderIdentities?.[root]
  if (!identity || identity.dev !== info.dev.toString() || identity.ino !== info.ino.toString()
    || (identity.birthtimeNs !== undefined && identity.birthtimeNs !== info.birthtimeNs.toString())) {
    throw new TypeError('Project folder identity changed after it was granted')
  }
}

// An explicitly traversed grant must still be valid before a parent can authorize
// the target. Canonical requests can use an independent grant without traversing the alias.
async function resolveProjectRequest(store: ProjectStore, value: string, projectId?: string) {
  const requested = resolve(value)
  const cwd = await realpath(requested)
  if (requested === cwd) return { cwd, candidates: projectFolders(store, projectId) }
  const folders = projectFolders(store)
  for (const { project, configured } of folders) {
    if (!isPathWithin(configured, requested) || isPathWithin(configured, cwd)) continue
    const root = await realpath(configured)
    verifyFolderIdentity(project, configured, root, await lstat(root, { bigint: true }))
  }
  const candidates = projectId === undefined ? folders : folders.filter(({ project }) => project.id === projectId)
  return { cwd, candidates }
}

/** Walk canonical ancestors deepest first. Only resolve possible aliases, in store order for ties. */
export async function agentWorktreeOwner(context: { store: ProjectStore }, value: string) {
  const { cwd, candidates } = await resolveProjectRequest(context.store, value)
  for (let root = cwd; ; root = dirname(root)) {
    const info = await lstat(root, { bigint: true })
    const dev = info.dev.toString()
    const ino = info.ino.toString()
    for (const { project, configured } of candidates) {
      if (configured !== root) {
        const identity = project.folderIdentities?.[configured] ?? project.folderIdentities?.[root]
        const possibleAlias = identity?.dev === dev && identity.ino === ino
        if (!possibleAlias && relative(configured, root) !== '') continue
        // Identity alone cannot authorize a missing or retargeted junction.
        if (await realpath(configured).catch(() => '') !== root) continue
      }
      verifyFolderIdentity(project, configured, root, info)
      return { cwd, ownerProjectId: project.id }
    }
    if (dirname(root) === root) break
  }
  throw new TypeError('Working directory is outside the authorized projects')
}

export async function authorizedCwd(context: { store: ProjectStore }, value: string, projectId?: string): Promise<string> {
  const { cwd: wanted, candidates } = await resolveProjectRequest(context.store, value, projectId)
  const direct = candidates.filter(({ configured }) => configured === wanted || isPathWithin(configured, wanted))
  const aliases = candidates.filter((candidate) => !direct.includes(candidate))
  for (const { project, configured } of [...direct, ...aliases]) {
    const root = await realpath(configured).catch(() => '')
    if (!root || (!isPathWithin(root, wanted) && root !== wanted)) continue
    const info = await lstat(root, { bigint: true })
    verifyFolderIdentity(project, configured, root, info)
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

function isAbsoluteLocalPath(path: string): boolean {
  // On Windows require a drive-qualified path and exclude device paths, UNC paths, and alternate data streams.
  return process.platform === 'win32' ? /^[a-z]:[/\\][^:]*$/i.test(path) : isAbsolute(path)
}

export async function readTranscriptFile(value: unknown): Promise<string> {
  const input = requireString(value, 'transcript file', { min: 1, max: 4096 })
  if (!isAbsoluteLocalPath(input) || !canPreviewExternalFile(input)) throw new TypeError('Invalid local file')
  const path = await realpath(input)
  if (!isAbsoluteLocalPath(path) || !canPreviewExternalFile(path) || relative(input, path) !== '') {
    throw new TypeError('Redirected files cannot be previewed')
  }
  const info = await lstat(path)
  if (!info.isFile() || info.size > 512 * 1024) throw new TypeError('Expected a regular file up to 512 KiB')

  // Keep the handle private to this request. No project authorizations or reusable handles escape.
  const reader = new CodeReaderService(async () => ({ root: path, path }))
  try {
    const file = await reader.openCodeFile(path, path)
    return await reader.readCodeText(file.id)
  } finally {
    await reader.closeAll()
  }
}

export async function resolveAuthorizedDocument(store: ProjectStore, value: unknown): Promise<string> {
  const input = requireString(value, 'document path', { min: 1, max: 4096 })
  if (!isAbsoluteLocalPath(input) || !canOpenDocument(input)) {
    throw new TypeError('Select a supported document using an absolute local path')
  }
  const path = await authorizedCwd({ store }, input)
  if (!isAbsoluteLocalPath(path) || !canOpenDocument(path) || !(await lstat(path)).isFile()) {
    throw new TypeError('Only supported regular document files can be opened')
  }
  return path
}
