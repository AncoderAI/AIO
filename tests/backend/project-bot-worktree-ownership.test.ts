import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectApprovals } from '../../research/tauri-spike/project-bot/approvals'
import { repositoryChoice, repositoryLinks } from '../../research/tauri-spike/project-bot/repos'

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'aio-pb-owner-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

it('scopes the request to the coordinator and checks the worktree grant before responding once', async () => {
  const approvals = new ProjectApprovals()
  const respond = vi.fn()
  const owns = vi.fn(async (cwd: string, grant: string) => cwd === root && grant === 'tree')
  const row = { id: 'receipt', task: 'inspect', generation: 1, status: 'running' as const,
    cwd: root, agent: 'codex' as const, canContinue: false, updatedAt: '2026-12-28' }
  approvals.offer('main', row.id, { action: 'run', resource: 'check', risk: 'write', valid: () => true, respond },
    vi.fn(), { projectId: 'tree', cwd: root })
  const id = approvals.list('main', [row])[0].requestId
  expect(approvals.list('tree', [row])).toEqual([])
  await expect(approvals.decide('tree', [row], id, 'approve', owns)).rejects.toThrow()
  await expect(approvals.decide('main', [{ ...row, id: 'next' }], id, 'approve', owns)).rejects.toThrow()
  expect(owns).not.toHaveBeenCalled()
  const results = await Promise.allSettled(['approve', 'reject'].map(action =>
    approvals.decide('main', [row], id, action, owns)))
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(owns).toHaveBeenCalledWith(root, 'tree')
  expect(respond).toHaveBeenCalledTimes(1)
})

it.each(['missing', 'replaced', 'revoked'])('rejects a %s worktree even with a running receipt', async mode => {
  const cwd = join(root, 'tree')
  await mkdir(cwd)
  const approvals = new ProjectApprovals()
  const respond = vi.fn()
  const rows = [{ id: 'task', task: 'task', generation: 1, status: 'running' as const,
    cwd, agent: 'codex' as const, canContinue: false, updatedAt: '2026-12-28' }]
  approvals.offer('main', 'task', { action: 'run', resource: 'check', risk: 'write', valid: () => true, respond },
    vi.fn(), { projectId: 'tree', cwd })
  const id = approvals.list('main', rows)[0].requestId
  if (mode !== 'revoked') await rename(cwd, join(root, 'old'))
  if (mode === 'replaced') await mkdir(cwd)
  await expect(approvals.decide('main', rows, id, 'approve', async () => mode !== 'revoked')).rejects.toThrow()
  await expect(approvals.decide('main', rows, id, 'approve', async () => true)).rejects.toThrow()
  expect(approvals.list('main', rows)).toEqual([])
  expect(respond).not.toHaveBeenCalled()
})

it('preserves invalid links and rejects old choices after unlink and relink', async () => {
  const path = join(root, 'links.json')
  const repositoryId = 'a'.repeat(64)
  const target = { repositoryId, worktreeId: 'b'.repeat(64), branch: 'main', cwd: join(root, 'other'), projectId: 'tree' }
  const links = (action: string, version: number) => repositoryLinks(path, root, [target], { action, repositoryId, version })
  const initial = await links('link', 0)
  const choice = { repositoryId, worktreeId: target.worktreeId, branch: target.branch, version: 1 }
  expect(repositoryChoice(initial, choice)).toMatchObject(target)
  await links('unlink', 1)
  const current = await links('link', 2)
  expect(() => repositoryChoice(current, choice)).toThrow()
  expect(repositoryChoice(current, { ...choice, version: 3 })).toMatchObject(target)
  for (const state of [null, { version: 1, linked: repositoryId }, { version: 1, linked: [repositoryId, repositoryId] },
    { version: 1, linked: ['bad'] }, { version: -1, linked: [] }]) {
    const text = JSON.stringify(state)
    await writeFile(path, text)
    await expect(links('list', 1)).rejects.toThrow('Invalid repository links')
    await expect(links('link', 1)).rejects.toThrow('Invalid repository links')
    expect(await readFile(path, 'utf8')).toBe(text)
  }
  await writeFile(path, JSON.stringify({ version: Number.MAX_SAFE_INTEGER, linked: [] }))
  await expect(links('link', Number.MAX_SAFE_INTEGER)).rejects.toThrow()
})
