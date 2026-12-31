import { ProjectBotControl } from '../../research/tauri-spike/project-bot/control'
import * as currentCommands from '../../research/tauri-spike/project-bot/commands'
import * as legacyCommands from '../../research/tauri-spike/project-bot-commands'
import { lstat, mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BotControlService } from '../../research/tauri-spike/bots/bot-control'
import { projectBotConversationId } from '../../research/tauri-spike/contracts/bot-conversation'
import { BotConversationIndex } from '../../research/tauri-spike/bots/bot-conversation-index'
import { type ProjectBotCommand, projectBotQuery } from '../../research/tauri-spike/project-bot-commands'
import {
  checkProjectBotResume, type HistoryScope, ownsTranscript, projectBotTarget, readProjectBot, resolveMemoryOwner, validateProjectBotScope,
} from '../../research/tauri-spike/project-bot-service'
import { ProjectBotTerminalView as CurrentTerminalView } from '../../research/tauri-spike/project-bot/terminal-view'
import { ProjectBotTerminalView } from '../../research/tauri-spike/project-bot-terminal-view'
import { ProjectActivity } from '../../research/tauri-spike/projects/project-activity'
import { ProjectResults } from '../../research/tauri-spike/project-bot/results'
import type { AgentWorktreeRecord } from '../../src/types/api'

const roots: string[] = []
it('only falls back to local memory after a successful lookup without a worktree', async () => {
  expect(await resolveMemoryOwner('child', async () => ({ ownerProjectId: 'parent' }))).toBe('parent')
  expect(await resolveMemoryOwner('standalone', async () => undefined)).toBe('standalone')
  expect(await resolveMemoryOwner('child', async () => { throw new Error('offline') })).toBeUndefined()
})
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

type Dependencies = Parameters<typeof readProjectBot>[0]
const id = projectBotConversationId('owner')

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aio-project-scope-')))
  roots.push(root)
  const cwd = join(root, 'repo')
  await mkdir(cwd)
  const { dev, ino } = await lstat(cwd, { bigint: true })
  const project = {
    id: 'owner', harness: 'omp' as const, name: 'Owner', path: cwd, primaryFolder: cwd, folders: [cwd],
    folderIdentities: { [cwd]: { dev: String(dev), ino: String(ino) } },
    pinned: false, createdAt: '', lastOpenedAt: '',
  }
  const tree: AgentWorktreeRecord = {
    id: 'tree', projectId: 'child', ownerProjectId: project.id, cwd: join(root, 'repo.worktrees', 'codex-12345678'),
    branch: 'branch', baseCommit: 'base', kind: 'headless', agent: 'codex', status: 'ready', dirty: false,
    changeCount: 0, createdAt: '', updatedAt: '',
  }
  const records: Awaited<ReturnType<Dependencies['agentWorktrees']['all']>> = []
  const jobs: ReturnType<Dependencies['headless']['projectJobs']> = []
  const list = vi.fn(async () => [{ ...tree, status: 'failed' as const, dirty: true, changeCount: 3 }])
  const deps = {
    store: { getProjects: () => [project], getTerminalRestores: () => [] },
    agentWorktrees: { findByProjectId: async () => undefined, all: async () => records, list },
    terminalRestores: new Map(), terminals: new ProjectBotTerminalView(),
    headless: { projectJobs: () => jobs, get: () => { throw new Error('unexpected job read') } },
    listSessions: vi.fn(async (_scope: HistoryScope) => []),
    readSession: async () => null,
    changes: () => ({ changes: [], cursor: 0, reset: false }),
  } satisfies Dependencies
  const query = (command: ProjectBotCommand) => readProjectBot(deps, { cwd, projectId: project.id }, command,
    projectBotQuery(command, new URLSearchParams()))
  return { root, cwd, project, tree, records, jobs, deps, query, list }
}

