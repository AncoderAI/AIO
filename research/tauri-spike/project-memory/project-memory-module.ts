import { projectMemory } from './project-memory'
import { projectMemoryPrompt } from './project-memory-prompt'
import { memorySettings } from './project-memory-settings'
import { checkMemoryFilePath } from './project-memory-files'
import { syncMemoryFiles } from './project-memory-sync'
import { extractProjectMemory } from './project-memory-extract'
import { workerData } from 'node:worker_threads'
import { serveMemoryWorker } from './project-memory-worker'

export const apiVersion = 1
export const version = '1.1.0'
export { memorySettings }
if (workerData?.aioProjectMemory === true) serveMemoryWorker()

type History = () => Promise<Parameters<typeof extractProjectMemory>[2]>

export async function manageProjectMemory(db: string, projectId: string, request: unknown) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError('Invalid memory request')
  const data = request as Record<string, unknown>
  if (['list', 'search', 'read', 'versions', 'revision', 'deleted'].includes(String(data.action))) {
    return syncMemoryFiles(db, projectId, data)
  }
  if (data.action === 'sync') {
    if (Object.keys(data).length !== 1) throw new TypeError('Unexpected sync options')
    return syncMemoryFiles(db, projectId)
  }
  if ((data.action === 'put' || data.action === 'restore') && typeof data.path === 'string') {
    checkMemoryFilePath(data.path)
  }
  if ((data.action === 'restore' || data.action === 'delete') && !data.expectedVersion) {
    throw new TypeError('Read the current page or history first and provide --expected-version')
  }
  const result = projectMemory(db, projectId, data.action === 'put' ? { expectedVersion: 0, ...data } : data)
  if (['put', 'delete', 'restore'].includes(String(data.action))) {
    try { await syncMemoryFiles(db, projectId) } catch {
      throw new Error('Saved in SQLite. Markdown sync failed. Retry sync before editing files.')
    }
  }
  return result
}

const memoryRefreshes = new Map<string, Promise<void>>()

async function refreshMemory(db: string, owner: string, history?: History) {
  await syncMemoryFiles(db, owner)
  if (!history) return
  const source = await history()
  let changed = false
  try {
    await extractProjectMemory(db, owner, { ...source, onMerge: () => { changed = true } })
  } finally {
    if (changed) await syncMemoryFiles(db, owner)
  }
}

export async function prepareMemory(db: string, owner: string, query: string, session: string,
  resume: string | undefined, history: History | undefined, report: (error: unknown) => void) {
  const manager = !!history
  const settings = memorySettings(db, owner, { action: 'settings' })
  if (!settings.enabled || (!manager && !settings.botBudget)) {
    return projectMemoryPrompt(db, owner, manager, query, session, resume)
  }
  const key = JSON.stringify([db, owner, manager])
  let pending = memoryRefreshes.get(key)
  if (!pending) {
    pending = refreshMemory(db, owner, history)
      .catch(error => report(error))
      .finally(() => memoryRefreshes.delete(key))
    memoryRefreshes.set(key, pending)
  }
  // Slow storage or transcript providers must not hold up a new Bot turn.
  await Promise.race([pending, new Promise<void>(done => setTimeout(done, 200).unref())])
  return projectMemoryPrompt(db, owner, manager, query, session, resume)
}
