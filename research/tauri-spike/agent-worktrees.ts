import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rename, rmdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

import type {
  AgentWorktreeCreateOptions,
  AgentWorktreeAutomationStatus,
  AgentWorktreeRecord,
  AgentWorktreeTrashEntry,
  AgentWorktreeTrashTab,
  GitStatus,
  GitDiff,
  ProjectRecord,
} from '../../src/types/api'
import { attachGitWorktree, createGitWorktree, listGitWorktrees, runWorktreeGit } from '../../electron/main/git'
import { WORKTREE_NO_COMMITS_MESSAGE } from '../../src/lib/errors'
import { errorMessage, isRecord } from '../../electron/main/validation'
import { runProcess } from '../../electron/main/process-utils'
import { projectWorktreeDirectory } from './project-worktree-directory'
import { hasGitOperation, hasProtectedIndexEntries } from './worktree-removal-safety'

interface AgentWorktreeState {
  version: 1
  worktrees: StoredAgentWorktreeRecord[]
}

interface StoredAgentWorktreeRecord extends AgentWorktreeRecord {
  trash?: { trashedAt: string; tab: AgentWorktreeTrashTab }
  /** Commit verified as safe to discard before a potentially partial Git removal. */
  disposeCommit?: string
}

export interface AgentWorktreeCreateIntent {
  version: 1
  id: string
  ownerProjectId: string
  repositoryPath: string
  cwd: string
  branch: string
  baseCommit: string
  agent: AgentWorktreeCreateOptions['agent']
  role?: 'bot'
}

async function rollbackCreatedWorktree(
  repositoryPath: string,
  cwd: string,
  branch: string,
  expectedHead: string,
  removeBranch: boolean,
): Promise<boolean> {
  const options = { timeoutMs: 30_000, maxBytes: 4 * 1024 * 1024 }
  const linked = (await listGitWorktrees(repositoryPath)).find(tree => relative(tree.path, cwd) === '')
  if (!linked || linked.branch !== branch || linked.head !== expectedHead
    || await hasGitOperation(cwd) || await hasProtectedIndexEntries(cwd)) return false
  const status = await runWorktreeGit(cwd, [
    'status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none',
  ], options)
  if (status.code !== 0 || status.timedOut || status.outputExceeded || status.stdout) return false
  const current = (await listGitWorktrees(repositoryPath)).find(tree => relative(tree.path, cwd) === '')
  if (!current || current.branch !== branch || current.head !== expectedHead
    || await hasGitOperation(cwd) || await hasProtectedIndexEntries(cwd)) return false
  const removed = await runWorktreeGit(repositoryPath, ['worktree', 'remove', '--', cwd], options)
  if (removed.code !== 0 || removed.timedOut || removed.outputExceeded) return false
  if (removeBranch) {
    const removedBranch = await runWorktreeGit(repositoryPath, ['update-ref', '-d', `refs/heads/${branch}`, expectedHead], options)
    if (removedBranch.code !== 0 || removedBranch.timedOut || removedBranch.outputExceeded) return false
  }
  return true
}

interface AgentWorktreeManagerOptions {
  onChange?(ownerProjectId: string, id: string, state: string): void
  statePath: string
  authorizeOwner(cwd: string): Promise<{ cwd: string; ownerProjectId: string }>
  registerProject(cwd: string, projectId?: string): Promise<ProjectRecord>
  status(cwd: string): Promise<GitStatus>
}


export interface AgentWorktreeRecoveryInput {
  /** Worktree id the restored tab already holds, preserved so close and disposal keep working. */
  id?: string
  projectId: string
  ownerProjectId: string
  cwd: string
  repositoryPath: string
  branch: string
  agent: AgentWorktreeCreateOptions['agent']
  role?: 'bot'
  baseCommit?: string
  targetBranch?: string
}
const emptyState = (): AgentWorktreeState => ({ version: 1, worktrees: [] })
const validAgent = (value: unknown): value is AgentWorktreeCreateOptions['agent'] => (
  value === 'omp' || value === 'claude' || value === 'codex' || value === 'grok-build' || value === 'pi'
)

export function isAgentWorktreeInput(input: unknown): input is AgentWorktreeCreateOptions {
  return isRecord(input) && (input.kind === 'terminal' || input.kind === 'headless') && validAgent(input.agent)
    && (input.role === undefined || input.role === 'bot')
    && (input.kind === 'headless' || (input.agent !== 'pi' && input.agent !== 'grok-build'))
}

function parseTrashTab(value: unknown, record: AgentWorktreeRecord): AgentWorktreeTrashTab | undefined {
  if (!isRecord(value) || record.kind !== 'headless' || value.worktreeId !== record.id || value.projectId !== record.projectId
    || value.ownerProjectId !== record.ownerProjectId || value.provider !== record.agent || value.role !== record.role
    || typeof value.cwd !== 'string' || !isAbsolute(value.cwd) || relative(record.cwd, value.cwd) !== ''
    || typeof value.sourceCwd !== 'string' || value.sourceCwd.length > 4096 || !isAbsolute(value.sourceCwd)
    || typeof value.id !== 'string' || !value.id || value.id.length > 256
    || typeof value.ordinal !== 'number' || !Number.isSafeInteger(value.ordinal) || value.ordinal < 0) return undefined
  const optional = (key: string, limit = 4096) => typeof value[key] === 'string' && value[key].length <= limit ? value[key] : undefined
  return {
    id: value.id, projectId: record.projectId, ownerProjectId: record.ownerProjectId,
    cwd: record.cwd, sourceCwd: value.sourceCwd, sourceBranch: optional('sourceBranch'),
    provider: record.agent, role: record.role, companionProvider: validAgent(value.companionProvider) ? value.companionProvider : undefined,
    ordinal: value.ordinal, botConversationId: optional('botConversationId', 256), codexModel: optional('codexModel', 256),
    codexReasoningEffort: optional('codexReasoningEffort', 256), grokBuildModel: optional('grokBuildModel', 256), resume: optional('resume'),
    branch: record.branch, worktreeId: record.id, submitted: value.submitted === true,
  }
}

