export const CLAUDE_TURN_TIMEOUT_MESSAGE = 'Claude Code turn timed out'
export const HEADLESS_WORKTREE_BUSY_MESSAGE = 'This session worktree is finishing its current task or integration'

export const WORKTREE_NO_COMMITS_MESSAGE = 'This branch has no commits. Create the first commit in the project checkout before starting a Worktree session.'

/** The renderer's one way to turn an unknown thrown value into display text. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function isNotGitRepository(error: unknown): boolean {
  return /\bnot a git repository\b/i.test(errorMessage(error))
}

export function isWorktreeBaseUnavailable(error: unknown): boolean {
  return isNotGitRepository(error) || errorMessage(error).includes(WORKTREE_NO_COMMITS_MESSAGE)
}
