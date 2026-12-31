import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { projectMemory } from '../../research/tauri-spike/project-memory/project-memory'
import { rankMemory } from '../../research/tauri-spike/project-memory/project-memory-rank'

let home: string
let file: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aio-rank-'))
  file = join(home, 'memory.sqlite')
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})

function put(path: string, content: string, project = 'a') {
  projectMemory(file, project, { action: 'put', path, content })
}

function relevant(query: string) {
  return rankMemory(file, 'a', query, 'relevant')
}

it('does not let another project change the order of competing hits', () => {
  put('notes/one', 'alpha')
  put('notes/two', 'beta')
  const before = relevant('alpha beta')
  expect(before).toHaveLength(2)
  for (let i = 0; i < 5; i++) put(`notes/${i}`, 'beta', 'b')
  expect(relevant('alpha beta')).toEqual(before)
})

it('backfills existing pages and maintains FTS across replace, update, delete and restore', () => {
  expect(relevant('legacy')).toEqual([])
  put('notes', 'legacy')
  put('other', 'unrelated')
  expect(relevant('legacy')).toEqual([{ path: 'notes', excerpt: 'legacy' }])
  const db = new DatabaseSync(file)
  try {
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='project_memory_fts_content'").get()).toBeUndefined()
    const hits = db.prepare('SELECT path FROM project_memory WHERE id IN (SELECT rowid FROM project_memory_fts WHERE project_memory_fts MATCH ?)')
    expect(hits.all('legacy')).toEqual([{ path: 'notes' }])
    put('notes', 'replacement')
    expect(hits.all('legacy')).toEqual([])
    expect(db.prepare('SELECT rowid FROM project_memory_fts WHERE project_memory_fts MATCH ?').all('legacy')).toEqual([])
    expect(hits.all('replacement')).toHaveLength(1)
    db.exec("UPDATE project_memory SET content = 'changed' WHERE path = 'notes'")
    expect(hits.all('replacement')).toEqual([])
    expect(relevant('changed')).toHaveLength(1)
    projectMemory(file, 'a', { action: 'delete', path: 'notes' })
    expect(hits.all('changed')).toEqual([])
    expect(relevant('legacy')).toEqual([])
    projectMemory(file, 'a', { action: 'restore', path: 'notes', version: 1 })
    expect(relevant('legacy')).toHaveLength(1)
  } finally {
    db.close()
  }
})

it('keeps resident pages, prioritizes knowledge over history and isolates projects', () => {
  put('core/build', 'always')
  put('auto/rules', 'rules')
  put('decisions/db', 'SQLite')
  put('history/sqlite', 'SQLite')
  put('core/private', 'SQLite', 'b')
  expect(
    relevant('')
      .map((row) => row.path)
      .sort(),
  ).toEqual(['auto/rules', 'core/build'])
  expect(
    relevant('sqlite')
      .map((row) => row.path)
      .slice(2),
  ).toEqual(['decisions/db', 'history/sqlite'])
  for (let i = 0; i < 12; i++) put(`history/${i}`, 'sqlite')
  expect(relevant('sqlite')).toHaveLength(10)
  expect(relevant('sqlite')[2].path).toBe('decisions/db')
})

it('finds Chinese keywords, partial paths and late matches without interpreting FTS syntax', () => {
  put('docs/BuildPipeline', `${'📚'.repeat(300)}部署时使用本地缓存加速${'尾'.repeat(200)}`)
  const rows = relevant('如何配置缓存？')
  expect(rows).toHaveLength(1)
  expect(rows[0].excerpt).toContain('缓存')
  expect(Array.from(rows[0].excerpt)).toHaveLength(180)
  expect(relevant('pipeline')[0].path).toBe('docs/BuildPipeline')
  expect(relevant('"missing" OR -*()')).toEqual([])
  expect(relevant('')).toEqual([])
})

it('falls back to literal path and body matching when SQLite lacks FTS5', () => {
  put('tools/DeployPipeline', 'Use Postgres 本地缓存')
  const prepare = DatabaseSync.prototype.prepare
  vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql) {
    return prepare.call(this, sql.includes('pragma_module_list') ? 'SELECT 1 WHERE 0' : sql)
  })
  for (const query of ['pipeline', 'postgres', '缓存']) {
    expect(relevant(query)).toEqual([{ path: 'tools/DeployPipeline', excerpt: 'Use Postgres 本地缓存' }])
  }
  expect(relevant('unrelated')).toEqual([])
})

it('preserves recent list order and Unicode excerpts regardless of query', () => {
  vi.spyOn(Date, 'now').mockReturnValue(42)
  for (let i = 0; i < 12; i++) put(String(i), '📚'.repeat(200))
  put('0', 'edited')
  const recent = rankMemory(file, 'a', 'missing', 'recent')
  expect(recent).toHaveLength(10)
  expect(projectMemory(file, 'a', { action: 'list' })).toMatchObject({ items: recent })
})
