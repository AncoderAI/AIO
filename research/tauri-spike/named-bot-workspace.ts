import { lstat, realpath, stat } from 'node:fs/promises'
import { resolve } from 'node:path'

import type { AgentWorktreeRecord } from '../../src/types/api'
import { runProcess } from '../../electron/main/process-utils'

export interface NamedBotWorkspaceIdentity {
  version: 1
  kind: 'directory' | 'git'
  realPath: string
  device: string
  inode: string
  birthtimeMs: number
  git?: {
    root: string
    gitDir: string
    commonDir: string
    branch?: string
    detachedHead?: string
  }
  managed?: {
    id: string
    ownerProjectId: string
    projectId: string
    cwd: string
  }
}

export interface NamedBotWorkspaceIdentityOptions {
  authorize(cwd: string, projectId?: string): Promise<string>
  findManaged(projectId: string): Promise<AgentWorktreeRecord | undefined>
}

async function gitValue(cwd: string, args: string[], label: string): Promise<string> {
  const result = await runProcess('git', args, { cwd, timeoutMs: 5_000, maxBytes: 64 * 1024 })
  if (result.code !== 0 || result.timedOut || result.outputExceeded) {
    throw new Error(`${label} failed: ${(result.stderr || result.stdout).trim().slice(-300)}`)
  }
  const value = result.stdout.trim()
  if (!value) throw new Error(`${label} returned no value`)
  return value
}

export async function resolveNamedBotWorkspaceIdentity(
  cwd: string,
  projectId: string | undefined,
  options: NamedBotWorkspaceIdentityOptions,
): Promise<NamedBotWorkspaceIdentity> {
  const authorized = await options.authorize(cwd, projectId)
  const realPath = await realpath(authorized).catch(() => {
    throw new Error('The named Bot task workspace is missing or inaccessible')
  })
  const info = await stat(realPath, { bigint: true }).catch(() => {
    throw new Error('The named Bot task workspace is missing or inaccessible')
  })
  if (!info.isDirectory()) throw new Error('The named Bot task workspace is no longer a directory')
  const identity: NamedBotWorkspaceIdentity = {
    version: 1,
    kind: 'directory',
    realPath,
    device: String(info.dev),
    inode: String(info.ino),
    birthtimeMs: Number(info.birthtimeMs),
  }
  const inside = await runProcess('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: realPath, timeoutMs: 5_000, maxBytes: 64 * 1024,
  }).catch(async () => {
    if (await lstat(resolve(realPath, '.git')).then(() => true, () => false)) {
      throw new Error('The named Bot task workspace Git identity could not be inspected')
    }
    return undefined
  })
  if (inside?.code === 0 && inside.stdout.trim() === 'true') {
    const branchResult = await runProcess('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: realPath, timeoutMs: 5_000, maxBytes: 64 * 1024,
    })
    const branch = branchResult.code === 0 ? branchResult.stdout.trim() : undefined
    const detachedHead = branch ? undefined : await gitValue(realPath, ['rev-parse', 'HEAD'], 'Detached Git HEAD inspection')
    if (!branch && !/^[0-9a-f]{40,64}$/i.test(detachedHead!)) throw new Error('The named Bot task workspace has an invalid detached HEAD')
    identity.kind = 'git'
    identity.git = {
      root: resolve(await gitValue(realPath, ['rev-parse', '--show-toplevel'], 'Git root inspection')),
      gitDir: resolve(await gitValue(realPath, ['rev-parse', '--absolute-git-dir'], 'Git directory inspection')),
      commonDir: resolve(await gitValue(realPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'], 'Git common directory inspection')),
      ...(branch ? { branch } : { detachedHead: detachedHead!.toLowerCase() }),
    }
  } else if (inside && inside.code !== 0 && await lstat(resolve(realPath, '.git')).then(() => true, () => false)) {
    throw new Error('The named Bot task workspace Git identity could not be confirmed')
  }
  const managed = projectId ? await options.findManaged(projectId) : undefined
  if (managed) {
    if (managed.status !== 'ready') throw new Error(`The named Bot task managed worktree is unavailable: ${managed.error ?? managed.status}`)
    if (resolve(managed.cwd) !== resolve(realPath)) throw new Error('The named Bot task managed worktree points to a different directory')
    if (identity.kind !== 'git' || identity.git?.branch !== managed.branch) {
      throw new Error('The named Bot task managed worktree branch does not match its authorization record')
    }
    const head = await gitValue(realPath, ['rev-parse', '--verify', 'HEAD^{commit}'], 'Managed Git HEAD inspection')
    if (head !== managed.baseCommit) {
      const ancestry = await runProcess('git', ['merge-base', '--is-ancestor', managed.baseCommit, head], {
        cwd: realPath, timeoutMs: 5_000, maxBytes: 64 * 1024,
      })
      if (ancestry.code !== 0 || ancestry.timedOut) throw new Error('The managed branch no longer extends its authorized base')
    }
    identity.managed = {
      id: managed.id,
      ownerProjectId: managed.ownerProjectId,
      projectId: managed.projectId,
      cwd: resolve(managed.cwd),
    }
  }
  return identity
}

export async function assertNamedBotWorkspace(expected: NamedBotWorkspaceIdentity, actual: NamedBotWorkspaceIdentity): Promise<void> {
  if (expected.realPath !== actual.realPath) throw new Error('The named Bot task workspace moved to a different path')
  if (expected.device !== actual.device || expected.inode !== actual.inode || expected.birthtimeMs !== actual.birthtimeMs) {
    throw new Error('The named Bot task workspace directory was replaced')
  }
  if (expected.kind !== actual.kind) throw new Error('The named Bot task workspace Git identity changed')
  if (expected.git?.root !== actual.git?.root || expected.git?.gitDir !== actual.git?.gitDir || expected.git?.commonDir !== actual.git?.commonDir) {
    throw new Error('The named Bot task workspace belongs to a different Git checkout')
  }
  if (expected.git?.detachedHead) {
    const current = actual.git?.detachedHead
    if (!current) throw new Error('The named Bot task workspace attached its saved detached checkout to a branch')
    if (current !== expected.git.detachedHead) {
      const ancestry = await runProcess('git', ['merge-base', '--is-ancestor', expected.git.detachedHead, current], {
        cwd: actual.realPath, timeoutMs: 5_000, maxBytes: 64 * 1024,
      })
      if (ancestry.code !== 0) throw new Error('The named Bot task detached HEAD no longer directly extends its saved commit')
    }
  } else if (expected.git?.branch !== actual.git?.branch) {
    throw new Error('The named Bot task workspace changed branches or detached from its saved branch')
  }
  if (JSON.stringify(expected.managed) !== JSON.stringify(actual.managed)) {
    throw new Error('The named Bot task managed worktree identity changed or was revoked')
  }
}
