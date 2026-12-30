import { type ChildProcess, spawn } from 'node:child_process'
import type { UsageQuery, UsageResult } from '../../src/types/usage'
import { isDefaultUsageView } from './usage/snapshot'

type Job = { resolve(result: UsageResult): void; reject(error: Error): void }
export type UsageReply = { id: number } & ({ result: UsageResult } | { error: string })

export function createUsageWorker(entry: string, idleMs = 10_000) {
  let child: ChildProcess | undefined
  let idle: NodeJS.Timeout | undefined
  let sequence = 0
  let closed = false
  const pending = new Map<number, Job>()
  const defaultRefreshes = new Map<number, Promise<UsageResult>>()

  function stop(worker: ChildProcess, error: Error) {
    if (worker !== child) return
    child = undefined
    clearTimeout(idle)
    for (const job of pending.values()) job.reject(error)
    pending.clear()
    if (worker.exitCode === null && worker.signalCode === null) worker.kill()
  }

  function start() {
    // usage/index.ts reads both absolute paths from argv[2..3].
    const worker = spawn(process.execPath, [
      ...process.execArgv, '--max-old-space-size=128', entry, ...process.argv.slice(2, 4), '--usage-worker',
    ], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      windowsHide: true,
    })
    child = worker
    worker.on('error', (error) => stop(worker, error))
    worker.once('disconnect', () => stop(worker, new Error('Usage worker disconnected')))
    worker.once('exit', (code, signal) => stop(worker, new Error(`Usage worker exited (${signal ?? code})`)))
    worker.on('message', (reply: UsageReply) => {
      if (worker !== child) return
      const job = pending.get(reply.id)
      if (!job) return
      pending.delete(reply.id)
      if ('error' in reply) job.reject(new Error(reply.error))
      else job.resolve(reply.result)
      if (!pending.size) idle = setTimeout(() => stop(worker, new Error('Usage worker idle')), idleMs).unref()
    })
    return worker
  }

  return {
    async query(query?: UsageQuery, scope?: import('./project-bot/usage').UsageScope) {
      if (closed) throw new Error('Workbench closed')
      const pageSize = !scope && query?.refresh && isDefaultUsageView(query) ? query.pageSize ?? 50 : undefined
      if (pageSize !== undefined) {
        const inFlight = defaultRefreshes.get(pageSize)
        if (inFlight) return inFlight
      }
      clearTimeout(idle)
      const worker = child ?? start()
      const id = ++sequence
      const task = new Promise<UsageResult>((resolve, reject) => {
        pending.set(id, { resolve, reject })
        try {
          worker.send({ id, query, scope }, (error) => {
            if (error) stop(worker, error)
          })
        } catch (error) {
          stop(worker, error as Error)
        }
      })
      if (pageSize === undefined) return task
      const refresh = task.finally(() => defaultRefreshes.delete(pageSize))
      defaultRefreshes.set(pageSize, refresh)
      return refresh
    },
    close() {
      closed = true
      if (child) stop(child, new Error('Workbench closed'))
    },
  }
}
