import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodingActivityHistoryService, type ActivityProject, type CodingActivityHistorySources } from './activity-history'
import type { CodingCliLaunchPathSummary } from './launch-ledger'

const roots: string[] = []

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'aio-activity-history-'))
  roots.push(root)
  return root
}

function project(id: string, path: string): ActivityProject {
  return { id, name: id, folders: [path], primaryFolder: path }
}

function summary(pathId: number, agent: CodingCliLaunchPathSummary['agent'], cwd: string, diskBytes: number | null = null): CodingCliLaunchPathSummary {
  return { pathId, agent, cwd, launchCount: 1, firstStartedAt: 1, lastStartedAt: 1, diskBytes, sizeUpdatedAt: diskBytes === null ? null : 1 }
}

function sources(
  root: string,
  overrides: Partial<CodingActivityHistorySources> & Pick<CodingActivityHistorySources, 'projects' | 'launchPaths'>,
): CodingActivityHistorySources {
  return {
    terminalRestores: () => [],
    updateCwdDiskBytes: async () => undefined,
    codingSessionsPath: join(root, 'missing-coding-sessions.json'),
    ...overrides,
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('CodingActivityHistoryService', () => {
  it('lists ledger and lightweight legacy AIO paths before any directory scan', async () => {
    const root = temporaryRoot()
    const cwd = join(root, 'project')
    mkdirSync(cwd)
    const confirmed = { id: 'confirmed', nativeId: 'native-1', provider: 'codex', cwd, status: 'idle', messages: [], revision: 1 }
    const unconfirmed = { id: 'failed', provider: 'claude', cwd, status: 'failed', messages: [], revision: 1 }
    const codingSessionsPath = join(root, 'coding-sessions.json')
    writeFileSync(codingSessionsPath, JSON.stringify([confirmed, unconfirmed]))
    const updateCwdDiskBytes = vi.fn(async () => undefined)
    const service = new CodingActivityHistoryService(sources(root, {
      projects: async () => [project('project', cwd)],
      launchPaths: async () => [summary(1, 'omp', cwd, 42)],
      terminalRestores: () => [{ id: 'restore-id', agent: 'claude', cwd }],
      updateCwdDiskBytes,
      codingSessionsPath,
    }))

    await expect(service.list()).resolves.toEqual([{
      projectId: 'project',
      projectName: 'project',
      projectPath: cwd,
      entries: [
        { agent: 'claude', cwd, bytes: null, launchCount: null },
        { agent: 'codex', cwd, bytes: null, launchCount: null },
        { agent: 'omp', cwd, bytes: 42, launchCount: 1 },
      ],
    }])
    expect(updateCwdDiskBytes).not.toHaveBeenCalled()
  })

  it('refreshes one known cwd as the complete workspace size and shares it across CLIs', async () => {
    const root = temporaryRoot()
    const cwd = join(root, 'project')
    const nested = join(cwd, '.hidden-dir')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(cwd, '.hidden'), '12345')
    writeFileSync(join(nested, 'nested.bin'), '1234567')
    const outside = join(root, 'outside.bin')
    writeFileSync(outside, 'must-not-count')
    try { symlinkSync(outside, join(cwd, 'outside-link')) } catch { /* Windows may deny symlink creation. */ }
    const summaries = [summary(1, 'codex', cwd), summary(2, 'claude', cwd), summary(3, 'omp', cwd)]
    const updates: Array<[string, number | null]> = []
    const service = new CodingActivityHistoryService(sources(root, {
      projects: async () => [project('project', cwd)],
      launchPaths: async () => summaries,
      updateCwdDiskBytes: async (path, bytes) => {
        updates.push([path, bytes])
        for (const item of summaries) item.diskBytes = bytes
      },
    }))

    await expect(service.refresh(cwd)).resolves.toBe(12)
    expect(updates).toEqual([[cwd, 12]])
    expect((await service.list())[0].entries).toEqual([
      { agent: 'claude', cwd, bytes: 12, launchCount: 1 },
      { agent: 'codex', cwd, bytes: 12, launchCount: 1 },
      { agent: 'omp', cwd, bytes: 12, launchCount: 1 },
    ])
  })

  it('returns zero for an empty workspace, null for a missing one, and rejects paths without AIO history', async () => {
    const root = temporaryRoot()
    const empty = join(root, 'empty')
    const missing = join(root, 'missing')
    const unrelated = join(root, 'unrelated')
    mkdirSync(empty)
    mkdirSync(unrelated)
    const service = new CodingActivityHistoryService(sources(root, {
      projects: async () => [project('project', root)],
      launchPaths: async () => [summary(1, 'codex', empty), summary(2, 'claude', missing)],
    }))

    await expect(service.refresh(empty)).resolves.toBe(0)
    await expect(service.refresh(missing)).resolves.toBeNull()
    await expect(service.refresh(unrelated)).rejects.toThrow(/no AIO launch history/)
  })

  it('coalesces concurrent refreshes for the same normalized cwd', async () => {
    const root = temporaryRoot()
    const cwd = join(root, 'project')
    mkdirSync(cwd)
    writeFileSync(join(cwd, 'file'), 'data')
    let release!: () => void
    const gate = new Promise<void>((resolveGate) => { release = resolveGate })
    const updateCwdDiskBytes = vi.fn(async () => { await gate })
    const service = new CodingActivityHistoryService(sources(root, {
      projects: async () => [project('project', cwd)],
      launchPaths: async () => [summary(1, 'codex', cwd)],
      updateCwdDiskBytes,
    }))

    const first = service.refresh(cwd)
    const second = service.refresh(join(cwd, '.'))
    release()
    await expect(Promise.all([first, second])).resolves.toEqual([4, 4])
    expect(updateCwdDiskBytes).toHaveBeenCalledTimes(1)
  })

  it('reuses a recent parent scan for an overlapping child workspace', async () => {
    const root = temporaryRoot()
    const parent = join(root, 'parent')
    const child = join(parent, 'child')
    mkdirSync(child, { recursive: true })
    const childFile = join(child, 'file')
    writeFileSync(join(parent, 'parent-file'), '12345')
    writeFileSync(childFile, '1234567')
    const service = new CodingActivityHistoryService(sources(root, {
      projects: async () => [project('parent', parent)],
      launchPaths: async () => [summary(1, 'codex', parent), summary(2, 'claude', child)],
    }))

    await expect(service.refresh(parent)).resolves.toBe(12)
    rmSync(childFile)
    await expect(service.refresh(child)).resolves.toBe(7)
  })
})
