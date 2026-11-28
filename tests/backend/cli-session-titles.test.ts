import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { discoverNativeTaskTitles, readClaudeTaskTitle } from '../../electron/main/cli-session-titles'

const roots: string[] = []
const FILETIME_EPOCH = 116_444_736_000_000_000n

function filetime(milliseconds: number): string {
  return (BigInt(milliseconds) * 10_000n + FILETIME_EPOCH).toString()
}

function sessions(): string {
  const root = mkdtempSync(join(tmpdir(), 'aio-claude-titles-'))
  roots.push(root)
  return root
}

function writeSession(root: string, pid: number, startedAtMs: number, overrides: Record<string, unknown> = {}): void {
  writeFileSync(join(root, `${pid}.json`), JSON.stringify({
    pid,
    procStart: filetime(startedAtMs),
    kind: 'interactive',
    entrypoint: 'cli',
    name: 'Repair terminal process cleanup',
    nameSource: 'auto',
    ...overrides,
  }))
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('native CLI task titles', () => {
  it('returns a bounded trusted Claude task title for the exact process identity', async () => {
    const root = sessions()
    writeSession(root, 42, 1_795_500_000_123)

    await expect(readClaudeTaskTitle(root, 42, 1_795_500_000_123)).resolves.toBe('Repair terminal process cleanup')
  })

  it('rejects stale PID metadata, derived workspace names, and unsupported agents', async () => {
    const root = sessions()
    writeSession(root, 43, 1_795_500_000_123)
    writeSession(root, 44, 1_795_500_000_123, { name: 'project-b9', nameSource: 'derived' })

    await expect(readClaudeTaskTitle(root, 43, 1_795_500_001_123)).resolves.toBeUndefined()
    await expect(readClaudeTaskTitle(root, 44, 1_795_500_000_123)).resolves.toBeUndefined()
    await expect(discoverNativeTaskTitles([{ agent: 'omp', pid: 43, startedAtMs: 1_795_500_000_123 }])).resolves.toEqual(new Map())
  })

  it('does not follow a PID file outside the bounded sessions directory', async () => {
    const root = sessions()
    const outside = sessions()
    writeSession(outside, 45, 1_795_500_000_123)
    try {
      symlinkSync(join(outside, '45.json'), join(root, '45.json'), 'file')
    } catch {
      // Windows installations without symlink privileges cannot exercise this
      // branch, while production still performs both realpath boundary checks.
      return
    }

    await expect(readClaudeTaskTitle(root, 45, 1_795_500_000_123)).resolves.toBeUndefined()
  })

  it('rejects oversized and malformed metadata', async () => {
    const root = sessions()
    writeFileSync(join(root, '46.json'), '{')
    writeFileSync(join(root, '47.json'), JSON.stringify({ padding: 'x'.repeat(65 * 1024) }))
    mkdirSync(join(root, '48.json'))

    await expect(readClaudeTaskTitle(root, 46, 1_795_500_000_123)).resolves.toBeUndefined()
    await expect(readClaudeTaskTitle(root, 47, 1_795_500_000_123)).resolves.toBeUndefined()
    await expect(readClaudeTaskTitle(root, 48, 1_795_500_000_123)).resolves.toBeUndefined()
  })
})
