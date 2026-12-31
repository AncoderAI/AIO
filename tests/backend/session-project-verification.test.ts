import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { runVerifyCommand } from '../../electron/main/long-run/verify'
import { verifyProject } from '../../research/tauri-spike/worktrees/session-worktree-automation'

vi.mock('../../electron/main/long-run/verify', async (original) => ({
  ...await original<typeof import('../../electron/main/long-run/verify')>(),
  runVerifyCommand: vi.fn(async () => ({ ok: false, output: 'test failure' })),
}))

it.each([
  ['Cargo.toml', ['cargo', 'test']],
  ['go.mod', ['go', 'test', './...']],
  ['pytest.ini', ['pytest']],
  ['Makefile', ['make', 'check']],
] as const)('blocks delivery when verification fails for %s', async (marker, argv) => {
  const cwd = await mkdtemp(join(tmpdir(), 'aio-verify-'))
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=AIO', '-c', 'user.email=test@example.org', ...args,
  ], { cwd, encoding: 'utf8' }).trim()
  try {
    git('init', '-q')
    git('commit', '--allow-empty', '-qm', 'session start')
    const base = git('rev-parse', 'HEAD')
    await writeFile(join(cwd, marker), marker === 'Makefile' ? 'check:\n' : '')
    git('add', '.')
    git('commit', '-qm', 'baseline')
    git('commit', '--allow-empty', '-qm', 'delivery')
    await expect(verifyProject(cwd, cwd, base)).rejects.toThrow('test failure')
    expect(runVerifyCommand).toHaveBeenLastCalledWith(cwd, argv, expect.any(Number))
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}, 30_000)
