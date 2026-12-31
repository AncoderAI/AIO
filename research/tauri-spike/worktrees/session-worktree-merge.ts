import { lstat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { runWorktreeGit } from '../../../electron/main/git'
import { hasGitOperation, hasProtectedIndexEntries } from './worktree-removal-safety'

const GIT_TIMEOUT_MS = 120_000
const GIT_OUTPUT_LIMIT = 2 * 1024 * 1024
const activeTargets = new Set<string>()

export interface SessionDelivery {
  sessionId: string
  worktreePath: string
  branch: string
  commit: string
}

export interface SessionIntegrationHooks {
  allocated?(integration: {
    integrationBranch: string
    integrationPath: string
    baselineCommit: string
  }): Promise<void>
  prepared?(integration: {
    integrationBranch: string
    integrationPath: string
    baselineCommit: string
    integratedCommit: string
  }): Promise<void>
  verified?(integratedCommit: string): Promise<void>
}

export interface SessionIntegrationOptions {
  repositoryPath: string
  targetBranch: string
  integrationId: string
  managedRoot: string
  deliveries: readonly SessionDelivery[]
  resolveConflict?(worktreePath: string, conflictedPaths: readonly string[], delivery: SessionDelivery): Promise<void>
  verify(worktreePath: string): Promise<void>
  hooks?: SessionIntegrationHooks
}

export interface ResumeSessionIntegrationOptions {
  repositoryPath: string
  targetBranch: string
  integrationBranch: string
  integrationPath: string
  baselineCommit: string
  includedCommits: readonly string[]
  verify(worktreePath: string): Promise<void>
}

export interface DiscardSessionIntegrationOptions {
  repositoryPath: string
  managedRoot: string
  integrationBranch: string
  integrationPath: string
  expectedCommit: string
}

export type SessionIntegrationResult = {
  status: 'completed'
  targetBranch: string
  baselineCommit: string
  integratedCommit: string
  integrationBranch: string
  integrationPath: string
  includedCommits: string[]
} | {
  status: 'conflict'
  targetBranch: string
  baselineCommit: string
  integrationBranch: string
  integrationPath: string
  includedCommits: string[]
  conflictedPaths: string[]
} | {
  status: 'verification_failed' | 'target_advanced' | 'target_dirty'
  targetBranch: string
  baselineCommit: string
  integrationBranch: string
  integrationPath: string
  integratedCommit: string
  includedCommits: string[]
  reason: string
}

interface GitWorktreeEntry {
  path: string
  branch?: string
}

async function git(cwd: string, args: readonly string[], operation: string): Promise<string> {
  const result = await runWorktreeGit(cwd, args, { timeoutMs: GIT_TIMEOUT_MS, maxBytes: GIT_OUTPUT_LIMIT })
  if (result.timedOut) throw new Error(`${operation} timed out`)
  if (result.outputExceeded) throw new Error(`${operation} produced too much output`)
  if (result.code !== 0) throw new Error(`${operation} failed: ${(result.stderr || result.stdout).trim()}`)
  return args.includes('-z') ? result.stdout : result.stdout.trim()
}

async function gitResult(cwd: string, args: readonly string[]) {
  return runWorktreeGit(cwd, args, { timeoutMs: GIT_TIMEOUT_MS, maxBytes: GIT_OUTPUT_LIMIT })
}

async function repositoryRoot(cwd: string): Promise<string> {
  return resolve(await git(cwd, ['rev-parse', '--show-toplevel'], 'Git repository inspection'))
}

function validateId(value: string, label: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value)) throw new TypeError(`${label} is invalid`)
  return value
}

async function validateBranch(cwd: string, branch: string): Promise<string> {
  const normalized = branch.trim()
  if (!normalized || normalized.length > 240) throw new TypeError('targetBranch is invalid')
  await git(cwd, ['check-ref-format', '--branch', normalized], 'Git branch validation')
  return normalized
}

