import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mergeProjectMemory, projectMemory } from '../../research/tauri-spike/project-memory/project-memory'

let home: string
let db: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aio-memory-'))
  db = join(home, 'data', 'memory.sqlite')
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})

function run(data: Record<string, unknown>, project = 'a') {
  return projectMemory(db, project, data)
}

it('checks the editor revision inside the write transaction including deletion and restore', () => {
  const path = 'decisions/build'
  const create = { action: 'put', path, content: 'one', expectedVersion: 0 }
  run(create)
  expect(run({ action: 'read', path })).toMatchObject({ version: 1 })
  run({ ...create, content: 'two', expectedVersion: 1 })
  for (const edit of [create, { ...create, expectedVersion: 1 }, { action: 'delete', path, expectedVersion: 1 },
    { action: 'restore', version: 1, path, expectedVersion: 1 }]) {
    expect(() => run(edit)).toThrow(/conflict/i)
  }
  expect(run({ action: 'read', path })).toMatchObject({ version: 2, content: 'two' })
  run({ action: 'delete', path, expectedVersion: 2 })
  expect(run({ action: 'history', path, offset: 10 })).toMatchObject({ currentVersion: 3 })
  run({ action: 'restore', path, version: 1, expectedVersion: 3 })
  expect(run({ action: 'read', path })).toMatchObject({ version: 4, content: 'one' })
  for (const expectedVersion of [-1, null, '4', 1.5, Infinity]) {
    expect(() => run({ ...create, expectedVersion })).toThrow(/expectedVersion/)
  }
})

