import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import type {
  AgentWorktreeCreateOptions,
  AgentWorktreeAutomationStatus,
  AgentWorktreeRecord,
  GitStatus,
  GitDiff,
  ProjectRecord,
} from '../../src/types/api'
import { createGitWorktree, listGitWorktrees } from '../../electron/main/git'
import { isRecord } from '../../electron/main/validation'
import { runProcess } from '../../electron/main/process-utils'
import { projectWorktreeDirectory } from './project-worktree-directory'

interface AgentWorktreeState {
  version: 1
  worktrees: AgentWorktreeRecord[]
}

interface AgentWorktreeManagerOptions {
  statePath: string
  authorizeOwner(cwd: string): Promise<{ cwd: string; ownerProjectId: string }>
  registerProject(cwd: string): Promise<ProjectRecord>
  status(cwd: string): Promise<GitStatus>
}

const emptyState = (): AgentWorktreeState => ({ version: 1, worktrees: [] })
const validAgent = (value: unknown): value is AgentWorktreeCreateOptions['agent'] => (
  value === 'omp' || value === 'claude' || value === 'codex' || value === 'pi'
)

export function isAgentWorktreeInput(input: unknown): input is AgentWorktreeCreateOptions {
  return isRecord(input) && (input.kind === 'terminal' || input.kind === 'headless') && validAgent(input.agent)
    && (input.role === undefined || input.role === 'bot')
    && (input.agent !== 'pi' || input.kind === 'headless')
}

function parseRecord(value: unknown): AgentWorktreeRecord | undefined {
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
  return {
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
    automation: parseAutomation(value.automation),
  }
}

function parseAutomation(value: unknown): AgentWorktreeAutomationStatus | undefined {
  if (!isRecord(value)
    || (value.phase !== 'queued' && value.phase !== 'integrating' && value.phase !== 'merged' && value.phase !== 'blocked')
    || typeof value.deliveryCommit !== 'string') return undefined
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
  }
}

function contains(root: string, path: string): boolean {
  const child = relative(root, path)
  return child === '' || (!child.startsWith('..') && !isAbsolute(child))
}

export class AgentWorktreeManager {
  private readonly unused = new Map<string, string>()
  private readonly discarding = new Set<string>()
  private state = emptyState()
  private loaded?: Promise<void>
  private writes = Promise.resolve()

  constructor(private readonly options: AgentWorktreeManagerOptions) {}

