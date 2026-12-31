import { parentPort } from 'node:worker_threads'
import { syncProjectMemory } from './project-memory-files'
import { projectMemory } from './project-memory'

export function serveMemoryWorker() {
  parentPort?.on('message', ({ db, owner, query }: { db: string; owner: string; query?: Record<string, unknown> }) => {
    try {
      parentPort?.postMessage(query ? projectMemory(db, owner, query) : syncProjectMemory(db, owner))
    } catch (error) {
      parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) })
    }
  })
}
