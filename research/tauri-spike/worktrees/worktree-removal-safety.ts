import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { runWorktreeGit } from '../../../electron/main/git'

const TIMEOUT_MS = 30_000
const OUTPUT_LIMIT = 4 * 1024 * 1024

export async function hasRemovalBlocker(cwd: string): Promise<boolean> {
  const [operation, protectedIndex] = await Promise.all([hasGitOperation(cwd), hasProtectedIndexEntries(cwd)])
  return operation || protectedIndex
}

/** Returns true when index flags can hide local edits from `git status`. */
export async function hasProtectedIndexEntries(cwd: string): Promise<boolean> {
  const result = await runWorktreeGit(cwd, ['ls-files', '-v', '-z'], {
    timeoutMs: TIMEOUT_MS,
    maxBytes: OUTPUT_LIMIT,
  })
  if (result.code !== 0 || result.timedOut || result.outputExceeded) return true
  // Uppercase S means skip-worktree. Lowercase tags include assume-unchanged,
  // including lowercase s when both flags are present.
  return /(?:^|\0)[Sa-z] /.test(result.stdout)
}

const OPERATION_MARKERS = [
  'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG',
  'rebase-merge', 'rebase-apply', 'sequencer',
] as const

/** Fail closed while Git is applying, merging, rebasing, reverting, or bisecting. */
export async function hasGitOperation(cwd: string): Promise<boolean> {
  const result = await runWorktreeGit(cwd, ['rev-parse', '--absolute-git-dir'], {
    timeoutMs: TIMEOUT_MS,
    maxBytes: 64 * 1024,
  })
  if (result.code !== 0 || result.timedOut || result.outputExceeded || !result.stdout.trim()) return true
  const gitDirectory = result.stdout.trim()
  for (const marker of OPERATION_MARKERS) {
    const exists = await lstat(join(gitDirectory, marker))
      .then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')
    if (exists) return true
  }
  return false
}
