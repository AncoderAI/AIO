import { randomUUID } from 'node:crypto'
import { access } from 'node:fs/promises'
import { delimiter, dirname, join, resolve } from 'node:path'
import { listGitWorktrees, runWorktreeGit } from '../../electron/main/git'
import { runVerifyCommand } from '../../electron/main/long-run/verify'
import type { AgentWorktreeAutomationStatus, AgentWorktreeRecord } from '../../shared/types/api'
import { integrateSessionWorktrees, type SessionDelivery } from './session-worktree-merge'
import { projectWorktreeDirectory } from './project-worktree-directory'

interface AutomationOptions {
  update(record: AgentWorktreeRecord, status: AgentWorktreeAutomationStatus): Promise<unknown>
  startResolver?(record: AgentWorktreeRecord, path: string, files: readonly string[], delivery: SessionDelivery): Promise<void>
  verify?(cwd: string, repository: string, baseCommit: string): Promise<void>
}

async function git(cwd: string, args: readonly string[], expected = 0): Promise<string> {
  const result = await runWorktreeGit(cwd, args, { timeoutMs: 120_000, maxBytes: 2 * 1024 * 1024 })
  if (result.code !== expected || result.timedOut || result.outputExceeded) {
    throw new Error(`Git ${args[0]} failed: ${(result.stderr || result.stdout).trim().slice(-500)}`)
  }
  return result.stdout.trim()
}

async function npmCommand(): Promise<string[]> {
  if (process.platform !== 'win32') return ['npm']
  const directories = [dirname(process.execPath), ...(process.env.Path ?? process.env.PATH ?? '').split(delimiter)]
  for (const directory of directories.filter(Boolean)) {
    const cli = join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (await access(cli).then(() => true, () => false)) return [process.execPath, cli]
  }
  throw new Error('npm is unavailable on PATH for project verification')
}

async function verifyProject(cwd: string, repo: string, baseCommit: string): Promise<void> {
  let test: unknown
  try {
    test = JSON.parse(await git(repo, ['show', `${baseCommit}:package.json`])).scripts?.test
  } catch {
    throw new Error('No supported verification command in the original project. Expected an npm test script.')
  }
  if (typeof test !== 'string' || !test.trim()) throw new Error('The original project has no npm test script')
  if (JSON.parse(await git(cwd, ['show', 'HEAD:package.json'])).scripts?.test !== test) {
    throw new Error('The integrated revision changes the original npm test command')
  }
  const npm = await npmCommand()
  const files = await git(cwd, ['ls-files', '--', 'package-lock.json', 'npm-shrinkwrap.json'])
  if (files) {
    const install = await runVerifyCommand(cwd, [...npm, 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], 5 * 60_000)
    if (!install.ok) throw new Error(`npm ci failed: ${install.output.slice(-500)}`)
  }
  const result = await runVerifyCommand(cwd, [...npm, 'test'], 10 * 60_000)
  if (!result.ok) throw new Error(`npm test failed: ${result.output.slice(-500)}`)
}

export class SessionWorktreeAutomation {
  private readonly active = new Set<string>()
  private readonly targets = new Map<string, Promise<void>>()

  constructor(private readonly options: AutomationOptions) {}

  isRunning(id: string): boolean {
    return this.active.has(id)
  }

  async deliver(record: AgentWorktreeRecord, repositoryPath: string): Promise<void> {
    await this.run(record, repositoryPath)
  }

  async deliverCommit(record: AgentWorktreeRecord, repositoryPath: string, commit: string): Promise<void> {
    await this.run(record, repositoryPath, commit)
  }

  async resume(record: AgentWorktreeRecord, repositoryPath: string): Promise<void> {
    const status = record.automation
    if (!status || this.active.has(record.id)) return
    if (status.phase === 'blocked' && status.retryWhenClean && record.targetBranch) {
      const target = (await listGitWorktrees(repositoryPath)).find((candidate) => candidate.branch === record.targetBranch)
      if (target && await git(target.path, ['status', '--porcelain=v1', '--untracked-files=all'])) return
    } else if (status.phase !== 'queued' && status.phase !== 'integrating') return
    await this.run(record, repositoryPath, status.deliveryCommit)
  }