function parseWorktrees(output: string): GitWorktreeEntry[] {
  return output.split(/\r?\n\r?\n/).flatMap((block) => {
    const values = new Map(block.split(/\r?\n/).map((line) => {
      const separator = line.indexOf(' ')
      return separator < 0 ? [line, ''] : [line.slice(0, separator), line.slice(separator + 1)]
    }))
    const path = values.get('worktree')
    if (!path) return []
    const ref = values.get('branch')
    return [{ path: resolve(path), branch: ref?.replace(/^refs\/heads\//, '') }]
  })
}

async function worktrees(cwd: string): Promise<GitWorktreeEntry[]> {
  return parseWorktrees(await git(cwd, ['worktree', 'list', '--porcelain'], 'Git worktree inspection'))
}

async function refCommit(cwd: string, ref: string): Promise<string> {
  return git(cwd, ['rev-parse', '--verify', `${ref}^{commit}`], `Git ref inspection for ${ref}`)
}

async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  const result = await gitResult(cwd, ['merge-base', '--is-ancestor', ancestor, descendant])
  if (result.code === 0) return true
  if (result.code === 1 && !result.timedOut && !result.outputExceeded) return false
  throw new Error(`Git ancestry inspection failed: ${(result.stderr || result.stdout).trim()}`)
}

async function withTargetLock<T>(root: string, branch: string, operation: () => Promise<T>): Promise<T> {
  const key = `${root}\0${branch}`
  if (activeTargets.has(key)) throw new Error(`An integration is already updating ${branch}`)
  activeTargets.add(key)
  try { return await operation() } finally { activeTargets.delete(key) }
}

function managedIntegrationPath(managedRoot: string, integrationId: string): string {
  const root = resolve(managedRoot)
  if (!isAbsolute(root)) throw new TypeError('managedRoot must be absolute')
  const path = resolve(join(root, integrationId))
  if (relative(root, path).startsWith('..') || path === root) throw new TypeError('Integration path escaped managedRoot')
  return path
}

async function ensureAbsent(path: string): Promise<void> {
  try {
    await lstat(path)
    throw new Error(`Integration path already exists: ${path}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function validateDeliveries(root: string, deliveries: readonly SessionDelivery[]): Promise<SessionDelivery[]> {
  if (!deliveries.length) throw new TypeError('At least one completed session delivery is required')
  const linked = await worktrees(root)
  const commits = new Set<string>()
  const validated: SessionDelivery[] = []
  for (const delivery of deliveries) {
    validateId(delivery.sessionId, 'sessionId')
    const path = resolve(delivery.worktreePath)
    const entry = linked.find((candidate) => candidate.path === path)
    if (!entry) throw new Error(`Session ${delivery.sessionId} is not a linked worktree`)
    const branch = await validateBranch(root, delivery.branch)
    if (entry.branch !== branch) throw new Error(`Session ${delivery.sessionId} worktree is not on ${branch}`)
    const dirty = await git(path, ['status', '--porcelain=v1', '--untracked-files=all'], 'Session worktree status inspection')
    if (dirty) throw new Error(`Session ${delivery.sessionId} has uncommitted changes`)
    const commit = await refCommit(root, delivery.commit)
    if (!await isAncestor(root, commit, `refs/heads/${branch}`)) {
      throw new Error(`Session ${delivery.sessionId} commit is not on ${branch}`)
    }
    if (commits.has(commit)) continue
    commits.add(commit)
    validated.push({ ...delivery, worktreePath: path, branch, commit })
  }
  if (!validated.length) throw new TypeError('No unique session delivery commits were supplied')
  return validated
}

async function conflictResult(
  integrationPath: string,
  targetBranch: string,
  baselineCommit: string,
  integrationBranch: string,
  includedCommits: string[],
): Promise<SessionIntegrationResult> {
  const conflicted = await git(integrationPath, ['diff', '--name-only', '--diff-filter=U', '-z'], 'Conflict inspection')
  return {
    status: 'conflict', targetBranch, baselineCommit, integrationBranch, integrationPath, includedCommits,
    conflictedPaths: conflicted.split('\0').filter(Boolean),
  }
}

interface LandIntegrationOptions extends ResumeSessionIntegrationOptions {
  skipVerification?: boolean
  hooks?: SessionIntegrationHooks
}

async function landIntegration(options: LandIntegrationOptions, root: string): Promise<SessionIntegrationResult> {
  const { targetBranch, integrationBranch, integrationPath, baselineCommit } = options
  const includedCommits = [...options.includedCommits]
  const unmerged = await git(integrationPath, ['diff', '--name-only', '--diff-filter=U'], 'Conflict inspection')
  if (unmerged) return conflictResult(integrationPath, targetBranch, baselineCommit, integrationBranch, includedCommits)
  const integratedCommit = await refCommit(root, `refs/heads/${integrationBranch}`)
  if (await hasGitOperation(integrationPath)) {
    return {
      status: 'verification_failed', targetBranch, baselineCommit, integrationBranch, integrationPath, integratedCommit, includedCommits,
      reason: 'Integration worktree has an unfinished Git operation',
    }
  }
  for (const commit of includedCommits) {
    if (!await isAncestor(root, commit, integratedCommit)) throw new Error(`Integration no longer contains delivered commit ${commit}`)
  }
  const dirtyIntegration = await git(integrationPath, ['status', '--porcelain=v1'], 'Integration worktree status inspection')
  if (dirtyIntegration) {
    return { status: 'verification_failed', targetBranch, baselineCommit, integrationBranch, integrationPath, integratedCommit, includedCommits, reason: 'Integration worktree has uncommitted changes' }
  }
  if (!options.skipVerification) {
    try {
      await options.verify(integrationPath)
    } catch (error) {
      return { status: 'verification_failed', targetBranch, baselineCommit, integrationBranch, integrationPath, integratedCommit, includedCommits, reason: error instanceof Error ? error.message : String(error) }
    }
    const verifiedCommit = await refCommit(root, `refs/heads/${integrationBranch}`)
    const postVerificationStatus = await git(integrationPath, ['status', '--porcelain=v1', '--untracked-files=all'], 'Post-verification worktree inspection')
    if (verifiedCommit !== integratedCommit || postVerificationStatus) {
      return {
        status: 'verification_failed', targetBranch, baselineCommit, integrationBranch, integrationPath, integratedCommit, includedCommits,
        reason: 'Verification modified the integration commit or worktree',
      }
    }
    await options.hooks?.verified?.(integratedCommit)
  }
  const currentTarget = await refCommit(root, `refs/heads/${targetBranch}`)
  if (currentTarget !== baselineCommit) {
    return { status: 'target_advanced', targetBranch, baselineCommit, integrationBranch, integrationPath, integratedCommit, includedCommits, reason: `Target advanced from ${baselineCommit} to ${currentTarget}` }
  }
  const targetWorktree = (await worktrees(root)).find((entry) => entry.branch === targetBranch)
  if (targetWorktree) {
    if (await hasGitOperation(targetWorktree.path)) {
      return {
        status: 'target_dirty', targetBranch, baselineCommit, integrationBranch, integrationPath, integratedCommit, includedCommits,
        reason: `Target worktree has an unfinished Git operation: ${targetWorktree.path}`,
      }
    }
    const dirtyTarget = await git(targetWorktree.path, ['status', '--porcelain=v1', '--untracked-files=all'], 'Target worktree status inspection')
    if (dirtyTarget || await hasProtectedIndexEntries(targetWorktree.path)) {
      return { status: 'target_dirty', targetBranch, baselineCommit, integrationBranch, integrationPath, integratedCommit, includedCommits, reason: `Target worktree has uncommitted changes: ${targetWorktree.path}` }
    }
    // Git normally overwrites ignored files while checking out a fast-forward.
    // Those files are local data, so make any collision a safe, retained block.
    const merged = await gitResult(targetWorktree.path, ['merge', '--ff-only', '--no-overwrite-ignore', integratedCommit])
    if (merged.timedOut) throw new Error('Target branch update timed out')
    if (merged.outputExceeded) throw new Error('Target branch update produced too much output')
    if (merged.code !== 0) {
      return {
        status: 'target_dirty', targetBranch, baselineCommit, integrationBranch, integrationPath, integratedCommit, includedCommits,
        reason: `Target worktree could not be updated without overwriting local files: ${targetWorktree.path}`,
      }
    }
  } else {
    await git(root, ['update-ref', `refs/heads/${targetBranch}`, integratedCommit, baselineCommit], 'Target branch update')
  }
  return { status: 'completed', targetBranch, baselineCommit, integratedCommit, integrationBranch, integrationPath, includedCommits }
}

/** Removes an obsolete integration only while it is still the clean machine-built revision. */
export async function discardSessionIntegration(options: DiscardSessionIntegrationOptions): Promise<boolean> {
  const root = await repositoryRoot(options.repositoryPath)
  const integrationBranch = await validateBranch(root, options.integrationBranch)
  const prefix = 'aio/integration/'
  const integrationId = integrationBranch.slice(prefix.length)
  if (!integrationBranch.startsWith(prefix) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(integrationId)
    || basename(options.integrationPath) !== integrationId) return false
  if (!isAbsolute(options.integrationPath)) return false
  const integrationPath = resolve(options.integrationPath)
  if (integrationPath !== managedIntegrationPath(options.managedRoot, integrationId)) return false
  const linked = await worktrees(root)
  const entry = linked.find((candidate) => candidate.path === integrationPath && candidate.branch === integrationBranch)
  if (!entry) {
    const ref = await gitResult(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${integrationBranch}`])
    const pathExists = await lstat(integrationPath).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false
      throw error
    })
    return !pathExists && ref.code === 1 && !ref.timedOut && !ref.outputExceeded
  }
  if (await hasGitOperation(integrationPath) || await hasProtectedIndexEntries(integrationPath)) return false
  if (await git(integrationPath, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none'], 'Integration worktree status inspection')) return false
  const integratedCommit = await refCommit(root, `refs/heads/${integrationBranch}`)
  if (integratedCommit !== options.expectedCommit) return false
  if (await hasGitOperation(integrationPath) || await hasProtectedIndexEntries(integrationPath)) return false
  await git(root, ['worktree', 'remove', '--', integrationPath], 'Integration worktree removal')
  await git(root, ['update-ref', '-d', `refs/heads/${integrationBranch}`, options.expectedCommit], 'Integration branch removal')
  return true
}

/**
 * Builds an isolated integration worktree from the current target tip, merges all
 * explicitly delivered commits, verifies the result, then advances the local target.
 * Conflict and failed-verification worktrees are retained for an agent to inspect.
 */
export async function integrateSessionWorktrees(options: SessionIntegrationOptions): Promise<SessionIntegrationResult> {
  const root = await repositoryRoot(options.repositoryPath)
  const targetBranch = await validateBranch(root, options.targetBranch)
  const integrationId = validateId(options.integrationId, 'integrationId')
  return withTargetLock(root, targetBranch, async () => {
    const baselineCommit = await refCommit(root, `refs/heads/${targetBranch}`)
    const deliveries = await validateDeliveries(root, options.deliveries)
    const integrationBranch = `aio/integration/${integrationId}`
    await validateBranch(root, integrationBranch)
    const integrationPath = managedIntegrationPath(options.managedRoot, integrationId)
    await ensureAbsent(integrationPath)
    await options.hooks?.allocated?.({ integrationBranch, integrationPath, baselineCommit })
    await git(root, ['worktree', 'add', '-b', integrationBranch, '--', integrationPath, baselineCommit], 'Integration worktree creation')
    const includedCommits: string[] = []
    for (const delivery of deliveries) {
      if (await isAncestor(integrationPath, delivery.commit, 'HEAD')) continue
      const previousHead = await refCommit(integrationPath, 'HEAD')
      const merged = await runWorktreeGit(integrationPath, ['merge', '--no-ff', '--no-edit', delivery.commit], { timeoutMs: GIT_TIMEOUT_MS, maxBytes: GIT_OUTPUT_LIMIT })
      if (merged.code !== 0) {
        if (merged.timedOut || merged.outputExceeded) throw new Error('Session merge did not complete within its safety bounds')
        includedCommits.push(delivery.commit)
        if (!options.resolveConflict) {
          return conflictResult(integrationPath, targetBranch, baselineCommit, integrationBranch, includedCommits)
        }
        const conflicted = await git(integrationPath, ['diff', '--name-only', '--diff-filter=U', '-z'], 'Conflict inspection')
        const conflictedPaths = conflicted.split('\0').filter(Boolean)
        if (!conflictedPaths.length) throw new Error('Session merge failed without reporting conflicted paths')
        const conflictSet = new Set(conflictedPaths)
        const indexOutsideConflicts = async () => (await git(integrationPath, ['ls-files', '--stage', '-z'], 'Index inspection'))
          .split('\0').filter((entry) => !conflictSet.has(entry.slice(entry.indexOf('\t') + 1))).join('\0')
        const protectedIndex = await indexOutsideConflicts()
        try {
          await options.resolveConflict(integrationPath, conflictedPaths, delivery)
          if (await refCommit(integrationPath, 'HEAD') !== previousHead || await indexOutsideConflicts() !== protectedIndex) {
            throw new Error('Conflict resolution modified Git history or staged files outside the conflict set')
          }
          const unstaged = await git(integrationPath, ['diff', '--name-only', '-z'], 'Conflict resolution changes')
          const untracked = await git(integrationPath, ['ls-files', '--others', '--exclude-standard', '-z'], 'Conflict resolution untracked files')
          if ([...unstaged.split('\0'), ...untracked.split('\0')].some((path) => path && !conflictSet.has(path))) {
            throw new Error('Conflict resolution modified files outside the conflict set')
          }
          await git(integrationPath, ['add', '--all', '--', ...conflictedPaths], 'Conflict resolution staging')
        } catch (error) {
          return {
            status: 'verification_failed', targetBranch, baselineCommit, integrationBranch, integrationPath,
            integratedCommit: previousHead, includedCommits,
            reason: error instanceof Error ? error.message : String(error),
          }
        }
        const unresolved = await git(integrationPath, ['diff', '--name-only', '--diff-filter=U'], 'Conflict resolution inspection')
        if (unresolved) return conflictResult(integrationPath, targetBranch, baselineCommit, integrationBranch, includedCommits)
        await git(integrationPath, ['diff', '--cached', '--check'], 'Conflict resolution validation')
        await git(integrationPath, ['commit', '--no-edit'], 'Conflict resolution commit')
        const parents = (await git(integrationPath, ['rev-list', '--parents', '-n', '1', 'HEAD'], 'Merge parent validation')).split(/\s+/).slice(1)
        if (parents.length !== 2 || !parents.includes(previousHead) || !parents.includes(delivery.commit)) {
          throw new Error('Conflict resolution did not produce the expected merge commit')
        }
        continue
      }
      includedCommits.push(delivery.commit)
    }
    const integratedCommit = await refCommit(root, `refs/heads/${integrationBranch}`)
    await options.hooks?.prepared?.({
      integrationBranch, integrationPath, baselineCommit, integratedCommit,
    })
    return landIntegration({
      repositoryPath: root, targetBranch, integrationBranch, integrationPath, baselineCommit, includedCommits,
      verify: options.verify, hooks: options.hooks,
    }, root)
  })
}

/** Continues a retained integration after an agent resolves and commits conflicts. */
export async function finalizeSessionIntegration(options: ResumeSessionIntegrationOptions): Promise<SessionIntegrationResult> {
  const root = await repositoryRoot(options.repositoryPath)
  const targetBranch = await validateBranch(root, options.targetBranch)
  return withTargetLock(root, targetBranch, async () => {
    const integrationPath = resolve(options.integrationPath)
    const entry = (await worktrees(root)).find((candidate) => candidate.path === integrationPath)
    if (!entry || entry.branch !== options.integrationBranch) throw new Error('Integration worktree is no longer linked to its branch')
    return landIntegration({ ...options, targetBranch, integrationPath }, root)
  })
}
/**
 * Resumes a retained integration worktree after AIO stopped mid-delivery. Reuses the
 * already-built commit and skips verification when that commit was verified before.
 */
export async function continueSessionIntegration(
  options: ResumeSessionIntegrationOptions & { expectedCommit: string; verifiedCommit?: string; hooks?: SessionIntegrationHooks },
): Promise<SessionIntegrationResult | undefined> {
  const root = await repositoryRoot(options.repositoryPath)
  const targetBranch = await validateBranch(root, options.targetBranch)
  await validateBranch(root, options.integrationBranch)
  if (!isAbsolute(options.integrationPath)) return undefined
  const integrationPath = resolve(options.integrationPath)
  const entry = (await worktrees(root)).find((candidate) => candidate.path === integrationPath && candidate.branch === options.integrationBranch)
  if (!entry) return undefined
  return withTargetLock(root, targetBranch, async () => {
    const integratedCommit = await refCommit(root, `refs/heads/${options.integrationBranch}`)
    if (integratedCommit !== options.expectedCommit) throw new Error('Integration commit changed after it was retained')
    return landIntegration({
      ...options,
      repositoryPath: root,
      targetBranch,
      integrationPath,
      skipVerification: options.verifiedCommit === integratedCommit,
    }, root)
  })
}

