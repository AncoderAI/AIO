import { describe, expect, it, vi } from 'vitest'

import type { ProcessResult } from '../../electron/main/process-utils'
import { assertGitAncestor, GitCheckUnavailableError } from '../../research/tauri-spike/worktrees/git-ancestry'

function outcome(overrides: Partial<ProcessResult> = {}): ProcessResult {
  return {
    code: 0, signal: null, timedOut: false, outputExceeded: false,
    stdout: 'secret-output', stderr: 'secret-error', stdoutBytes: 13, stderrBytes: 12,
    ...overrides,
  }
}

const check = (run: (args: string[]) => Promise<ProcessResult>) =>
  assertGitAncestor('secret-base', 'secret-head', 'unrelated branch', run)

describe('Git ancestry authorization', () => {
  it('accepts a clean exit 0 after a transient timeout', async () => {
    const run = vi.fn().mockResolvedValueOnce(outcome({ timedOut: true })).mockResolvedValue(outcome())
    await expect(check(run)).resolves.toBeUndefined()
    expect(run).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenCalledWith(['merge-base', '--is-ancestor', 'secret-base', 'secret-head'])
  })

  it('rejects a clean exit 1 immediately with the caller’s mismatch message', async () => {
    const run = vi.fn().mockResolvedValue(outcome({ code: 1 }))
    await expect(check(run)).rejects.toThrow(/^unrelated branch$/)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['timeout', outcome({ code: 1, timedOut: true }), 2],
    ['overflow', outcome({ outputExceeded: true }), 1],
    ['overflow', outcome({ code: 1, timedOut: true, outputExceeded: true }), 1],
    ['signal', outcome({ code: 1, signal: 'SIGTERM' }), 2],
    ['exit', outcome({ code: 128 }), 2],
    ['spawn', undefined, 2],
  ] as const)('fails closed on %s with a bounded diagnostic', async (reason, result, attempts) => {
    const run = result ? vi.fn().mockResolvedValue(result) : vi.fn().mockRejectedValue(new Error('secret-path'))
    const error = await check(run).catch(error => error)
    expect(error).toBeInstanceOf(GitCheckUnavailableError)
    expect(error.message).toMatch(/^\[GIT_CHECK_UNAVAILABLE\]/)
    expect(error.message).toContain(`${reason}, code=${result?.code ?? 'unknown'}, attempts=${attempts}`)
    expect(error.message).toMatch(/durationMs=\d+/)
    expect(error.message).not.toContain('secret')
    expect(error.message.length).toBeLessThan(160)
    expect(run).toHaveBeenCalledTimes(attempts)
  })
})
