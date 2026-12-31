import { type ProjectResults, taskReceiptId } from './results'
import { lstat, realpath } from 'node:fs/promises'
import { relative, resolve } from 'node:path'

import type { JsonStateStore, SavedTerminalRestore } from '../../../electron/main/store'
import { isPathWithin } from '../../../electron/main/validation'
import type { HeadlessSession, HeadlessSessionSummary, HeadlessStartOptions } from '../../../src/types/api'
import type { AgentWorktreeManager } from '../worktrees/agent-worktrees'
import { PROJECT_BOT_PREFIX, projectBotConversationId } from '../contracts/bot-conversation'
import type { BotConversationIndex } from '../bots/bot-conversation-index'
import type { HeadlessService } from '../headless/headless-service'
import type { NamedBotTaskService } from '../bots/named-bot-tasks'
import { authorizedCwd, authorizeProjectBot } from '../projects/project-access'
import type { ProjectActivity } from '../projects/project-activity'
import type { ProjectBotCommand, projectBotQuery } from './commands'
import type { ProjectBotTerminalView } from './terminal-view'

interface ProjectGrant {
  store: Pick<JsonStateStore, 'getProjects'>
  agentWorktrees: Pick<AgentWorktreeManager, 'findByProjectId' | 'all'>
}

export async function resolveMemoryOwner(
  projectId: string, find: (id: string) => Promise<{ ownerProjectId: string } | null | undefined>,
) {
  try {
    const worktree = await find(projectId)
    return worktree ? worktree.ownerProjectId : projectId
  } catch {
    // An unavailable registry is not evidence that this is a standalone project.
    return undefined
  }
}

export interface HistoryScope {
  projectId: string
  ownsCwd(cwd: string, grant?: string): Promise<boolean>
  catalogRoots: string[]
  discarded?: Required<Pick<HeadlessSessionSummary, 'cwd' | 'pluginId' | 'resume'>>[]
}

interface ProjectBotDependencies extends ProjectGrant {
  store: Pick<JsonStateStore, 'getProjects' | 'getTerminalRestores'>
  agentWorktrees: ProjectGrant['agentWorktrees'] & Partial<Pick<AgentWorktreeManager, 'list'>>
  terminalRestores: ReadonlyMap<string, SavedTerminalRestore>
  terminals: Pick<ProjectBotTerminalView, 'list' | 'excerpt'>
  headless: Pick<HeadlessService, 'projectJobs' | 'get'>
  projectResults?: Pick<ProjectResults, 'receipts'>
  namedTasks?: Pick<NamedBotTaskService, 'projectTasks'>
  listSessions(scope: HistoryScope): Promise<HeadlessSessionSummary[]>
  readSession(scope: HistoryScope, id: string, before?: string, limit?: number): Promise<HeadlessSession | null | undefined>
  changes: ProjectActivity['changes']
}

export function ownsTranscript(scope: HistoryScope, cwd: string, provider: HeadlessSessionSummary['pluginId'], resume?: string) {
  return scope.discarded?.some((job) => job.pluginId === provider && job.resume === resume
    && relative(job.cwd, cwd) === '') || scope.ownsCwd(cwd)
}

export async function checkProjectBotResume(
  index: Pick<BotConversationIndex, 'findNative'>,
  options: Pick<HeadlessStartOptions, 'pluginId' | 'resume' | 'botConversationId' | 'projectId' | 'role' | 'cwd'>,
) {
  if (!options.resume) return
  const binding = await index.findNative(options.pluginId, options.resume)
  const id = options.botConversationId
  if (!id?.startsWith(PROJECT_BOT_PREFIX)) {
    if (binding?.conversationId.startsWith(PROJECT_BOT_PREFIX)) throw new TypeError('Project Bot resume requires its authorized identity')
    return
  }
  if (options.role !== 'bot' || id !== projectBotConversationId(options.projectId)
    || binding?.conversationId !== id || binding.projectId !== options.projectId || binding.cwd !== await realpath(options.cwd)) {
    throw new TypeError('Resume token does not belong to this Project Bot')
  }
}

async function validateOwnerGrant(context: ProjectGrant, projectId: string, cwd: string, id: string) {
  await authorizeProjectBot(context, projectId, cwd, id)
  if (await context.agentWorktrees.findByProjectId(projectId)) {
    throw new TypeError('Project Bot must use the owner project grant')
  }
}

