import { basename, dirname, join, resolve } from 'node:path'
import type { PersistedProject } from '../../../electron/main/store'
import { isPathWithin } from '../../../electron/main/validation'

/**
 * Worktree directories whose sessions still belong to the project's history.
 * Worktrees are siblings of the repository checkout, so a released or removed
 * worktree keeps its transcripts reachable without a live project grant.
 * `legacyRoot` covers the former `<profile>/session-worktrees/<repository>`
 * layout that existing sessions may still use.
 */
export function projectWorktreeHistoryDirectories(project: Pick<PersistedProject, 'folders' | 'primaryFolder'>, legacyRoot?: string): string[] {
  const directories = new Set<string>()
  for (const folder of [project.primaryFolder, ...project.folders]) {
    const root = resolve(folder)
    directories.add(join(dirname(root), `${basename(root)}.worktrees`))
    if (legacyRoot) directories.add(join(resolve(legacyRoot), basename(root)))
  }
  return [...directories]
}

export function isWorktreeHistoryCwd(directories: readonly string[], cwd: string): boolean {
  const wanted = resolve(cwd)
  return directories.some((root) => wanted !== root && isPathWithin(root, wanted))
}
