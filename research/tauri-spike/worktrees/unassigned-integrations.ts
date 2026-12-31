import { lstat, realpath } from 'node:fs/promises'
import { basename, join, relative, resolve } from 'node:path'

import { listGitWorktrees, runWorktreeGit } from '../../../electron/main/git'
import { isPathWithin } from '../../../electron/main/validation'
import type { AgentWorktreeRecord, UnassignedIntegration, UnassignedIntegrationReleaseResult } from '../../../src/types/api'
import { projectWorktreeDirectory } from './project-worktree-directory'
import { hasRemovalBlocker } from './worktree-removal-safety'

const INTEGRATION_PREFIX = 'aio/integration/'
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const GIT_TIMEOUT_MS = 30_000
const GIT_OUTPUT_LIMIT = 1024 * 1024

function samePath(left: string, right: string): boolean {
  return relative(resolve(left), resolve(right)) === ''
}

function assignedPaths(records: readonly AgentWorktreeRecord[]): string[] {
  return records.flatMap(({ automation, cwd }) => {
    return [
      ...(cwd ? [cwd] : []),
      ...(automation?.integrationPath ? [automation.integrationPath] : []),
      ...(automation?.retainedIntegrations?.map(({ integrationPath }) => integrationPath) ?? []),
    ]
  })
}

function assignedBranches(records: readonly AgentWorktreeRecord[]): Set<string> {
  return new Set(records.flatMap(({ automation }) => automation ? [
    ...(automation.integrationBranch ? [automation.integrationBranch] : []),
    ...(automation.retainedIntegrations?.map(({ integrationBranch }) => integrationBranch) ?? []),
  ] : []))
}

async function inspect(
  ownerProjectId: string,
  repository: string,
  records: readonly AgentWorktreeRecord[],
): Promise<UnassignedIntegration[]> {
  const managedRoot = await realpath(await projectWorktreeDirectory(repository))
  const assigned = assignedPaths(records)
  const branches = assignedBranches(records)
  const result: UnassignedIntegration[] = []
  for (const worktree of await listGitWorktrees(repository)) {
    if (!worktree.branch?.startsWith(INTEGRATION_PREFIX) || !worktree.head) continue
    const id = worktree.branch.slice(INTEGRATION_PREFIX.length)
    const cwd = resolve(worktree.path)
    if (!UUID_V4.test(id) || basename(cwd) !== id || !samePath(managedRoot, resolve(cwd, '..'))
      || branches.has(worktree.branch) || assigned.some((path) => samePath(path, cwd))) continue
    const canonical = await realpath(cwd).catch(() => undefined)
    if (!canonical || !samePath(canonical, cwd)) continue
    result.push({ ownerProjectId, cwd: canonical, branch: worktree.branch, head: worktree.head })
  }
  return result
}

/** Lists only linked AIO integration worktrees with no durable session association. */
export async function listUnassignedIntegrations(
  ownerProjectId: string,
  repository: string,
  records: readonly AgentWorktreeRecord[],
): Promise<UnassignedIntegration[]> {
  return inspect(ownerProjectId, repository, records)
}

/** Only an explicit recycle-bin clear may discard edits. Always preserve the historical branch. */
export async function releaseUnassignedIntegration(
  entry: UnassignedIntegration,
  repository: string,
  records: readonly AgentWorktreeRecord[],
  options?: { force: boolean; available: () => boolean; refresh: () => Promise<AgentWorktreeRecord[]> },
): Promise<UnassignedIntegrationReleaseResult> {
  const current = (await inspect(entry.ownerProjectId, repository, records)).find((candidate) => (
    candidate.ownerProjectId === entry.ownerProjectId
    && candidate.branch === entry.branch
    && candidate.head === entry.head
    && samePath(candidate.cwd, entry.cwd)
  ))
  if (!current) return { status: 'refused' }
  if (options?.force) {
    if (!await lstat(join(current.cwd, '.git')).then(file => file.isFile(), () => false)) return { status: 'refused' }
    const trees = await listGitWorktrees(current.cwd)
    const ownerTrees = await listGitWorktrees(repository)
    if (!samePath(trees[0].path, ownerTrees[0].path)
      || !trees.some(tree => tree.current && !tree.locked && tree.branch === current.branch && samePath(tree.path, current.cwd))
      || ownerTrees.some(tree => !samePath(current.cwd, tree.path) && isPathWithin(current.cwd, tree.path))) {
      return { status: 'refused' }
    }
  } else {
    if (await hasRemovalBlocker(current.cwd)) return { status: 'refused' }
    const status = await runWorktreeGit(current.cwd, [
      'status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none',
    ], { timeoutMs: GIT_TIMEOUT_MS, maxBytes: GIT_OUTPUT_LIMIT })
    if (status.code !== 0 || status.timedOut || status.outputExceeded || status.stdout) return { status: 'refused' }
  }

  // Re-read Git's linkage immediately before crossing the removal boundary.
  const linked = (await inspect(entry.ownerProjectId, repository, options ? await options.refresh() : records)).find((candidate) => (
    candidate.branch === current.branch && candidate.head === current.head && samePath(candidate.cwd, current.cwd)
  ))
  if (!linked) return { status: 'refused' }
  if (!options?.force && await hasRemovalBlocker(current.cwd)) return { status: 'refused' }
  if (options && !options.available()) return { status: 'refused' }
  const removed = await runWorktreeGit(repository, ['worktree', 'remove', ...(options?.force ? ['--force'] : []), '--', current.cwd], {
    timeoutMs: GIT_TIMEOUT_MS,
    maxBytes: GIT_OUTPUT_LIMIT,
  })
  if (removed.code !== 0 || removed.timedOut || removed.outputExceeded) return { status: 'refused' }

  // A release must never delete the historical branch.
  const branch = await runWorktreeGit(repository, ['rev-parse', '--verify', `refs/heads/${current.branch}^{commit}`], {
    timeoutMs: GIT_TIMEOUT_MS,
    maxBytes: 64 * 1024,
  }).catch(() => undefined)
  return {
    status: branch?.code === 0 && !branch.timedOut && !branch.outputExceeded && branch.stdout.trim() === current.head
      ? 'released'
      : 'released-unverified',
  }
}