export async function validateProjectBotScope(context: ProjectGrant, projectId: string, cwd: string, id: string) {
  await validateOwnerGrant(context, projectId, cwd, id)
  const primary = await realpath(cwd)
  const allWorktrees = await context.agentWorktrees.all()
  const paths = await Promise.all(allWorktrees.map(({ cwd }) => realpath(cwd).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return resolve(cwd)
  })))
  if (paths.some((path) => relative(primary, path) === '')) throw new TypeError('Project Bot cannot use a managed worktree')
  return allWorktrees
}

export async function projectBotScope(context: Pick<ProjectBotDependencies, 'store' | 'agentWorktrees' | 'headless'>, projectId: string, cwd: string, command: ProjectBotCommand, id?: string) {
  const allWorktrees = await validateProjectBotScope(context, projectId, cwd, projectBotConversationId(projectId))
  const managed = new Map(allWorktrees.map((item) => [item.projectId, item]))
  const projects = context.store.getProjects().filter((item) => item.harness === 'omp')
  const knownGrants = new Set(projects.map((item) => item.id))
  const roots = await Promise.all(projects.flatMap((project) => project.folders.map(async (folder) => ({
    path: await realpath(folder).catch(() => resolve(folder)),
    grant: project.id,
    owner: managed.get(project.id)?.ownerProjectId ?? project.id,
  }))))
  const worktrees = allWorktrees.filter((item) => item.ownerProjectId === projectId)
  if (['project-board', 'project-status', 'project-worktrees'].includes(command)
    && worktrees.some((item) => !item.released && !item.trash)) {
    if (!context.agentWorktrees.list) throw new Error('Worktree status is unavailable')
    const refreshed = new Map((await context.agentWorktrees.list(cwd, true))
      .filter((row) => row.ownerProjectId === projectId).map((row) => [row.id, row]))
    for (const [index, item] of worktrees.entries()) {
      const fresh = refreshed.get(item.id)
      if (fresh && !item.released && !item.trash) worktrees[index] = fresh
    }
  }
  const membership = new Map<string, Promise<boolean>>()
  function ownsCwd(value: string, grant?: string): Promise<boolean> {
    if (grant && (managed.get(grant)?.ownerProjectId ?? grant) !== projectId) return Promise.resolve(false)
    const path = resolve(value)
    const key = `${grant ?? ''}\0${path}`
    let result = membership.get(key)
    if (!result) {
      result = (async () => {
        const canonical = await realpath(path).catch(() => undefined)
        const target = canonical ?? path
        const matches = roots.filter(({ path: root }) => relative(root, target) === '' || isPathWithin(root, target))
        const longest = Math.max(...matches.map(({ path: root }) => root.length))
        const closest = matches.filter(({ path: root }) => root.length === longest)
        if (closest.some(({ owner }) => owner !== projectId)) return false
        if (!canonical) {
          return worktrees.some((item) => (!grant || item.projectId === grant)
            && relative(item.cwd, path) === '' && (item.released || item.trash || !knownGrants.has(item.projectId)))
        }
        const candidates = closest.filter((item) => !grant || item.grant === grant)
        for (const { grant: candidate } of candidates) {
          if (await authorizedCwd(context, canonical, candidate).then(() => true, () => false)) return true
        }
        return false
      })()
      membership.set(key, result)
    }
    return result
  }
  // Only a server-created worktree job can attest to a discarded session.
  // Never add these paths to the grant used for terminals, tasks or jobs.
  const discarded: NonNullable<HistoryScope['discarded']> = []
  if (command === 'project-sessions' || command === 'project-status' || (command === 'project-read' && id && /^(coding|omp):/.test(id))) {
    for (const { ownerProjectId, projectId: grant, cwd: path, resume, pluginId } of context.headless.projectJobs()) {
      if (ownerProjectId !== projectId || !grant || !path || !resume || knownGrants.has(grant) || managed.has(grant)
        || allWorktrees.some((item) => relative(item.cwd, path) === '')
        || roots.some((root) => root.owner !== projectId && (relative(root.path, path) === '' || isPathWithin(root.path, path)))) continue
      const missing = await lstat(path).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
      if (missing) discarded.push({ cwd: path, pluginId, resume })
    }
  }
  return {
    discarded,
    projectId, ownsCwd, worktrees,
    catalogRoots: [...new Set([...roots.filter(({ owner }) => owner === projectId).map(({ path }) => path), ...worktrees.map(({ cwd }) => cwd), ...discarded.map(({ cwd }) => cwd)])],
  }
}

