import { randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import type { SessionMetadata, SessionMetadataReader } from '../../../../electron/main/sessions/metadata'
import { isRecord } from '../../../../electron/main/validation'

const MAX_BYTES = 4 * 1024 * 1024
const MAX_ENTRIES = 2_000
type Entry = { key: string; metadata: SessionMetadata }

function fingerprint(stats: Stats): string {
  // Rebuild titles cached before prediction suffixes were stripped from OMP prompts.
  return ['v2', stats.dev, stats.ino, stats.birthtimeMs, stats.ctimeMs, stats.mtimeMs, stats.size].join(':')
}

function validEntry(value: unknown): value is Entry {
  if (!isRecord(value) || typeof value.key !== 'string' || !isRecord(value.metadata)) return false
  const row = value.metadata
  return [row.id, row.filePath, row.projectPath, row.title, row.createdAt, row.updatedAt, row.status]
    .every((field) => typeof field === 'string') && Number.isInteger(row.depth)
}

export function createOmpMetadataCache(file: string, source: SessionMetadataReader) {
  const entries = new Map<string, Entry>()
  let loaded: Promise<void> | undefined
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  let writes = Promise.resolve()
  let dirty = false

  async function load(): Promise<void> {
    try {
      const info = await lstat(file)
      if (!info.isFile() || info.size > MAX_BYTES) return
      const data: unknown = JSON.parse(await readFile(file, 'utf8'))
      if (!isRecord(data) || data.version !== 1 || !Array.isArray(data.entries)
        || data.entries.length > MAX_ENTRIES) return
      for (const entry of data.entries) {
        if (validEntry(entry)) entries.set(entry.metadata.filePath, entry)
      }
    } catch { /* Rebuild absent or invalid cache data from the session files. */ }
  }

  function flush(): Promise<void> {
    clearTimeout(saveTimer)
    saveTimer = undefined
    if (!dirty) return writes
    dirty = false
    const data = JSON.stringify({ version: 1, entries: [...entries.values()] })
    if (Buffer.byteLength(data) > MAX_BYTES) return writes
    writes = writes.then(async () => {
      const temporary = file + '.' + randomUUID() + '.tmp'
      try {
        await writeFile(temporary, data, { flag: 'wx', mode: 0o600 })
        await rename(temporary, file)
      } catch { await unlink(temporary).catch(() => undefined) }
    })
    return writes
  }

  const read: SessionMetadataReader = async (path, knownStat) => {
    await (loaded ??= load())
    const before = knownStat ?? await stat(path)
    const key = fingerprint(before)
    const entry = entries.get(path)
    if (entry?.key === key) return { ...entry.metadata }
    const metadata = await source(path, before)
    const after = await stat(path).catch(() => undefined)
    if (after && fingerprint(after) === key && metadata.filePath === path) {
      entries.delete(path)
      entries.set(path, { key, metadata: { ...metadata } })
      if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!)
      dirty = true
      if (!saveTimer) {
        saveTimer = setTimeout(() => { void flush() }, 300)
        saveTimer.unref()
      }
    }
    return metadata
  }

  return { read, flush }
}
