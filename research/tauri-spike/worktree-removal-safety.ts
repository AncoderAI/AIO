import { runWorktreeGit } from '../../electron/main/git'

const TIMEOUT_MS = 30_000
const OUTPUT_LIMIT = 4 * 1024 * 1024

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