function compactProjectSession({ id, cwd, pluginId, role, title, updatedAt }: HeadlessSessionSummary) {
  return { id, cwd: cwd.slice(0, 512), agent: pluginId, role, title: title.slice(0, 160), updatedAt }
}

export async function projectBotTarget(
  context: Pick<ProjectBotDependencies, 'store' | 'agentWorktrees' | 'headless' | 'readSession'>,
  index: Pick<BotConversationIndex, 'findNative'>,
  { projectId, cwd }: { projectId: string; cwd: string },
  id: string,
  prompt: string,
): Promise<HeadlessStartOptions> {
  const scope = await projectBotScope(context, projectId, cwd, 'project-read', id)
  const session = await context.readSession(scope, id, undefined, 1)
  const unavailable = new TypeError('Target must be another existing Bot in this project')
  if (!session || session.id !== id || session.role !== 'bot' || !session.resume) throw unavailable
  const { pluginId, resume } = session
  const binding = await index.findNative(pluginId, resume)
  if (!binding || binding.conversationId.startsWith(PROJECT_BOT_PREFIX)
    || session.botConversationId !== binding.conversationId || relative(binding.cwd, session.cwd) !== ''
    || !await scope.ownsCwd(binding.cwd, binding.projectId)) throw unavailable
  const tree = scope.worktrees.find((item) => item.projectId === binding.projectId)
  if (binding.projectId !== projectId && (!tree || tree.trash || tree.disposeRequestedAt
    || relative(tree.cwd, binding.cwd) !== '')) throw unavailable
  return {
    projectId: binding.projectId, cwd: binding.cwd, pluginId, resume, role: 'bot',
    botConversationId: binding.conversationId, prompt, ...(tree ? { worktreeId: tree.id } : {}),
  }
}