it('persists Markdown across restarts and isolates reads, updates and deletes by project and exact path', () => {
  const path = '设计/数据库'
  const content = '# SQLite\n\n- **持久化**\n'
  const put = { action: 'put', path, content }
  const read = { action: 'read', path }
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { projectMemory } from './research/tauri-spike/project-memory/project-memory.ts'
    projectMemory(process.argv[1], 'a', JSON.parse(process.argv[2]))
  `, db, JSON.stringify(put)])
  expect(run(read)).toEqual({ path, content, version: 1, updatedAt: expect.any(Number) })
  run({ ...put, path: `${path}/child` })
  expect(() => run(read, 'b')).toThrow(/not found/)
  run({ ...put, content: 'private' }, 'b')
  run({ ...put, content: 'updated' })
  expect(run(read)).toMatchObject({ content: 'updated' })
  expect(run({ action: 'delete', path })).toEqual({ path, deleted: true })
  expect(() => run(read)).toThrow(/not found/)
  expect(run({ action: 'delete', path })).toMatchObject({ deleted: false })
  expect(run(read, 'b')).toMatchObject({ content: 'private' })
  expect(run({ action: 'list' })).toEqual({
    items: [{ path: `${path}/child`, excerpt: content, updatedAt: expect.any(Number) }], hasMore: false,
  })
})

it('matches whole subtrees and searches literal text in paths and full bodies', () => {
  vi.spyOn(Date, 'now').mockReturnValue(42)
  const first = { path: 'docs', excerpt: '正文', updatedAt: 42 }
  const child = { path: 'docs/a%_b/notes', excerpt: '📚'.repeat(180), updatedAt: 42 }
  const other = { path: 'docs2/axxb', excerpt: '正文', updatedAt: 42 }
  run({ action: 'put', path: first.path, content: first.excerpt })
  run({ action: 'put', path: child.path, content: `${child.excerpt}Needle` })
  run({ action: 'put', path: other.path, content: other.excerpt })
  run({ action: 'put', path: 'docs/hidden', content: 'Needle' }, 'b')
  expect(run({ action: 'list', path: 'docs' })).toEqual({ items: [child, first], hasMore: false })
  for (const query of ['%_', 'needle']) {
    expect(run({ action: 'search', query })).toEqual({ items: [child], hasMore: false })
  }
  expect(run({ action: 'search', query: '正文' })).toEqual({ items: [other, first], hasMore: false })
})

it('paginates recent writes deterministically, including replacements in the same millisecond', () => {
  vi.spyOn(Date, 'now').mockReturnValue(100)
  const items = Array.from({ length: 11 }, (_, i) => ({ path: String(i), excerpt: 'note', updatedAt: 100 }))
  for (const item of items) run({ action: 'put', path: item.path, content: item.excerpt })
  run({ action: 'put', path: '0', content: 'note edited' })
  const recent = [{ ...items[0], excerpt: 'note edited' }, ...items.slice(1).reverse()]
  for (const request of [{ action: 'list' }, { action: 'search', query: 'note' }]) {
    expect(run(request)).toEqual({ items: recent.slice(0, 10), hasMore: true })
    expect(run({ ...request, offset: 1 })).toEqual({ items: recent.slice(1), hasMore: false })
    expect(run({ ...request, offset: 10 })).toEqual({ items: recent.slice(10), hasMore: false })
    expect(run({ ...request, offset: 11 })).toEqual({ items: [], hasMore: false })
  }
})

it('rejects malformed paths before opening the database', () => {
  for (const path of ['', ' ', '/root', 'a/', 'a//b', '.', 'a/../b', './a', ' a', 'a/ b', 'a\\b', 'C:/x',
    'a\0b', 'a\nb', 'a*', '\ud800', 'a'.repeat(129), `${'a/'.repeat(256)}b`, 1, null]) {
    expect(() => run({ action: 'put', path, content: 'x' })).toThrow(/path/)
  }
  expect(existsSync(db)).toBe(false)
})

it('rejects missing, extraneous, oversized and mistyped parameters per action', () => {
  for (const data of [
    {}, { action: 'constructor' }, { action: 'list', projectId: 'b' }, { action: 'list', query: 'a' },
    { action: 'list', path: undefined }, { action: 'search' }, { action: 'search', query: '  ' },
    { action: 'search', query: 'x'.repeat(513) }, { action: 'search', query: 'x', path: 'a' },
    { action: 'read' }, { action: 'read', path: 'a', offset: 0 }, { action: 'delete' },
    { action: 'delete', path: 'a', content: 'x' }, { action: 'put', content: 'x' },
    { action: 'history' }, { action: 'history', path: 'a', offset: -1 },
    { action: 'history', path: 'a', version: 1 }, { action: 'restore', path: 'a', version: 1, offset: 0 },
    ...[undefined, null, '1', 0, -1, 1.5, 2 ** 53].map(version => ({ action: 'restore', path: 'a', version })),
    ...[undefined, false, '', ' ', 'x\0', 'x'.repeat(65_537)].map(content => ({ action: 'put', path: 'a', content })),
    ...[-1, 1.2, NaN, Infinity, 2 ** 53, '0', null, undefined].map(offset => ({ action: 'list', offset })),
  ]) expect(() => run(data)).toThrow(TypeError)
  expect(() => run({ action: 'list' }, ' ')).toThrow(/projectId/)
  expect(existsSync(db)).toBe(false)
})

it('preserves legacy timestamps and restores both content and deletion as new versions', () => {
  mkdirSync(dirname(db))
  const legacy = new DatabaseSync(db)
  try {
    legacy.exec(`
      CREATE TABLE project_memory (id INTEGER PRIMARY KEY, project_id TEXT NOT NULL,
        path TEXT NOT NULL, content TEXT NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(project_id, path));
      INSERT INTO project_memory VALUES (1, 'a', 'note', 'old', 7), (2, 'b', 'note', 'private', 8);
    `)
  } finally {
    legacy.close()
  }
  const path = 'note'
  const history = { action: 'history', path }
  const first = { version: 1, updatedAt: 7, content: 'old' }
  expect(run(history)).toEqual({ items: [first], currentVersion: 1, hasMore: false })
  const clock = vi.spyOn(Date, 'now').mockReturnValue(9)
  expect(run({ action: 'delete', path })).toEqual({ path, deleted: true })
  expect(run({ action: 'delete', path })).toEqual({ path, deleted: false })
  const restore = { action: 'restore', path, version: 1 }
  clock.mockReturnValue(10)
  expect(run(restore)).toEqual({ path, updatedAt: 10 })
  expect(run({ action: 'read', path })).toMatchObject({ content: 'old' })
  clock.mockReturnValue(11)
  expect(run(restore)).toEqual({ path, updatedAt: 10 })
  expect(run({ ...restore, version: 2 })).toEqual({ path, updatedAt: 11 })
  expect(() => run({ action: 'read', path })).toThrow(/not found/)
  expect(run(history)).toEqual({ currentVersion: 4, items: [
    { version: 4, updatedAt: 11, content: null },
    { version: 3, updatedAt: 10, content: 'old' },
    { version: 2, updatedAt: 9, content: null },
    first,
  ], hasMore: false })
  expect(() => run({ ...restore, version: 2 }, 'b')).toThrow(/not found/)
  expect(run({ action: 'read', path }, 'b')).toMatchObject({ content: 'private' })
  expect(() => run({ ...restore, path: 'other' })).toThrow(/not found/)
  expect(run({ ...history, path: 'other' })).toEqual({ items: [], currentVersion: 0, hasMore: false })
})

it('pages versions newest first even with tied timestamps and repeated writes', () => {
  vi.spyOn(Date, 'now').mockReturnValue(42)
  const path = 'docs/a'
  const items = Array.from({ length: 11 }, (_, i) => {
    const content = String(i)
    run({ action: 'put', path, content })
    run({ action: 'put', path, content })
    return { version: i + 1, content, updatedAt: 42 }
  }).reverse()
  const history = { action: 'history', path }
  expect(run(history)).toEqual({ items: items.slice(0, 10), currentVersion: 11, hasMore: true })
  expect(run({ ...history, offset: 10 })).toEqual({ items: items.slice(10), currentVersion: 11, hasMore: false })
  expect(run({ ...history, offset: 11 })).toEqual({ items: [], currentVersion: 11, hasMore: false })
})

it('merges only unseen Markdown lines into the latest manual text without rewriting it', () => {
  const path = 'facts'
  const merge = (content: string) => mergeProjectMemory(db, 'a', path, content)
  merge('  \n')
  expect(existsSync(db)).toBe(false)
  merge('# Facts\r\n- one\n- one')
  expect(run({ action: 'read', path })).toMatchObject({ content: '# Facts\n- one' })
  const manual = '# Facts\r\n\r\n  - one  \r\n我的编辑\n我的编辑\n'
  run({ action: 'put', path, content: manual })
  const extracted = '# Facts\n- one\n  - two\r\n- two\n'
  merge(extracted)
  merge(extracted)
  const content = `${manual}  - two`
  expect(run({ action: 'read', path })).toMatchObject({ content })
  expect(run({ action: 'history', path })).toMatchObject({
    items: [{ version: 3, content }, { content: manual }, { content: '# Facts\n- one' }],
  })
})

it('skips oversized lines without cutting manual text or splitting emoji', () => {
  const path = 'full'
  const content = 'x'.repeat(65_533)
  run({ action: 'put', path, content })
  mergeProjectMemory(db, 'a', path, `${'y'.repeat(65_537)}\n📚\nz`)
  mergeProjectMemory(db, 'a', path, 'more')
  expect(run({ action: 'read', path })).toMatchObject({ content: `${content}\n📚` })
  expect(run({ action: 'history', path })).toMatchObject({ items: [{ version: 2 }, { version: 1 }] })
})

it('pages deleted paths and only loads a full historical body on demand', () => {
  const content = '记'.repeat(65536)
  for (let i = 0; i < 12; i++) {
    run({ action: 'put', path: 'auto/' + i, content })
    run({ action: 'delete', path: 'auto/' + i })
  }
  const deleted = run({ action: 'deleted' })
  expect(deleted).toMatchObject({ hasMore: true })
  expect(JSON.stringify(deleted).length).toBeLessThan(1500)
  expect(run({ action: 'deleted', offset: 10 })).toMatchObject({ items: [{}, {}], hasMore: false })
  expect(run({ action: 'deleted' }, 'other')).toMatchObject({ items: [] })
  const path = 'auto/2'
  const versions = run({ action: 'versions', path })
  expect(versions).toMatchObject({ items: [{ content: null }, { content: '' }] })
  expect(run({ action: 'revision', path, version: 1 })).toMatchObject({ content })
  expect(() => run({ action: 'revision', path, version: 1 }, 'other')).toThrow(/not found/)
})