  private async run(record: AgentWorktreeRecord, repositoryPath: string, pinnedCommit?: string): Promise<void> {
    if (this.active.has(record.id)) return
    this.active.add(record.id)
    let deliveryCommit = pinnedCommit ?? ''
    try {
      if (!pinnedCommit) {
        if (await git(record.cwd, ['branch', '--show-current']) !== record.branch) throw new Error('The session worktree is on a different branch')
        if (await git(record.cwd, ['status', '--porcelain=v1', '--untracked-files=all'])) {
          await git(record.cwd, ['add', '-A', '--', '.'])
          await git(record.cwd, ['commit', '-m', `Complete ${record.agent} session changes`])
        }
        deliveryCommit = await git(record.cwd, ['rev-parse', 'HEAD'])
      }
      if (deliveryCommit === record.baseCommit || (record.automation?.phase === 'merged' && record.automation.deliveryCommit === deliveryCommit)) return
      if (!record.targetBranch) throw new Error('The project was opened on a detached HEAD and has no target branch')
      await this.options.update(record, { phase: 'queued', deliveryCommit })
      const common = await git(repositoryPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
      const key = `${resolve(common)}\0${record.targetBranch}`
      const pending = this.targets.get(key) ?? Promise.resolve()
      const next = pending.catch(() => undefined).then(() => this.integrate(record, repositoryPath, record.targetBranch!, deliveryCommit))
      this.targets.set(key, next)
      try { await next } finally { if (this.targets.get(key) === next) this.targets.delete(key) }
    } catch (error) {
      await this.options.update(record, { phase: 'blocked', deliveryCommit, reason: String(error instanceof Error ? error.message : error).slice(0, 500) })
    } finally {
      this.active.delete(record.id)
    }
  }

  private async integrate(record: AgentWorktreeRecord, repositoryPath: string, targetBranch: string, deliveryCommit: string): Promise<void> {
    const alreadyMerged = await runWorktreeGit(repositoryPath, ['merge-base', '--is-ancestor', deliveryCommit, `refs/heads/${targetBranch}`], {
      timeoutMs: 30_000, maxBytes: 64 * 1024,
    })
    if (alreadyMerged.code === 0 && !alreadyMerged.timedOut && !alreadyMerged.outputExceeded) {
      const integratedCommit = await git(repositoryPath, ['rev-parse', `refs/heads/${targetBranch}`])
      await this.options.update(record, { phase: 'merged', deliveryCommit, integratedCommit })
      return
    }
    await this.options.update(record, { phase: 'integrating', deliveryCommit })
    const delivery = { sessionId: record.id, worktreePath: record.cwd, branch: record.branch, commit: deliveryCommit }
    const managedRoot = await projectWorktreeDirectory(await git(repositoryPath, ['rev-parse', '--show-toplevel']))
    const verify = this.options.verify ?? verifyProject
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await integrateSessionWorktrees({
        repositoryPath, targetBranch, integrationId: randomUUID(), managedRoot, deliveries: [delivery],
        verify: (cwd) => verify(cwd, repositoryPath, record.baseCommit),
        resolveConflict: this.options.startResolver ? (path, files, delivery) => this.options.startResolver!(record, path, files, delivery) : undefined,
      })
      if (result.status === 'target_advanced' && attempt < 2) continue
      if (result.status === 'completed') {
        await this.options.update(record, { phase: 'merged', deliveryCommit, integrationPath: result.integrationPath, integratedCommit: result.integratedCommit })
      } else {
        await this.options.update(record, {
          phase: 'blocked', deliveryCommit, integrationPath: result.integrationPath,
          reason: result.status === 'conflict' ? 'Conflicts could not be resolved automatically' : result.reason,
          conflictedPaths: result.status === 'conflict' ? result.conflictedPaths : undefined,
          retryWhenClean: result.status === 'target_dirty' || undefined,
        })
      }
      return
    }
  }
}
