import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { relative } from 'node:path'
import { writeProjectState } from './state'
import { metadata, runSkill } from './tools'

type Target = { repositoryId: string; worktreeId: string; branch: string; cwd: string; projectId: string }
type Links = { version: number; linked: string[] }
type Grant = { cwd: string; projectId: string }
const digest = (...values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex')

export async function repositoryCatalog(projectId: string, roots: Grant[], owns: (path: string, grant: string) => Promise<boolean>,
  signal: AbortSignal) {
  const targets = new Map<string, Target>()
  for (const grant of roots) {
    try {
      const cwd = await realpath(grant.cwd)
      if (!await owns(cwd, grant.projectId)) continue
      const { branch, common } = await runSkill('repository', {}, cwd, signal)
      if (!branch || !common) continue
      const repositoryId = digest(projectId, common)
      const worktreeId = digest(projectId, grant.projectId, cwd)
      targets.set(worktreeId, { repositoryId, worktreeId, branch, cwd, projectId: grant.projectId })
    } catch {
      signal.throwIfAborted()
      // One unavailable checkout must not invalidate independent repositories.
    }
  }
  return [...targets.values()]
}

export async function repositoryLinks(path: string, primary: string, targets: Target[], data: Record<string, unknown>,
  authorize?: () => Promise<void>) {
  const saved = await metadata(path)
  const state: Links = saved === undefined ? { version: 0, linked: [] } : saved
  if (!state || !Number.isSafeInteger(state.version) || state.version < 0 || !Array.isArray(state.linked)
    || state.linked.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))
    || new Set(state.linked).size !== state.linked.length) throw new Error('Invalid repository links')
  const home = targets.find(row => relative(primary, row.cwd) === '')?.repositoryId
  if (data.action !== 'list') {
    const id = data.repositoryId
    if (data.version !== state.version || state.version === Number.MAX_SAFE_INTEGER || typeof id !== 'string' || id === home
      || (data.action !== 'link' && data.action !== 'unlink')) throw new Error('Invalid repository or stale version')
    const links = new Set(state.linked)
    if (data.action === 'link') {
      if (!targets.some(row => row.repositoryId === id)) throw new Error('Unknown repository')
      links.add(id)
    } else if (!links.delete(id)) throw new Error('Repository is not linked')
    state.version++
    state.linked = [...links]
    await authorize?.()
    await writeProjectState(path, state)
  }
  return { ...state, targets: targets.map(row => ({ ...row, linked: row.repositoryId === home || state.linked.includes(row.repositoryId) })) }
}

export function repositoryChoice(snapshot: Awaited<ReturnType<typeof repositoryLinks>>, value: unknown, priorCwd?: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Expected repository target')
  const request = value as Record<string, unknown>
  const target = snapshot.targets.find(row => row.linked && row.repositoryId === request.repositoryId
    && row.worktreeId === request.worktreeId && row.branch === request.branch)
  if (!target || request.version !== snapshot.version || Object.keys(request).length !== 4
    || (priorCwd && relative(priorCwd, target.cwd) !== '')) throw new Error('Repository target changed or unlinked')
  return target
}
