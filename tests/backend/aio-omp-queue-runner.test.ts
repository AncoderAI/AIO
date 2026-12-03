import { expect, it, vi } from 'vitest'
import type { OmpHeadlessExecution } from '../../research/tauri-spike/cli-plugins/omp/headless'
import { runOmpQueueTask } from '../../research/tauri-spike/cli-plugins/omp/queue-runner'

const runtime = { runtimeId: 'omp-runtime', harness: 'omp' as const, cwd: 'D:\\worktree', isStreaming: true }

function execution(done: Promise<unknown>, startError?: Error) {
  return {
    start: vi.fn(async () => {
      if (startError) throw startError
      return { runtime, done }
    }),
    cancel: vi.fn(async () => true),
  } as unknown as OmpHeadlessExecution
}

const task = (signal = new AbortController().signal) => ({
  cwd: runtime.cwd, prompt: 'Inspect PTC', model: 'fixture', environment: { AIO_BOT_CAPABILITY: 'secret' }, signal,
})

it('returns the final OMP text through the unattended RPC result', async () => {
  const omp = execution(Promise.resolve({
    outcome: { kind: 'success', runtime: { ...runtime, isStreaming: false }, subagentTraces: [] },
    text: 'AIO status: completed\nVerified PTC',
  }))
  await expect(runOmpQueueTask(omp, task())).resolves.toBe('AIO status: completed\nVerified PTC')
  expect(omp.start).toHaveBeenCalledWith(runtime.cwd, 'Inspect PTC', undefined, 'fixture', undefined, { AIO_BOT_CAPABILITY: 'secret' })
})

it('preserves an OMP database startup error without changing the database path', async () => {
  const error = new Error('SQLiteError: Database C:\\isolated\\agent.db: unable to open database file (SQLITE_CANTOPEN)')
  const omp = execution(Promise.resolve(undefined), error)
  await expect(runOmpQueueTask(omp, task())).rejects.toThrow('SQLITE_CANTOPEN')
  expect(omp.cancel).not.toHaveBeenCalled()
})

it('preserves a bounded native failure and routes cancellation through OMP RPC', async () => {
  let finish!: (value: unknown) => void
  const done = new Promise(resolve => { finish = resolve })
  const omp = execution(done)
  const controller = new AbortController()
  const pending = runOmpQueueTask(omp, task(controller.signal))
  await vi.waitFor(() => expect(omp.start).toHaveBeenCalledOnce())
  controller.abort()
  await vi.waitFor(() => expect(omp.cancel).toHaveBeenCalledWith('omp-runtime'))
  finish({ outcome: { kind: 'cancelled', message: 'OMP request cancelled', subagentTraces: [] }, text: '' })
  await expect(pending).rejects.toThrow('OMP request cancelled')
})
