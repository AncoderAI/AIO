import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import type { BotRecoveryResult } from '../../../src/types/api'
import { runSkill } from './tools'

const execute = promisify(execFile)
const refreshes = new Map<string, symbol>()

export function githubEvidence(repositoryId: string, branch: string, rows: any[]) {
  if (!Array.isArray(rows) || rows.length !== 1) return
  const pr = rows[0]
  if (pr?.isCrossRepository !== false || pr.headRefName !== branch ||
    pr.url?.toLowerCase() !== 'https://github.com/' + repositoryId.toLowerCase() + '/pull/' + pr.number) return
  const head = pr.headRefOid
  const checks = pr.statusCheckRollup?.map((check: any) => {
    const outcome = check?.conclusion || check?.state || check?.status
    const state = ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED'].includes(outcome)
      ? 'failed' : outcome === 'SUCCESS' ? 'passed'
      : ['QUEUED', 'PENDING', 'IN_PROGRESS'].includes(outcome) ? 'pending' : 'unknown'
    return { head: check?.headSha ?? check?.head_sha ?? check?.head, name: check?.name || check?.context || 'unnamed', state }
  })
  return { repositoryId, branch, head, number: pr.number, status: 'found', state: pr.state.toLowerCase(),
    mergeable: pr.mergeable === 'MERGEABLE' ? true : pr.mergeable === 'CONFLICTING' ? false : undefined,
    review: { head: pr.reviewDecisionHeadOid, state: pr.reviewDecision === 'REVIEW_REQUIRED' ? 'required' : pr.reviewDecision?.toLowerCase() },
    checks: checks?.length >= 100 ? [...checks, { head, name: 'coverage', state: 'unknown' }] : checks }
}

async function readOrigin(cwd: string, signal: AbortSignal) {
  try {
    const { stdout } = await execute('git', ['config', '--local', '--no-includes', '--get', 'remote.origin.url'],
      { cwd, signal, windowsHide: true, timeout: 12000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } })
    return stdout.trim()
  } catch {
    signal.throwIfAborted()
    return null
  }
}

async function github(cwd: string, branch: string, signal: AbortSignal) {
  const origin = await readOrigin(cwd, signal)
  if (origin === null) return { origin, remote: { status: 'offline' } }
  const options = { cwd, signal, windowsHide: true, timeout: 12000 }
  try {
    const repositoryId = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w-]+\/[\w.-]+?)(?:\.git)?$/i.exec(origin)?.[1]
    if (!repositoryId || branch.startsWith('-')) return { origin }
    const result = await execute('gh', ['pr', 'list', '--repo', 'github.com/' + repositoryId,
      '--head', branch, '--state', 'all', '--limit', '2', '--json',
      'number,url,isCrossRepository,headRefName,headRefOid,state,mergeable,reviewDecision,statusCheckRollup'], options)
    return { origin, repositoryId, remote: githubEvidence(repositoryId, branch, JSON.parse(result.stdout)) }
  } catch {
    signal.throwIfAborted()
    return { origin, remote: { status: 'offline' } }
  }
}

export async function trackReceipt(projectId: string, row: BotRecoveryResult, expected: unknown,
  signal: AbortSignal, verify: () => Promise<void>) {
  if (!row.cwd) throw new Error('Receipt has no authorized worktree')
  const worktreeId = createHash('sha256').update(JSON.stringify([projectId, row.cwd])).digest('hex')
  const key = JSON.stringify([worktreeId, row.id])
  const refresh = Symbol()
  refreshes.set(key, refresh)
  try {
    const local = await runSkill('status', {}, row.cwd, signal)
    const branch = expected ?? local.branch ?? '(detached)'
    const { repositoryId = projectId, remote, origin } = local.head && local.branch === branch
      ? await github(row.cwd, local.branch, signal) : { repositoryId: projectId, remote: undefined, origin: undefined }
    await verify()
    const latest = await runSkill('status', {}, row.cwd, signal)
    if (latest.head !== local.head || latest.branch !== local.branch) throw new Error('Branch changed during refresh')
    if (origin !== undefined && await readOrigin(row.cwd, signal) !== origin) throw new Error('Origin changed during refresh')
    const target = { workItemId: row.id, worktreeId, repositoryId, branch }
    const report = await runSkill('track', { target, local: latest, remote }, row.cwd, signal)
    signal.throwIfAborted()
    if (refreshes.get(key) !== refresh) throw new Error('Stale Git refresh')
    return { ...report, scope: 'current-worktree', generation: row.generation, cwd: row.cwd }
  } finally {
    if (refreshes.get(key) === refresh) refreshes.delete(key)
  }
}
