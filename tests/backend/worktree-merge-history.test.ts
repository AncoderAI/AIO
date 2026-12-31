import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { worktreeMergeHistory } from '../../research/tauri-spike/worktrees/worktree-merge-history'
import type { AgentWorktreeRecord } from '../../src/types/api'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'aio-merge-history-'))
  roots.push(cwd)
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', ...args,
  ], { cwd, encoding: 'utf8', windowsHide: true }).trim()
  const commit = (title: string) => git('commit', '--allow-empty', '-qm', title)
  git('init', '-q', '-b', 'main')
  commit('base')
  const record: AgentWorktreeRecord = {
    id: 'session', ownerProjectId: 'owner', projectId: 'project', cwd,
    branch: 'aio/session/codex-bot-12345678', targetBranch: 'main', baseCommit: git('rev-parse', 'HEAD'),
    kind: 'headless', agent: 'codex', status: 'ready', createdAt: '', updatedAt: '', dirty: false, changeCount: 0,
  }
  git('checkout', '-qb', record.branch)
  commit('first delivery')
  const deliveryCommit = git('rev-parse', 'HEAD')
  const expected = git('log', '-1', '--format=%h %s')
  const history = (changes?: Partial<AgentWorktreeRecord>) => worktreeMergeHistory(cwd, { ...record, ...changes })
  return { git, record, commit, history, deliveryCommit, expected }
}

describe('worktreeMergeHistory', () => {
  it('returns only published first-parent work across a fast-forward and later divergence', async () => {
    const { git, record, commit, history, expected } = fixture()
    git('checkout', '-q', 'main')
    git('merge', '--ff-only', record.branch)
    commit('unrelated target change')
    git('checkout', '-q', record.branch)
    git('merge', '--no-ff', '--no-edit', 'main')
    commit('unpublished')
    expect(await history()).toBe(expected)
  })

  it('recognizes an exact named merge after branch deletion', async () => {
    const { git, record, history, commit, expected } = fixture()
    git('checkout', '-q', 'main')
    commit('other work')
    git('merge', '--no-ff', '--no-edit', record.branch)
    git('branch', '-D', record.branch)
    expect(await history()).toBe(expected)
    expect(await history({ branch: record.branch.slice(0, -1) })).toBeUndefined()
  })

  it('uses a recorded delivery for a hash merge without including the integration baseline', async () => {
    const { git, record, history, commit, expected, deliveryCommit } = fixture()
    git('checkout', '-q', 'main')
    commit('unrelated baseline')
    git('merge', '--no-ff', '--no-edit', deliveryCommit)
    git('branch', '-D', record.branch)
    git('branch', record.branch, record.baseCommit)
    expect(await history()).toBeUndefined()
    expect(await history({ automation: { phase: 'merged', deliveryCommit, integratedCommit: git('rev-parse', 'HEAD') } })).toBe(expected)
  })

  it('rejects stale automation, invalid refs and missing repositories', async () => {
    const { git, record, history, commit, deliveryCommit } = fixture()
    git('checkout', '-q', 'main')
    commit(`Merge branch '${record.branch}'`)
    expect(await history({ automation: { phase: 'merged', deliveryCommit } })).toBeUndefined()
    expect(await history({ targetBranch: `${record.branch}~0` })).toBeUndefined()
    expect(await history({ baseCommit: 'HEAD' })).toBeUndefined()
    expect(await worktreeMergeHistory(join(record.cwd, 'missing'), record)).toBeUndefined()
  })

  it('bounds titles and lists newest deliveries first', async () => {
    const { git, record, history, commit, expected } = fixture()
    commit('x'.repeat(400))
    git('branch', '-f', 'main', record.branch)
    const lines = (await history())?.split('\n')
    expect(lines).toEqual([expect.stringMatching(/^[a-f0-9]+ x+$/), expected])
    expect(lines?.[0]).toHaveLength(160)
  })
})