export async function readProjectBot(
  context: ProjectBotDependencies,
  { projectId, cwd }: { projectId: string; cwd: string },
  command: ProjectBotCommand,
  { id, before, offset, limit, since }: ReturnType<typeof projectBotQuery>,
) {
  if (command === 'project-changes') {
    await validateOwnerGrant(context, projectId, cwd, projectBotConversationId(projectId))
    const delta = context.changes(projectId, since)
    const changes = delta.changes.slice(0, limit).map((change) => {
      const prefix = change.kind === 'bot' || change.kind === 'session' ? 'job' : change.kind
      return { ...change, id: `${prefix}:${change.id}` }
    })
    // The journal cursor can be ahead of the last event on this page.
    const cursor = changes.at(-1)?.cursor ?? delta.cursor
    return { reset: delta.reset, cursor, hasMore: changes.length < delta.changes.length, changes }
  }
  const scope = await projectBotScope(context, projectId, cwd, command, id)
  const page = <T>(rows: T[]) => ({
    total: rows.length, rows: rows.slice(offset, offset + limit),
    ...(offset + limit < rows.length ? { nextOffset: offset + limit } : {}),
  })
  if (command === 'project-sessions') return page((await context.listSessions(scope)).map(compactProjectSession))
  if (command === 'project-read' && id && /^(coding|omp):/.test(id)) {
    const session = await context.readSession(scope, id, before, limit)
    return session ? { ...compactProjectSession(session), messages: session.messages, olderCursor: session.olderCursor } : { available: false }
  }
  if (before !== undefined) throw new TypeError('--before applies to session transcripts')
  const scoped = async <T extends { cwd: string; projectId?: string }>(rows: T[]) => {
    const allowed = await Promise.all(rows.map((row) => scope.ownsCwd(row.cwd, row.projectId)))
    return rows.filter((_, index) => allowed[index])
  }
  const worktrees = scope.worktrees.map((item) => ({
    id: `worktree:${item.id}`, kind: 'worktree', cwd: item.cwd.slice(0, 512), branch: item.branch.slice(0, 160),
    status: item.trash ? 'trashed' : item.released ? 'released' : item.status, dirty: item.dirty, changeCount: item.changeCount,
    automation: item.automation?.phase,
    updatedAt: item.updatedAt,
  })).reverse()
  if (command === 'project-worktrees') return page(worktrees)
  if (command === 'project-read' && id?.startsWith('worktree:')) {
    return worktrees.find((row) => row.id === id) ?? { available: false }
  }
  const live = await scoped(context.terminals.list())
  const openRestoreIds = new Set([...context.terminalRestores.values()].map((entry) => entry.id))
  const saved = await scoped(context.store.getTerminalRestores().filter((entry) => !openRestoreIds.has(entry.id)))
  const terminals = [
    ...live.reverse().map(({ id, cwd, agent, role, exit }) => ({
      id: `terminal:${id}`, kind: 'terminal', cwd: cwd.slice(0, 512), agent, role, status: exit ? 'exited' : 'running', ...exit,
    })),
    ...saved.reverse().map(({ id, cwd, agent, role }) => ({
      id: `terminal:${id}`, kind: 'terminal', cwd: cwd.slice(0, 512), agent, role, status: 'restorable',
    })),
  ]
  if (command === 'project-terminals') return page(terminals)
  if (command === 'project-read' && id?.startsWith('terminal:')) {
    const terminal = terminals.find((row) => row.id === id)
    return terminal ? { terminal, output: context.terminals.excerpt(id.slice('terminal:'.length)) } : { available: false }
  }
  const jobs = await scoped(context.headless.projectJobs().flatMap((job) => job.cwd ? [{ ...job, cwd: job.cwd }] : []))
  const tasks = await context.namedTasks?.projectTasks(scope.ownsCwd) ?? []
  const runs = jobs.reverse().map(({ id, cwd, pluginId, role, status }) => ({
    id: `job:${id}`, kind: 'job', cwd: cwd.slice(0, 512), agent: pluginId, role, status,
  }))
  const liveIds = new Set(runs.map(run => run.id))
  const archived = (await context.projectResults?.receipts(projectId, cwd, scope.ownsCwd) ?? [])
    .filter(({ row }) => !liveIds.has(row.id))
  for (const { row } of archived) runs.push({
    id: row.id, kind: 'job', cwd: row.cwd.slice(0, 512), agent: row.agent, role: 'bot',
    status: row.status === 'interrupted' ? 'cancelled' : row.status,
  })
  const taskRows = tasks.map(({ ownerId, task, cwd, agent, status, updatedAt, model, generation, error, unconfirmed, dispatchId, replaces }) => ({
    id: `task:${taskReceiptId(ownerId, task)}`,
    kind: 'task', task, cwd: cwd.slice(0, 512), agent, status, updatedAt, generation,
    ...(model ? { model } : {}),
    ...(error ? { error: error.slice(0, 400) } : {}),
    ...(unconfirmed ? { unconfirmed: true } : {}),
    ...(dispatchId ? { dispatchId } : {}),
    ...(replaces ? { replaces } : {}),
  })).reverse()
  if (command === 'project-status') {
    const sessions = await context.listSessions(scope)
    const counts = (rows: { status: string }[]) => {
      const totals: Record<string, number> = Object.create(null)
      for (const { status } of rows) totals[status] = (totals[status] ?? 0) + 1
      return totals
    }
    return { projectId, sessions: sessions.length, jobs: counts(runs), tasks: counts(taskRows), worktrees: counts(worktrees), terminals: counts(terminals) }
  }
  if (command === 'project-board') {
    const rows = [...runs, ...taskRows, ...terminals, ...worktrees]
    return page(rows.sort((left, right) => Number(right.status === 'running') - Number(left.status === 'running')))
  }
  const job = runs.find((row) => row.id === id)
  if (job) {
    const saved = archived.find(({ row }) => row.id === job.id)
    if (saved) return { ...job, text: saved.row.result ?? '', error: saved.row.error, truncated: saved.truncated }
    const { text, error } = context.headless.get(job.id.slice('job:'.length))
    return { ...job, text: text.slice(-4096), error: error?.slice(0, 400), truncated: text.length > 4096 }
  }
  const taskIndex = taskRows.findIndex((row) => row.id === id)
  if (taskIndex < 0) return { available: false }
  const task = tasks[tasks.length - 1 - taskIndex]
  return { ...taskRows[taskIndex], result: task.lastResult?.slice(-4096), error: task.error?.slice(0, 400) }
}
