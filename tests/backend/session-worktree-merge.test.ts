import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  continueSessionIntegration,
  discardSessionIntegration,
  finalizeSessionIntegration,
  integrateSessionWorktrees,
  type SessionDelivery,
} from '../../research/tauri-spike/worktrees/session-worktree-merge'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout)
  return result.stdout.trim()
}

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'aio-session-merge-'))
  roots.push(root)
  const repositoryPath = join(root, 'repository')
  const managedRoot = join(root, 'integrations')
  mkdirSync(repositoryPath)
  mkdirSync(managedRoot)
  git(repositoryPath, 'init', '-q', '-b', 'main')
  git(repositoryPath, 'config', 'user.name', 'AIO Merge Test')
  git(repositoryPath, 'config', 'user.email', 'test@example.com')
  writeFileSync(join(repositoryPath, 'shared.txt'), 'base\n')
  git(repositoryPath, 'add', 'shared.txt')
  git(repositoryPath, 'commit', '-qm', 'base')
  return { root, repositoryPath, managedRoot, baseline: git(repositoryPath, 'rev-parse', 'HEAD') }
}

const delivery = (
  fixtureRoot: string,
  repositoryPath: string,
  sessionId: string,
  mutate: (path: string) => void,
): SessionDelivery => {
  const branch = `aio/session/${sessionId}`
  const worktreePath = join(fixtureRoot, sessionId)
  git(repositoryPath, 'worktree', 'add', '-q', '-b', branch, worktreePath, 'main')
  mutate(worktreePath)
  git(worktreePath, 'add', '--all')
  git(worktreePath, 'commit', '-qm', `deliver ${sessionId}`)
  return { sessionId, worktreePath, branch, commit: git(worktreePath, 'rev-parse', 'HEAD') }
}

