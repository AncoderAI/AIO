import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  listUnassignedIntegrations,
  releaseUnassignedIntegration,
} from '../../research/tauri-spike/worktrees/unassigned-integrations'
import type { AgentWorktreeRecord } from '../../src/types/api'

const roots: string[] = []
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'aio-unassigned-'))
  roots.push(root)
  const repository = join(root, 'repo')
  const managedRoot = `${repository}.worktrees`
  const id = '11111111-1111-4111-8111-111111111111'
  const cwd = join(managedRoot, id)
  const branch = `aio/integration/${id}`
  git(root, 'init', '-q', '-b', 'main', repository)
  git(repository, 'config', 'user.name', 'AIO Test')
  git(repository, 'config', 'user.email', 'aio@example.invalid')
  writeFileSync(join(repository, '.gitignore'), '*.local\n')
  writeFileSync(join(repository, 'base.txt'), 'base\n')
  git(repository, 'add', '.')
  git(repository, 'commit', '-qm', 'base')
  git(repository, 'worktree', 'add', '-q', '-b', branch, cwd, 'HEAD')
  return { repository, cwd, branch, head: git(cwd, 'rev-parse', 'HEAD') }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 3 })
})

describe('unassigned integrations', () => {
  it('lists strict managed integrations and excludes durable associations', async () => {
    const current = fixture()
    await expect(listUnassignedIntegrations('owner', current.repository, [])).resolves.toEqual([
      { ownerProjectId: 'owner', cwd: current.cwd, branch: current.branch, head: current.head },
    ])
    const record = { automation: { retainedIntegrations: [{
      integrationPath: current.cwd, integrationBranch: current.branch, integrationCommit: current.head,
    }] } } as AgentWorktreeRecord
    await expect(listUnassignedIntegrations('owner', current.repository, [record])).resolves.toEqual([])
    const branchOnly = { automation: { integrationBranch: current.branch } } as AgentWorktreeRecord
    await expect(listUnassignedIntegrations('owner', current.repository, [branchOnly])).resolves.toEqual([])
    const active = { cwd: current.cwd } as AgentWorktreeRecord
    await expect(listUnassignedIntegrations('owner', current.repository, [active])).resolves.toEqual([])
  })

  it('releases only a clean exact checkout and preserves its branch', async () => {
    const current = fixture()
    const [entry] = await listUnassignedIntegrations('owner', current.repository, [])
    await expect(releaseUnassignedIntegration(entry, current.repository, [])).resolves.toEqual({ status: 'released' })
    expect(existsSync(current.cwd)).toBe(false)
    expect(git(current.repository, 'rev-parse', current.branch)).toBe(current.head)
  })

  it.each([
    ['untracked', 'note.txt'],
    ['ignored', 'note.local'],
  ])('preserves %s files', async (_kind, name) => {
    const current = fixture()
    writeFileSync(join(current.cwd, name), 'keep')
    const [entry] = await listUnassignedIntegrations('owner', current.repository, [])
    await expect(releaseUnassignedIntegration(entry, current.repository, [])).resolves.toEqual({ status: 'refused' })
    expect(existsSync(join(current.cwd, name))).toBe(true)
  })

  it('rejects stale identity and keeps the checkout', async () => {
    const current = fixture()
    const [entry] = await listUnassignedIntegrations('owner', current.repository, [])
    await expect(releaseUnassignedIntegration({ ...entry, head: '0'.repeat(40) }, current.repository, [])).resolves.toEqual({ status: 'refused' })
    expect(existsSync(current.cwd)).toBe(true)
  })

  it('rechecks historical ownership, locks and identity even when discarding edits', async () => {
    const current = fixture()
    const [entry] = await listUnassignedIntegrations('owner', current.repository, [])
    writeFileSync(join(current.cwd, 'dirty.local'), 'private')
    const options = { force: true, available: () => true, refresh: async (): Promise<AgentWorktreeRecord[]> => [] }
    const release = (candidate = entry) => releaseUnassignedIntegration(candidate, current.repository, [], options)
    await expect(release({ ...entry, head: '0'.repeat(40) })).resolves.toEqual({ status: 'refused' })
    await expect(release({ ...entry, cwd: current.repository })).resolves.toEqual({ status: 'refused' })
    git(current.repository, 'worktree', 'lock', current.cwd)
    await expect(release()).resolves.toEqual({ status: 'refused' })
    git(current.repository, 'worktree', 'unlock', current.cwd)
    options.refresh = async () => [{ cwd: current.cwd } as AgentWorktreeRecord]
    await expect(release()).resolves.toEqual({ status: 'refused' })
    expect(readFileSync(join(current.cwd, 'dirty.local'), 'utf8')).toBe('private')
    options.refresh = async () => []
    await expect(release()).resolves.toEqual({ status: 'released' })
    expect(existsSync(current.cwd)).toBe(false)
    expect(git(current.repository, 'rev-parse', current.branch)).toBe(current.head)
  }, 30_000)

  it('refuses a stale release after external removal and leaves the historical branch intact', async () => {
    const current = fixture()
    const [entry] = await listUnassignedIntegrations('owner', current.repository, [])
    git(current.repository, 'worktree', 'remove', '--', current.cwd)
    await expect(listUnassignedIntegrations('owner', current.repository, [])).resolves.toEqual([])
    await expect(releaseUnassignedIntegration(entry, current.repository, [])).resolves.toMatchObject({ status: 'refused' })
    expect(git(current.repository, 'rev-parse', current.branch)).toBe(current.head)
    expect(existsSync(current.cwd)).toBe(false)
  })

  it('rechecks session ownership after the historical list was displayed', async () => {
    const current = fixture()
    const [entry] = await listUnassignedIntegrations('owner', current.repository, [])
    const assigned = { automation: { integrationBranch: current.branch } } as AgentWorktreeRecord
    await expect(releaseUnassignedIntegration(entry, current.repository, [assigned])).resolves.toMatchObject({ status: 'refused' })
    expect(git(current.cwd, 'rev-parse', 'HEAD')).toBe(current.head)
  })

  it.each(['locked', 'changed', 'staged', 'committed'])('rechecks a %s checkout after listing', async state => {
    const current = fixture()
    const [entry] = await listUnassignedIntegrations('owner', current.repository, [])
    if (state === 'locked') git(current.repository, 'worktree', 'lock', current.cwd)
    else {
      writeFileSync(join(current.cwd, 'base.txt'), 'changed\n')
      if (state !== 'changed') git(current.cwd, 'add', 'base.txt')
      if (state === 'committed') git(current.cwd, 'commit', '-qm', 'manual')
    }
    await expect(releaseUnassignedIntegration(entry, current.repository, [])).resolves.toEqual({ status: 'refused' })
    expect(existsSync(current.cwd)).toBe(true)
  }, 30_000)

  it.each(['assume-unchanged', 'skip-worktree'])('preserves files hidden by %s', async flag => {
    const current = fixture()
    const [entry] = await listUnassignedIntegrations('owner', current.repository, [])
    git(current.cwd, 'update-index', `--${flag}`, 'base.txt')
    writeFileSync(join(current.cwd, 'base.txt'), 'local data\n')
    await expect(releaseUnassignedIntegration(entry, current.repository, [])).resolves.toEqual({ status: 'refused' })
    expect(existsSync(current.cwd)).toBe(true)
    expect(readFileSync(join(current.cwd, 'base.txt'), 'utf8')).toBe('local data\n')
  })

  it('preserves files with both hidden index flags', async () => {
    const current = fixture()
    const [entry] = await listUnassignedIntegrations('owner', current.repository, [])
    git(current.cwd, 'update-index', '--assume-unchanged', 'base.txt')
    git(current.cwd, 'update-index', '--skip-worktree', 'base.txt')
    writeFileSync(join(current.cwd, 'base.txt'), 'local data\n')
    await expect(releaseUnassignedIntegration(entry, current.repository, [])).resolves.toEqual({ status: 'refused' })
    expect(readFileSync(join(current.cwd, 'base.txt'), 'utf8')).toBe('local data\n')
  })

  it('excludes missing checkouts and preserves an in-progress Git operation', async () => {
    const missing = fixture()
    rmSync(missing.cwd, { recursive: true, force: true })
    await expect(listUnassignedIntegrations('owner', missing.repository, [])).resolves.toEqual([])

    const current = fixture()
    const marker = git(current.cwd, 'rev-parse', '--git-path', 'MERGE_HEAD')
    writeFileSync(marker, current.head)
    const [entry] = await listUnassignedIntegrations('owner', current.repository, [])
    await expect(releaseUnassignedIntegration(entry, current.repository, [])).resolves.toEqual({ status: 'refused' })
    expect(existsSync(current.cwd)).toBe(true)
  })
})
