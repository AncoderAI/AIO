import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rename, rmdir, writeFile } from 'node:fs/promises'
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
} from '../../../src/types/api'
import { attachGitWorktree, createGitWorktree, listGitWorktrees, runWorktreeGit } from '../../../electron/main/git'
import { WORKTREE_NO_COMMITS_MESSAGE } from '../../../src/lib/errors'
import { errorMessage, isRecord } from '../../../electron/main/validation'
import { runProcess, userGitPushEnvironment } from '../../../electron/main/process-utils'
import { projectWorktreeDirectory } from './project-worktree-directory'
import { assertGitAncestor } from './git-ancestry'
import { hasGitOperation, hasProtectedIndexEntries, hasRemovalBlocker } from './worktree-removal-safety'

interface AgentWorktreeState {
  version: 1
  worktrees: StoredAgentWorktreeRecord[]
}

interface StoredAgentWorktreeRecord extends AgentWorktreeRecord {
  coordinatorCreated?: boolean
  restoringHead?: string
  lastSessionCommit?: string
  residueToken?: string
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
  onWorktreeRemoved?(cwd: string): void | Promise<void>
  statePath: string
  authorizeOwner(cwd: string): Promise<{ cwd: string; ownerProjectId: string }>
  registerProject(cwd: string, projectId?: string): Promise<ProjectRecord>
  status(cwd: string): Promise<GitStatus>
}


export interface AgentWorktreeRecoveryInput {
  lastSessionCommit?: string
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
  automation?: AgentWorktreeAutomationStatus
  disposeCommit?: string
}

const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