function trashEntry(record: StoredAgentWorktreeRecord): AgentWorktreeTrashEntry | undefined {
  if (!record.trash) return undefined
  return { id: record.id, ownerProjectId: record.ownerProjectId, branch: record.branch, cwd: record.cwd,
    trashedAt: record.trash.trashedAt, tab: { ...record.trash.tab } }
}

function parseRecord(value: unknown): StoredAgentWorktreeRecord | undefined {
  if (!isRecord(value) || !isAgentWorktreeInput(value)
    || typeof value.id !== 'string'
    || typeof value.ownerProjectId !== 'string'
    || typeof value.projectId !== 'string'
    || typeof value.cwd !== 'string' || !isAbsolute(value.cwd)
    || typeof value.branch !== 'string'
    || typeof value.baseCommit !== 'string'
    || (value.targetBranch !== undefined && typeof value.targetBranch !== 'string')
    || (value.status !== 'ready' && value.status !== 'missing' && value.status !== 'failed')
    || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))
    || typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))) return undefined
  const record: StoredAgentWorktreeRecord = {
    id: value.id,
    ownerProjectId: value.ownerProjectId,
    projectId: value.projectId,
    cwd: resolve(value.cwd),
    branch: value.branch,
    baseCommit: value.baseCommit,
    targetBranch: value.targetBranch,
    kind: value.kind,
    agent: value.agent,
    role: value.role,
    status: value.status,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    dirty: value.dirty === true,
    changeCount: Number.isSafeInteger(value.changeCount) && Number(value.changeCount) >= 0 ? Number(value.changeCount) : 0,
    error: typeof value.error === 'string' ? value.error.slice(0, 500) : undefined,
    released: value.released === true,
    disposeRequestedAt: typeof value.disposeRequestedAt === 'string' && Number.isFinite(Date.parse(value.disposeRequestedAt))
      ? value.disposeRequestedAt : undefined,
    disposeCommit: typeof value.disposeCommit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.disposeCommit)
      ? value.disposeCommit : undefined,
    automation: parseAutomation(value.automation),
  }
  if (isRecord(value.trash) && typeof value.trash.trashedAt === 'string' && Number.isFinite(Date.parse(value.trash.trashedAt))) {
    const tab = parseTrashTab(value.trash.tab, record)
    if (tab) record.trash = { trashedAt: value.trash.trashedAt, tab }
  }
  return record
}

function parseAutomation(value: unknown): AgentWorktreeAutomationStatus | undefined {
  if (!isRecord(value)
    || (value.phase !== 'queued' && value.phase !== 'integrating' && value.phase !== 'merged' && value.phase !== 'blocked')
    || typeof value.deliveryCommit !== 'string') return undefined
  const retainedIntegrations = Array.isArray(value.retainedIntegrations) ? value.retainedIntegrations.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.integrationPath !== 'string'
      || typeof entry.integrationBranch !== 'string' || typeof entry.integrationCommit !== 'string') return []
    return [{ integrationPath: entry.integrationPath, integrationBranch: entry.integrationBranch, integrationCommit: entry.integrationCommit }]
  }) : undefined
  return {
    phase: value.phase,
    deliveryCommit: value.deliveryCommit,
    integrationPath: typeof value.integrationPath === 'string' ? value.integrationPath : undefined,
    integrationBranch: typeof value.integrationBranch === 'string' ? value.integrationBranch : undefined,
    baselineCommit: typeof value.baselineCommit === 'string' ? value.baselineCommit : undefined,
    integrationCommit: typeof value.integrationCommit === 'string' ? value.integrationCommit : undefined,
    verifiedCommit: typeof value.verifiedCommit === 'string' ? value.verifiedCommit : undefined,
    integratedCommit: typeof value.integratedCommit === 'string' ? value.integratedCommit : undefined,
    reason: typeof value.reason === 'string' ? value.reason.slice(0, 500) : undefined,
    conflictedPaths: Array.isArray(value.conflictedPaths)
      ? value.conflictedPaths.filter((path): path is string => typeof path === 'string').slice(0, 5_000)
      : undefined,
    retryWhenClean: value.retryWhenClean === true,
    pendingDeliveryCommit: typeof value.pendingDeliveryCommit === 'string' ? value.pendingDeliveryCommit : undefined,
    retainedIntegrations: retainedIntegrations?.length ? retainedIntegrations : undefined,
  }
}

function cloneAutomation(value: AgentWorktreeAutomationStatus | undefined): AgentWorktreeAutomationStatus | undefined {
  return value ? {
    ...value,
    conflictedPaths: value.conflictedPaths ? [...value.conflictedPaths] : undefined,
    retainedIntegrations: value.retainedIntegrations?.map((entry) => ({ ...entry })),
  } : undefined
}

function contains(root: string, path: string): boolean {
  const child = relative(root, path)
  return child === '' || (!child.startsWith('..') && !isAbsolute(child))
}

