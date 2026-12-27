import { Worker } from 'node:worker_threads'
import { syncProjectMemory } from './project-memory-files'
import { projectMemory } from './project-memory'

declare const AIO_MEMORY_BUNDLE: boolean
let worker: Worker | undefined
let pending = Promise.resolve()
let idle: NodeJS.Timeout | undefined

// Serialize manual and automatic writes. Avoid one worker per project and
// release the worker's SQLite and V8 resources after a burst of activity.
export function syncMemoryFiles(db: string, owner: string, query?: Record<string, unknown>): Promise<unknown> {
  const result = pending.then(() => {
    // Source tests have no standalone module to start in a worker.
    if (typeof AIO_MEMORY_BUNDLE === 'undefined') return query ? projectMemory(db, owner, query) : syncProjectMemory(db, owner)
    clearTimeout(idle)
    worker ??= new Worker(__filename, { workerData: { aioProjectMemory: true } })
    const current = worker
    return new Promise<unknown>((resolve, reject) => {
      function finish() {
        current.off('message', receive)
        current.off('error', fail)
        current.off('exit', exit)
      }
      function fail(error: Error) {
        finish()
        worker = undefined
        reject(error)
      }
      function exit() { fail(new Error('Memory worker stopped')) }
      function receive(reply: object | { error: string }) {
        finish()
        idle = setTimeout(() => {
          worker = undefined
          void current.terminate()
        }, 10_000).unref()
        current.unref()
        if ('error' in reply) reject(new Error(String(reply.error)))
        else resolve(reply)
      }
      current.once('message', receive)
      current.once('error', fail)
      current.once('exit', exit)
      current.ref()
      current.postMessage({ db, owner, query })
    })
  })
  pending = result.then(() => {}, () => {})
  return result
}
