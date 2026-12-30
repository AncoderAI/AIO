import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { reviewCommits } from '../../research/tauri-spike/project-bot/review'
import { runSkill } from '../../research/tauri-spike/project-bot/tools'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, mkdtemp: vi.fn(fs.mkdtemp) }
})
vi.mock('../../research/tauri-spike/project-bot/tools', () => ({ runSkill: vi.fn() }))

it('PB18 preserves the other report when one directory fails and includes changes outside the Git subdirectory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aio-review-repair-'))
  try {
    const cwd = await mkdtemp(join(root, 'nested-'))
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
    git('init')
    git('config', 'diff.relative', 'true')
    const commit = async (text: string) => {
      await writeFile(join(root, 'outside.txt'), text)
      git('add', 'outside.txt')
      git('-c', 'user.name=A', '-c', 'user.email=a@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', text)
      return git('rev-parse', 'HEAD')
    }
    const data = { base: await commit('before'), head: await commit('after'), agent: 'claude' }
    vi.mocked(mkdtemp).mockRejectedValueOnce(new Error('directory unavailable'))
    const run = vi.fn(async (_directory: string, _prompt: string) => JSON.stringify({ verdict: 'pass', findings: [] }))
    const signal = new AbortController().signal
    await reviewCommits('p', cwd, data, signal, run)
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][1]).toContain('+after')
    expect(runSkill).toHaveBeenCalledWith('review', expect.objectContaining({
      results: [
        expect.objectContaining({ task: 'one', status: 'failed' }),
        expect.objectContaining({ task: 'two', status: 'completed', verdict: 'pass' }),
      ],
    }), cwd, signal)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
