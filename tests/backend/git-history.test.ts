import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { GitService } from '../../electron/main/git'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr)
  return result.stdout.trim()
}

function repository(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aio-git-history-'))
  dirs.push(cwd)
  git(cwd, 'init', '-q', '-b', 'main')
  git(cwd, 'config', 'user.name', 'History Tester')
  git(cwd, 'config', 'user.email', 'history@example.test')
  writeFileSync(join(cwd, 'alpha.txt'), 'base\n')
  git(cwd, 'add', 'alpha.txt')
  git(cwd, 'commit', '-qm', 'base')
  git(cwd, 'checkout', '-qb', 'feature/topic')
  git(cwd, 'mv', 'alpha.txt', '重命名.txt')
  git(cwd, 'commit', '-qm', 'rename unicode', '-m', 'details body')
  git(cwd, 'checkout', '-q', 'main')
  writeFileSync(join(cwd, 'main.txt'), 'main\n')
  git(cwd, 'add', 'main.txt')
  git(cwd, 'commit', '-qm', 'main work')
  git(cwd, 'merge', '-q', '--no-ff', 'feature/topic', '-m', 'merge feature')
  git(cwd, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  return cwd
}

describe('GitService history', () => {
  it('returns a bounded graph with parent links, branch refs and a truncation signal', async () => {
    const cwd = repository()
    const service = new GitService(async (candidate) => candidate)
    const result = await service.history(cwd, { limit: 3, includeRemotes: true })

    expect(result.commits).toHaveLength(3)
    expect(result.truncated).toBe(true)
    expect(result.head).toBe(result.commits[0].hash)
    expect(result.commits[0]).toMatchObject({ subject: 'merge feature', parents: [expect.any(String), expect.any(String)] })
    expect(result.commits[0].refs).toEqual(expect.arrayContaining(['refs/heads/main', 'refs/remotes/origin/main']))
    expect(result.branches).toEqual(expect.arrayContaining([
      { name: 'main', ref: 'refs/heads/main', remote: false },
      { name: 'origin/main', ref: 'refs/remotes/origin/main', remote: true },
    ]))

    const localOnly = await service.history(cwd, { limit: 20, includeRemotes: false })
    expect(localOnly.branches.every((branch) => !branch.remote)).toBe(true)
    const feature = await service.history(cwd, { limit: 20, branch: 'refs/heads/feature/topic' })
    expect(feature.commits[0].subject).toBe('rename unicode')
    git(cwd, 'branch', '功能/验证', 'feature/topic')
    const unicode = await service.history(cwd, { limit: 20, branch: '功能/验证' })
    expect(unicode.commits[0].subject).toBe('rename unicode')
  })

  it('returns commit metadata and rename paths without invoking external diff tools', async () => {
    const cwd = repository()
    const service = new GitService(async (candidate) => candidate)
    const hash = git(cwd, 'rev-parse', 'feature/topic')
    const details = await service.commitDetails(cwd, hash)

    expect(details).toMatchObject({ hash, subject: 'rename unicode', body: 'details body', author: 'History Tester' })
    expect(details.date).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(details.files).toEqual([{ status: 'R100', previousPath: 'alpha.txt', path: '重命名.txt' }])

    const merge = await service.commitDetails(cwd, git(cwd, 'rev-parse', 'main'))
    expect(merge.subject).toBe('merge feature')
    expect(merge.files).toEqual([{ status: 'R100', previousPath: 'alpha.txt', path: '重命名.txt' }])
  })

  it('handles unborn repositories and rejects unsafe or oversized options', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'aio-git-history-empty-'))
    dirs.push(cwd)
    git(cwd, 'init', '-q')
    const service = new GitService(async (candidate) => candidate)

    await expect(service.history(cwd)).resolves.toEqual({ commits: [], branches: [], truncated: false })
    await expect(service.history(cwd, { limit: 501 })).rejects.toThrow(/history limit/)
    await expect(service.history(cwd, { branch: '--all' })).rejects.toThrow(/safe Git ref/)
    await expect(service.history(cwd, { branch: 'refs/tags/release' })).rejects.toThrow(/local or remote branch ref/)
    await expect(service.history(cwd, { includeRemotes: 'yes' })).rejects.toThrow(/includeRemotes/)
    await expect(service.commitDetails(cwd, 'not-a-hash')).rejects.toThrow(/commit hex id/)
  })
})