async function emptyOwnedDirectory(path: string): Promise<boolean> {
  try {
    const entry = await lstat(path)
    return entry.isDirectory() && !entry.isSymbolicLink()
      && relative(await realpath(path), path) === '' && (await readdir(path)).length === 0
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

export class AgentWorktreeManager {
  private readonly discarding = new Set<string>()
  private state = emptyState()
  private loaded?: Promise<void>
  private writes = Promise.resolve()

  constructor(private readonly options: AgentWorktreeManagerOptions) {}

  private async load(): Promise<void> {
    this.loaded ??= readFile(this.options.statePath, 'utf8').then((text) => {
      const value: unknown = JSON.parse(text)
      if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.worktrees)) return
      this.state = { version: 1, worktrees: value.worktrees.map(parseRecord).filter((item): item is StoredAgentWorktreeRecord => Boolean(item)) }
      if (this.options.onChange) this.previousStates = this.worktreeStates()
    }, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    await this.loaded
  }

  private previousStates = new Map<string, { owner: string; status: string }>()

  private worktreeStates() {
    const next = new Map<string, { owner: string; status: string }>()
    for (const item of this.state.worktrees) {
      const status = item.trash ? 'trashed' : item.released ? 'released'
        : [item.status, item.dirty && 'dirty', item.automation?.phase].filter(Boolean).join(':')
      next.set(item.id, { owner: item.ownerProjectId, status })
    }
    return next
  }

  private async persist(): Promise<void> {
    const snapshot = `${JSON.stringify(this.state, null, 2)}\n`
    const notify = this.options.onChange
    const next = notify && this.worktreeStates()
    this.writes = this.writes.catch(() => undefined).then(async () => {
      await mkdir(dirname(this.options.statePath), { recursive: true })
      const temporary = `${this.options.statePath}.${randomUUID()}.tmp`
      await writeFile(temporary, snapshot, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.options.statePath)
      if (notify && next) {
        for (const [id, { owner, status }] of next) {
          if (this.previousStates.get(id)?.status !== status) notify(owner, id, status)
        }
        for (const [id, { owner }] of this.previousStates) {
          if (!next.has(id)) notify(owner, id, 'removed')
        }
        this.previousStates = next
      }
    })
    await this.writes
  }

  async create(
    cwdValue: string,
    input: AgentWorktreeCreateOptions,
    beforeCreate?: (intent: AgentWorktreeCreateIntent) => void,
  ): Promise<AgentWorktreeRecord> {
    await this.load()
    if (!isAgentWorktreeInput(input)) throw new TypeError('Invalid agent worktree options')
    const owner = await this.options.authorizeOwner(cwdValue)
    const worktrees = await listGitWorktrees(owner.cwd)
    const current = worktrees.filter((item) => contains(item.path, owner.cwd)).sort((left, right) => right.path.length - left.path.length)[0]
    if (!current) throw new Error('The current project is not a linked Git worktree')
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(current.head) || /^0+$/.test(current.head)) {
      throw new Error(WORKTREE_NO_COMMITS_MESSAGE)
    }
    const id = randomUUID()
    const descriptor = `${input.agent}${input.role === 'bot' ? '-bot' : ''}-${id.slice(0, 8)}`
    const branch = `aio/session/${descriptor}`
    const target = join(await projectWorktreeDirectory(current.path), descriptor)
    if (beforeCreate) {
      const exists = await lstat(target).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return false
      })
      const ref = await runWorktreeGit(current.path, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
        timeoutMs: 30_000, maxBytes: 64 * 1024,
      })
      if (exists || ref.code !== 1 || ref.timedOut || ref.outputExceeded
        || worktrees.some((tree) => relative(tree.path, target) === '' || tree.branch === branch)) {
        throw new Error('Workflow worktree target or branch is not available')
      }
    }
    beforeCreate?.({
      version: 1,
      id,
      ownerProjectId: owner.ownerProjectId,
      repositoryPath: current.path,
      cwd: target,
      branch,
      baseCommit: current.head,
      agent: input.agent,
      role: input.role,
    })
    await createGitWorktree(current.path, target, branch, current.head)
    let project: ProjectRecord
    try {
      project = await this.options.registerProject(target)
    } catch (error) {
      await rollbackCreatedWorktree(current.path, target, branch, current.head, true).catch(() => false)
      throw error
    }
    const now = new Date().toISOString()
    const created: AgentWorktreeRecord = {
      id,
      ownerProjectId: owner.ownerProjectId,
      projectId: project.id,
      cwd: project.primaryFolder,
      branch,
      baseCommit: current.head,
      targetBranch: current.branch,
      kind: input.kind,
      agent: input.agent,
      role: input.role,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
      dirty: false,
      changeCount: 0,
    }
    this.state.worktrees.push(created)
    await this.persist()
    return { ...created }
  }

  /**
   * Compensates a recorded create intent only while its exact AIO-owned
   * worktree is still unchanged. Existing, moved, or modified worktrees are
   * preserved so crash recovery cannot erase user work.
   */
  async rollbackCreate(cwdValue: string, intent: AgentWorktreeCreateIntent): Promise<boolean> {
    await this.load()
    const owner = await this.options.authorizeOwner(cwdValue)
    if (intent.version !== 1 || intent.ownerProjectId !== owner.ownerProjectId
      || resolve(intent.repositoryPath) !== resolve(owner.cwd)
      || !validAgent(intent.agent) || (intent.role !== undefined && intent.role !== 'bot')
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(intent.id)) return false
    const descriptor = `${intent.agent}${intent.role === 'bot' ? '-bot' : ''}-${intent.id.slice(0, 8)}`
    const expectedRoot = await projectWorktreeDirectory(owner.cwd)
    if (resolve(intent.cwd) !== resolve(join(expectedRoot, descriptor))
      || intent.branch !== `aio/session/${descriptor}`
      || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(intent.baseCommit)) return false
    const stored = this.state.worktrees.find((item) => item.id === intent.id)
    if (stored && (stored.ownerProjectId !== intent.ownerProjectId || resolve(stored.cwd) !== resolve(intent.cwd)
      || stored.branch !== intent.branch || stored.baseCommit !== intent.baseCommit || stored.agent !== intent.agent
      || stored.role !== intent.role || stored.trash || stored.released)) return false
    const linked = (await listGitWorktrees(owner.cwd)).find((tree) => relative(tree.path, intent.cwd) === '')
    if (!linked) {
      const worktrees = await listGitWorktrees(owner.cwd)
      if (worktrees.some((tree) => tree.branch === intent.branch)) return false
      const branch = await runWorktreeGit(owner.cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${intent.branch}^{commit}`], {
        timeoutMs: 30_000, maxBytes: 64 * 1024,
      })
      const missingPath = await lstat(intent.cwd).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
      if (!missingPath || (branch.code === 0 && branch.stdout.trim() !== intent.baseCommit)
        || (branch.code !== 0 && branch.code !== 1 && branch.code !== 128)) return false
      if (branch.code === 0) {
        const removed = await runWorktreeGit(owner.cwd, ['update-ref', '-d', `refs/heads/${intent.branch}`, intent.baseCommit], {
          timeoutMs: 30_000, maxBytes: 64 * 1024,
        })
        if (removed.code !== 0 || removed.timedOut || removed.outputExceeded) return false
      }
    } else if (!await rollbackCreatedWorktree(owner.cwd, intent.cwd, intent.branch, intent.baseCommit, true)) {
      return false
    }
    if (stored) {
      this.state.worktrees = this.state.worktrees.filter((item) => item !== stored)
      await this.persist()
    }
    return true
  }

  /** Releases the directory of a session whose turn left no changes; the branch keeps the session identity. */
  async release(record: AgentWorktreeRecord, repositoryPath: string): Promise<boolean> {
    await this.load()
    const stored = this.state.worktrees.find((item) => item.id === record.id)
    if (!stored || stored.released || stored.trash || this.discarding.has(stored.projectId)) return false
    const linked = (await listGitWorktrees(repositoryPath)).find((tree) => resolve(tree.path) === resolve(stored.cwd))
    if (!linked || linked.branch !== stored.branch || linked.head !== stored.baseCommit) return false
    const options = { timeoutMs: 30_000, maxBytes: 64 * 1024 }
    if (await hasGitOperation(stored.cwd) || await hasProtectedIndexEntries(stored.cwd)) return false
    const status = await runProcess('git', ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none', '--ignored=matching'], { ...options, cwd: stored.cwd })
    if (status.code !== 0 || status.outputExceeded || status.timedOut || status.stdout || stored.trash
      || this.discarding.has(stored.projectId) || !this.state.worktrees.includes(stored)) return false
    this.discarding.add(stored.projectId)
    try {
      if (await hasGitOperation(stored.cwd) || await hasProtectedIndexEntries(stored.cwd)) return false
      const removed = await runProcess('git', ['-c', 'core.longpaths=true', 'worktree', 'remove', '--', stored.cwd], { ...options, cwd: repositoryPath })
      if (removed.code !== 0 || removed.timedOut) return false
      stored.released = true
      stored.status = 'missing'
      stored.dirty = false
      stored.changeCount = 0
      stored.error = undefined
      stored.updatedAt = new Date().toISOString()
      await this.persist()
      return true
    } finally {
      this.discarding.delete(stored.projectId)
    }
  }

  /** Recreates a released worktree at the same path so resumed sessions keep their identity. */
  async restore(record: AgentWorktreeRecord, repositoryPath: string): Promise<AgentWorktreeRecord> {
    await this.load()
    const stored = this.state.worktrees.find((item) => item.id === record.id)
    if (!stored) throw new Error('Agent worktree was not found')
    const missing = !(await stat(stored.cwd).then(() => true, () => false))
    if (!stored.released && !missing) {
      if (stored.trash && !(await listGitWorktrees(repositoryPath)).some((tree) => relative(tree.path, stored.cwd) === '' && tree.branch === stored.branch)) {
        throw new Error('The original worktree is no longer linked at its recorded path')
      }
      return { ...stored, automation: cloneAutomation(stored.automation) }
    }
    const options = { timeoutMs: 30_000, maxBytes: 64 * 1024 }
    const branch = await runProcess('git', ['rev-parse', '--verify', `refs/heads/${stored.branch}^{commit}`], { ...options, cwd: repositoryPath })
    if (branch.code !== 0 || branch.stdout.trim() !== stored.baseCommit) {
      throw new Error('The session worktree branch no longer matches its base commit')
    }
    if (missing) {
      await mkdir(dirname(stored.cwd), { recursive: true })
      await attachGitWorktree(repositoryPath, stored.cwd, stored.branch)
    } else {
      const linked = (await listGitWorktrees(repositoryPath)).find((tree) => resolve(tree.path) === resolve(stored.cwd))
      if (!linked || linked.branch !== stored.branch || linked.head !== stored.baseCommit) {
        throw new Error('The session worktree path is occupied')
      }
    }
    try {
      const project = await this.options.registerProject(stored.cwd, stored.projectId)
      if (project.id !== stored.projectId) throw new Error('The session worktree project was recreated with a different identity')
    } catch (error) {
      if (missing) await rollbackCreatedWorktree(repositoryPath, stored.cwd, stored.branch, stored.baseCommit, false).catch(() => false)
      throw error
    }
    stored.released = false
    stored.status = 'ready'
    stored.dirty = false
    stored.changeCount = 0
    stored.error = undefined
    stored.updatedAt = new Date().toISOString()
    await this.persist()
    return { ...stored, automation: cloneAutomation(stored.automation) }
  }

  /** Restore only a retained bot checkout belonging to the authorized source project. */
  async restoreBotWorktree(ownerProjectId: string, cwd: string, ownerCwd: string): Promise<AgentWorktreeRecord | undefined> {
    await this.load()
    if (!isAbsolute(cwd)) return undefined
    const owner = await this.options.authorizeOwner(ownerCwd)
    if (owner.ownerProjectId !== ownerProjectId) throw new Error('The source project does not own this worktree')
    const matches = this.state.worktrees.filter(item => relative(item.cwd, cwd) === '')
    const [stored] = matches
    if (!stored || stored.ownerProjectId !== ownerProjectId || stored.kind !== 'headless' || stored.role !== 'bot'
      || stored.trash || (!stored.released && stored.status !== 'missing')) return undefined
    if (matches.length !== 1) throw new Error('Ambiguous worktree path')
    if (this.discarding.has(stored.projectId)) throw new Error('Worktree cleanup is in progress')
    this.discarding.add(stored.projectId)
    try {
      const trees = await listGitWorktrees(owner.cwd)
      const source = trees.filter(tree => contains(tree.path, owner.cwd)).sort((a, b) => b.path.length - a.path.length)[0]
      const name = basename(stored.cwd)
      if (!source || !new RegExp(`^${stored.agent}-bot-[0-9a-f]{8}$`).test(name)
        || stored.branch !== `aio/session/${name}`) {
        throw new Error('Invalid managed bot worktree path or branch')
      }
      if (trees.some(tree => relative(tree.path, stored.cwd) === '' || tree.branch === stored.branch)) {
        throw new Error('The bot worktree path or branch is already linked')
      }
      return await this.recreate({ ...stored, repositoryPath: source.path }, stored)
    } finally {
      this.discarding.delete(stored.projectId)
    }
  }

  /**
   * Recreates a managed session worktree whose directory and ledger record were
   * disposed while a restored tab still points at it. The project id is reused
   * so the tab's authorization, recovery checkpoint and later disposal keep
   * working, and the path is never reused or overwritten.
   */
  async recover(input: AgentWorktreeRecoveryInput): Promise<AgentWorktreeRecord> {
    await this.load()
    const cwd = resolve(input.cwd)
    const id = input.id ?? randomUUID()
    if (input.branch !== `aio/session/${basename(cwd)}`) {
      throw new Error('The session worktree path does not match its branch')
    }
    if (this.state.worktrees.some((item) => item.id === id || item.projectId === input.projectId)) {
      throw new Error('The session worktree is already registered')
    }
    return this.recreate({ ...input, id, cwd })
  }

  private async recreate(input: AgentWorktreeRecoveryInput & { id: string }, stored?: StoredAgentWorktreeRecord): Promise<AgentWorktreeRecord> {
    const { cwd, id } = input
    if (await lstat(cwd).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return false
    })) {
      throw new Error(`The session worktree path is already occupied: ${cwd}`)
    }
    const options = { timeoutMs: 30_000, maxBytes: 64 * 1024 }
    try {
      if (!input.baseCommit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(input.baseCommit)) {
        throw new Error('The recorded session worktree base commit is unavailable')
      }
      if (!input.targetBranch) throw new Error('The recorded session worktree target branch is unavailable')
      const knownBase = await runProcess('git', ['cat-file', '-e', `${input.baseCommit}^{commit}`], { ...options, cwd: input.repositoryPath })
      if (knownBase.code !== 0) throw new Error('The recorded session worktree base commit is no longer in the source repository')
      const knownTarget = await runProcess('git', ['rev-parse', '--verify', `refs/heads/${input.targetBranch}^{commit}`], { ...options, cwd: input.repositoryPath })
      if (knownTarget.code !== 0) throw new Error('The recorded session worktree target branch is no longer in the source repository')
      const branch = await runProcess('git', ['rev-parse', '--verify', `refs/heads/${input.branch}^{commit}`], { ...options, cwd: input.repositoryPath })
      const existingBranch = branch.code === 0 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(branch.stdout.trim())
        ? branch.stdout.trim() : undefined
      if (existingBranch) {
        const descendant = await runProcess('git', ['merge-base', '--is-ancestor', input.baseCommit, existingBranch], { ...options, cwd: input.repositoryPath })
        if (descendant.code !== 0) throw new Error('The existing session branch is unrelated to its recorded base commit')
      }
      const baseCommit = input.baseCommit
      if (stored) {
        if (relative(await projectWorktreeDirectory(input.repositoryPath), dirname(cwd)) !== '') {
          throw new Error('Invalid managed bot worktree directory')
        }
        // Reserve the exact path exclusively, including against empty directories and dangling links.
        await mkdir(cwd)
      } else await mkdir(dirname(cwd), { recursive: true })
      try {
        if (existingBranch) await attachGitWorktree(input.repositoryPath, cwd, input.branch)
        else await createGitWorktree(input.repositoryPath, cwd, input.branch, baseCommit)
      } catch (error) {
        if (stored) await rmdir(cwd).catch(() => undefined)
        throw error
      }
      try {
        const project = await this.options.registerProject(cwd, input.projectId)
        if (project.id !== input.projectId) throw new Error('The session worktree project was recreated with a different identity')
      } catch (error) {
        const expectedHead = existingBranch ?? baseCommit
        await rollbackCreatedWorktree(input.repositoryPath, cwd, input.branch, expectedHead, !existingBranch).catch(() => false)
        throw error
      }
      const now = new Date().toISOString()
      const recovered: AgentWorktreeRecord = {
        id,
        ownerProjectId: input.ownerProjectId,
        projectId: input.projectId,
        cwd,
        branch: input.branch,
        baseCommit,
        targetBranch: input.targetBranch,
        kind: 'headless',
        agent: input.agent,
        role: input.role,
        status: 'ready',
        createdAt: stored?.createdAt ?? now,
        updatedAt: now,
        dirty: false,
        changeCount: 0,
        ...(existingBranch && existingBranch !== baseCommit ? {
          automation: { phase: 'queued' as const, deliveryCommit: existingBranch },
        } : {}),
      }
      if (stored) {
        Object.assign(stored, recovered, { released: false, error: undefined, disposeRequestedAt: undefined, disposeCommit: undefined })
        await this.persist()
        return { ...stored, automation: cloneAutomation(stored.automation) }
      }
      this.state.worktrees.push(recovered)
      await this.persist()
      return { ...recovered }
    } catch (error) {
      throw new Error(`Could not recreate the disposed session worktree at ${cwd}: ${errorMessage(error)}`)
    }
  }

  /**
   * Removes a clean worktree whose branch is unchanged or already merged; used
   * when its tab closes. A background sweep passes the close intent it acted
   * on so a tab that reopened and started a turn in the meantime wins.
   */
  async discardClean(ownerCwd: string, id: string, expectedDispose?: string, expectedTrash?: string): Promise<boolean> {
    await this.load()
    const owner = await this.options.authorizeOwner(ownerCwd)
    const record = this.state.worktrees.find((item) => item.id === id && item.ownerProjectId === owner.ownerProjectId)
    if (!record || this.discarding.has(record.projectId)) return false
    if (record.trash?.trashedAt !== expectedTrash) return false
    if (expectedDispose !== undefined && record.disposeRequestedAt !== expectedDispose) return false
    let requestedAt = record.disposeRequestedAt
    const keepWorktree = async () => {
      if (requestedAt) await this.clearDispose(id, requestedAt)
      return false
    }
    this.discarding.add(record.projectId)
    try {
      const options = { timeoutMs: 30_000, maxBytes: 64 * 1024 }
      const ref = `refs/heads/${record.branch}`
      if (record.released) {
        const branch = await runProcess('git', ['rev-parse', '--verify', `${ref}^{commit}`], { ...options, cwd: owner.cwd })
        if (branch.code === 0 && branch.stdout.trim() !== record.baseCommit) return keepWorktree()
        if (!expectedTrash) {
          if (branch.code !== 0 || branch.timedOut || branch.outputExceeded) return false
          // Repeated disposal sweeps retain the branch and metadata required
          // when a persisted tab is reopened after an AIO restart.
          record.disposeRequestedAt = undefined
          record.disposeCommit = undefined
          record.updatedAt = new Date().toISOString()
          await this.persist()
          return true
        }
        const worktrees = expectedTrash ? await listGitWorktrees(owner.cwd) : []
        if (expectedTrash && (branch.timedOut || branch.outputExceeded || (branch.code !== 0 && branch.code !== 1 && branch.code !== 128)
          || worktrees.some((tree) => relative(tree.path, record.cwd) === '' || tree.branch === record.branch)
          || !await this.discardIntegration(owner.cwd, record, worktrees, options))) return false
        if (branch.code === 0) {
          const removed = await runProcess('git', ['update-ref', '-d', ref, record.baseCommit], { ...options, cwd: owner.cwd })
          if (expectedTrash && (removed.code !== 0 || removed.timedOut)) return false
        }
        this.state.worktrees = this.state.worktrees.filter((item) => item.id !== id)
        await this.persist()
        return true
      }
      const worktrees = await listGitWorktrees(owner.cwd)
      const linked = worktrees.find((tree) => relative(tree.path, record.cwd) === '')
      let commit = record.disposeCommit
      if (linked) {
        if (linked.branch !== record.branch || (commit && linked.head !== commit)) return keepWorktree()
        if (linked.head !== record.baseCommit && !await this.mergedInto(owner.cwd, record, linked.head)) return keepWorktree()
        // A pruned checkout keeps its Git link but has no directory to inspect.
        // Removing its stale registration is safe once the branch tip is known.
        const checkout = await lstat(record.cwd).then(
          (entry) => entry.isDirectory() && !entry.isSymbolicLink() ? 'present' as const : 'occupied' as const,
          (error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? 'missing' as const : 'unknown' as const,
        )
        if (checkout === 'occupied' || checkout === 'unknown') return keepWorktree()
        if (checkout === 'present' && (await hasGitOperation(record.cwd) || await hasProtectedIndexEntries(record.cwd))) return keepWorktree()
        if (checkout === 'present') {
          const status = await runProcess('git', ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none', '--ignored=matching'], { ...options, cwd: record.cwd })
          if (status.stdout) return keepWorktree()
          if (status.code !== 0 || status.outputExceeded || status.timedOut || record.disposeRequestedAt !== requestedAt) return false
        }
        // Windows Git can unlink the worktree before reporting a directory-in-use error.
        // Persist the verified commit and close intent before crossing that boundary.
        if (!requestedAt || !commit) {
          requestedAt ??= new Date().toISOString()
          record.disposeRequestedAt = requestedAt
          record.disposeCommit = linked.head
          record.updatedAt = new Date().toISOString()
          await this.persist()
        }
        if (record.disposeRequestedAt !== requestedAt) return false
        commit = linked.head
        if (expectedTrash && !await this.discardIntegration(owner.cwd, record, worktrees, options)) return false
        if (checkout === 'present' && (await hasGitOperation(record.cwd) || await hasProtectedIndexEntries(record.cwd))) return keepWorktree()
        const removed = await runProcess('git', ['-c', 'core.longpaths=true', 'worktree', 'remove', '--', record.cwd], { ...options, cwd: owner.cwd })
        if (removed.code !== 0 || removed.timedOut) return false
      } else {
        if (!requestedAt || !commit || worktrees.some((tree) => tree.branch === record.branch)) return keepWorktree()
        if (expectedTrash && !await this.discardIntegration(owner.cwd, record, worktrees, options)) return false
        // An unlinked directory can have been reused. Remove only an empty,
        // non-redirected directory and leave all files and links intact.
        try {
          const entry = await lstat(record.cwd)
          if (!entry.isDirectory() || entry.isSymbolicLink() || relative(await realpath(record.cwd), record.cwd) !== '') return keepWorktree()
          if (record.disposeRequestedAt !== requestedAt) return false
          await rmdir(record.cwd)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'ENOTEMPTY' || code === 'EEXIST') return keepWorktree()
          if (code !== 'ENOENT') return false
        }
      }
      if (record.disposeRequestedAt !== requestedAt) return false
      if (!expectedTrash) {
        // The branch may have advanced through a delivery that is already in
        // the target. Its current tip is the safe baseline for a later reopen.
        record.baseCommit = commit
        record.released = true
        record.status = 'missing'
        record.dirty = false
        record.changeCount = 0
        record.error = undefined
        record.disposeRequestedAt = undefined
        record.disposeCommit = undefined
        record.updatedAt = new Date().toISOString()
        await this.persist()
        return true
      }
      const removedRef = await runProcess('git', ['update-ref', '-d', ref, commit], { ...options, cwd: owner.cwd })
      if (removedRef.code !== 0 || removedRef.timedOut) {
        const currentRef = await runProcess('git', ['rev-parse', '--verify', '--quiet', ref], { ...options, cwd: owner.cwd })
        if (currentRef.timedOut || (currentRef.code !== 0 && currentRef.code !== 1) || currentRef.stdout.trim() === commit) return false
        // The ref is already gone or moved beyond this close request's authority.
      }
      this.state.worktrees = this.state.worktrees.filter((item) => item.id !== id)
      await this.persist()
      return true
    } finally {
      this.discarding.delete(record.projectId)
    }
  }

  /** Removes every integration paired with an archived session only after proving all are AIO-owned and clean. */
  private async discardIntegration(
    repositoryPath: string,
    record: StoredAgentWorktreeRecord,
    worktrees: Awaited<ReturnType<typeof listGitWorktrees>>,
    options: { timeoutMs: number; maxBytes: number },
  ): Promise<boolean> {
    const automation = record.automation
    const integrations = automation?.retainedIntegrations?.map((entry) => ({ ...entry })) ?? []
    if (automation?.integrationPath || automation?.integrationBranch) {
      const integrationCommit = automation.verifiedCommit ?? automation.integrationCommit
      if (!automation.integrationPath || !automation.integrationBranch || !integrationCommit) return false
      integrations.push({
        integrationPath: automation.integrationPath,
        integrationBranch: automation.integrationBranch,
        integrationCommit,
      })
    }
    const unique = [...new Map(integrations.map((entry) => [`${resolve(entry.integrationPath)}\0${entry.integrationBranch}`, entry])).values()]
    for (const entry of unique) {
      if (!await this.discardIntegrationEntry(repositoryPath, entry, worktrees, options, false)) return false
    }
    for (const entry of unique) {
      if (!await this.discardIntegrationEntry(repositoryPath, entry, worktrees, options, true)) return false
    }
    return true
  }

  private async discardIntegrationEntry(
    repositoryPath: string,
    retained: { integrationPath: string; integrationBranch: string; integrationCommit: string },
    worktrees: Awaited<ReturnType<typeof listGitWorktrees>>,
    options: { timeoutMs: number; maxBytes: number },
    remove: boolean,
  ): Promise<boolean> {
    const integrationPathValue = retained.integrationPath
    const integrationBranch = retained.integrationBranch
    const integrationPath = resolve(integrationPathValue)
    const managedRoot = await projectWorktreeDirectory(repositoryPath)
    const integrationId = basename(integrationPath)
    if (dirname(integrationPath) !== managedRoot || integrationBranch !== `aio/integration/${integrationId}`
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(integrationId)) return false
    const ref = `refs/heads/${integrationBranch}`
    const linked = worktrees.find((tree) => relative(tree.path, integrationPath) === '')
    const branch = await runProcess('git', ['rev-parse', '--verify', `${ref}^{commit}`], { ...options, cwd: repositoryPath })
    if (branch.code !== 0 || branch.timedOut || branch.outputExceeded) {
      if (linked || branch.timedOut || branch.outputExceeded || (branch.code !== 1 && branch.code !== 128)) return false
      if (!remove) return emptyOwnedDirectory(integrationPath)
      try {
        const entry = await lstat(integrationPath)
        if (!entry.isDirectory() || entry.isSymbolicLink() || relative(await realpath(integrationPath), integrationPath) !== '') return false
        await rmdir(integrationPath)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOTEMPTY' || code === 'EEXIST') return false
        if (code !== 'ENOENT') return false
      }
      return true
    }
    const head = branch.stdout.trim()
    if (head !== retained.integrationCommit) return false
    if (linked) {
      if (linked.branch !== integrationBranch || linked.head !== head) return false
      if (await hasGitOperation(integrationPath) || await hasProtectedIndexEntries(integrationPath)) return false
      const status = await runProcess('git', ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none', '--ignored=matching'], {
        ...options, cwd: integrationPath,
      })
      if (status.code !== 0 || status.timedOut || status.outputExceeded || status.stdout) return false
      if (!remove) return true
      if (await hasGitOperation(integrationPath) || await hasProtectedIndexEntries(integrationPath)) return false
      const removed = await runProcess('git', ['-c', 'core.longpaths=true', 'worktree', 'remove', '--', integrationPath], {
        ...options, cwd: repositoryPath,
      })
      if (removed.code !== 0 || removed.timedOut) return false
    } else {
      if (worktrees.some((tree) => tree.branch === integrationBranch)) return false
      if (!remove) return emptyOwnedDirectory(integrationPath)
      try {
        const entry = await lstat(integrationPath)
        if (!entry.isDirectory() || entry.isSymbolicLink() || relative(await realpath(integrationPath), integrationPath) !== '') return false
        await rmdir(integrationPath)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOTEMPTY' || code === 'EEXIST') return false
        if (code !== 'ENOENT') return false
      }
    }
    const removedRef = await runProcess('git', ['update-ref', '-d', ref, head], { ...options, cwd: repositoryPath })
    if (removedRef.code === 0 && !removedRef.timedOut) return true
    const currentRef = await runProcess('git', ['rev-parse', '--verify', '--quiet', ref], { ...options, cwd: repositoryPath })
    return !currentRef.timedOut && (currentRef.code === 1 || (currentRef.code === 0 && currentRef.stdout.trim() !== head))
  }

  private async mergedInto(ownerCwd: string, record: AgentWorktreeRecord, head: string): Promise<boolean> {
    if (!record.targetBranch) return false
    const result = await runProcess('git', ['merge-base', '--is-ancestor', head, `refs/heads/${record.targetBranch}`], {
      cwd: ownerCwd, timeoutMs: 30_000, maxBytes: 64 * 1024,
    })
    return result.code === 0 && !result.timedOut && !result.outputExceeded
  }

  async list(cwdValue: string, refreshStatus = true): Promise<AgentWorktreeRecord[]> {
    await this.load()
    const owner = await this.options.authorizeOwner(cwdValue)
    const records = this.state.worktrees.filter((item) => item.ownerProjectId === owner.ownerProjectId && !item.released && !item.trash)
    if (!refreshStatus || !records.length) return records.reverse().map((record) => ({ ...record, automation: cloneAutomation(record.automation) }))
    const linked = new Set((await listGitWorktrees(owner.cwd)).map((item) => resolve(item.path)))
    let changed = false
    const result = await Promise.all(records.map(async (stored) => {
      const record = { ...stored, automation: cloneAutomation(stored.automation) }
      const exists = linked.has(resolve(record.cwd))
      if (!exists) {
        record.status = 'missing'
        record.dirty = false
        record.changeCount = 0
        record.error = 'Worktree directory is no longer linked to the repository'
      } else {
        const status = await this.options.status(record.cwd)
        record.status = status.error ? 'failed' : 'ready'
        record.dirty = status.files.length > 0
        record.changeCount = status.files.length
        record.error = status.error
      }
      if (JSON.stringify(record) !== JSON.stringify(stored)) {
        record.updatedAt = new Date().toISOString()
        Object.assign(stored, { status: record.status, dirty: record.dirty, changeCount: record.changeCount, error: record.error, updatedAt: record.updatedAt })
        changed = true
      }
      return record
    }))
    if (changed) await this.persist()
    return result.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
  }

  async updateAutomation(id: string, automation: AgentWorktreeAutomationStatus): Promise<AgentWorktreeRecord> {
    await this.load()
    const record = this.state.worktrees.find((item) => item.id === id)
    if (!record) throw new Error('Agent worktree was not found')
    const parsed = parseAutomation(automation)
    if (!parsed) throw new TypeError('Invalid agent worktree automation status')
    record.automation = parsed
    record.updatedAt = new Date().toISOString()
    await this.persist()
    return { ...record, automation: cloneAutomation(parsed) }
  }

  async findByProjectId(projectId: string): Promise<StoredAgentWorktreeRecord | undefined> {
    await this.load()
    const record = this.state.worktrees.find((item) => item.projectId === projectId)
    return record ? { ...record, automation: cloneAutomation(record.automation) } : undefined
  }

  async all(): Promise<StoredAgentWorktreeRecord[]> {
    await this.load()
    return this.state.worktrees.map((record) => ({ ...record, automation: cloneAutomation(record.automation) }))
  }

  async trash(ownerCwd: string, id: string, value: unknown): Promise<boolean> {
    await this.load()
    const owner = await this.options.authorizeOwner(ownerCwd)
    const stored = this.state.worktrees.find((record) => record.id === id && record.ownerProjectId === owner.ownerProjectId)
    if (!stored) return false
    const tab = parseTrashTab(value, stored)
    if (!tab) throw new TypeError('Invalid session tab for this worktree')
    const source = await this.options.authorizeOwner(tab.sourceCwd)
    if (source.ownerProjectId !== owner.ownerProjectId) throw new TypeError('The tab source project does not own this worktree')
    if (!this.state.worktrees.includes(stored) || this.discarding.has(stored.projectId)) return false
    if (stored.trash) return stored.trash.tab.id === tab.id
    const previous = { updatedAt: stored.updatedAt, disposeRequestedAt: stored.disposeRequestedAt, disposeCommit: stored.disposeCommit }
    this.discarding.add(stored.projectId)
    try {
      const trashedAt = new Date().toISOString()
      Object.assign(stored, { trash: { trashedAt, tab }, updatedAt: trashedAt, disposeRequestedAt: undefined, disposeCommit: undefined })
      await this.persist()
      return true
    } catch (error) {
      Object.assign(stored, previous, { trash: undefined })
      throw error
    } finally {
      this.discarding.delete(stored.projectId)
    }
  }

  async listTrash(): Promise<AgentWorktreeTrashEntry[]> {
    await this.load()
    return this.state.worktrees.flatMap((record) => {
      const entry = trashEntry(record)
      return entry ? [entry] : []
    }).sort((left, right) => right.trashedAt.localeCompare(left.trashedAt))
  }

  async restoreTrash(ownerCwd: string, id: string): Promise<AgentWorktreeTrashEntry> {
    await this.load()
    const owner = await this.options.authorizeOwner(ownerCwd)
    const record = this.state.worktrees.find((item) => item.id === id && item.ownerProjectId === owner.ownerProjectId)
    const entry = record && trashEntry(record)
    if (!record || !entry) throw new Error('Worktree is no longer in the recycle bin')
    if (this.discarding.has(record.projectId)) throw new Error('Worktree cleanup is in progress')
    const previous = record.trash
    this.discarding.add(record.projectId)
    try {
      await this.restore(record, owner.cwd)
      record.trash = undefined
      record.disposeRequestedAt = undefined
      record.disposeCommit = undefined
      record.updatedAt = new Date().toISOString()
      await this.persist()
      return entry
    } catch (error) {
      record.trash = previous
      throw error
    } finally {
      this.discarding.delete(record.projectId)
    }
  }

  /** Persists a close intent so a busy or briefly unavailable worktree is still removed later. */
  async requestDispose(id: string): Promise<boolean> {
    await this.load()
    const record = this.state.worktrees.find((item) => item.id === id)
    if (!record || record.trash) return false
    if (!record.disposeRequestedAt) {
      record.disposeRequestedAt = new Date().toISOString()
      record.updatedAt = record.disposeRequestedAt
      await this.persist()
    }
    return true
  }

  /** Clears one close intent; a newer request for the same worktree is preserved. */
  async clearDispose(id: string, requestedAt?: string): Promise<void> {
    await this.load()
    const record = this.state.worktrees.find((item) => item.id === id)
    if (!record?.disposeRequestedAt || (requestedAt && record.disposeRequestedAt !== requestedAt)) return
    record.disposeRequestedAt = undefined
    record.disposeCommit = undefined
    record.updatedAt = new Date().toISOString()
    await this.persist()
  }

  async diff(cwdValue: string, id: string): Promise<GitDiff> {
    await this.load()
    const owner = await this.options.authorizeOwner(cwdValue)
    const record = this.state.worktrees.find((item) => item.id === id && item.ownerProjectId === owner.ownerProjectId)
    if (!record) throw new Error('Agent worktree was not found for this project')
    const result = await runProcess('git', [
      'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=all', record.baseCommit, '--',
    ], { cwd: record.cwd, timeoutMs: 30_000, maxBytes: 8 * 1024 * 1024 })
    if (result.code !== 0 || result.timedOut) throw new Error(`Agent worktree diff failed: ${(result.stderr || result.stdout).trim().slice(-500)}`)
    const truncated = result.outputExceeded
    return {
      staged: false,
      text: result.stdout + (truncated ? '\n[AncoderWork: diff output exceeded 8 MiB and was truncated.]\n' : ''),
      truncated,
      error: truncated ? 'Diff output exceeded 8 MiB' : undefined,
    }
  }
}
