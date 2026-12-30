import { createHash, randomUUID } from 'node:crypto'
import {
  linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve, toNamespacedPath } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { projectMemory } from './project-memory'

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

export function checkMemoryFilePath(path: string) {
  const device = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i
  if (path.length > 512 || /[\\:*?"<>|\uD800-\uDFFF]/u.test(path) ||
    Array.from(path).some(c => c < ' ' || c === '\x7f') ||
    path.split('/').some(part => !part || part.length > 128 || part !== part.trim() ||
      part.endsWith('.') || device.test(part) || /~\d+(?:\.|$)/.test(part))) {
    throw new Error(`Unsafe memory path: ${path}`)
  }
}

function inspect(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && !stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) {
    throw new Error(`Unsafe link or special file: ${file}`)
  }
  return stat
}

function ensureDirectory(dir: string) {
  const stat = inspect(dir)
  if (!stat) mkdirSync(dir)
  else if (!stat.isDirectory()) throw new Error(`Expected directory: ${dir}`)
}

function replace(file: string, text: string) {
  const temp = join(dirname(file), `.${randomUUID()}.tmp`)
  writeFileSync(temp, text, { flag: 'wx', mode: 0o600 })
  try {
    renameSync(temp, file)
  } catch (error) {
    unlinkSync(temp)
    throw error
  }
}

function loadBaseline(file: string, expected: unknown) {
  const baseline = new Map<string, string>()
  if (!inspect(file)) return baseline
  const json = readFileSync(file, 'utf8')
  const entries = JSON.parse(json)
  if (!Array.isArray(entries)) throw new Error('Invalid memory baseline')
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' ||
      typeof entry[1] !== 'string' || !/^[a-f0-9]{64}$/.test(entry[1]) || baseline.has(entry[0])) {
      throw new Error('Invalid memory baseline')
    }
    checkMemoryFilePath(entry[0])
    baseline.set(entry[0], entry[1])
  }
  // A rebuilt database or a legacy manifest cannot attest to prior deletions.
  if (digest(json) !== expected) baseline.clear()
  return baseline
}

function checkLegacyLock(file: string) {
  if (!inspect(file)) return
  const pid = Number(readFileSync(file, 'utf8'))
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return
  try {
    process.kill(pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
  }
  throw new Error('Project memory locked by legacy sync')
}

function readMarkdown(file: string) {
  const stat = inspect(file)
  if (!stat) return undefined
  if (!stat.isFile() || stat.size > 3 * 65_536) throw new Error(`Invalid Markdown file: ${file}`)
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file))
  if (!text.trim() || text.length > 65_536 || text.includes('\0')) throw new Error(`Invalid Markdown: ${file}`)
  return text
}

function contentHash(content: string | undefined) {
  return content === undefined ? undefined : digest(content)
}

function exportMarkdown(file: string, path: string, local: string | undefined, remote: string | undefined) {
  const backup = join(dirname(file), `.${randomUUID()}.old`)
  const temp = join(dirname(file), `.${randomUUID()}.tmp`)
  const conflict = () => new Error(`Project memory conflict: ${path}`)
  let claimed = false
  let failure: Error | undefined
  if (remote !== undefined) writeFileSync(temp, remote, { flag: 'wx', mode: 0o600 })
  try {
    // Claim the actual directory entry before validating it. Never replace a
    // file created while the name is vacant, even when rolling back.
    if (local !== undefined) {
      renameSync(file, backup)
      claimed = true
      if (readMarkdown(backup) !== local) throw conflict()
    }
    if (remote !== undefined) {
      if (readMarkdown(temp) !== remote) throw conflict()
      linkSync(temp, file)
    } else if (inspect(file)) throw conflict()
  } catch (error) {
    failure = ['EEXIST', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')
      ? conflict() : error instanceof Error ? error : new Error(String(error))
  } finally {
    if (remote !== undefined) unlinkSync(temp)
  }
  if (claimed) {
    if (failure && !lstatSync(file, { throwIfNoEntry: false })) {
      inspect(backup)
      linkSync(backup, file)
    } else if (readMarkdown(backup) !== local) {
      throw new Error(`Project memory conflict: ${path} (saved at ${backup})`, { cause: failure })
    }
    unlinkSync(backup)
  }
  if (failure) throw failure
}

export function syncProjectMemory(dbPath: string, projectId: string): { directory: string } {
  if (typeof projectId !== 'string' || !projectId.trim() || projectId.length > 512 ||
    projectId.includes('\0') || /[\uD800-\uDFFF]/u.test(projectId)) {
    throw new TypeError('Invalid projectId')
  }
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    // Leave schema creation and versioned writes to the memory service.
    if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('project_memory', 'project_memory_history')").get()?.n !== 2) {
      projectMemory(dbPath, projectId, { action: 'list' })
    }
    return syncFiles(db, dbPath, projectId)
  } finally {
    db.close()
  }
}