  private async load(): Promise<void> {
    this.loaded ??= readFile(this.options.statePath, 'utf8').then((text) => {
      const value: unknown = JSON.parse(text)
      if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.worktrees)) return
      this.state = { version: 1, worktrees: value.worktrees.map(parseRecord).filter((item): item is AgentWorktreeRecord => Boolean(item)) }
    }, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    await this.loaded
  }

  private async persist(): Promise<void> {
    const snapshot = `${JSON.stringify(this.state, null, 2)}\n`
    this.writes = this.writes.then(async () => {
      await mkdir(dirname(this.options.statePath), { recursive: true })
      const temporary = `${this.options.statePath}.${randomUUID()}.tmp`
      await writeFile(temporary, snapshot, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.options.statePath)
    })
    await this.writes
  }

  async create(cwdValue: string, input: AgentWorktreeCreateOptions, provisional = false): Promise<AgentWorktreeRecord> {
    await this.load()
    if (!isAgentWorktreeInput(input)) throw new TypeError('Invalid agent worktree options')
    const owner = await this.options.authorizeOwner(cwdValue)
    const worktrees = await listGitWorktrees(owner.cwd)
    const current = worktrees.filter((item) => contains(item.path, owner.cwd)).sort((left, right) => right.path.length - left.path.length)[0]
    if (!current) throw new Error('The current project is not a linked Git worktree')
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(current.head) || /^0+$/.test(current.head)) {
      throw new Error('This branch has no commits. Create the first commit in the project checkout before starting a Worktree session.')
    }
    const id = randomUUID()
    const descriptor = `${input.agent}${input.role === 'bot' ? '-bot' : ''}-${id.slice(0, 8)}`
    const branch = `aio/session/${descriptor}`
    const target = join(await projectWorktreeDirectory(current.path), descriptor)
    await createGitWorktree(current.path, target, branch, current.head)
    let project: ProjectRecord
    try {
      project = await this.options.registerProject(target)
    } catch (error) {
      await runProcess('git', ['worktree', 'remove', '--force', '--', target], { cwd: current.path, timeoutMs: 60_000, maxBytes: 512 * 1024 }).catch(() => undefined)
      await runProcess('git', ['branch', '-D', '--', branch], { cwd: current.path, timeoutMs: 15_000, maxBytes: 512 * 1024 }).catch(() => undefined)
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
    if (provisional && input.kind === 'headless') this.unused.set(created.projectId, owner.cwd)
    return { ...created }
  }

  markUsed(projectId: string): void {
    if (this.discarding.has(projectId)) throw new Error('Session worktree is being discarded')
    this.unused.delete(projectId)
  }

  async discardUnused(ownerCwd: string, id: string, canDiscard: (record: AgentWorktreeRecord) => Promise<boolean>): Promise<AgentWorktreeRecord | undefined> {
    await this.load()
    const owner = await this.options.authorizeOwner(ownerCwd)
    const record = this.state.worktrees.find((item) => item.id === id && item.ownerProjectId === owner.ownerProjectId)
    if (!record || this.unused.get(record.projectId) !== owner.cwd) return
    return this.discard(owner.cwd, record.id, canDiscard)
  }

  /**
   * Removes a worktree and its session branch once it has no changes of its own, even after a
   * completed session. The untouched check keeps commit history that was never delivered.
   */
  async discard(
    ownerCwd: string, id: string, canDiscard: (record: AgentWorktreeRecord) => Promise<boolean> = async () => true,
  ): Promise<AgentWorktreeRecord | undefined> {
    await this.load()
    const owner = await this.options.authorizeOwner(ownerCwd)
    const record = this.state.worktrees.find((item) => item.id === id && item.ownerProjectId === owner.ownerProjectId)
    if (!record || this.discarding.has(record.projectId)) return
    this.discarding.add(record.projectId)
    try {
      if (!await canDiscard(record)) return
      const linked = (await listGitWorktrees(owner.cwd)).find((tree) => resolve(tree.path) === resolve(record.cwd))
      if (linked?.branch !== record.branch || linked.head !== record.baseCommit) return
      const options = { timeoutMs: 30_000, maxBytes: 64 * 1024 }
      const status = await runProcess('git', ['status', '--porcelain', '--untracked-files=all', '--ignored', '--ignore-submodules=none'], { ...options, cwd: record.cwd })
      if (status.code !== 0 || status.outputExceeded || status.timedOut || status.stdout) return
      const removed = await runProcess('git', ['-c', 'core.longpaths=true', 'worktree', 'remove', '--', record.cwd], { ...options, cwd: owner.cwd })
      if (removed.code !== 0 || removed.timedOut) return
      this.unused.delete(record.projectId)
      await runProcess('git', ['update-ref', '-d', 'refs/heads/' + record.branch, record.baseCommit], { ...options, cwd: owner.cwd })
      this.state.worktrees = this.state.worktrees.filter((item) => item.id !== id)
      await this.persist()
      return record
    } finally {
      this.discarding.delete(record.projectId)
    }
  }

  async list(cwdValue: string, refreshStatus = true): Promise<AgentWorktreeRecord[]> {
    await this.load()
    const owner = await this.options.authorizeOwner(cwdValue)
    const records = this.state.worktrees.filter((item) => item.ownerProjectId === owner.ownerProjectId)
    if (!refreshStatus || !records.length) return records.reverse().map((record) => ({ ...record }))
    const linked = new Set((await listGitWorktrees(owner.cwd)).map((item) => resolve(item.path)))
    let changed = false
    const result = await Promise.all(records.map(async (stored) => {
      const record = { ...stored }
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
    return { ...record, automation: { ...parsed } }
  }

  async findByProjectId(projectId: string): Promise<AgentWorktreeRecord | undefined> {
    await this.load()
    const record = this.state.worktrees.find((item) => item.projectId === projectId)
    return record ? { ...record, automation: record.automation ? { ...record.automation } : undefined } : undefined
  }

  async all(): Promise<AgentWorktreeRecord[]> {
    await this.load()
    return this.state.worktrees.map((record) => ({ ...record, automation: record.automation ? { ...record.automation } : undefined }))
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
