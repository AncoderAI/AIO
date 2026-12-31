import { randomUUID } from 'node:crypto'
import { access, lstat, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { listGitWorktrees, runWorktreeGit } from '../../../electron/main/git'
import { detectVerifyCommand } from '../../../electron/main/long-run/detect-verify'
import { parseVerifyCommand, runVerifyCommand } from '../../../electron/main/long-run/verify'
import type { AgentWorktreeAutomationStatus, AgentWorktreeRecord } from '../../../src/types/api'
import { projectWorktreeDirectory } from './project-worktree-directory'
import { createVerificationScratch } from './verification-scratch'
import { hasGitOperation, hasProtectedIndexEntries } from './worktree-removal-safety'
import {
  continueSessionIntegration, discardSessionIntegration, integrateSessionWorktrees,
  type SessionDelivery, type SessionIntegrationHooks, type SessionIntegrationResult,
} from './session-worktree-merge'

interface AutomationOptions {
  reload?(projectId: string): Promise<AgentWorktreeRecord | undefined>
  scratchRoot?: string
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

// A clean status can still hide files that --no-overwrite-ignore will reject.
// Only inspect paths the retained merge would add, including rename destinations.
async function hasCheckoutCollision(cwd: string, commit: string): Promise<boolean> {
  const result = await runWorktreeGit(cwd, [
    'diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', 'HEAD', commit, '--',
  ], { timeoutMs: 30_000, maxBytes: 4 * 1024 * 1024 })
  if (result.code !== 0 || result.timedOut || result.outputExceeded) return true
  const directories = new Set<string>()
  const absent = new Set<string>()
  for (const path of result.stdout.split('\0')) {
    if (!path) continue
    const parts = path.split('/')
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/')
      if (absent.has(prefix)) break
      if (directories.has(prefix)) continue
      const entry = await lstat(join(cwd, prefix)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return undefined
      })
      if (!entry) {
        absent.add(prefix)
        break
      }
      if (!entry.isDirectory()) {
        // A tracked file can legitimately become a directory in this delivery.
        if (i === parts.length || !await git(cwd, ['ls-files', '--', `:(literal)${prefix}`])) return true
        absent.add(prefix)
        break
      }
      directories.add(prefix)
      if (i === parts.length && await git(cwd, ['ls-files', '--others', '--', `:(literal)${prefix}`])) return true
    }
  }
  return false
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

export async function verifyProject(cwd: string, repo: string, _sessionBase: string): Promise<void> {
  // The first parent of the integration merge is the target tip at delivery time.
  const baseCommit = await git(cwd, ['rev-parse', 'HEAD^1'])
  if (!await git(repo, ['ls-tree', '--name-only', baseCommit, '--', 'package.json'])) {
    // Check only the changes introduced by this merge against the target tip.
    await git(cwd, ['diff', '--check', 'HEAD^1', 'HEAD', '--'])
    const markers = ['Cargo.toml', 'go.mod', 'pyproject.toml', 'pytest.ini', 'tox.ini', 'Makefile', 'makefile']
    const original = await git(repo, ['ls-tree', '--name-only', baseCommit, '--', ...markers])
    const current = await git(cwd, ['ls-tree', '--name-only', 'HEAD', '--', ...markers, 'package.json'])
    if (original !== current) throw new Error('Project verification configuration changed. Review the integration before merging.')
    if (!original) return
    const detected = await detectVerifyCommand(cwd)
    // The owner checkout may be on a different branch when resuming after restart.
    const files = original.split('\n')
    const source = files.includes('Cargo.toml') ? 'cargo' : files.includes('go.mod') ? 'go'
      : files.some(name => name.toLowerCase() !== 'makefile') ? 'python' : 'make'
    if (!detected && source === 'make') {
      await git(cwd, ['diff', '--exit-code', baseCommit, 'HEAD', '--', 'Makefile', 'makefile'])
      return
    }
    if (!detected || detected.source !== source) {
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

// A verifier can create ignored files (node_modules, target, etc.). Keep them
// outside the integration checkout, where ignored files may belong to the user.
async function verifySnapshot(
  integration: string, repository: string, base: string, verify: NonNullable<AutomationOptions['verify']>,
  scratchRoot = join(tmpdir(), 'aio-delivery-checks'),
): Promise<void> {
  const commit = await git(integration, ['rev-parse', 'HEAD'])
  const directory = await createVerificationScratch(scratchRoot)
  const scratch = join(directory, 'checkout')
  try {
    await git(integration, ['clone', '--quiet', '--shared', '--no-checkout', '--', integration, scratch])
    await git(scratch, ['checkout', '--quiet', '--detach', commit])
    await verify(scratch, repository, base)
    if (await git(scratch, ['rev-parse', 'HEAD']) !== commit
      || await hasProtectedIndexEntries(scratch)
      || await git(scratch, ['status', '--porcelain=v1', '--untracked-files=all'])) {
      throw new Error('Verification modified the checked revision')
    }
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

export class SessionWorktreeAutomation {
  private closing = false
  private readonly deliveryPins = new Map<string, {
    record: AgentWorktreeRecord
    tail: Promise<void>
    cleanup?: ReturnType<typeof setTimeout>
  }>()
  private readonly active = new Map<string, {
    record: AgentWorktreeRecord
    done: Promise<void>
    accepting: Promise<void>
    queued?: string
  }>()
  private readonly pendingPins = new Set<Promise<void>>()
  private readonly targets = new Map<string, Promise<void>>()

  constructor(private readonly options: AutomationOptions) {}

  isRunning(id: string): boolean {
    return this.active.has(id)
  }

  /** Stops new delivery admission while persisted work remains restartable. */
  closeAdmission(): void {
    this.closing = true
  }

  /** Waits for work already admitted before shutdown. Durable state remains restartable on timeout. */
  async drain(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs)
    while (this.active.size || this.pendingPins.size || this.targets.size) {
      const pending = [
        ...[...this.active.values()].map(({ done }) => done.catch(() => undefined)),
        ...[...this.pendingPins].map((pin) => pin.catch(() => undefined)),
        ...[...this.targets.values()].map((target) => target.catch(() => undefined)),
      ]
      if (!pending.length) return true
      const remaining = deadline - Date.now()
      if (remaining <= 0) return false
      let timer: ReturnType<typeof setTimeout> | undefined
      const timedOut = await Promise.race([
        Promise.all(pending).then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), remaining)
        }),
      ])
      if (timer) clearTimeout(timer)
      if (timedOut) return false
    }
    return true
  }

  async snapshot(record: AgentWorktreeRecord): Promise<string> {
    if (await git(record.cwd, ['branch', '--show-current']) !== record.branch) throw new Error('The session worktree is on a different branch')
    if (await git(record.cwd, ['status', '--porcelain=v1', '--untracked-files=all'])) {
      await git(record.cwd, ['add', '-A', '--', '.'])
      await git(record.cwd, ['commit', '-m', `Complete ${record.agent} session changes`])
    }
    return git(record.cwd, ['rev-parse', 'HEAD'])
  }

  async pinDelivery(input: AgentWorktreeRecord, commit: string): Promise<void> {
    if (this.closing) throw new Error('Worktree delivery is closing and will resume after restart')
    let state = this.deliveryPins.get(input.id)
    const firstPin = !state
    if (!state) {
      state = { record: this.active.get(input.id)?.record ?? input, tail: Promise.resolve() }
      this.deliveryPins.set(input.id, state)
    }
    if (state.cleanup) clearTimeout(state.cleanup)
    const pinState = state
    const operation = pinState.tail.then(async () => {
      const record = pinState.record
      if (firstPin && this.options.reload) {
        const latest = await this.options.reload(record.projectId)
        if (!latest || latest.id !== record.id || latest.cwd !== record.cwd || latest.branch !== record.branch) {
          throw new Error('Session worktree identity changed before delivery')
        }
        record.automation = latest.automation
        record.baseCommit = latest.baseCommit
        record.targetBranch = latest.targetBranch
      }
      await this.pinDeliveryNow(record, commit)
    })
    this.pendingPins.add(operation)
    // A rejected stale/divergent pin must not poison later valid completions.
    state.tail = operation.catch(() => undefined)
    try { await operation }
    finally {
      this.pendingPins.delete(operation)
      this.scheduleDeliveryPinCleanup(input.id, pinState)
    }
  }

  private scheduleDeliveryPinCleanup(id: string, state: NonNullable<ReturnType<typeof this.deliveryPins.get>>): void {
    if (state.cleanup) clearTimeout(state.cleanup)
    const tail = state.tail
    // A preceding pin can finish while a later pin is still queued on `tail`.
    // Arm cleanup only after that exact chain settles, then leave one event-loop
    // turn for the immediate publish call to claim the authoritative record.
    void tail.finally(() => {
      if (this.deliveryPins.get(id) !== state || state.tail !== tail || this.active.has(id)) return
      state.cleanup = setTimeout(() => {
        if (this.deliveryPins.get(id) === state && state.tail === tail && !this.active.has(id)) {
          this.deliveryPins.delete(id)
        }
      })
      state.cleanup.unref?.()
    })
  }

  private async pinDeliveryNow(record: AgentWorktreeRecord, commit: string): Promise<void> {
    if (commit === record.baseCommit || record.automation?.pendingDeliveryCommit === commit) return
    const status = record.automation
    const current = status?.pendingDeliveryCommit ?? status?.deliveryCommit
    if (current === commit || (current && await this.contains(record.cwd, commit, current))) return
    if (current && !await this.contains(record.cwd, current, commit)) {
      throw new Error('Concurrent deliveries are not on the same session history')
    }
    if (status && (status.phase === 'integrating' || status.integrationPath || status.integrationBranch || status.phase === 'merged')) {
      await this.update(record, { phase: status.phase, deliveryCommit: status.deliveryCommit, pendingDeliveryCommit: commit })
      return
    }
    await this.update(record, { phase: 'queued', deliveryCommit: commit, pendingDeliveryCommit: undefined })
  }

  async deliver(record: AgentWorktreeRecord, repositoryPath: string): Promise<void> {
    if (this.closing) throw new Error('Worktree delivery is closing and will resume after restart')
    await this.publish(record, repositoryPath, await this.snapshot(record))
  }

  async deliverCommit(record: AgentWorktreeRecord, repositoryPath: string, commit: string): Promise<void> {
    if (this.closing) throw new Error('Worktree delivery is closing and will resume after restart')
    await this.publish(record, repositoryPath, commit)
  }

  async publish(record: AgentWorktreeRecord, repositoryPath: string, commit: string): Promise<void> {
    if (this.closing) throw new Error('Worktree delivery is closing and will resume after restart')
    const running = this.active.get(record.id)
    if (!running) return this.start(record, repositoryPath, commit)
    const accepted = running.accepting.then(async () => {
      const pending = running.record.automation?.pendingDeliveryCommit
      const current = running.queued
        ?? pending
        ?? running.record.automation?.deliveryCommit
      if (current === commit) {
        if (!running.queued && pending === commit) running.queued = commit
        return
      }
      if (current && await this.contains(repositoryPath, commit, current)) return
      if (current && !await this.contains(repositoryPath, current, commit)) {
        throw new Error('Concurrent deliveries are not on the same session history')
      }
      // Persist the accepted delivery before exposing it to the in-memory queue.
      await this.pinDelivery(running.record, commit)
      running.queued = commit
    })
    // One rejected publication must not prevent later valid deliveries.
    running.accepting = accepted.catch(() => undefined)
    await accepted
    await running.done
  }

  async resume(record: AgentWorktreeRecord, repositoryPath: string): Promise<void> {
    if (this.closing) return
    if (!this.active.has(record.id)) await this.start(record, repositoryPath)
  }

  private start(record: AgentWorktreeRecord, repositoryPath: string, commit?: string): Promise<void> {
    const canonical = this.deliveryPins.get(record.id)?.record ?? record
    const running = {
      record: canonical,
      done: Promise.resolve(),
      accepting: Promise.resolve(),
      queued: undefined as string | undefined,
    }
    this.active.set(record.id, running)
    running.done = (async () => {
      try {
        if (commit) {
          await this.pinDelivery(canonical, commit)
          const selected = canonical.automation?.pendingDeliveryCommit
            ?? canonical.automation?.deliveryCommit
            ?? commit
          await this.runPinned(canonical, repositoryPath, selected)
        }
        else await this.resumePinned(canonical, repositoryPath)
        while (true) {
          const accepting = running.accepting
          await accepting
          if (accepting !== running.accepting) continue
          const next = running.queued
          if (!next) break
          running.queued = undefined
          await this.runPinned(canonical, repositoryPath, next)
        }
      } finally {
        this.active.delete(record.id)
        const pinState = this.deliveryPins.get(record.id)
        if (pinState) this.scheduleDeliveryPinCleanup(record.id, pinState)
      }
    })()
    return running.done
  }

  private async contains(repositoryPath: string, ancestor: string, descendant: string): Promise<boolean> {
    const result = await runWorktreeGit(repositoryPath, ['merge-base', '--is-ancestor', ancestor, descendant], {
      timeoutMs: 30_000, maxBytes: 64 * 1024,
    })
    if (result.code === 0 && !result.timedOut && !result.outputExceeded) return true
    if (result.code === 1 && !result.timedOut && !result.outputExceeded) return false
    throw new Error('Could not compare concurrent session deliveries: '
      + (result.stderr || result.stdout).trim().slice(-500))
  }

  private async resumePinned(record: AgentWorktreeRecord, repositoryPath: string): Promise<void> {
    await this.cleanupRetained(record, repositoryPath)
    const status = record.automation
    if (!status) return
    if (status.pendingDeliveryCommit) {
      await this.runPinned(record, repositoryPath, status.pendingDeliveryCommit)
      return
    }
    if (status.phase === 'merged') {
      await this.cleanupActiveIntegration(record, repositoryPath)
      const pending = record.automation?.pendingDeliveryCommit
      if (pending) await this.runPinned(record, repositoryPath, pending)
      return
    }
    if (status.phase === 'blocked' && status.retryWhenClean && record.targetBranch) {
      const target = (await listGitWorktrees(repositoryPath)).find((candidate) => candidate.branch === record.targetBranch)
      if (target) {
        if (await hasGitOperation(target.path)
          || await git(target.path, ['status', '--porcelain=v1', '--untracked-files=all'])
          || await hasProtectedIndexEntries(target.path)) return
        if (status.integrationCommit && target.head === status.baselineCommit
          && await hasCheckoutCollision(target.path, status.integrationCommit)) return
      }
    } else if (status.phase !== 'queued' && status.phase !== 'integrating') return
    await this.runPinned(record, repositoryPath, status.deliveryCommit)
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
      if (status?.phase === 'merged' && status.deliveryCommit === deliveryCommit && !status.pendingDeliveryCommit) {
        await this.cleanupActiveIntegration(record, repositoryPath)
        return
      }
      if (!record.targetBranch) throw new Error('The project was opened on a detached HEAD and has no target branch')
      if (status?.deliveryCommit !== deliveryCommit || !status
        || !(status.phase === 'queued' || status.phase === 'integrating' || (status.phase === 'blocked' && status.retryWhenClean))) {
        if (status?.deliveryCommit !== deliveryCommit && status?.integrationBranch && status.integrationPath) {
          const expectedCommit = status.integrationCommit ?? status.baselineCommit
          const discarded = expectedCommit ? await this.discardIntegration(
            repositoryPath, status.integrationPath, status.integrationBranch, expectedCommit,
          ) : false
          if (!discarded) throw new Error('The previous integration contains changes and was preserved for recovery')
        }
        await this.update(record, {
          phase: 'queued', deliveryCommit,
          pendingDeliveryCommit: record.automation?.pendingDeliveryCommit === deliveryCommit ? undefined : record.automation?.pendingDeliveryCommit,
          ...(status?.deliveryCommit !== deliveryCommit ? {
            integrationBranch: undefined,
            integrationPath: undefined,
            integrationCommit: undefined,
            baselineCommit: undefined,
            verifiedCommit: undefined,
          } : {}),
        })
      }
      const targetBranch = record.targetBranch
      if (!targetBranch) throw new Error('The project was opened on a detached HEAD and has no target branch')
      const common = await git(repositoryPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
      const key = `${resolve(common)}\0${targetBranch}`
      const pending = this.targets.get(key) ?? Promise.resolve()
      const next = pending.catch(() => undefined).then(() => this.integrate(record, repositoryPath, targetBranch, deliveryCommit))
      this.targets.set(key, next)
      try { await next } finally { if (this.targets.get(key) === next) this.targets.delete(key) }
    } catch (error) {
      await this.update(record, {
        phase: 'blocked',
        // Never associate a retained worktree with a newer, unprocessed delivery.
        deliveryCommit: record.automation?.integrationPath ? record.automation.deliveryCommit : deliveryCommit,
        pendingDeliveryCommit: record.automation?.integrationPath && record.automation.deliveryCommit !== deliveryCommit
          ? deliveryCommit : record.automation?.pendingDeliveryCommit,
        reason: (error instanceof Error ? error.message : String(error)).slice(0, 500),
      })
    }
  }

  private hooks(record: AgentWorktreeRecord, deliveryCommit: string): SessionIntegrationHooks {
    return {
      allocated: async (integration) => {
        await this.update(record, {
          phase: 'integrating', deliveryCommit,
          integrationBranch: integration.integrationBranch,
          integrationPath: integration.integrationPath,
          baselineCommit: integration.baselineCommit,
          integrationCommit: undefined,
          verifiedCommit: undefined,
        })
      },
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
          pendingDeliveryCommit: record.automation?.pendingDeliveryCommit === deliveryCommit
            ? undefined : record.automation?.pendingDeliveryCommit,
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
      await this.cleanupActiveIntegration(record, repositoryPath)
      await this.update(record, {
        phase: 'merged', deliveryCommit, integratedCommit,
        pendingDeliveryCommit: record.automation?.pendingDeliveryCommit === deliveryCommit ? undefined : record.automation?.pendingDeliveryCommit,
      })
      return
    }
    const status = record.automation
    if (status?.deliveryCommit === deliveryCommit && status.integrationBranch && status.integrationPath && status.baselineCommit) {
      if (!status.integrationCommit) {
        if (!await this.discardIntegration(repositoryPath, status.integrationPath, status.integrationBranch, status.baselineCommit)) {
          throw new Error('Integration creation was interrupted and its worktree was preserved for recovery')
        }
        await this.update(record, {
          phase: 'integrating', deliveryCommit,
          integrationBranch: undefined, integrationPath: undefined, baselineCommit: undefined,
          integrationCommit: undefined, verifiedCommit: undefined,
        })
      } else {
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
      const startResolver = this.options.startResolver
      const result = await integrateSessionWorktrees({
        repositoryPath, targetBranch, integrationId: randomUUID(), managedRoot, deliveries: [delivery],
        verify: (cwd) => verifySnapshot(cwd, repositoryPath, record.baseCommit, verify, this.options.scratchRoot),
        resolveConflict: startResolver ? (path, files, delivery) => startResolver(record, path, files, delivery) : undefined,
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
      verify: (cwd) => verifySnapshot(cwd, repositoryPath, record.baseCommit, verify, this.options.scratchRoot),
      hooks: this.hooks(record, deliveryCommit),
    })
  }

  private async settle(record: AgentWorktreeRecord, repositoryPath: string, result: SessionIntegrationResult, deliveryCommit: string): Promise<void> {
    if (result.status === 'completed') {
      const discarded = await this.discardIntegration(repositoryPath, result.integrationPath, result.integrationBranch, result.integratedCommit)
      if (!discarded) await this.retainIntegration(record, {
        integrationPath: result.integrationPath, integrationBranch: result.integrationBranch, integrationCommit: result.integratedCommit,
      })
      await this.update(record, {
        phase: 'merged', deliveryCommit,
        integrationBranch: undefined,
        integrationPath: undefined,
        integrationCommit: undefined,
        baselineCommit: undefined,
        verifiedCommit: undefined,
        integratedCommit: result.integratedCommit,
        reason: undefined,
        conflictedPaths: undefined,
        retryWhenClean: undefined,
        pendingDeliveryCommit: record.automation?.pendingDeliveryCommit === deliveryCommit ? undefined : record.automation?.pendingDeliveryCommit,
      })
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

  private async retainIntegration(record: AgentWorktreeRecord, retained: NonNullable<AgentWorktreeAutomationStatus['retainedIntegrations']>[number]): Promise<void> {
    const current = record.automation
    if (!current) return
    const retainedIntegrations = [...(current.retainedIntegrations ?? [])]
    if (!retainedIntegrations.some((entry) => entry.integrationPath === retained.integrationPath)) retainedIntegrations.push(retained)
    await this.update(record, { phase: current.phase, deliveryCommit: current.deliveryCommit, retainedIntegrations })
  }

  private async cleanupRetained(record: AgentWorktreeRecord, repositoryPath: string): Promise<void> {
    const status = record.automation
    if (!status?.retainedIntegrations?.length) return
    const retainedIntegrations = []
    for (const retained of status.retainedIntegrations) {
      if (!await this.discardIntegration(repositoryPath, retained.integrationPath, retained.integrationBranch, retained.integrationCommit)) {
        retainedIntegrations.push(retained)
      }
    }
    if (retainedIntegrations.length !== status.retainedIntegrations.length) {
      await this.update(record, {
        phase: status.phase, deliveryCommit: status.deliveryCommit,
        retainedIntegrations: retainedIntegrations.length ? retainedIntegrations : undefined,
      })
    }
  }

  private async cleanupActiveIntegration(record: AgentWorktreeRecord, repositoryPath: string): Promise<void> {
    const status = record.automation
    if (!status?.integrationPath || !status.integrationBranch) return
    const expectedCommit = status.integrationCommit ?? status.integratedCommit ?? status.baselineCommit
    if (!expectedCommit) return
    if (!await this.discardIntegration(repositoryPath, status.integrationPath, status.integrationBranch, expectedCommit)) {
      await this.retainIntegration(record, {
        integrationPath: status.integrationPath, integrationBranch: status.integrationBranch, integrationCommit: expectedCommit,
      })
    }
    const current = record.automation
    if (!current) return
    await this.update(record, {
      phase: current.phase, deliveryCommit: current.deliveryCommit,
      integrationPath: undefined, integrationBranch: undefined, integrationCommit: undefined,
      baselineCommit: undefined, verifiedCommit: undefined,
    })
  }
}