function syncFiles(db: DatabaseSync, dbPath: string, projectId: string) {
  const root = resolve(dirname(dbPath), 'project-memory')
  const directory = join(root, digest(projectId))
  const manifest = `${directory}.json`
  ensureDirectory(root)
  const lockPath = `${directory}.lock.sqlite`
  for (const suffix of ['', '-journal', '-wal', '-shm']) inspect(lockPath + suffix)
  // SQLite also opens journal paths that can exceed MAX_PATH in deep Windows profiles.
  const lock = new DatabaseSync(toNamespacedPath(lockPath))
  try {
    // Keep the lock independent of the service's own write transactions.
    lock.exec('BEGIN IMMEDIATE')
    checkLegacyLock(`${directory}.lock`)
    db.exec('CREATE TABLE IF NOT EXISTS project_memory_sync (project_id TEXT PRIMARY KEY, manifest_hash TEXT NOT NULL)')
    const expected = db.prepare('SELECT manifest_hash FROM project_memory_sync WHERE project_id = ?')
      .get(projectId)?.manifest_hash
    // Keep completed exports in the same database as the manifest attestation.
    // A NULL hash records a deletion. Rebuilding the database drops both.
    db.exec(`CREATE TABLE IF NOT EXISTS project_memory_exports (
      project_id TEXT NOT NULL, path TEXT NOT NULL, hash TEXT, PRIMARY KEY(project_id, path)
    )`)
    const record = db.prepare('INSERT OR REPLACE INTO project_memory_exports VALUES (?, ?, ?)')
    const pending = db.prepare('SELECT path, hash FROM project_memory_exports WHERE project_id = ?').all(projectId)
    const baseline = loadBaseline(manifest, expected)
    for (const { path, hash } of pending) {
      if (typeof path !== 'string') throw new Error('Invalid memory export')
      checkMemoryFilePath(path)
      if (hash === null) baseline.delete(path)
      else if (typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) baseline.set(path, hash)
      else throw new Error('Invalid memory export')
    }
    function saveBaseline(entries: Map<string, string>) {
      const json = JSON.stringify([...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      replace(manifest, json)
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('INSERT OR REPLACE INTO project_memory_sync(project_id, manifest_hash) VALUES (?, ?)')
          .run(projectId, digest(json))
        db.prepare('DELETE FROM project_memory_exports WHERE project_id = ?').run(projectId)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
    const folders = new Set<string>()
    const names = new Map<string, string>()
    function register(name: string, folder: boolean) {
      const key = name.normalize('NFC').toUpperCase()
      const value = folder ? `${name}/` : name
      const other = names.get(key)
      if (other && other !== value) throw new Error(`Memory path collision: ${other}, ${value}`)
      names.set(key, value)
    }
    const disk = new Map<string, string>()
    const filenames = new Map<string, string>()
    function scan(prefix: string) {
      folders.add(prefix)
      for (const name of readdirSync(join(directory, prefix))) {
        const relative = prefix + name
        const file = join(directory, relative)
        const folder = inspect(file)?.isDirectory() ?? false
        register(relative, folder)
        if (folder) {
          checkMemoryFilePath(relative)
          scan(`${relative}/`)
        } else if (/\.md$/i.test(name)) {
          const path = relative.slice(0, -3)
          checkMemoryFilePath(path)
          filenames.set(path, relative)
          const content = readMarkdown(file)
          if (content === undefined) throw new Error(`File changed during sync: ${file}`)
          disk.set(path, digest(content))
        }
      }
    }
    if (inspect(directory)) scan('')
    // Forget missing subtrees before recreating any parent, even across interrupted exports.
    const originalSize = baseline.size
    for (const path of baseline.keys()) {
      if (!folders.has(path.slice(0, path.lastIndexOf('/') + 1))) baseline.delete(path)
    }
    const stored = new Map<string, string>()
    const rows = db.prepare('SELECT path, content FROM project_memory WHERE project_id = ?')
    for (const { path, content } of rows.iterate(projectId)) {
      if (typeof path !== 'string' || typeof content !== 'string') throw new Error('Invalid project memory')
      checkMemoryFilePath(path)
      if (stored.has(path)) throw new Error('Memory changed during sync')
      stored.set(path, digest(content))
    }

    // Plan the whole merge before applying any writes, including deletions.
    const changes: { path: string, filename: string, importFile: boolean }[] = []
    const next = new Map<string, string>()
    for (const path of new Set([...baseline.keys(), ...stored.keys(), ...disk.keys()])) {
      const parts = path.split('/')
      for (let i = 1; i < parts.length; i++) register(parts.slice(0, i).join('/'), true)
      const filename = filenames.get(path) ?? `${path}.md`
      register(filename, false)
      const localHash = disk.get(path)
      const remoteHash = stored.get(path)
      const before = baseline.get(path)
      const importFile = remoteHash === before
      const result = importFile ? localHash : remoteHash
      if (result !== undefined) next.set(path, result)
      if (localHash === remoteHash) continue
      if (!importFile && localHash !== before) throw new Error(`Project memory conflict: ${path}`)
      changes.push({ path, filename, importFile })
    }
    if (baseline.size !== originalSize) saveBaseline(baseline)
    ensureDirectory(directory)
    const read = db.prepare(`
      SELECT content, coalesce((SELECT max(version) FROM project_memory_history h
        WHERE h.project_id = p.project_id AND h.path = p.path), 1) AS version
      FROM project_memory p WHERE project_id = ? AND path = ?
    `)
    for (const { path, filename, importFile } of changes) {
      ensureDirectory(root)
      let parent = directory
      ensureDirectory(parent)
      for (const part of path.split('/').slice(0, -1)) {
        parent = join(parent, part)
        ensureDirectory(parent)
      }
      const file = join(directory, filename)
      const local = readMarkdown(file)
      const current = read.get(projectId, path)
      const remote = current?.content as string | undefined
      if (contentHash(local) !== disk.get(path) || contentHash(remote) !== stored.get(path)) {
        throw new Error(`Memory changed during sync: ${path}`)
      }
      if (importFile) {
        const expectedVersion = current?.version ?? 0
        if (local === undefined) projectMemory(dbPath, projectId, { action: 'delete', path, expectedVersion })
        else projectMemory(dbPath, projectId, { action: 'put', path, content: local, expectedVersion })
      } else {
        exportMarkdown(file, path, local, remote)
        record.run(projectId, path, stored.get(path) ?? null)
      }
    }
    if (pending.length || next.size !== baseline.size || [...next].some(([path, hash]) => baseline.get(path) !== hash)) {
      saveBaseline(next)
    }
    return { directory }
  } finally {
    lock.close()
  }
}
