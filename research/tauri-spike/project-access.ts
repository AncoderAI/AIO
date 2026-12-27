import { lstat, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'

import type { PersistedProject } from '../../electron/main/store'
import { isPathWithin, requireString } from '../../electron/main/validation'
import { CodeReaderService } from '../../electron/main/code-reader'
import { canPreviewExternalFile } from '../../src/lib/code-file-kind'
import { canOpenDocument } from '../../src/lib/open-document'
import { projectBotConversationId } from './bot-conversation'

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
