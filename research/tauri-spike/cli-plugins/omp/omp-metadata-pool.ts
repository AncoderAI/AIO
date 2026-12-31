import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { SessionMetadata, SessionMetadataReader } from '../../../../electron/main/sessions/metadata'

interface Job {
  resolve(metadata: SessionMetadata): void
  reject(error: Error): void
}

interface ReaderWorker {
  worker: Worker
  jobs: Map<number, Job>
}

export function createOmpMetadataPool(fallback: SessionMetadataReader) {
  const workers = new Set<ReaderWorker>()
  const size = Math.min(3, Math.max(1, availableParallelism() - 1))
  let sequence = 0
  let unavailable = false

  function start(): ReaderWorker {
    const worker = new Worker(join(__dirname, 'omp-metadata-worker.cjs'))
    const entry: ReaderWorker = { worker, jobs: new Map() }
    workers.add(entry)
    const fail = (error: Error) => {
      if (!workers.delete(entry)) return
      unavailable = true
      for (const job of entry.jobs.values()) job.reject(error)
      entry.jobs.clear()
    }
    worker.on('error', fail)
    worker.on('exit', () => fail(new Error('OMP metadata worker exited')))
    worker.on('message', (reply: { id: number; metadata?: SessionMetadata; error?: string }) => {
      const job = entry.jobs.get(reply.id)
      if (!job) return
      entry.jobs.delete(reply.id)
      if (!entry.jobs.size) worker.unref()
      if (reply.metadata) job.resolve(reply.metadata)
      else job.reject(new Error(reply.error ?? 'OMP metadata unavailable'))
    })
    worker.unref()
    return entry
  }

  const read: SessionMetadataReader = async (path, stats) => {
    if (size === 1 || unavailable) return fallback(path, stats)
    try {
      const leastBusy = [...workers].reduce<ReaderWorker | undefined>(
        (best, candidate) => !best || candidate.jobs.size < best.jobs.size ? candidate : best,
        undefined,
      )
      const entry = !leastBusy || (leastBusy.jobs.size && workers.size < size) ? start() : leastBusy
      return await new Promise<SessionMetadata>((resolve, reject) => {
        const id = ++sequence
        entry.jobs.set(id, { resolve, reject })
        entry.worker.ref()
        try { entry.worker.postMessage({ id, path }) }
        catch (error) {
          entry.jobs.delete(id)
          if (!entry.jobs.size) entry.worker.unref()
          reject(error)
        }
      })
    } catch {
      return fallback(path, stats)
    }
  }

  return {
    read,
    async close() {
      unavailable = true
      await Promise.all([...workers].map(({ worker }) => worker.terminate()))
    },
  }
}
