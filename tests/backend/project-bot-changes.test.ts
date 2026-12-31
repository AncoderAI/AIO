import { lstat, realpath } from 'node:fs/promises'
import { dirname } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { ProjectActivity } from '../../research/tauri-spike/projects/project-activity'
import { projectBotQuery } from '../../research/tauri-spike/project-bot-commands'
import { readProjectBot } from '../../research/tauri-spike/project-bot-service'
import { ProjectBotTerminalView } from '../../research/tauri-spike/project-bot-terminal-view'

async function fixture() {
  const cwd = await realpath(process.cwd())
  const { dev, ino } = await lstat(cwd, { bigint: true })
  const scope = { projectId: 'owner', cwd }
  const activity = new ProjectActivity(0)
  const terminals = new ProjectBotTerminalView()
  const deps = {
    store: {
      getProjects: () => [{
        id: scope.projectId, harness: 'omp' as const, name: 'Owner', path: cwd, primaryFolder: cwd, folders: [cwd],
        folderIdentities: { [cwd]: { dev: String(dev), ino: String(ino) } },
        pinned: false, createdAt: '', lastOpenedAt: '',
      }],
      getTerminalRestores: () => [],
    },
    agentWorktrees: { findByProjectId: async () => undefined, all: vi.fn(async () => []) },
    terminalRestores: new Map(),
    terminals,
    headless: { projectJobs: () => [], get: () => { throw new Error('Unexpected job read') } },
    listSessions: vi.fn(async () => []),
    readSession: vi.fn(async () => null),
    changes: vi.fn(activity.changes.bind(activity)),
  } satisfies Parameters<typeof readProjectBot>[0]
  const query = (params = '', target = scope) => readProjectBot(
    deps, target, 'project-changes', projectBotQuery('project-changes', new URLSearchParams(params)),
  )
  return { activity, deps, scope, query }
}

describe('Project Bot incremental changes', () => {
  it('accepts split-message cursors only for transcript reads', () => {
    expect(projectBotQuery('project-read', new URLSearchParams('id=omp:s&before=2:40')).before).toBe('2:40')
    for (const params of ['id=job:j&before=2', 'id=coding:s&before=2:0', 'id=omp:s&before=text']) {
      expect(() => projectBotQuery('project-read', new URLSearchParams(params))).toThrow(/before/)
    }
  })

  it('pages only the owner journal without consuming events or scanning history', async () => {
    const { activity, query, deps, scope } = await fixture()
    activity.record('owner', 'session', 's', 'running')
    activity.record('other', 'terminal', 'private', 'running')
    activity.record('owner', 'bot', 'b', 'done')
    activity.record('owner', 'terminal', 't', 'running')
    activity.record('owner', 'worktree', 'w', 'ready')
    const first = await query('limit=2')
    expect(first).toEqual({
      reset: false, cursor: 2, hasMore: true,
      changes: [
        { cursor: 1, kind: 'session', id: 'job:s', status: 'running' },
        { cursor: 2, kind: 'bot', id: 'job:b', status: 'done' },
      ],
    })
    expect(await query('since=0&limit=2')).toEqual(first)
    expect(await query('since=2&limit=2')).toEqual({
      reset: false, cursor: 4, hasMore: false,
      changes: [
        { cursor: 3, kind: 'terminal', id: 'terminal:t', status: 'running' },
        { cursor: 4, kind: 'worktree', id: 'worktree:w', status: 'ready' },
      ],
    })
    expect(await query('since=4')).toEqual({ reset: false, cursor: 4, hasMore: false, changes: [] })
    expect(deps.agentWorktrees.all).not.toHaveBeenCalled()
    expect(deps.listSessions).not.toHaveBeenCalled()
    expect(deps.readSession).not.toHaveBeenCalled()
    deps.terminals.register('t', scope)
    const read = projectBotQuery('project-read', new URLSearchParams('id=terminal:t'))
    expect(await readProjectBot(deps, scope, 'project-read', read)).toMatchObject({ terminal: { id: 'terminal:t' } })
  })

  it('resumes from the last returned change after a reset, including a lost journal', async () => {
    const { activity, query } = await fixture()
    expect(await query('since=9')).toEqual({ reset: true, cursor: 0, hasMore: false, changes: [] })
    for (let i = 1; i <= 257; i++) activity.record('owner', 'session', String(i), 'done')
    expect(await query('since=0&limit=1')).toMatchObject({
      reset: true, cursor: 2, hasMore: true, changes: [{ id: 'job:2' }],
    })
    expect(await query('since=2&limit=1')).toMatchObject({
      reset: false, cursor: 3, hasMore: true, changes: [{ id: 'job:3' }],
    })
  })

  it('revalidates the owner grant and primary directory before reading changes', async () => {
    const { query, deps, scope } = await fixture()
    await expect(query('', { ...scope, projectId: 'other' })).rejects.toThrow(/owner project/)
    await expect(query('', { ...scope, cwd: dirname(scope.cwd) })).rejects.toThrow(/outside/)
    expect(deps.changes).not.toHaveBeenCalled()
  })

  it.each(['since=-1', 'since=1&since=2', 'offset=1', 'limit=0', 'limit=51'])('rejects %s', (params) => {
    expect(() => projectBotQuery('project-changes', new URLSearchParams(params))).toThrow(TypeError)
  })
})
