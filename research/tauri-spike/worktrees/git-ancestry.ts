import type { ProcessResult } from '../../../electron/main/process-utils'

export class GitCheckUnavailableError extends Error {
  constructor(reason: 'spawn' | 'timeout' | 'overflow' | 'exit' | 'signal', code: number | undefined, attempts: number, durationMs: number) {
    super(`[GIT_CHECK_UNAVAILABLE] Git ancestry check failed (${reason}, code=${code ?? 'unknown'}, attempts=${attempts}, durationMs=${durationMs})`)
    this.name = 'GitCheckUnavailableError'
  }
}

export async function assertGitAncestor(
  base: string,
  head: string,
  mismatchMessage: string,
  run: (args: string[]) => Promise<ProcessResult>,
): Promise<void> {
  const start = performance.now()
  for (let attempt = 1; ; attempt++) {
    let result: ProcessResult | undefined
    try {
      result = await run(['merge-base', '--is-ancestor', base, head])
    } catch {
      // Spawn errors can contain private paths and command arguments.
      result = undefined
    }
    const reason = !result ? 'spawn'
      : result.outputExceeded ? 'overflow'
      : result.timedOut ? 'timeout'
      : result.signal ? 'signal'
      : 'exit'
    if (reason === 'exit') {
      if (result?.code === 0) return
      if (result?.code === 1) throw new Error(mismatchMessage)
    }
    if (attempt === 2 || reason === 'overflow') {
      throw new GitCheckUnavailableError(reason, result?.code, attempt, Math.round(performance.now() - start))
    }
  }
}
