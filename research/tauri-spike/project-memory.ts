import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const pageSize = 10
const contentLimit = 65_536
const fields = {
  list: ['path', 'offset'],
  search: ['query', 'offset'],
  read: ['path'],
  put: ['path', 'content', 'expectedVersion', 'requireNoHistory'],
  delete: ['path', 'expectedVersion'],
  history: ['path', 'offset'],
  versions: ['path', 'offset'],
  revision: ['path', 'version'],
  deleted: ['offset'],
  restore: ['path', 'version', 'expectedVersion'],
}

function requiredText(value: unknown, field: string, limit = Infinity): string {
  if (typeof value !== 'string' || value.length > limit || !value.trim() ||
    value.includes('\0') || /[\uD800-\uDFFF]/u.test(value)) {
    throw new TypeError(`Invalid ${field}`)
  }
  return value
}

function memoryPath(value: unknown) {
  const path = requiredText(value, 'path', 512)
  if (/[\\:*?"<>|]/.test(path) || Array.from(path).some(c => c < ' ' || c === '\x7f') ||
    path.split('/').some(part => !part || part !== part.trim() || part === '.' || part === '..' || part.length > 128)) {
    throw new TypeError('Invalid path')
  }
  return path
}

function withMemory<T>(dbPath: string, operation: (db: DatabaseSync) => T): T {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      PRAGMA busy_timeout = 50;
      CREATE TABLE IF NOT EXISTS project_memory (
        id INTEGER PRIMARY KEY,
        project_id TEXT NOT NULL,
        path TEXT NOT NULL,
        content TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(project_id, path)
      );
      CREATE INDEX IF NOT EXISTS memory_recent ON project_memory(project_id, updated_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS project_memory_history (
        project_id TEXT NOT NULL,
        path TEXT NOT NULL,
        version INTEGER NOT NULL,
        content TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(project_id, path, version)
      );
    `)
    return operation(db)
  } finally {
    db.close()
  }
}

function currentMemory(db: DatabaseSync, projectId: string, path: string) {
  return db.prepare('SELECT path, content, updated_at AS updatedAt FROM project_memory WHERE project_id = ? AND path = ?')
    .get(projectId, path) as { path: string, content: string, updatedAt: number } | undefined
}

function updateMemory(db: DatabaseSync, projectId: string, path: string,
  change: (current: string | null) => string | null, expectedVersion?: number, requireNoHistory = false) {
  // Serialize read-modify-write with manual edits. Closing the connection rolls back failures.
  db.exec('BEGIN IMMEDIATE')
  const current = currentMemory(db, projectId, path)
  const previous = current?.content ?? null
  const latest = db.prepare(`
    SELECT version, updated_at AS updatedAt FROM project_memory_history
    WHERE project_id = ? AND path = ? ORDER BY version DESC LIMIT 1
  `).get(projectId, path)
  let version = Number(latest?.version ?? 0)
  const append = db.prepare(`
    INSERT INTO project_memory_history(project_id, path, version, content, updated_at) VALUES (?, ?, ?, ?, ?)
  `)
  // Capture a legacy row before its first replacement or deletion.
  if (!latest && current) append.run(projectId, path, ++version, current.content, current.updatedAt)
  // An ordinary create may reuse a deleted path. Initialization must also reject tombstones.
  if ((requireNoHistory && version !== 0) ||
    (expectedVersion !== undefined && (expectedVersion === 0 ? !!current : expectedVersion !== version))) {
    throw new Error('Project memory conflict: reload and merge the latest version before retrying. 页面已变更，请重新读取并合并。')
  }
  const content = change(previous)
  const changed = content !== previous
  const updatedAt = changed ? Date.now() : Number(current?.updatedAt ?? latest?.updatedAt ?? 0)
  if (changed) {
    if (content === null) {
      db.prepare('DELETE FROM project_memory WHERE project_id = ? AND path = ?').run(projectId, path)
    } else {
      // Replacing assigns a fresh row ID to order writes within the same millisecond.
      db.prepare('INSERT OR REPLACE INTO project_memory(project_id, path, content, updated_at) VALUES (?, ?, ?, ?)')
        .run(projectId, path, content, updatedAt)
    }
    append.run(projectId, path, ++version, content, updatedAt)
  }
  db.exec('COMMIT')
  return { changed, updatedAt }
}

export function mergeProjectMemory(dbPath: string, projectId: string, path: string, content: string): string[] {
  requiredText(projectId, 'projectId', 512)
  memoryPath(path)
  const overflow: string[] = []
  if (!content.trim()) return overflow
  requiredText(content, 'content')
  withMemory(dbPath, db => updateMemory(db, projectId, path, current => {
    let merged = current ?? ''
    const seen = new Set(merged.split(/\r\n?|\n/).map(line => line.trim()))
    for (const line of content.split(/\r\n?|\n/)) {
      const key = line.trim()
      if (!key || seen.has(key)) continue
      const separator = merged && !/[\r\n]$/.test(merged) ? '\n' : ''
      if (merged.length + separator.length + line.length > contentLimit) {
        overflow.push(line)
        continue
      }
      merged += separator + line
      seen.add(key)
    }
    return merged || null
  }))
  return overflow
}

export function projectMemory(dbPath: string, projectId: string, data: Record<string, unknown>) {
  requiredText(projectId, 'projectId', 512)
  const action = data?.action
  if (Array.isArray(data) || typeof action !== 'string' || !Object.hasOwn(fields, action) || !Object.hasOwn(data, 'action')) {
    throw new TypeError('Invalid action')
  }
  const allowed = fields[action as keyof typeof fields]
  for (const key of Object.keys(data)) {
    if (key !== 'action' && !allowed.includes(key)) throw new TypeError(`Unexpected parameter: ${key}`)
  }
  const offset = Object.hasOwn(data, 'offset') ? data.offset : 0
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new TypeError('Invalid offset')
  const path = action === 'search' || action === 'deleted' || (action === 'list' && !Object.hasOwn(data, 'path')) ? '' : memoryPath(data.path)
  const query = action === 'search' ? requiredText(data.query, 'query', 512) : ''
  const content = action === 'put' ? requiredText(data.content, 'content', contentLimit) : ''
  const version = action === 'restore' || action === 'revision' ? data.version : 1
  const expectedVersion = data.expectedVersion
  if (Object.hasOwn(data, 'requireNoHistory') && (data.requireNoHistory !== true || expectedVersion !== 0)) {
    throw new TypeError('requireNoHistory requires true and expectedVersion 0')
  }
  if (expectedVersion !== undefined && (typeof expectedVersion !== 'number' ||
    !Number.isSafeInteger(expectedVersion) || expectedVersion < 0)) throw new TypeError('Invalid expectedVersion')
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) throw new TypeError('Invalid version')

  return withMemory(dbPath, db => {
    if (action === 'deleted') {
      const rows = db.prepare(`
        SELECT path, updated_at AS updatedAt FROM project_memory_history h
        WHERE project_id = ? AND content IS NULL AND version = (
          SELECT max(version) FROM project_memory_history WHERE project_id = h.project_id AND path = h.path
        ) ORDER BY updated_at DESC, path LIMIT ? OFFSET ?
      `).all(projectId, pageSize + 1, offset)
      return { items: rows.slice(0, pageSize), hasMore: rows.length > pageSize }
    }
    if (action === 'revision') {
      db.exec('BEGIN')
      const row = db.prepare('SELECT content FROM project_memory_history WHERE project_id = ? AND path = ? AND version = ?')
        .get(projectId, path, version) ?? (version === 1 ? currentMemory(db, projectId, path) : undefined)
      db.exec('COMMIT')
      if (!row) throw new Error('Project memory version not found')
      return row
    }
    if (action === 'history' || action === 'versions') {
      // Read history and the legacy fallback from the same snapshot.
      db.exec('BEGIN')
      const rows = db.prepare(`
        SELECT version, updated_at AS updatedAt,
          ${action === 'versions' ? "CASE WHEN content IS NOT NULL THEN '' END" : 'content'} AS content
        FROM project_memory_history
        WHERE project_id = ? AND path = ? ORDER BY version DESC LIMIT ? OFFSET ?
      `).all(projectId, path, pageSize + 1, offset)
      if (!rows.length && !offset) {
        const legacy = currentMemory(db, projectId, path)
        if (legacy) rows.push({ version: 1, updatedAt: legacy.updatedAt, content: action === 'versions' ? '' : legacy.content })
      }
      const latest = db.prepare('SELECT max(version) AS v FROM project_memory_history WHERE project_id = ? AND path = ?')
        .get(projectId, path)
      const currentVersion = Number(latest?.v ?? (currentMemory(db, projectId, path) ? 1 : 0))
      db.exec('COMMIT')
      return { items: rows.slice(0, pageSize), currentVersion, hasMore: rows.length > pageSize }
    }
    if (action === 'put' || action === 'delete' || action === 'restore') {
      const { changed, updatedAt } = updateMemory(db, projectId, path, () => {
        if (action === 'put') return content
        if (action === 'delete') return null
        const row = db.prepare(`
          SELECT content FROM project_memory_history WHERE project_id = ? AND path = ? AND version = ?
        `).get(projectId, path, version)
        if (!row) throw new Error('Project memory version not found')
        return row.content as string | null
      }, expectedVersion, data.requireNoHistory === true)
      return action === 'delete' ? { path, deleted: changed } : { path, updatedAt }
    }
    if (action === 'read') {
      const row = db.prepare(`
        SELECT path, content, updated_at AS updatedAt,
          coalesce((SELECT max(version) FROM project_memory_history WHERE project_id = ? AND path = ?), 1) AS version
        FROM project_memory WHERE project_id = ? AND path = ?
      `).get(projectId, path, projectId, path)
      if (!row) throw new Error('Project memory not found')
      return row
    }

    let filter = ''
    const params = [projectId]
    if (action === 'search') {
      filter = 'AND (instr(lower(path), lower(?)) > 0 OR instr(lower(content), lower(?)) > 0)'
      params.push(query, query)
    } else if (path) {
      filter = 'AND (path = ? OR instr(path, ?) = 1)'
      params.push(path, `${path}/`)
    }
    const rows = db.prepare(`
      SELECT path, substr(content, 1, 180) AS excerpt, updated_at AS updatedAt
      FROM project_memory WHERE project_id = ? ${filter}
      ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?
    `).all(...params, pageSize + 1, offset)
    return { items: rows.slice(0, pageSize), hasMore: rows.length > pageSize }
  })
}
