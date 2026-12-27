import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

type Entry = { path: string; excerpt: string }

function ensureIndex(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM pragma_module_list WHERE name = 'fts5'").get()) return false
  const installed = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE name = 'project_memory_fts' AND type = 'table' AND sql LIKE '%contentless_delete=1%'",
  )
  if (installed.get()) return true

  // Serialize first use and backfill from the same snapshot as trigger installation.
  try {
    return installIndex(db, installed)
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    // A writer or a reader blocking COMMIT can delay first use. Retry on the next query.
    const code = (error as { errcode?: number }).errcode
    if (code === 5 || code === 6) return false
    throw error
  }
}

function installIndex(db: DatabaseSync, installed: ReturnType<DatabaseSync['prepare']>) {
  db.exec('BEGIN IMMEDIATE')
  if (!installed.get()) {
    // REPLACE implicitly deletes the previous row without firing ordinary delete triggers.
    db.exec(`
      DROP TRIGGER IF EXISTS memory_fts_replace;
      DROP TRIGGER IF EXISTS memory_fts_insert;
      DROP TRIGGER IF EXISTS memory_fts_update;
      DROP TRIGGER IF EXISTS memory_fts_delete;
      DROP TABLE IF EXISTS project_memory_fts;
      CREATE VIRTUAL TABLE project_memory_fts USING fts5(path, content, content='', contentless_delete=1);
      INSERT INTO project_memory_fts(rowid, path, content) SELECT id, path, content FROM project_memory;
      CREATE TRIGGER memory_fts_replace BEFORE INSERT ON project_memory BEGIN
        DELETE FROM project_memory_fts WHERE rowid = (
          SELECT id FROM project_memory WHERE project_id = new.project_id AND path = new.path
        );
      END;
      CREATE TRIGGER memory_fts_insert AFTER INSERT ON project_memory BEGIN
        INSERT INTO project_memory_fts(rowid, path, content) VALUES(new.id, new.path, new.content);
      END;
      CREATE TRIGGER memory_fts_update AFTER UPDATE ON project_memory BEGIN
        DELETE FROM project_memory_fts WHERE rowid = old.id;
        INSERT INTO project_memory_fts(rowid, path, content) VALUES(new.id, new.path, new.content);
      END;
      CREATE TRIGGER memory_fts_delete AFTER DELETE ON project_memory BEGIN
        DELETE FROM project_memory_fts WHERE rowid = old.id;
      END;
    `)
  }
  db.exec('COMMIT')
  return true
}

const ignored = new Set(
  '如何 怎么 什么 是否 请问 帮我 关于 一个 我们 这个 可以 需要 the and for how to is in of a'.split(' '),
)

function keywords(query: string) {
  const terms = new Set<string>()
  for (const [word] of query
    .toLowerCase()
    .matchAll(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu)) {
    if (!ignored.has(word)) terms.add(word)
    if (/\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word)
      for (let i = 1; i < chars.length && terms.size < 32; i++) {
        const pair = chars[i - 1] + chars[i]
        if (!ignored.has(pair)) terms.add(pair)
      }
    }
    if (terms.size >= 32) break
  }
  return [...terms]
}

function excerpt(content: string, terms: string[]) {
  const lower = content.toLowerCase()
  const match = terms.map((term) => lower.indexOf(term)).find((index) => index >= 0)
  let start = Math.max(0, (match ?? 0) - 50)
  if (/[\uDC00-\uDFFF]/.test(content.charAt(start))) start--
  return Array.from(content.slice(start, start + 360))
    .slice(0, 180)
    .join('')
}

export function rankMemory(
  dbPath: string,
  projectId: string,
  query: string,
  strategy: 'relevant' | 'recent',
): Entry[] {
  if (!existsSync(dbPath)) return []
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 0')
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'project_memory'").get()) return []
    if (strategy === 'recent') {
      return db
        .prepare(`
        SELECT path, substr(content, 1, 180) AS excerpt FROM project_memory
        WHERE project_id = ? ORDER BY updated_at DESC, id DESC LIMIT 10
      `)
        .all(projectId) as Entry[]
    }

    const terms = keywords(query)
    const indexed = terms.length > 0 && ensureIndex(db)
    const match = terms.map((term) => `"${term}"`).join(' OR ')
    // unicode61 treats adjacent Chinese characters as one token. Check substrings too.
    const body = terms.filter((term) => !indexed || /\p{Script=Han}/u.test(term))
    const score =
      [
        ...terms.map(() => '3 * (instr(lower(path), ?) > 0)'),
        ...body.map(() => (indexed ? '(instr(content, ?) > 0)' : '(instr(lower(content), ?) > 0)')),
      ].join(' + ') || '0'
    const hits = indexed
      ? 'SELECT rowid AS id FROM project_memory_fts WHERE project_memory_fts MATCH ?'
      : 'SELECT NULL AS id WHERE 0'
    const rows = db
      .prepare(`
      WITH hits AS (${hits}), candidates AS MATERIALIZED (
        SELECT id, updated_at, id IN (SELECT id FROM hits) AS matched, ${score} AS score,
          CASE WHEN path GLOB 'core/*' OR path = 'auto/rules' OR path GLOB 'auto/rules/*' THEN 0
               WHEN path GLOB 'history/*' OR path GLOB 'sessions/*' OR path GLOB 'auto/history/*' THEN 2
               ELSE 1 END AS tier
        FROM project_memory WHERE project_id = ?
      )
      SELECT path, content FROM candidates JOIN project_memory USING(id)
      WHERE tier = 0 OR matched OR score > 0
      ORDER BY tier, score DESC, matched DESC, candidates.updated_at DESC, id DESC LIMIT 10
    `)
      .all(...(indexed ? [match] : []), ...terms, ...body, projectId)
    return rows.map((row) => ({ path: String(row.path), excerpt: excerpt(String(row.content), terms) }))
  } finally {
    db.close()
  }
}