async function botBase(cwd: string, main: { head: string; branch?: string }, requested?: string) {
  const git = async (...args: string[]) => {
    const network = args[0] === 'ls-remote' || args[0] === 'fetch'
    const options = { timeoutMs: network ? 120_000 : 30_000, maxBytes: 1024 * 1024 }
    const result = network
      ? await runProcess('git', ['-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, ...args],
        { ...options, cwd, env: userGitPushEnvironment() })
      : await runWorktreeGit(cwd, args, options)
    if (result.code !== 0 || result.timedOut || result.outputExceeded) {
      throw new Error(`Cannot resolve Bot base: git ${args[0]} failed${result.timedOut ? ' (timeout)' : ''}`)
    }
    return result.stdout.split(/\r?\n/).filter(Boolean)
  }
  if (requested !== undefined) {
    if (!requested || requested.startsWith('-') || requested === 'HEAD') throw new Error('Invalid Bot base branch')
    await git('check-ref-format', `refs/heads/${requested}`)
  }
  const remotes = await git('remote')
  if (!remotes.length && !requested) return { head: main.head, branch: main.branch, createdFrom: main.branch ?? 'HEAD' }
  const remote = remotes.includes('origin') ? 'origin' : remotes[0]
  if (remotes.length > 1 && remote !== 'origin') throw new Error('Cannot select a Bot base from multiple remotes without origin')
  let branch = requested
  let head: string | undefined
  if (remote) {
    const ref = requested ? `refs/heads/${requested}` : 'HEAD'
    const lines = await git('ls-remote', requested ? '--heads' : '--symref', '--', remote, ref)
    for (const line of lines) {
      const [value, name] = line.split('\t')
      if (name !== ref) continue
      if (!requested && value.startsWith('ref: refs/heads/')) branch = value.slice('ref: refs/heads/'.length)
      else if (commitId.test(value)) head = value
      else throw new Error('Invalid remote Bot base')
    }
    if (!requested && !head) throw new Error(`Cannot resolve ${remote}/HEAD for Bot worktree`)
    // Fetch the advertised object directly. Concurrent fetches cannot change our start point.
    if (head) await git('fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=', '--', remote, head)
  }
  if (!branch) {
    if (!head) throw new Error('Missing Bot base commit')
    return { head, branch: undefined, createdFrom: `${remote}/HEAD` }
  }
  const ref = `refs/heads/${branch}`
  const refs = await git('for-each-ref', '--format=%(refname)%09%(objectname)%09%(symref)', ref)
  const local = refs.map(line => line.split('\t')).find(([name, , symbolic]) => name === ref && !symbolic)?.[1]
  if (!head) {
    if (!local) throw new Error(`Bot base branch not found: ${branch}`)
    return { head: local, branch, createdFrom: branch }
  }
  const common = local && await runWorktreeGit(cwd, ['merge-base', local, head], { timeoutMs: 30_000, maxBytes: 1024 })
  const related = common && common.code === 0 && !common.timedOut && !common.outputExceeded
  return { head, branch: related ? branch : undefined, createdFrom: `${remote}/${branch}` }
}

async function recoveryPoint(input: AgentWorktreeRecoveryInput) {
  const bot = input.role === 'bot'
  const git = async (...args: string[]) => {
    const result = await runWorktreeGit(input.repositoryPath, args, { timeoutMs: 30_000, maxBytes: 1024 * 1024 })
    if (result.timedOut || result.outputExceeded || (result.code !== 0 && result.code !== 1)) {
      throw new Error(result.stderr || 'Cannot inspect session Git history')
    }
    return result.code === 0 ? result.stdout.trim() : undefined
  }
  const tip = (ref: string) => git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`)
  const recorded = (hash?: string) => hash && commitId.test(hash) ? tip(hash) : undefined
  const base = await recorded(input.baseCommit)
  if (!bot && !base) throw new Error('The recorded session worktree base commit is unavailable')
  let targetBranch = input.targetBranch
  let target = targetBranch && await tip(`refs/heads/${targetBranch}`)
  // A recorded Bot base without a branch came from a detached checkout.
  const detachedBase = bot && input.baseCommit && !input.targetBranch
  if (!target && !detachedBase) {
    if (!bot) throw new Error('The recorded session worktree target branch is unavailable')
    targetBranch = await git('symbolic-ref', '--quiet', '--short', 'HEAD')
    target = await tip('HEAD')
  }
  const existingBranch = await tip(`refs/heads/${input.branch}`)
  const descends = async (hash: string) => !base || (await git('merge-base', '--is-ancestor', base, hash)) !== undefined
  if (existingBranch && !(await descends(existingBranch))) {
    throw new Error('The existing session branch is unrelated to its recorded base commit')
  }
  let head = existingBranch
  if (bot && !head) {
    const automation = input.automation
    for (const hash of [input.disposeCommit, input.lastSessionCommit, automation?.pendingDeliveryCommit, automation?.deliveryCommit, automation?.integratedCommit]) {
      const candidate = await recorded(hash)
      if (candidate && await descends(candidate)) {
        head = candidate
        break
      }
    }
    if (!head && target && (!input.targetBranch || input.targetBranch === targetBranch)) {
      const merges = await git('log', '--first-parent', '--merges', '-512', '--format=%P%x09%s', target, '--')
      for (const line of merges?.split('\n') ?? []) {
        const [parents, title] = line.split('\t')
        const subject = `Merge branch '${input.branch}'`
        if (title !== subject && title !== `${subject} into ${targetBranch}`) continue
        const [, delivery, extra] = parents.split(' ')
        if (delivery && !extra && await descends(delivery)) {
          head = delivery
          break
        }
      }
    }
  }
  head ??= base
  const fallback = !head
  head ??= target
  if (!head) throw new Error('No session or target commit is available for recovery')
  const notices = []
  if (fallback) notices.push(`无法确认原工作树的历史版本，已从 ${targetBranch ?? 'HEAD'}（${head.slice(0, 12)}）继续。`)
  if (input.targetBranch && input.targetBranch !== targetBranch) {
    notices.push(`原目标分支 ${input.targetBranch} 不存在，未改投其他分支。`)
  }
  const warning = notices.length ? { recoveryWarning: notices.join(' ') } : {}
  return { head, existingBranch, baseCommit: base ?? head, targetBranch: input.targetBranch ?? targetBranch, warning }
}

const emptyState = (): AgentWorktreeState => ({ version: 1, worktrees: [] })
const validAgent = (value: unknown): value is AgentWorktreeCreateOptions['agent'] => (
  value === 'omp' || value === 'claude' || value === 'codex' || value === 'grok-build' || value === 'pi'
)

export function isAgentWorktreeInput(input: unknown): input is AgentWorktreeCreateOptions {
  return isRecord(input) && (input.kind === 'terminal' || input.kind === 'headless') && validAgent(input.agent)
    && (input.baseBranch === undefined || typeof input.baseBranch === 'string')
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
      trashedAt: record.trash.trashedAt, tab: { ...record.trash.tab }, released: !!record.released }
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
    createdFrom: typeof value.createdFrom === 'string' ? value.createdFrom : undefined,
    coordinatorCreated: value.coordinatorCreated === true,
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
    restoringHead: typeof value.restoringHead === 'string' && commitId.test(value.restoringHead) ? value.restoringHead : undefined,
    lastSessionCommit: typeof value.lastSessionCommit === 'string' && commitId.test(value.lastSessionCommit) ? value.lastSessionCommit : undefined,
    residueToken: typeof value.residueToken === 'string' && /^[a-f0-9-]{36}$/.test(value.residueToken) ? value.residueToken : undefined,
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

  private async notifyWorktreeRemoved(cwd: string): Promise<void> {
    try {
      await this.options.onWorktreeRemoved?.(cwd)
    } catch {
      // Worktree removal must not fail because scheduled-task cleanup failed.
    }
  }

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
    coordinatorCreated = false,
  ): Promise<AgentWorktreeRecord> {
    await this.load()
    if (!isAgentWorktreeInput(input)) throw new TypeError('Invalid agent worktree options')
    const owner = await this.options.authorizeOwner(cwdValue)
    const worktrees = await listGitWorktrees(owner.cwd)
    const current = worktrees.filter((item) => contains(item.path, owner.cwd)).sort((left, right) => right.path.length - left.path.length)[0]
    if (!current) throw new Error('The current project is not a linked Git worktree')
    // Git lists the main checkout first. Keep the authorized project's storage and grant.
    const source = input.kind === 'headless' && input.role === 'bot'
      ? await botBase(current.path, worktrees[0], input.baseBranch)
      : { head: current.head, branch: current.branch, createdFrom: undefined }
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(source.head) || /^0+$/.test(source.head)) {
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
      baseCommit: source.head,
      agent: input.agent,
      role: input.role,
    })
    await createGitWorktree(current.path, target, branch, source.head)
    let project: ProjectRecord
    try {
      project = await this.options.registerProject(target)
    } catch (error) {
      await rollbackCreatedWorktree(current.path, target, branch, source.head, true).catch(() => false)
      throw error
    }
    const now = new Date().toISOString()
    const created: StoredAgentWorktreeRecord = {
      coordinatorCreated,
      id,
      ownerProjectId: owner.ownerProjectId,
      projectId: project.id,
      cwd: project.primaryFolder,
      branch,
      baseCommit: source.head,
      targetBranch: source.branch,
      createdFrom: source.createdFrom,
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

  private trashQueue: AgentWorktreeTrashEntry[] = []

  /** One disk candidate per tick. Pop oldest first and never retry within a pass. */
  async releaseExpiredTrash(now: number, idle: (projectId: string, id: string, ownerId: string) => boolean,
    report: (id: string, error?: unknown) => void): Promise<boolean> {
    const cutoff = now - 60 * 60_000
    if (!this.trashQueue.length) {
      this.trashQueue = (await this.listTrash()).filter(entry => !entry.released && Date.parse(entry.trashedAt) <= cutoff)
    }
    const entry = this.trashQueue.pop()
    if (!entry) return false
    const available = () => idle(entry.tab.projectId, entry.id, entry.ownerProjectId)
    if (available() && Date.parse(entry.trashedAt) <= cutoff) {
      try {
        const directory = await lstat(entry.cwd)
        if (directory.isDirectory() && directory.mtimeMs <= cutoff
          && await this.releaseArchived(entry.tab.sourceCwd, entry.id, entry.trashedAt, available)) report(entry.id)
      } catch (error) {
        report(entry.id, error)
      }
    }
    return this.trashQueue.length > 0
  }

  /** Leave the branch and recycle-bin snapshot intact for restoreTrash. */
  async releaseArchived(ownerCwd: string, id: string, trashedAt: string, canRelease: () => boolean): Promise<boolean> {
    await this.load()
    const owner = await this.options.authorizeOwner(ownerCwd)
    const record = this.state.worktrees.find(item => item.id === id && item.ownerProjectId === owner.ownerProjectId)
    if (!record || !record.trash || record.trash.trashedAt !== trashedAt || record.released
      || record.disposeRequestedAt || record.restoringHead || record.residueToken || !canRelease()
      || record.branch !== `aio/session/${basename(record.cwd)}`
      || relative(await projectWorktreeDirectory(owner.cwd), dirname(record.cwd)) !== '') return false
    const canonical = await realpath(record.cwd).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (!canonical || relative(canonical, record.cwd) !== '') return false
    return this.releaseCheckout(record, owner.cwd, () => record.trash?.trashedAt === trashedAt
      && !record.disposeRequestedAt && canRelease())
  }

  async releaseDeliveredBot(repository: string, id: string, idle: () => boolean): Promise<boolean> {
    await this.load()
    const stored = this.state.worktrees.find(row => row.id === id)
    if (!stored?.coordinatorCreated || stored.kind !== 'headless' || stored.role !== 'bot') return false
    const eligible = () => !stored.trash && !stored.disposeRequestedAt && !stored.restoringHead
      && !stored.residueToken && (!stored.automation || (stored.automation.phase === 'merged'
        && !stored.automation.pendingDeliveryCommit)) && idle()
    if (!eligible() || stored.released) return false
    const owner = await this.options.authorizeOwner(repository)
    if (owner.ownerProjectId !== stored.ownerProjectId || stored.branch !== `aio/session/${basename(stored.cwd)}`
      || relative(await projectWorktreeDirectory(owner.cwd), dirname(stored.cwd)) !== ''
      || relative(await realpath(stored.cwd), stored.cwd) !== '') return false
    const tree = (await listGitWorktrees(owner.cwd)).find(row => relative(row.path, stored.cwd) === '')
    if (!tree || tree.branch !== stored.branch || !commitId.test(tree.head)) return false
    if (tree.head !== stored.baseCommit) {
      await assertGitAncestor(stored.baseCommit, tree.head, 'Unrelated Bot commit',
        args => runWorktreeGit(owner.cwd, args, { timeoutMs: 10_000, maxBytes: 64 * 1024 }))
    }
    return this.releaseCheckout(stored, owner.cwd, eligible, tree.head)
  }

  /** Releases the directory of a session whose turn left no changes; the branch keeps the session identity. */
  async release(record: AgentWorktreeRecord, repositoryPath: string): Promise<boolean> {
    await this.load()
    const stored = this.state.worktrees.find((item) => item.id === record.id)
    return stored ? this.releaseCheckout(stored, repositoryPath) : false
  }

  private async releaseCheckout(stored: StoredAgentWorktreeRecord, repositoryPath: string,
    recheck?: () => boolean, expectedHead?: string): Promise<boolean> {
    const eligible = () => !stored.released && (recheck ? recheck() : !stored.trash)
    if (!eligible() || this.discarding.has(stored.projectId)) return false
    const linked = (await listGitWorktrees(repositoryPath)).find((tree) => resolve(tree.path) === resolve(stored.cwd))
    if (!linked || linked.branch !== stored.branch) return false
    if (expectedHead && linked.head !== expectedHead) return false
    if (!expectedHead && linked.head !== stored.baseCommit && (!recheck || !await this.mergedInto(repositoryPath, stored, linked.head))) return false
    const options = { timeoutMs: 30_000, maxBytes: 64 * 1024 }
    if (await hasGitOperation(stored.cwd) || await hasProtectedIndexEntries(stored.cwd)) return false
    const status = await runProcess('git', ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none', '--ignored=matching'], { ...options, cwd: stored.cwd })
    if (status.code !== 0 || status.outputExceeded || status.timedOut || status.stdout || !eligible()
      || this.discarding.has(stored.projectId) || !this.state.worktrees.includes(stored)) return false
    this.discarding.add(stored.projectId)
    try {
      if (await hasGitOperation(stored.cwd) || await hasProtectedIndexEntries(stored.cwd)) return false
      if (recheck) {
        const trees = await listGitWorktrees(repositoryPath)
        const current = trees.find(tree => relative(tree.path, stored.cwd) === '')
        if (!current || current === trees[0] || current.branch !== stored.branch || current.head !== linked.head
          || relative(await realpath(stored.cwd), stored.cwd) !== '') return false
        const check = await runProcess('git', ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none', '--ignored=matching'], { ...options, cwd: stored.cwd })
        if (check.code !== 0 || check.outputExceeded || check.timedOut || check.stdout || !eligible()) return false
      }
      const removed = await runProcess('git', ['-c', 'core.longpaths=true', 'worktree', 'remove', '--', stored.cwd], { ...options, cwd: repositoryPath })
      if (removed.code !== 0 || removed.timedOut) return false
      // A committed but unmerged tip is recoverable through its branch. Never
      // promote it to the disposable baseline used by permanent trash removal.
      if (expectedHead) stored.lastSessionCommit = expectedHead
      else stored.baseCommit = linked.head
      stored.released = true
      stored.status = 'missing'
      stored.dirty = false
      stored.changeCount = 0
      stored.error = undefined
      stored.updatedAt = new Date().toISOString()
      await this.persist()
      await this.notifyWorktreeRemoved(stored.cwd)
      return true
    } finally {
      this.discarding.delete(stored.projectId)
    }
  }

  private async restoreResidue(stored: StoredAgentWorktreeRecord, repositoryPath: string) {
    if (!stored.residueToken) return
    const cwd = stored.cwd
    if (relative(await projectWorktreeDirectory(repositoryPath), dirname(cwd)) !== '') {
      throw new Error('Invalid recovery directory')
    }
    const backup = `${cwd}.omx-${stored.residueToken}`
    const residue = join(cwd, '.omx')
    const directory = async (path: string) => lstat(path).then(entry => {
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`Unsafe recovery directory: ${path}`)
      return true
    }, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return false
    })
    const exists = await directory(cwd)
    if (await directory(backup)) {
      if (!exists) await mkdir(cwd)
      if (await directory(residue)) throw new Error(`Checkout contains .omx. Original state preserved at ${backup}`)
      await rename(backup, residue)
    } else if (!exists || !await directory(residue)) {
      throw new Error(`Cannot locate the saved .omx state at ${backup}`)
    }
    delete stored.residueToken
    await this.persist()
  }

  /** Recreates a released worktree at the same path so resumed sessions keep their identity. */
  async restore(record: AgentWorktreeRecord, repositoryPath: string): Promise<AgentWorktreeRecord> {
    await this.load()
    const stored = this.state.worktrees.find((item) => item.id === record.id)
    if (!stored) throw new Error('Agent worktree was not found')
    const trees = await listGitWorktrees(repositoryPath)
    const linked = trees.find(tree => relative(tree.path, stored.cwd) === '')
    if (linked && linked.branch !== stored.branch) throw new Error('The session worktree is linked to a different branch')
    const missing = await lstat(stored.cwd).then(entry => {
      if (!entry.isDirectory()) throw new Error('The session worktree path is occupied')
      return false
    }, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return true
    })
    const attached = linked && !missing && await lstat(join(stored.cwd, '.git')).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return false
    })
    if (linked && attached) {
      const actual = await listGitWorktrees(stored.cwd)
      if (relative(actual[0].path, trees[0].path) !== '' || !actual.some(tree => tree.current && tree.branch === stored.branch && relative(tree.path, stored.cwd) === '')) {
        throw new Error('The session worktree no longer matches its repository')
      }
      if (!commitId.test(linked.head) || /^0+$/.test(linked.head)) throw new Error('The session branch has no commit')
      if (stored.restoringHead && stored.restoringHead !== linked.head) throw new Error('The recovering session branch moved')
      if (stored.role === 'bot' && linked.head !== stored.baseCommit) {
        await assertGitAncestor(stored.baseCommit, linked.head,
          'The linked session branch is unrelated to its recorded base commit',
          args => runWorktreeGit(repositoryPath, args, { timeoutMs: 10_000, maxBytes: 64 * 1024 }))
      }
      if (stored.residueToken) await this.restoreResidue(stored, repositoryPath)
      if (stored.restoringHead) {
        const project = await this.options.registerProject(stored.cwd, stored.projectId)
        if (project.id !== stored.projectId) throw new Error('The session worktree project was recreated with a different identity')
        stored.released = false
        stored.status = 'ready'
        stored.error = undefined
        delete stored.restoringHead
        await this.persist()
      }
      if (!stored.released) {
        if (stored.status === 'missing') {
          stored.status = 'ready'
          stored.error = undefined
          await this.persist()
        }
        return { ...stored, automation: cloneAutomation(stored.automation) }
      }
    } else if (stored.kind === 'headless' && stored.role === 'bot' && !stored.trash) {
      const restored = await this.restoreBotWorktree(stored.ownerProjectId, stored.cwd, repositoryPath)
      if (!restored) throw new Error('The session worktree is unavailable')
      return restored
    } else if (!missing) {
      throw new Error('The session worktree path is occupied')
    }
    const options = { timeoutMs: 30_000, maxBytes: 64 * 1024 }
    const branch = await runProcess('git', ['rev-parse', '--verify', `refs/heads/${stored.branch}^{commit}`], { ...options, cwd: repositoryPath })
    const restoreTip = stored.released && stored.coordinatorCreated ? stored.lastSessionCommit ?? stored.baseCommit : stored.baseCommit
    if (branch.code !== 0 || branch.stdout.trim() !== restoreTip) {
      throw new Error('The session worktree branch no longer matches its base commit')
    }
    if (missing) {
      await mkdir(dirname(stored.cwd), { recursive: true })
      await attachGitWorktree(repositoryPath, stored.cwd, stored.branch)
    } else {
      const linked = (await listGitWorktrees(repositoryPath)).find((tree) => resolve(tree.path) === resolve(stored.cwd))
      if (!linked || linked.branch !== stored.branch || linked.head !== restoreTip) {
        throw new Error('The session worktree path is occupied')
      }
    }
    try {
      const project = await this.options.registerProject(stored.cwd, stored.projectId)
      if (project.id !== stored.projectId) throw new Error('The session worktree project was recreated with a different identity')
    } catch (error) {
      if (missing) await rollbackCreatedWorktree(repositoryPath, stored.cwd, stored.branch, restoreTip, false).catch(() => false)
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
  async restoreBotWorktree(
    ownerProjectId: string, cwd: string, ownerCwd: string, options: { includeTrash?: boolean } = {},
  ): Promise<AgentWorktreeRecord | undefined> {
    await this.load()
    if (!isAbsolute(cwd)) return undefined
    const owner = await this.options.authorizeOwner(ownerCwd)
    if (owner.ownerProjectId !== ownerProjectId) throw new Error('The source project does not own this worktree')
    const matches = this.state.worktrees.filter(item => relative(item.cwd, cwd) === '')
    const [stored] = matches
    if (stored?.trash && options.includeTrash && (stored.ownerProjectId !== ownerProjectId
      || stored.kind !== 'headless' || stored.role !== 'bot' || stored.status === 'failed')) {
      throw new Error('The saved worktree is no longer available for recovery')
    }
    if (!stored || stored.ownerProjectId !== ownerProjectId || stored.kind !== 'headless' || stored.role !== 'bot'
      || (stored.trash && !options.includeTrash)) return undefined
    if (matches.length !== 1) throw new Error('Ambiguous worktree path')
    const name = basename(stored.cwd)
    if (!new RegExp(`^${stored.agent}-bot-[0-9a-f]{8}$`).test(name) || stored.branch !== `aio/session/${name}`) {
      throw new Error('Invalid managed bot worktree path or branch')
    }
    if (stored.trash) {
      // restoreTrash owns the cleanup lock and validates the checkout before clearing trash.
      await this.restoreTrash(owner.cwd, stored.id)
      if (stored.trash || stored.released || stored.status !== 'ready') throw new Error('The session worktree is unavailable')
      return { ...stored, automation: cloneAutomation(stored.automation) }
    }
    if (this.discarding.has(stored.projectId)) throw new Error('Worktree cleanup is in progress')
    this.discarding.add(stored.projectId)
    try {
      const trees = await listGitWorktrees(owner.cwd)
      const source = trees.filter(tree => contains(tree.path, owner.cwd)).sort((a, b) => b.path.length - a.path.length)[0]
      if (!source) throw new Error('Invalid managed bot worktree path or branch')
      const linked = trees.find(tree => relative(tree.path, stored.cwd) === '')
      if (linked && await lstat(join(stored.cwd, '.git')).then(() => true, () => false)) {
        return await this.restore(stored, source.path)
      }
      if (stored.residueToken) await this.restoreResidue(stored, source.path)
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
    if (this.state.worktrees.some(item => relative(item.cwd, cwd) === '')) throw new Error('The session worktree path is already occupied')
    return this.recreate({ ...input, id, cwd })
  }

  private async recreate(input: AgentWorktreeRecoveryInput & { id: string }, stored?: StoredAgentWorktreeRecord): Promise<AgentWorktreeRecord> {
    const { cwd, id } = input
    const bot = input.role === 'bot'
    const info = await lstat(cwd).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    const residue = join(cwd, '.omx')
    if (info && (!bot || !stored || !info.isDirectory() || (await readdir(cwd)).join() !== '.omx' || !(await lstat(residue)).isDirectory())) {
      throw new Error(`The session worktree path is already occupied: ${cwd}`)
    }
    try {
      const trees = await listGitWorktrees(input.repositoryPath)
      const stale = trees.find(tree => relative(tree.path, cwd) === '')
      if ((stale && (stale.branch !== input.branch || !bot))
        || trees.some(tree => tree !== stale && tree.branch === input.branch)) {
        throw new Error('The bot worktree path or branch is already linked')
      }
      if (stored || info || bot) {
        if (relative(await projectWorktreeDirectory(input.repositoryPath), dirname(cwd)) !== '') {
          throw new Error('Invalid managed bot worktree directory')
        }
      }
      const { existingBranch, head, baseCommit, targetBranch, warning } = await recoveryPoint(input)
      if (stored) {
        stored.restoringHead = head
        await this.persist()
      }
      // Keep the original directory identity when Git left only local OMX state behind.
      const token = info ? randomUUID() : undefined
      if (token && stored) {
        const tracked = await runWorktreeGit(input.repositoryPath, ['ls-tree', '--name-only', head, '--', '.omx'], {
          timeoutMs: 10_000, maxBytes: 64 * 1024,
        })
        if (tracked.code !== 0 || tracked.timedOut || tracked.outputExceeded || tracked.stdout) {
          throw new Error('Cannot safely restore over an occupied .omx path')
        }
        stored.residueToken = token
        await this.persist()
        await rename(residue, `${cwd}.omx-${token}`)
      } else if (!stale) {
        await mkdir(dirname(cwd), { recursive: true })
        await mkdir(cwd)
      }
      try {
        if (stale) {
          // Only replace this exact missing registration. Never prune other worktrees or reset a ref.
          const result = await runWorktreeGit(input.repositoryPath, [
            'worktree', 'add', '--force', ...(existingBranch ? ['--', cwd, input.branch] : ['-b', input.branch, '--', cwd, head]),
          ], { timeoutMs: 120_000, maxBytes: 1024 * 1024 })
          if (result.code !== 0 || result.timedOut || result.outputExceeded) throw new Error(result.stderr || 'Git worktree attachment failed')
        } else if (existingBranch) await attachGitWorktree(input.repositoryPath, cwd, input.branch)
        else await createGitWorktree(input.repositoryPath, cwd, input.branch, head)
      } catch (error) {
        if (!token && !stale) await rmdir(cwd).catch(() => undefined)
        if (stored) await this.restoreResidue(stored, input.repositoryPath)
        throw error
      }
      if (stored) await this.restoreResidue(stored, input.repositoryPath)
      try {
        const project = await this.options.registerProject(cwd, input.projectId)
        if (project.id !== input.projectId) throw new Error('The session worktree project was recreated with a different identity')
      } catch (error) {
        const expectedHead = head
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
        targetBranch,
        kind: 'headless',
        agent: input.agent,
        role: input.role,
        status: 'ready',
        createdAt: stored?.createdAt ?? now,
        updatedAt: now,
        dirty: false,
        changeCount: 0,
        ...(head !== baseCommit && (!stored?.automation || stored.automation.deliveryCommit !== head) ? {
          automation: { phase: 'queued' as const, deliveryCommit: head },
        } : {}),
      }
      if (stored) {
        Object.assign(stored, recovered, { released: false, error: undefined, disposeRequestedAt: undefined, disposeCommit: undefined, restoringHead: undefined, lastSessionCommit: undefined })
        await this.persist()
        return { ...stored, automation: cloneAutomation(stored.automation), ...warning }
      }
      this.state.worktrees.push(recovered)
      await this.persist()
      return { ...recovered, ...warning }
    } catch (error) {
      throw new Error(`Could not recreate the disposed session worktree at ${cwd}: ${errorMessage(error)}`)
    }
  }

  /** Explicit recycle-bin clear only. Never use this for idle or close-time disposal. */
  async purgeTrash(entry: AgentWorktreeTrashEntry, canRemove: (path: string) => boolean): Promise<boolean> {
    await this.load()
    const owner = await this.options.authorizeOwner(entry.tab.sourceCwd)
    const record = this.state.worktrees.find(item => item.id === entry.id)
    if (!record?.trash || record.trash.trashedAt !== entry.trashedAt
      || owner.ownerProjectId !== record.ownerProjectId || entry.ownerProjectId !== record.ownerProjectId
      || record.projectId !== entry.tab.projectId || record.projectId === owner.ownerProjectId
      || record.cwd !== entry.cwd || record.branch !== entry.branch || this.discarding.has(record.projectId)) return false
    this.discarding.add(record.projectId)
    try {
      const trees = await listGitWorktrees(owner.cwd)
      const repository = trees.find(tree => tree.current)?.path
      if (!repository) return false
      const root = await projectWorktreeDirectory(repository)
      const targets = new Map<string, string>()
      const automation = record.automation
      const integrations: { integrationPath: string; integrationBranch: string }[] = [...(automation?.retainedIntegrations ?? [])]
      if (automation?.integrationPath || automation?.integrationBranch) {
        if (!automation.integrationPath || !automation.integrationBranch) return false
        integrations.push({ integrationPath: automation.integrationPath, integrationBranch: automation.integrationBranch })
      }
      for (const { integrationPath, integrationBranch } of integrations) {
        const id = basename(integrationPath)
        if (!isAbsolute(integrationPath) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
          || integrationBranch !== `aio/integration/${id}`) return false
        targets.set(resolve(integrationPath), integrationBranch)
      }
      if (record.branch !== `aio/session/${basename(record.cwd)}` || targets.has(record.cwd)) return false
      const options = { timeoutMs: 30_000, maxBytes: 64 * 1024 }
      const valid = await runWorktreeGit(repository, ['check-ref-format', `refs/heads/${record.branch}`], options)
      if (valid.code !== 0 || valid.timedOut || valid.outputExceeded) return false
      targets.set(record.cwd, record.branch)
      const eligible = (path: string, branch: string) => record.trash?.trashedAt === entry.trashedAt
        && canRemove(path) && !this.state.worktrees.some(other => other !== record && (
          other.projectId === record.projectId || other.id === record.id || contains(path, other.cwd) || other.branch === branch
          || other.automation?.integrationBranch === branch
          || (other.automation?.integrationPath && contains(path, other.automation.integrationPath))
          || other.automation?.retainedIntegrations?.some(item => item.integrationBranch === branch || contains(path, item.integrationPath))
        ))
      const inspect = async (path: string, branch: string, registrations: typeof trees) => {
        if (relative(root, dirname(path)) !== '' || !eligible(path, branch)) return
        const linked = registrations.find(tree => relative(tree.path, path) === '')
        if (linked?.locked || (linked && linked.branch !== branch)
          || registrations.some(tree => tree !== linked && (tree.branch === branch || contains(path, tree.path)))) return
        const tip = await runWorktreeGit(repository, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], options)
        if (tip.timedOut || tip.outputExceeded || (tip.code !== 0 && tip.code !== 1)) return
        const head = tip.code === 0 ? tip.stdout.trim() : undefined
        if (linked && (!head || linked.head !== head)) return
        const directory = await lstat(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
          return undefined
        })
        if (!linked) {
          if (directory && !await emptyOwnedDirectory(path)) return
        } else if (!directory) {
          if (!linked.prunable) return
        } else {
          if (!directory.isDirectory() || directory.isSymbolicLink() || relative(await realpath(path), path) !== ''
            || !(await lstat(join(path, '.git'))).isFile()) return
          const actual = await listGitWorktrees(path)
          if (relative(actual[0].path, registrations[0].path) !== ''
            || !actual.some(tree => tree.current && tree.branch === branch && relative(tree.path, path) === '')) return
        }
        return { linked: !!linked, present: !!directory, head }
      }
      // Validate every paired checkout before removing any, then recheck each snapshot.
      const plans = []
      for (const [path, branch] of targets) {
        const snapshot = await inspect(path, branch, trees)
        if (!snapshot) return false
        plans.push({ path, branch, snapshot })
      }
      for (const { path, branch, snapshot } of plans) {
        const current = await inspect(path, branch, await listGitWorktrees(repository))
        if (!current || current.head !== snapshot.head || current.linked !== snapshot.linked
          || current.present !== snapshot.present || !eligible(path, branch)) return false
        if (current.linked) {
          const result = await runWorktreeGit(repository, ['-c', 'core.longpaths=true', 'worktree', 'remove', '--force', '--', path], options)
          if (result.code !== 0 || result.timedOut || result.outputExceeded) return false
        } else if (current.present) {
          await rmdir(path)
        }
        if ((await listGitWorktrees(repository)).some(tree => tree.branch === branch || relative(tree.path, path) === '')
          || await lstat(path).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')
          || !eligible(path, branch)) return false
        if (current.head) {
          const result = await runWorktreeGit(repository, ['update-ref', '--no-deref', '-d', `refs/heads/${branch}`, current.head], options)
          if (result.code !== 0 || result.timedOut || result.outputExceeded) return false
        }
      }
      this.state.worktrees = this.state.worktrees.filter(item => item !== record)
      await this.persist()
      for (const path of targets.keys()) await this.notifyWorktreeRemoved(path)
      return true
    } finally {
      this.discarding.delete(record.projectId)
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
          await this.notifyWorktreeRemoved(record.cwd)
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
        await this.notifyWorktreeRemoved(record.cwd)
        return true
      }
      const worktrees = await listGitWorktrees(owner.cwd)
      const linked = worktrees.find((tree) => relative(tree.path, record.cwd) === '')
      let commit = record.disposeCommit
      if (linked) {
        if (linked.locked || linked.branch !== record.branch || (commit && linked.head !== commit)) return keepWorktree()
        if (linked.head !== record.baseCommit && !await this.mergedInto(owner.cwd, record, linked.head)) return keepWorktree()
        // A pruned checkout keeps its Git link but has no directory to inspect.
        // Removing its stale registration is safe once the branch tip is known.
        const checkout = await lstat(record.cwd).then(
          (entry) => entry.isDirectory() && !entry.isSymbolicLink() ? 'present' as const : 'occupied' as const,
          (error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? 'missing' as const : 'unknown' as const,
        )
        if (checkout === 'occupied' || checkout === 'unknown') return keepWorktree()
        if (checkout === 'missing') {
          // Git can remove a stale registration even when its index holds staged work.
          if (!linked.prunable || record.branch !== `aio/session/${basename(record.cwd)}`) return keepWorktree()
          const common = await runWorktreeGit(owner.cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], options)
          if (common.code !== 0 || common.timedOut || common.outputExceeded) return keepWorktree()
          const gitDir = join(common.stdout.trimEnd(), 'worktrees', basename(record.cwd))
          if (relative(await realpath(gitDir), gitDir) !== ''
            || relative(resolve(gitDir, (await readFile(join(gitDir, 'gitdir'), 'utf8')).trimEnd()), join(record.cwd, '.git')) !== ''
            || !(await lstat(join(gitDir, 'index'))).isFile()) return keepWorktree()
          const staged = await runWorktreeGit(owner.cwd, [`--git-dir=${gitDir}`, 'diff-index', '--cached', '--quiet', linked.head, '--'], options)
          if (staged.code !== 0 || staged.timedOut || staged.outputExceeded) return keepWorktree()
        }
        if (checkout === 'present' && await hasRemovalBlocker(record.cwd)) return keepWorktree()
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
        if (checkout === 'present' && await hasRemovalBlocker(record.cwd)) return keepWorktree()
        const removed = await runProcess('git', ['-c', 'core.longpaths=true', 'worktree', 'remove', '--', record.cwd], { ...options, cwd: owner.cwd })
        if (removed.code !== 0 || removed.timedOut) return false
      } else {
        // External git worktree remove/prune leaves no AIO disposal intent.
        // Only reconcile an absent managed path and an unchanged (or absent) ref.
        if (expectedTrash && !requestedAt && !commit) {
          if (record.branch !== `aio/session/${basename(record.cwd)}`
            || relative(await projectWorktreeDirectory(owner.cwd), dirname(record.cwd)) !== ''
            || worktrees.some(tree => tree.branch === record.branch)
            || await lstat(record.cwd).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')) return false
          const tip = await runWorktreeGit(owner.cwd, ['rev-parse', '--verify', '--quiet', ref], options)
          if (tip.timedOut || tip.outputExceeded || (tip.code !== 1 && (tip.code !== 0 || tip.stdout.trim() !== record.baseCommit))) return false
          if (!await this.discardIntegration(owner.cwd, record, worktrees, options)) return false
          if ((await listGitWorktrees(owner.cwd)).some(tree => tree.branch === record.branch || relative(tree.path, record.cwd) === '')
            || await lstat(record.cwd).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')) return false
          if (tip.code === 0) {
            const removed = await runWorktreeGit(owner.cwd, ['update-ref', '-d', ref, record.baseCommit], options)
            if (removed.code !== 0 || removed.timedOut || removed.outputExceeded) return false
          }
          this.state.worktrees = this.state.worktrees.filter(item => item.id !== id)
          await this.persist()
          await this.notifyWorktreeRemoved(record.cwd)
          return true
        }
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
        await this.notifyWorktreeRemoved(record.cwd)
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
      await this.notifyWorktreeRemoved(record.cwd)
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
    if (record.disposeCommit) record.lastSessionCommit = record.disposeCommit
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
