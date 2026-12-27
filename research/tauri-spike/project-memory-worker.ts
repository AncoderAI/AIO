import { parentPort } from 'node:worker_threads'
import { syncProjectMemory } from './project-memory-files'

export function serveMemoryWorker() {
  parentPort?.on('message', ({ db, owner }: { db: string; owner: string }) => {
    try {
      parentPort?.postMessage(syncProjectMemory(db, owner))
    } catch (error) {
      parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) })
    }
  })
}
