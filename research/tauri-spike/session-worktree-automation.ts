import { randomUUID } from 'node:crypto'
import { access } from 'node:fs/promises'
import { delimiter, dirname, join, resolve } from 'node:path'
import { listGitWorktrees, runWorktreeGit } from '../../electron/main/git'
import { detectVerifyCommand } from '../../electron/main/long-run/detect-verify'
import { parseVerifyCommand, runVerifyCommand } from '../../electron/main/long-run/verify'
import type { AgentWorktreeAutomationStatus, AgentWorktreeRecord } from '../../src/types/api'
import { projectWorktreeDirectory } from './project-worktree-directory'
import {
  continueSessionIntegration, discardSessionIntegration, integrateSessionWorktrees,
  type SessionDelivery, type SessionIntegrationHooks, type SessionIntegrationResult,
} from './session-worktree-merge'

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

export async function verifyProject(cwd: string, repo: string, baseCommit: string): Promise<void> {
  if (!await git(repo, ['ls-tree', '--name-only', baseCommit, '--', 'package.json'])) {
    // Check only the changes introduced by this merge against the target tip.
    await git(cwd, ['diff', '--check', 'HEAD^1', 'HEAD', '--'])
    const markers = ['Cargo.toml', 'go.mod', 'pyproject.toml', 'pytest.ini', 'tox.ini', 'Makefile', 'makefile']
    const original = await git(repo, ['ls-tree', '--name-only', baseCommit, '--', ...markers])
    if (!original) return
    const detected = await detectVerifyCommand(cwd)
    // Match the original tracked project before running a command from the merged tree.
    const expected = await detectVerifyCommand(repo)
    if (!detected && !expected && original.split('\n').every(name => name.toLowerCase() === 'makefile')) {
      await git(cwd, ['diff', '--exit-code', baseCommit, 'HEAD', '--', 'Makefile', 'makefile'])
      return
    }
    if (!detected || detected.source === 'package.json' || detected.command !== expected?.command
      || original !== await git(cwd, ['ls-tree', '--name-only', 'HEAD', '--', ...markers])) {
      throw new Error('Project verification configuration changed. Review the integration before merging.')
    }
    if (detected.source === 'make') {
      await git(cwd, ['diff', '--exit-code', baseCommit, 'HEAD', '--', 'Makefile', 'makefile'])
    }
    const result = await runVerifyCommand(cwd, parseVerifyCommand(detected.command), 10 * 60_000)
    if (!result.ok) throw new Error(`${detected.command} failed: ${result.output.slice(-500)}`)
    return
  }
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
  private readonly queued = new Map<string, { record: AgentWorktreeRecord; repositoryPath: string; commit: string }>()

  constructor(private readonly options: AutomationOptions) {}

  isRunning(id: string): boolean {
    return this.active.has(id)
  }

  async snapshot(record: AgentWorktreeRecord): Promise<string> {
    if (await git(record.cwd, ['branch', '--show-current']) !== record.branch) throw new Error('The session worktree is on a different branch')
    if (await git(record.cwd, ['status', '--porcelain=v1', '--untracked-files=all'])) {
      await git(record.cwd, ['add', '-A', '--', '.'])
      await git(record.cwd, ['commit', '-m', `Complete ${record.agent} session changes`])
    }
    return git(record.cwd, ['rev-parse', 'HEAD'])
  }

  async pinDelivery(record: AgentWorktreeRecord, commit: string): Promise<void> {
    if (commit === record.baseCommit || record.automation?.deliveryCommit === commit) return
    // A retained integration describes an older delivery and must remain paired
    // with that commit until publish can safely inspect and replace it.
    if (record.automation?.integrationPath || record.automation?.integrationBranch) return
    await this.update(record, { phase: 'queued', deliveryCommit: commit })
  }

  async deliver(record: AgentWorktreeRecord, repositoryPath: string): Promise<void> {
    await this.publish(record, repositoryPath, await this.snapshot(record))
  }

  async deliverCommit(record: AgentWorktreeRecord, repositoryPath: string, commit: string): Promise<void> {
    await this.publish(record, repositoryPath, commit)
  }

  async publish(record: AgentWorktreeRecord, repositoryPath: string, commit: string): Promise<void> {
    if (this.active.has(record.id)) {
      // Commits on a session branch are cumulative, so only the newest queued delivery matters.
      this.queued.set(record.id, { record, repositoryPath, commit })
      return
    }
    this.active.add(record.id)
    try {
      let delivery: { record: AgentWorktreeRecord; repositoryPath: string; commit: string } | undefined = { record, repositoryPath, commit }
      while (delivery) {
        await this.runPinned(delivery.record, delivery.repositoryPath, delivery.commit)
        delivery = this.queued.get(record.id)
        this.queued.delete(record.id)
      }
    } finally {
      this.active.delete(record.id)
      this.queued.delete(record.id)
    }
  }

  async resume(record: AgentWorktreeRecord, repositoryPath: string): Promise<void> {
    const status = record.automation
    if (!status || this.active.has(record.id)) return
    if (status.phase === 'blocked' && status.retryWhenClean && record.targetBranch) {
      const target = (await listGitWorktrees(repositoryPath)).find((candidate) => candidate.branch === record.targetBranch)
      if (target && await git(target.path, ['status', '--porcelain=v1', '--untracked-files=all'])) return
    } else if (status.phase !== 'queued' && status.phase !== 'integrating') return
    await this.publish(record, repositoryPath, status.deliveryCommit)
  }

  private async update(record: AgentWorktreeRecord, patch: Partial<AgentWorktreeAutomationStatus> & {
    phase: AgentWorktreeAutomationStatus['phase']
    deliveryCommit: string
  }): Promise<void> {
    const next = { ...record.automation, ...patch } as AgentWorktreeAutomationStatus
    record.automation = next
    await this.options.update(record, next)
  }

  private async runPinned(record: AgentWorktreeRecord, repositoryPath: string, deliveryCommit: string): Promise<void> {
    try {
      if (deliveryCommit === record.baseCommit) return
      const status = record.automation
      if (status?.phase === 'merged' && status.deliveryCommit === deliveryCommit) return
      if (!record.targetBranch) throw new Error('The project was opened on a detached HEAD and has no target branch')
      if (status?.deliveryCommit !== deliveryCommit || !status
        || !(status.phase === 'queued' || status.phase === 'integrating' || (status.phase === 'blocked' && status.retryWhenClean))) {
        if (status?.deliveryCommit !== deliveryCommit && status?.integrationBranch && status.integrationPath) {
          if (status.phase !== 'merged' && (!status.integrationCommit || !await this.discardIntegration(
            repositoryPath, status.integrationPath, status.integrationBranch, status.integrationCommit,
          ))) throw new Error('The previous integration contains changes and was retained for recovery')
        }
        await this.update(record, {
          phase: 'queued', deliveryCommit,
          ...(status?.deliveryCommit !== deliveryCommit ? {
            integrationBranch: undefined,
            integrationPath: undefined,
            integrationCommit: undefined,
            baselineCommit: undefined,
            verifiedCommit: undefined,
          } : {}),
        })
      }
      const common = await git(repositoryPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
      const key = `${resolve(common)}\0${record.targetBranch}`
      const pending = this.targets.get(key) ?? Promise.resolve()
      const next = pending.catch(() => undefined).then(() => this.integrate(record, repositoryPath, record.targetBranch!, deliveryCommit))
      this.targets.set(key, next)
      try { await next } finally { if (this.targets.get(key) === next) this.targets.delete(key) }
    } catch (error) {
      await this.update(record, {
        phase: 'blocked',
        // Never associate a retained worktree with a newer, unprocessed delivery.
        deliveryCommit: record.automation?.integrationPath ? record.automation.deliveryCommit : deliveryCommit,
        reason: (error instanceof Error ? error.message : String(error)).slice(0, 500),
      })
    }
  }

  private hooks(record: AgentWorktreeRecord, deliveryCommit: string): SessionIntegrationHooks {
    return {
      prepared: async (integration) => {
        await this.update(record, {
          phase: 'integrating', deliveryCommit,
          integrationBranch: integration.integrationBranch,
          integrationPath: integration.integrationPath,
          baselineCommit: integration.baselineCommit,
          integrationCommit: integration.integratedCommit,
          verifiedCommit: undefined,
          reason: undefined,
          conflictedPaths: undefined,
          retryWhenClean: undefined,
        })
      },
      verified: async (integratedCommit) => {
        await this.update(record, { phase: 'integrating', deliveryCommit, verifiedCommit: integratedCommit })
      },
    }
  }

  private async integrate(record: AgentWorktreeRecord, repositoryPath: string, targetBranch: string, deliveryCommit: string): Promise<void> {
    const alreadyMerged = await runWorktreeGit(repositoryPath, ['merge-base', '--is-ancestor', deliveryCommit, `refs/heads/${targetBranch}`], {
      timeoutMs: 30_000, maxBytes: 64 * 1024,
    })
    if (alreadyMerged.code === 0 && !alreadyMerged.timedOut && !alreadyMerged.outputExceeded) {
      const integratedCommit = await git(repositoryPath, ['rev-parse', `refs/heads/${targetBranch}`])
      await this.update(record, { phase: 'merged', deliveryCommit, integratedCommit })
      return
    }
    const status = record.automation
    if (status?.deliveryCommit === deliveryCommit && status.integrationBranch && status.integrationPath && status.baselineCommit) {
      if (!status.integrationCommit) throw new Error('The retained integration has no recorded commit and was preserved for recovery')
      const retained = await this.resumeRetained(record, repositoryPath, targetBranch, deliveryCommit, {
        integrationBranch: status.integrationBranch,
        integrationPath: status.integrationPath,
        baselineCommit: status.baselineCommit,
        integrationCommit: status.integrationCommit,
        verifiedCommit: status.verifiedCommit,
      })
      if (retained?.status === 'target_advanced') {
        if (!status.integrationCommit || retained.integratedCommit !== status.integrationCommit
          || !await this.discardIntegration(repositoryPath, retained.integrationPath, retained.integrationBranch, status.integrationCommit)) {
          await this.settle(record, repositoryPath, retained, deliveryCommit)
          return
        }
      } else if (retained) {
        await this.settle(record, repositoryPath, retained, deliveryCommit)
        return
      }
    }
    await this.update(record, { phase: 'integrating', deliveryCommit })
    const delivery = { sessionId: record.id, worktreePath: record.cwd, branch: record.branch, commit: deliveryCommit }
    const managedRoot = await projectWorktreeDirectory(await git(repositoryPath, ['rev-parse', '--show-toplevel']))
    const verify = this.options.verify ?? verifyProject
    const hooks = this.hooks(record, deliveryCommit)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await this.update(record, {
        phase: 'integrating', deliveryCommit,
        integrationBranch: undefined,
        integrationPath: undefined,
        baselineCommit: undefined,
        integrationCommit: undefined,
        verifiedCommit: undefined,
        reason: undefined,
        conflictedPaths: undefined,
        retryWhenClean: undefined,
      })
      const result = await integrateSessionWorktrees({
        repositoryPath, targetBranch, integrationId: randomUUID(), managedRoot, deliveries: [delivery],
        verify: (cwd) => verify(cwd, repositoryPath, record.baseCommit),
        resolveConflict: this.options.startResolver ? (path, files, delivery) => this.options.startResolver!(record, path, files, delivery) : undefined,
        hooks,
      })
      if (result.status === 'target_advanced' && attempt < 2) {
        if (!await this.discardIntegration(repositoryPath, result.integrationPath, result.integrationBranch, result.integratedCommit)) {
          await this.settle(record, repositoryPath, result, deliveryCommit)
          return
        }
        continue
      }
      await this.settle(record, repositoryPath, result, deliveryCommit)
      return
    }
  }

  private async resumeRetained(
    record: AgentWorktreeRecord,
    repositoryPath: string,
    targetBranch: string,
    deliveryCommit: string,
    retained: { integrationBranch: string; integrationPath: string; baselineCommit: string; integrationCommit: string; verifiedCommit?: string },
  ): Promise<SessionIntegrationResult | undefined> {
    const verify = this.options.verify ?? verifyProject
    return continueSessionIntegration({
      repositoryPath, targetBranch,
      integrationBranch: retained.integrationBranch,
      integrationPath: retained.integrationPath,
      baselineCommit: retained.baselineCommit,
      includedCommits: [deliveryCommit],
      expectedCommit: retained.integrationCommit,
      verifiedCommit: retained.verifiedCommit,
      verify: (cwd) => verify(cwd, repositoryPath, record.baseCommit),
      hooks: this.hooks(record, deliveryCommit),
    })
  }

  private async settle(record: AgentWorktreeRecord, repositoryPath: string, result: SessionIntegrationResult, deliveryCommit: string): Promise<void> {
    if (result.status === 'completed') {
      await this.update(record, {
        phase: 'merged', deliveryCommit,
        integrationBranch: result.integrationBranch,
        integrationPath: result.integrationPath,
        baselineCommit: result.baselineCommit,
        integratedCommit: result.integratedCommit,
        reason: undefined,
        conflictedPaths: undefined,
        retryWhenClean: undefined,
      })
      await this.discardIntegration(repositoryPath, result.integrationPath, result.integrationBranch, result.integratedCommit)
      return
    }
    await this.update(record, {
      phase: 'blocked', deliveryCommit,
      integrationBranch: result.integrationBranch,
      integrationPath: result.integrationPath,
      integrationCommit: result.status === 'conflict' ? undefined : result.integratedCommit,
      baselineCommit: result.baselineCommit,
      reason: result.status === 'conflict' ? 'Conflicts could not be resolved automatically' : result.reason,
      conflictedPaths: result.status === 'conflict' ? result.conflictedPaths : undefined,
      retryWhenClean: result.status === 'target_dirty' || undefined,
      ...(result.status === 'target_dirty' ? {} : { verifiedCommit: undefined }),
    })
  }

  private async discardIntegration(repositoryPath: string, integrationPath: string, integrationBranch: string, expectedCommit: string): Promise<boolean> {
    return (async () => {
      const repositoryRoot = await git(repositoryPath, ['rev-parse', '--show-toplevel'])
      const managedRoot = await projectWorktreeDirectory(repositoryRoot)
      return discardSessionIntegration({ repositoryPath, managedRoot, integrationPath, integrationBranch, expectedCommit })
    })().catch(() => false)
  }
}