describe('session worktree automatic integration', () => {
  it('journals the allocated integration before creating its worktree', async () => {
    const current = fixture()
    const first = delivery(current.root, current.repositoryPath, 'journal-first', (path) => writeFileSync(join(path, 'first.txt'), 'one\n'))
    let allocatedPath: string | undefined
    await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: 'journal-run',
      managedRoot: current.managedRoot,
      deliveries: [first],
      hooks: {
        allocated: async ({ integrationPath }) => {
          allocatedPath = integrationPath
          expect(() => readFileSync(join(integrationPath, '.git'))).toThrow()
        },
      },
      verify: async () => undefined,
    })
    expect(allocatedPath).toBe(join(current.managedRoot, 'journal-run'))
  }, 30_000)

  it('merges completed session branches in an isolated worktree, verifies, and advances a clean target', async () => {
    const current = fixture()
    const first = delivery(current.root, current.repositoryPath, 'first', (path) => writeFileSync(join(path, 'first.txt'), 'one\n'))
    const second = delivery(current.root, current.repositoryPath, 'second', (path) => writeFileSync(join(path, 'second.txt'), 'two\n'))

    const result = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: 'successful-run',
      managedRoot: current.managedRoot,
      deliveries: [first, second],
      verify: async (path) => {
        expect(readFileSync(join(path, 'first.txt'), 'utf8').replaceAll('\r\n', '\n')).toBe('one\n')
        expect(readFileSync(join(path, 'second.txt'), 'utf8').replaceAll('\r\n', '\n')).toBe('two\n')
      },
    })

    expect(result.status).toBe('completed')
    if (result.status !== 'completed') throw new Error(`Unexpected integration status: ${result.status}`)
    expect(git(current.repositoryPath, 'rev-parse', 'main')).not.toBe(current.baseline)
    expect(readFileSync(join(current.repositoryPath, 'first.txt'), 'utf8').replaceAll('\r\n', '\n')).toBe('one\n')
    expect(readFileSync(join(current.repositoryPath, 'second.txt'), 'utf8').replaceAll('\r\n', '\n')).toBe('two\n')
  }, 30_000)

  it('lets a conflict-resolution agent edit files while the core creates and validates the merge commit', async () => {
    const current = fixture()
    const first = delivery(current.root, current.repositoryPath, 'agent-first', (path) => writeFileSync(join(path, 'shared.txt'), 'first\n'))
    const second = delivery(current.root, current.repositoryPath, 'agent-second', (path) => writeFileSync(join(path, 'shared.txt'), 'second\n'))
    const observed: string[][] = []
    const result = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: 'agent-resolution',
      managedRoot: current.managedRoot,
      deliveries: [first, second],
      resolveConflict: async (path, conflicts, candidate) => {
        observed.push([...conflicts])
        expect(candidate.commit).toBe(second.commit)
        writeFileSync(join(path, 'shared.txt'), 'agent resolved\n')
      },
      verify: async (path) => expect(readFileSync(join(path, 'shared.txt'), 'utf8')).toContain('agent resolved'),
    })
    expect(result.status).toBe('completed')
    expect(observed).toEqual([['shared.txt']])
    const parents = git(current.repositoryPath, 'rev-list', '--parents', '-n', '1', second.commit).split(' ')
    expect(parents).toHaveLength(2)
    expect(git(current.repositoryPath, 'log', '--merges', '--format=%P', 'main').split(/\r?\n/).some((line) => line.includes(second.commit))).toBe(true)
  }, 30_000)

  it('preserves leading spaces in the first NUL-delimited conflict path through staging', async () => {
    const current = fixture()
    const filename = '  conflict.txt'
    const first = delivery(current.root, current.repositoryPath, 'space-first', (path) => writeFileSync(join(path, filename), 'first\n'))
    const second = delivery(current.root, current.repositoryPath, 'space-second', (path) => writeFileSync(join(path, filename), 'second\n'))
    const observed: string[][] = []
    const result = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: 'space-resolution',
      managedRoot: current.managedRoot,
      deliveries: [first, second],
      resolveConflict: async (path, conflicts) => {
        observed.push([...conflicts])
        writeFileSync(join(path, filename), 'resolved\n')
      },
      verify: async () => undefined,
    })
    expect(observed).toEqual([[filename]])
    expect(result.status).toBe('completed')
    expect(git(current.repositoryPath, 'show', `main:${filename}`)).toBe('resolved')
  }, 180_000)

  it('retains a conflicted integration for an agent and leaves the target untouched', async () => {
    const current = fixture()
    const first = delivery(current.root, current.repositoryPath, 'first-conflict', (path) => writeFileSync(join(path, 'shared.txt'), 'first\n'))
    const second = delivery(current.root, current.repositoryPath, 'second-conflict', (path) => writeFileSync(join(path, 'shared.txt'), 'second\n'))

    const result = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: 'conflicted-run',
      managedRoot: current.managedRoot,
      deliveries: [first, second],
      verify: async () => { throw new Error('verification must not run before conflicts are resolved') },
    })

    expect(result.status).toBe('conflict')
    if (result.status !== 'conflict') return
    expect(result.conflictedPaths).toEqual(['shared.txt'])
    expect(git(current.repositoryPath, 'rev-parse', 'main')).toBe(current.baseline)
    expect(readFileSync(join(current.repositoryPath, 'shared.txt'), 'utf8')).toBe('base\n')

    writeFileSync(join(result.integrationPath, 'shared.txt'), 'resolved\n')
    git(result.integrationPath, 'add', 'shared.txt')
    git(result.integrationPath, 'commit', '-qm', 'resolve integration conflict')
    const completed = await finalizeSessionIntegration({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationBranch: result.integrationBranch,
      integrationPath: result.integrationPath,
      baselineCommit: result.baselineCommit,
      includedCommits: result.includedCommits,
      verify: async (path) => expect(readFileSync(join(path, 'shared.txt'), 'utf8')).toBe('resolved\n'),
    })
    expect(completed.status).toBe('completed')
    expect(readFileSync(join(current.repositoryPath, 'shared.txt'), 'utf8').replaceAll('\r\n', '\n')).toBe('resolved\n')
  }, 30_000)

  it('keeps verification failures isolated from the target branch', async () => {
    const current = fixture()
    const candidate = delivery(current.root, current.repositoryPath, 'verification', (path) => writeFileSync(join(path, 'candidate.txt'), 'candidate\n'))
    const result = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: 'failed-verification',
      managedRoot: current.managedRoot,
      deliveries: [candidate],
      verify: async () => { throw new Error('test suite failed') },
    })
    expect(result.status).toBe('verification_failed')
    expect(result.status === 'verification_failed' && result.reason).toContain('test suite failed')
    expect(git(current.repositoryPath, 'rev-parse', 'main')).toBe(current.baseline)
  }, 30_000)

  it('keeps a retained integration when it has user changes', async () => {
    const current = fixture()
    const candidate = delivery(current.root, current.repositoryPath, 'protected-retained', (path) => writeFileSync(join(path, 'candidate.txt'), 'candidate\n'))
    const result = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: '11111111-1111-4111-8111-111111111111',
      managedRoot: current.managedRoot,
      deliveries: [candidate],
      verify: async () => { throw new Error('retain') },
    })
    if (result.status !== 'verification_failed') throw new Error(`Unexpected status ${result.status}`)
    writeFileSync(join(result.integrationPath, 'notes.txt'), 'keep me\n')

    expect(await discardSessionIntegration({
      repositoryPath: current.repositoryPath,
      managedRoot: current.managedRoot,
      integrationBranch: result.integrationBranch,
      integrationPath: result.integrationPath,
      expectedCommit: result.integratedCommit,
    })).toBe(false)
    expect(readFileSync(join(result.integrationPath, 'notes.txt'), 'utf8')).toBe('keep me\n')
  }, 30_000)

  it.each(['assume-unchanged', 'skip-worktree'])('keeps integration files hidden by %s', async flag => {
    const current = fixture()
    const candidate = delivery(current.root, current.repositoryPath, `hidden-${flag}`, path => {
      writeFileSync(join(path, 'candidate.txt'), 'candidate\n')
    })
    const result = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: flag === 'assume-unchanged'
        ? '33333333-3333-4333-8333-333333333333'
        : '44444444-4444-4444-8444-444444444444',
      managedRoot: current.managedRoot,
      deliveries: [candidate],
      verify: async () => { throw new Error('retain') },
    })
    if (result.status !== 'verification_failed') throw new Error(`Unexpected status ${result.status}`)
    git(result.integrationPath, 'update-index', `--${flag}`, 'candidate.txt')
    writeFileSync(join(result.integrationPath, 'candidate.txt'), 'local data\n')
    expect(await discardSessionIntegration({
      repositoryPath: current.repositoryPath,
      managedRoot: current.managedRoot,
      integrationBranch: result.integrationBranch,
      integrationPath: result.integrationPath,
      expectedCommit: result.integratedCommit,
    })).toBe(false)
    expect(readFileSync(join(result.integrationPath, 'candidate.txt'), 'utf8')).toBe('local data\n')
  }, 30_000)

  it('keeps ignored recovery files and integrations outside the managed root', async () => {
    const current = fixture()
    const candidate = delivery(current.root, current.repositoryPath, 'ignored-retained', (path) => writeFileSync(join(path, 'candidate.txt'), 'candidate\n'))
    const result = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: '22222222-2222-4222-8222-222222222222',
      managedRoot: current.managedRoot,
      deliveries: [candidate],
      verify: async () => { throw new Error('retain') },
    })
    if (result.status !== 'verification_failed') throw new Error(`Unexpected status ${result.status}`)
    writeFileSync(join(result.integrationPath, '.gitignore'), '*.recovery\n')
    git(result.integrationPath, 'add', '.gitignore')
    git(result.integrationPath, 'commit', '-qm', 'ignore recovery files')
    const expectedCommit = git(result.integrationPath, 'rev-parse', 'HEAD')
    writeFileSync(join(result.integrationPath, 'notes.recovery'), 'keep me\n')

    expect(await discardSessionIntegration({
      repositoryPath: current.repositoryPath,
      managedRoot: current.managedRoot,
      integrationBranch: result.integrationBranch,
      integrationPath: result.integrationPath,
      expectedCommit,
    })).toBe(false)
    expect(readFileSync(join(result.integrationPath, 'notes.recovery'), 'utf8')).toBe('keep me\n')
    expect(await discardSessionIntegration({
      repositoryPath: current.repositoryPath,
      managedRoot: join(current.root, 'different-root'),
      integrationBranch: result.integrationBranch,
      integrationPath: result.integrationPath,
      expectedCommit,
    })).toBe(false)
  }, 30_000)

  it('rejects a verifier that changes files or commits after inspecting the integration', async () => {
    const current = fixture()
    const candidate = delivery(current.root, current.repositoryPath, 'mutating-verifier', (path) => writeFileSync(join(path, 'candidate.txt'), 'candidate\n'))
    const result = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: 'mutating-verifier',
      managedRoot: current.managedRoot,
      deliveries: [candidate],
      verify: async (path) => { writeFileSync(join(path, 'verification-output.txt'), 'must not land\n') },
    })
    expect(result).toMatchObject({ status: 'verification_failed', reason: 'Verification modified the integration commit or worktree' })
    expect(git(current.repositoryPath, 'rev-parse', 'main')).toBe(current.baseline)
  }, 30_000)

  it('refuses stale verification when the target advances during integration', async () => {
    const current = fixture()
    const candidate = delivery(current.root, current.repositoryPath, 'stale', (path) => writeFileSync(join(path, 'candidate.txt'), 'candidate\n'))
    const result = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: 'target-advanced',
      managedRoot: current.managedRoot,
      deliveries: [candidate],
      verify: async () => {
        writeFileSync(join(current.repositoryPath, 'advanced.txt'), 'advanced\n')
        git(current.repositoryPath, 'add', 'advanced.txt')
        git(current.repositoryPath, 'commit', '-qm', 'advance target')
      },
    })
    expect(result.status).toBe('target_advanced')
    expect(git(current.repositoryPath, 'rev-parse', 'main')).not.toBe(current.baseline)
    expect(git(current.repositoryPath, 'log', '-1', '--format=%s')).toBe('advance target')
  }, 30_000)

  it('does not touch a dirty checked-out target', async () => {
    const current = fixture()
    const candidate = delivery(current.root, current.repositoryPath, 'dirty-target', (path) => writeFileSync(join(path, 'candidate.txt'), 'candidate\n'))
    const result = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: 'dirty-target',
      managedRoot: current.managedRoot,
      deliveries: [candidate],
      verify: async () => { writeFileSync(join(current.repositoryPath, 'local.txt'), 'uncommitted\n') },
    })
    expect(result.status).toBe('target_dirty')
    expect(git(current.repositoryPath, 'rev-parse', 'main')).toBe(current.baseline)
    expect(readFileSync(join(current.repositoryPath, 'local.txt'), 'utf8')).toBe('uncommitted\n')
  }, 30_000)

  it('does not overwrite an ignored target file with a delivered tracked file', async () => {
    const current = fixture()
    writeFileSync(join(current.repositoryPath, '.gitignore'), 'settings.local\n')
    git(current.repositoryPath, 'add', '.gitignore')
    git(current.repositoryPath, 'commit', '-qm', 'ignore local settings')
    current.baseline = git(current.repositoryPath, 'rev-parse', 'HEAD')
    writeFileSync(join(current.repositoryPath, 'settings.local'), 'owner local settings\n')
    const candidate = delivery(current.root, current.repositoryPath, 'ignored-target', (path) => {
      writeFileSync(join(path, 'settings.local'), 'delivered settings\n')
      git(path, 'add', '-f', 'settings.local')
    })
    const result = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: 'ignored-target',
      managedRoot: current.managedRoot,
      deliveries: [candidate],
      verify: async () => undefined,
    })
    expect(result).toMatchObject({ status: 'target_dirty' })
    expect(readFileSync(join(current.repositoryPath, 'settings.local'), 'utf8')).toBe('owner local settings\n')
    expect(git(current.repositoryPath, 'rev-parse', 'main')).toBe(current.baseline)
  }, 30_000)

  it.each(['assume-unchanged', 'skip-worktree'])('does not touch target edits hidden by %s', async flag => {
    const current = fixture()
    const candidate = delivery(current.root, current.repositoryPath, `hidden-target-${flag}`, (path) => {
      writeFileSync(join(path, 'candidate.txt'), 'candidate\n')
    })
    git(current.repositoryPath, 'update-index', `--${flag}`, 'shared.txt')
    writeFileSync(join(current.repositoryPath, 'shared.txt'), 'owner local edit\n')
    const result = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: flag === 'assume-unchanged' ? 'hidden-assume-target' : 'hidden-skip-target',
      managedRoot: current.managedRoot,
      deliveries: [candidate],
      verify: async () => undefined,
    })
    expect(result).toMatchObject({ status: 'target_dirty' })
    expect(readFileSync(join(current.repositoryPath, 'shared.txt'), 'utf8')).toBe('owner local edit\n')
    expect(git(current.repositoryPath, 'rev-parse', 'main')).toBe(current.baseline)
  }, 30_000)

  it('serializes integrations for the same target branch', async () => {
    const current = fixture()
    const candidate = delivery(current.root, current.repositoryPath, 'serialized', (path) => writeFileSync(join(path, 'candidate.txt'), 'candidate\n'))
    let releaseVerification!: () => void
    const verificationStarted = new Promise<void>((resolve) => { releaseVerification = resolve })
    let signalStarted!: () => void
    const started = new Promise<void>((resolve) => { signalStarted = resolve })
    const first = integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: 'serialized-one',
      managedRoot: current.managedRoot,
      deliveries: [candidate],
      verify: async () => { signalStarted(); await verificationStarted },
    })
    await started
    await expect(integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: 'serialized-two',
      managedRoot: current.managedRoot,
      deliveries: [candidate],
      verify: async () => undefined,
    })).rejects.toThrow(/already updating main/)
    releaseVerification()
    await expect(first).resolves.toMatchObject({ status: 'completed' })
  }, 30_000)

  it('rejects uncommitted session work so delivered changes cannot be silently omitted', async () => {
    const current = fixture()
    const candidate = delivery(current.root, current.repositoryPath, 'dirty-session', (path) => writeFileSync(join(path, 'candidate.txt'), 'candidate\n'))
    writeFileSync(join(candidate.worktreePath, 'forgotten.txt'), 'not committed\n')
    await expect(integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: 'dirty-session',
      managedRoot: current.managedRoot,
      deliveries: [candidate],
      verify: async () => undefined,
    })).rejects.toThrow(/has uncommitted changes/)
    expect(git(current.repositoryPath, 'rev-parse', 'main')).toBe(current.baseline)
  }, 30_000)

  it('resumes a retained integration and skips verification for an already verified commit', async () => {
    const current = fixture()
    const candidate = delivery(current.root, current.repositoryPath, 'retained', (path) => writeFileSync(join(path, 'candidate.txt'), 'candidate\n'))
    let verified = ''
    const first = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: 'retained-attempt',
      managedRoot: current.managedRoot,
      deliveries: [candidate],
      verify: async () => { writeFileSync(join(current.repositoryPath, 'local.txt'), 'dirty\n') },
      hooks: { verified: async (commit) => { verified = commit } },
    })
    expect(first.status).toBe('target_dirty')
    expect(verified).toBe(git(first.integrationPath, 'rev-parse', 'HEAD'))
    rmSync(join(current.repositoryPath, 'local.txt'))

    const verify = vi.fn(async () => { throw new Error('verification must be reused') })
    const resumed = await continueSessionIntegration({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationBranch: first.integrationBranch,
      integrationPath: first.integrationPath,
      baselineCommit: first.baselineCommit,
      includedCommits: first.includedCommits,
      expectedCommit: verified,
      verifiedCommit: verified,
      verify,
    })
    expect(resumed?.status).toBe('completed')
    expect(verify).not.toHaveBeenCalled()
    expect(readFileSync(join(current.repositoryPath, 'candidate.txt'), 'utf8').replaceAll('\r\n', '\n')).toBe('candidate\n')
  }, 30_000)

  it('blocks target landing and integration cleanup during unfinished Git operations', async () => {
    const current = fixture()
    const candidate = delivery(current.root, current.repositoryPath, 'operation', (path) => writeFileSync(join(path, 'candidate.txt'), 'candidate\n'))
    const result = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: '11111111-1111-4111-8111-111111111111',
      managedRoot: current.managedRoot,
      deliveries: [candidate],
      verify: async () => {
        writeFileSync(resolve(current.repositoryPath, git(current.repositoryPath, 'rev-parse', '--git-path', 'MERGE_HEAD')), current.baseline)
      },
    })
    expect(result).toMatchObject({ status: 'target_dirty', reason: expect.stringContaining('unfinished Git operation') })
    if (result.status !== 'target_dirty') throw new Error(`Unexpected status ${result.status}`)
    expect(git(current.repositoryPath, 'status', '--porcelain')).toBe('')
    const integrationMarker = resolve(result.integrationPath, git(result.integrationPath, 'rev-parse', '--git-path', 'MERGE_HEAD'))
    writeFileSync(integrationMarker, result.integratedCommit)
    const cleanup = () => discardSessionIntegration({
      repositoryPath: current.repositoryPath,
      managedRoot: current.managedRoot,
      integrationBranch: result.integrationBranch,
      integrationPath: result.integrationPath,
      expectedCommit: result.integratedCommit,
    })
    expect(await cleanup()).toBe(false)
    expect(readFileSync(integrationMarker, 'utf8')).toBe(result.integratedCommit)
    rmSync(integrationMarker)
    expect(await cleanup()).toBe(true)
  }, 30_000)

  it('ignores a retained integration that is no longer linked to its branch', async () => {
    const current = fixture()
    const candidate = delivery(current.root, current.repositoryPath, 'missing-retained', (path) => writeFileSync(join(path, 'candidate.txt'), 'candidate\n'))
    expect(await continueSessionIntegration({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationBranch: 'aio/integration/missing',
      integrationPath: join(current.managedRoot, 'missing'),
      baselineCommit: current.baseline,
      includedCommits: [candidate.commit],
      expectedCommit: candidate.commit,
      verify: async () => undefined,
    })).toBeUndefined()
  }, 30_000)

  it('does not resume when the retained integration commit changed', async () => {
    const current = fixture()
    const candidate = delivery(current.root, current.repositoryPath, 'changed-retained', (path) => writeFileSync(join(path, 'candidate.txt'), 'candidate\n'))
    const first = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: 'changed-retained',
      managedRoot: current.managedRoot,
      deliveries: [candidate],
      verify: async () => { writeFileSync(join(current.repositoryPath, 'local.txt'), 'dirty\n') },
    })
    if (first.status !== 'target_dirty') throw new Error(`Unexpected status ${first.status}`)
    rmSync(join(current.repositoryPath, 'local.txt'))
    writeFileSync(join(first.integrationPath, 'manual.txt'), 'manual\n')
    git(first.integrationPath, 'add', 'manual.txt')
    git(first.integrationPath, 'commit', '-qm', 'manual integration change')

    await expect(continueSessionIntegration({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationBranch: first.integrationBranch,
      integrationPath: first.integrationPath,
      baselineCommit: first.baselineCommit,
      includedCommits: first.includedCommits,
      expectedCommit: first.integratedCommit,
      verify: async () => undefined,
    })).rejects.toThrow(/commit changed/)
    expect(readFileSync(join(first.integrationPath, 'manual.txt'), 'utf8')).toBe('manual\n')
    expect(git(current.repositoryPath, 'rev-parse', 'main')).toBe(current.baseline)
  }, 30_000)

  it('does not land a retained integration that omits a delivered commit', async () => {
    const current = fixture()
    const candidate = delivery(current.root, current.repositoryPath, 'included', (path) => writeFileSync(join(path, 'candidate.txt'), 'candidate\n'))
    const omitted = delivery(current.root, current.repositoryPath, 'omitted', (path) => writeFileSync(join(path, 'omitted.txt'), 'omitted\n'))
    const first = await integrateSessionWorktrees({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationId: 'missing-delivery',
      managedRoot: current.managedRoot,
      deliveries: [candidate],
      verify: async () => { writeFileSync(join(current.repositoryPath, 'local.txt'), 'dirty\n') },
    })
    if (first.status !== 'target_dirty') throw new Error(`Unexpected status ${first.status}`)
    rmSync(join(current.repositoryPath, 'local.txt'))

    await expect(finalizeSessionIntegration({
      repositoryPath: current.repositoryPath,
      targetBranch: 'main',
      integrationBranch: first.integrationBranch,
      integrationPath: first.integrationPath,
      baselineCommit: first.baselineCommit,
      includedCommits: [candidate.commit, omitted.commit],
      verify: async () => undefined,
    })).rejects.toThrow(/no longer contains delivered commit/)
    expect(git(current.repositoryPath, 'rev-parse', 'main')).toBe(current.baseline)
  }, 30_000)
})