describe('Project Bot scope', () => {
  it('keeps a failed Bot readable after eviction without duplicating live jobs or bypassing grants', async () => {
    const { deps, cwd, jobs, project } = await fixture()
    const projectResults = new ProjectResults(new ProjectActivity(), vi.fn())
    const job = { id: 'lost', projectId: project.id, cwd, pluginId: 'codex', role: 'bot', status: 'failed',
      text: 'evidence', error: 'check failed' } as const
    projectResults.bind(project.id, cwd, 'check', job)
    const read = (command: ProjectBotCommand, params = '') => readProjectBot({ ...deps, projectResults },
      { projectId: project.id, cwd }, command, projectBotQuery(command, new URLSearchParams(params)))
    jobs.push(job)
    expect(await read('project-board')).toMatchObject({ total: 1 })
    jobs.pop()
    expect(await read('project-board')).toMatchObject({ total: 1, rows: [{ id: 'job:lost', status: 'failed' }] })
    expect(await read('project-read', 'id=job:lost')).toMatchObject({ text: 'evidence', error: 'check failed' })
    projectResults.bind(project.id, cwd, 'other', { ...job, id: 'foreign', projectId: 'another' })
    expect(await read('project-read', 'id=job:foreign')).toEqual({ available: false })
  })

  it('starts only an indexed same-project Bot through the project-send route', async () => {
    const { deps, cwd, root } = await fixture()
    const index = new BotConversationIndex(join(root, 'index.json'))
    const sessions = new Map<string, Awaited<ReturnType<Dependencies['readSession']>>>()
    for (const [resume, projectId, botConversationId] of [
      ['self', 'owner', id], ['other', 'foreign', 'other'], ['original', 'owner', 'original'],
    ] as const) {
      await index.bind('codex', resume, projectId, cwd, botConversationId)
      sessions.set(`coding:${resume}`, {
        id: `coding:${resume}`, projectId, cwd, pluginId: 'codex', role: 'bot', botConversationId,
        resume, title: '', updatedAt: '', messages: [],
      })
    }
    const start = vi.fn(async (_target: Awaited<ReturnType<typeof projectBotTarget>>) => ({ id: 'job:started' }))
    const service = new BotControlService(undefined, {
      projectControl: new ProjectBotControl(join(root, 'pb-control.json')),
      directory: '', createWorkspace: vi.fn(),
      sendProjectBot: async (scope, sessionId, prompt) => start(await projectBotTarget({
        ...deps, readSession: async (_, key) => sessions.get(key),
      }, index, scope, sessionId, prompt)),
    })
    try {
      const project = await service.prepare(cwd, 'owner', id, undefined, undefined, { projectBot: true })
      const ordinary = await service.prepare(cwd, 'owner', 'ordinary')
      const send = (env: Record<string, string>, target: string) => fetch(env.AIO_BOT_API_URL + '/v1/project-send', {
        method: 'POST', headers: { authorization: `Bearer ${env.AIO_BOT_CAPABILITY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ id: target, prompt: 'continue' }),
      })
      expect((await send(ordinary.env, 'coding:original')).status).toBe(403)
      for (const target of ['coding:self', 'coding:other']) {
        const response = await send(project.env, target)
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({ error: expect.stringMatching(/another existing Bot/) })
      }
      expect(start).not.toHaveBeenCalled()
      expect((await send(project.env, 'coding:original')).status).toBe(202)
      expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        projectId: 'owner', cwd, resume: 'original', botConversationId: 'original', prompt: 'continue',
      }))
    } finally {
      await service.stop()
    }
  })

  it('requires an indexed ordinary Bot in the owner grant and rejects self, spoofed and foreign sessions', async () => {
    const { deps, cwd, root } = await fixture()
    const index = new BotConversationIndex(join(root, 'index.json'))
    const target = { id: 'coding:original', projectId: 'owner', cwd, pluginId: 'codex' as const,
      role: 'bot' as const, botConversationId: 'original', resume: 'original', title: '', updatedAt: '', messages: [] }
    const resolveTarget = (session: typeof target | null) => projectBotTarget({
      ...deps, readSession: async () => session,
    }, index, { projectId: 'owner', cwd }, target.id, 'continue')
    await expect(resolveTarget(null)).rejects.toThrow(/another existing Bot/)
    await expect(resolveTarget(target)).rejects.toThrow(/another existing Bot/)
    await index.bind('codex', 'self', 'owner', cwd, id)
    await index.bind('codex', 'other', 'foreign', cwd, 'other')
    await index.bind('codex', 'original', 'owner', cwd, 'original')
    for (const [resume, botConversationId] of [['self', id], ['other', 'other'], ['original', 'spoofed']]) {
      await expect(resolveTarget({ ...target, resume, botConversationId })).rejects.toThrow(/another existing Bot/)
    }
    await expect(resolveTarget(target)).resolves.toMatchObject({
      projectId: 'owner', cwd, resume: 'original', role: 'bot', botConversationId: 'original', prompt: 'continue',
    })
  })

  it.each([false, true])('rejects an independent owner grant aliasing a managed checkout (trash %s)', async (trashed) => {
    const { deps, root, cwd, tree, records, project, query } = await fixture()
    const alias = join(root, 'alias')
    await symlink(cwd, alias, 'junction')
    project.primaryFolder = alias
    records.push({ ...tree, cwd, ownerProjectId: 'foreign', trash: trashed ? {
      trashedAt: new Date().toISOString(),
      tab: { ...tree, cwd, sourceCwd: root, provider: 'codex', ordinal: 1, worktreeId: tree.id },
    } : undefined })
    await expect(validateProjectBotScope(deps, project.id, alias, id)).rejects.toThrow(/managed worktree/)
    await expect(query('project-board')).rejects.toThrow(/managed worktree/)
  })

  it('requires the indexed reserved identity even when the requested worktree is missing', async () => {
    const { root, tree, cwd } = await fixture()
    const index = new BotConversationIndex(join(root, 'index.json'))
    const options = { pluginId: 'codex' as const, projectId: 'owner', cwd, role: 'bot' as const, resume: 'session' }
    await index.bind('codex', 'session', 'owner', cwd, id)
    for (const botConversationId of [undefined, 'ordinary', 'project-bot-other', id]) {
      await expect(checkProjectBotResume(index, { ...options, projectId: tree.projectId, cwd: tree.cwd, botConversationId }))
        .rejects.toThrow(/Project Bot/)
    }
    await expect(checkProjectBotResume(index, { ...options, botConversationId: id, resume: 'unknown' })).rejects.toThrow(/Project Bot/)
    await expect(checkProjectBotResume(index, { ...options, botConversationId: id, cwd: root })).rejects.toThrow(/Project Bot/)
    await expect(checkProjectBotResume(index, { ...options, botConversationId: id })).resolves.toBeUndefined()
    await expect(checkProjectBotResume(index, { ...options, resume: 'ordinary' })).resolves.toBeUndefined()
  })

  it.each(['project-board', 'project-worktrees', 'project-status'] as const)('refreshes only on demand for %s', async (command) => {
    const { records, tree, cwd, list, query } = await fixture()
    records.push(tree, { ...tree, id: 'old', projectId: 'old', released: true })
    await query('project-sessions')
    await query('project-changes')
    expect(list).not.toHaveBeenCalled()
    const result = await query(command)
    expect(list).toHaveBeenCalledExactlyOnceWith(cwd, true)
    if (command === 'project-status') expect(result).toMatchObject({ worktrees: { failed: 1, released: 1 } })
    else expect(result).toMatchObject({ rows: [{ status: 'released' }, { status: 'failed', dirty: true, changeCount: 3 }] })
  })

  it('shows unconfirmed task recovery, dispatch correlation and errors on the board and detail views', async () => {
    const { deps, cwd, project } = await fixture()
    const task = {
      ownerId: 'owner', task: 'recovering', agent: 'codex' as const, cwd, projectId: project.id,
      status: 'failed' as const, generation: 1, createdAt: '2026-12-27T00:00:00Z', updatedAt: '2026-12-27T00:00:00Z',
      model: 'gpt-project', dispatchId: 'dispatch-1', replaces: 'initial', unconfirmed: true as const,
      error: 'AIO stopped while this task was running',
    }
    const depsWithTasks = {
      ...deps, namedTasks: { projectTasks: async () => [task] },
    } satisfies Dependencies
    const scope = { cwd, projectId: project.id }
    const board = await readProjectBot(depsWithTasks, scope, 'project-board',
      projectBotQuery('project-board', new URLSearchParams())) as { rows: Record<string, unknown>[] }
    const row = board.rows.find(({ task: name }) => name === 'recovering')
    expect(row).toMatchObject({
      id: expect.stringMatching(/^task:/), kind: 'task', task: 'recovering', status: 'failed', generation: 1,
      model: 'gpt-project', dispatchId: 'dispatch-1', replaces: 'initial', unconfirmed: true,
      error: 'AIO stopped while this task was running',
    })
    const detail = await readProjectBot(depsWithTasks, scope, 'project-read',
      projectBotQuery('project-read', new URLSearchParams({ id: String(row?.id) })))
    expect(detail).toMatchObject({
      kind: 'task', task: 'recovering', dispatchId: 'dispatch-1', replaces: 'initial', unconfirmed: true,
      error: 'AIO stopped while this task was running',
    })
  })

  it('limits discarded history to the exact owner job, provider, token and missing directory', async () => {
    const { tree, jobs, deps, query } = await fixture()
    const job = { ...tree, pluginId: 'codex' as const, resume: 'mine', status: 'completed' as const }
    jobs.push(job, { ...job, ownerProjectId: 'foreign', resume: 'foreign' }, { ...job, ownerProjectId: undefined, resume: 'unowned' })
    await query('project-sessions')
    const scope = deps.listSessions.mock.calls[0][0]
    expect(scope.catalogRoots).toContain(tree.cwd)
    expect(await scope.ownsCwd(tree.cwd)).toBe(false)
    expect(await ownsTranscript(scope, tree.cwd, 'codex', 'mine')).toBe(true)
    expect(await ownsTranscript(scope, tree.cwd, 'codex', 'foreign')).toBe(false)
    expect(await ownsTranscript(scope, tree.cwd, 'codex', 'unowned')).toBe(false)
    expect(await ownsTranscript(scope, tree.cwd, 'omp', 'mine')).toBe(false)
    expect(await ownsTranscript(scope, join(tree.cwd, 'other'), 'codex', 'mine')).toBe(false)
    await mkdir(tree.cwd, { recursive: true })
    await query('project-sessions')
    expect(await ownsTranscript(deps.listSessions.mock.calls[1][0], tree.cwd, 'codex', 'mine')).toBe(false)
  })
})

it('keeps the Project Bot command compatibility entry on the same implementation', () => {
  expect(Object.keys(legacyCommands).sort()).toEqual(Object.keys(currentCommands).sort())
  expect(legacyCommands.projectBotQuery).toBe(currentCommands.projectBotQuery)
  expect(legacyCommands.isProjectBotCommand).toBe(currentCommands.isProjectBotCommand)
  expect(legacyCommands.isProjectSessionId).toBe(currentCommands.isProjectSessionId)
  expect(legacyCommands.PROJECT_BOT_COMMANDS).toBe(currentCommands.PROJECT_BOT_COMMANDS)
})

it('keeps the terminal view compatibility entry on the same class', () => {
  expect(ProjectBotTerminalView).toBe(CurrentTerminalView)
})
