import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isWorktreeHistoryCwd, projectWorktreeHistoryDirectories } from '../../research/tauri-spike/projects/project-history'

const repository = resolve(tmpdir(), 'aio-project-history', 'FAA')
const project = { folders: [repository], primaryFolder: repository }
const worktreeDirectory = join(dirname(repository), `${basename(repository)}.worktrees`)

describe('project worktree history', () => {
  it('owns transcripts from worktrees that no longer exist', () => {
    expect(isWorktreeHistoryCwd(projectWorktreeHistoryDirectories(project), join(worktreeDirectory, 'claude-bbd9a986'))).toBe(true)
    expect(isWorktreeHistoryCwd(projectWorktreeHistoryDirectories(project), join(worktreeDirectory, 'pi-bot-98ed5034', 'src'))).toBe(true)
  })

  it('does not own the worktree container, the checkout, or another repository', () => {
    const directories = projectWorktreeHistoryDirectories(project)
    expect(isWorktreeHistoryCwd(directories, worktreeDirectory)).toBe(false)
    expect(isWorktreeHistoryCwd(directories, join(repository, 'src'))).toBe(false)
    expect(isWorktreeHistoryCwd(directories, join(dirname(repository), 'Other.worktrees', 'claude-12345678'))).toBe(false)
    expect(isWorktreeHistoryCwd(directories, join(worktreeDirectory, '..', '..', 'unrelated'))).toBe(false)
  })

  it('covers every folder of a multi-folder project', () => {
    const second = resolve(tmpdir(), 'aio-project-history', 'Second')
    const directories = projectWorktreeHistoryDirectories({ folders: [repository, second], primaryFolder: repository })
    expect(isWorktreeHistoryCwd(directories, join(dirname(second), `${basename(second)}.worktrees`, 'omp-12345678'))).toBe(true)
  })

  it('covers the legacy profile worktree layout', () => {
    const legacy = resolve(tmpdir(), 'aio-project-history-profile', 'session-worktrees')
    const directories = projectWorktreeHistoryDirectories(project, legacy)
    expect(isWorktreeHistoryCwd(directories, join(legacy, basename(repository), 'omp-0250e111'))).toBe(true)
    expect(isWorktreeHistoryCwd(directories, join(legacy, 'Other', 'omp-0250e111'))).toBe(false)
  })
})
