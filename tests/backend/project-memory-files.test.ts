import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { projectMemory } from '../../research/tauri-spike/project-memory/project-memory'
import { syncProjectMemory } from '../../research/tauri-spike/project-memory/project-memory-files'

let home: string
let db: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aio-memory-files-'))
  db = join(home, 'app', 'memory.sqlite')
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const sync = (project = 'a') => syncProjectMemory(db, project).directory
const put = (path: string, content: string) => projectMemory(db, 'a', { action: 'put', path, content })
const read = (path: string) => projectMemory(db, 'a', { action: 'read', path })
const remove = (path: string) => projectMemory(db, 'a', { action: 'delete', path })

it('PB09 exports the first overview from a deep Windows profile', () => {
  const suffix = join('project-memory', 'a'.repeat(64) + '.lock.sqlite')
  const profile = join(home, 'p'.repeat(Math.max(1, 257 - home.length - suffix.length - 2)))
  db = join(profile, 'project-memory.sqlite3')
  put('onboarding/overview', 'first draft')
  const directory = sync()
  expect(readFileSync(join(directory, 'onboarding', 'overview.md'), 'utf8')).toBe('first draft')
  expect(sync()).toBe(directory)
})

const io = vi.hoisted(() => ({ before: (_from: string, _to: string) => {} }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    renameSync(from: string, to: string) {
      io.before(from, to)
      fs.renameSync(from, to)
    },
    linkSync(from: string, to: string) {
      io.before(from, to)
      fs.linkSync(from, to)
    },
    unlinkSync(file: string) {
      io.before(file, '')
      fs.unlinkSync(file)
    },
  }
})
afterEach(() => { io.before = () => {} })

function prepareExport(operation: string) {
  if (operation !== 'create') put('note', 'v1')
  const directory = sync()
  if (operation === 'delete') remove('note')
  else put('note', 'v2')
  return { file: join(directory, 'note.md'), manifest: directory + '.json' }
}

it.each(['create', 'update', 'delete'])('preserves an edit at the %s boundary', operation => {
  const { file } = prepareExport(operation)
  io.before = (from, to) => {
    if (from !== file && to !== file) return
    io.before = () => {}
    writeFileSync(file, 'manual')
  }
  expect(() => sync()).toThrow(/conflict.*note/)
  expect(readFileSync(file, 'utf8')).toBe('manual')
  expect(() => sync()).toThrow(/conflict.*note/)
  if (operation === 'delete') expect(() => read('note')).toThrow(/not found/)
  else expect(read('note')).toMatchObject({ content: 'v2' })
})

it('does not overwrite a new file created after claiming the old entry', () => {
  const { file } = prepareExport('update')
  io.before = (_, to) => {
    if (to === file) writeFileSync(file, 'manual')
  }
  expect(() => sync()).toThrow(/conflict.*note/)
  expect(readFileSync(file, 'utf8')).toBe('manual')
  expect(read('note')).toMatchObject({ content: 'v2' })
})

it.each(['create', 'update', 'delete'])('recovers interrupted %s before manifest publication', operation => {
  const { file, manifest } = prepareExport(operation)
  io.before = (_, to) => {
    if (to === manifest) throw new Error('interrupted')
  }
  expect(() => sync()).toThrow('interrupted')
  io.before = () => {}
  if (operation === 'delete') expect(existsSync(file)).toBe(false)
  else expect(readFileSync(file, 'utf8')).toBe('v2')
  put('note', 'v3')
  sync()
  expect(readFileSync(file, 'utf8')).toBe('v3')
  expect(read('note')).toMatchObject({ content: 'v3' })
})

it.each(['create', 'update', 'delete'])('detects an external change after interrupted %s', operation => {
  const { file, manifest } = prepareExport(operation)
  io.before = (_, to) => {
    if (to === manifest) throw new Error('interrupted')
  }
  expect(() => sync()).toThrow('interrupted')
  io.before = () => {}
  if (operation === 'create') unlinkSync(file)
  else writeFileSync(file, 'v1')
  put('note', 'v3')
  expect(() => sync()).toThrow(/conflict.*note/)
  expect(read('note')).toMatchObject({ content: 'v3' })
  if (operation === 'create') expect(existsSync(file)).toBe(false)
  else expect(readFileSync(file, 'utf8')).toBe('v1')
})

it('exports every page in full, isolates project IDs and leaves unchanged rows alone', () => {
  const content = `# 标题\r\n${'📚'.repeat(200)}`
  for (let i = 0; i < 12; i++) put(`设计/${i}`, content)
  put('设计', 'index')
  const directory = sync()
  expect(dirname(dirname(directory))).toBe(dirname(db))
  expect(directory).toMatch(/[a-f0-9]{64}$/)
  const other = sync('../a')
  expect(other).not.toBe(directory)
  expect(existsSync(join(other, '设计.md'))).toBe(false)
  for (let i = 0; i < 12; i++) expect(readFileSync(join(directory, '设计', `${i}.md`), 'utf8')).toBe(content)
  const original = read('设计')
  expect(sync()).toBe(directory)
  expect(read('设计')).toEqual(original)
})

it('uses one read connection for a multi-page export and an unchanged scan', () => {
  const body = 'x'.repeat(65_530)
  put('0', `${body}0`)
  const seed = new DatabaseSync(db)
  try {
    seed.exec('BEGIN')
    const insert = seed.prepare('INSERT INTO project_memory(project_id, path, content, updated_at) VALUES (?, ?, ?, ?)')
    for (let i = 1; i < 23; i++) insert.run('a', String(i), `${body}${i}`, i)
    seed.exec('COMMIT')
  } finally {
    seed.close()
  }
  const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare')
  const readers = () => new Set(prepare.mock.contexts)
  try {
    const directory = sync()
    expect(readers().size).toBe(1)
    expect(readFileSync(join(directory, '22.md'), 'utf8')).toBe(`${body}22`)
    prepare.mockClear()
    sync()
    expect(readers().size).toBe(1)
  } finally {
    prepare.mockRestore()
  }
})

it('exports legacy rows and keeps their original history on import', () => {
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
  const file = join(sync(), 'note.md')
  expect(readFileSync(file, 'utf8')).toBe('old')
  writeFileSync(file, 'edited')
  sync()
  expect(projectMemory(db, 'a', { action: 'history', path: 'note' })).toMatchObject({
    items: [{ content: 'edited' }, { content: 'old', updatedAt: 7 }],
  })
})

it.each(['disk', 'database'])('rechecks the %s after planning before applying changes', side => {
  put('a', 'original')
  put('b', 'original')
  const directory = sync()
  const file = join(directory, 'b.md')
  writeFileSync(join(directory, 'a.md'), 'import')
  put('b', 'export')
  if (side === 'database') {
    const connection = new DatabaseSync(db)
    try {
      connection.exec(`
        CREATE TRIGGER concurrent_edit AFTER INSERT ON project_memory WHEN NEW.path = 'a'
        BEGIN UPDATE project_memory SET content = 'concurrent' WHERE path = 'b'; END;
      `)
    } finally {
      connection.close()
    }
  }
  // The first import timestamps its write after the entire merge has been planned.
  const now = vi.spyOn(Date, 'now').mockImplementationOnce(() => {
    if (side === 'disk') writeFileSync(file, 'concurrent')
    return 42
  })
  try {
    expect(() => sync()).toThrow(/changed during sync: b/)
    expect(readFileSync(file, 'utf8')).toBe(side === 'disk' ? 'concurrent' : 'original')
    expect(read('b')).toMatchObject({ content: side === 'database' ? 'concurrent' : 'export' })
  } finally {
    now.mockRestore()
  }
})

it('imports and exports creates, edits and deletes using the persisted baseline', async () => {
  put('a', 'first')
  put('b', 'second')
  const directory = sync()
  const file = join(directory, 'a.md')
  writeFileSync(file, 'edited')
  unlinkSync(join(directory, 'b.md'))
  mkdirSync(join(directory, 'nested'))
  writeFileSync(join(directory, 'nested/new.MD'), 'new')
  writeFileSync(join(directory, 'ignore.txt'), 'ignore')

  vi.resetModules()
  const fresh = await import('../../research/tauri-spike/project-memory/project-memory-files')
  fresh.syncProjectMemory(db, 'a')
  expect(read('a')).toMatchObject({ content: 'edited' })
  expect(() => read('b')).toThrow(/not found/)
  expect(read('nested/new')).toMatchObject({ content: 'new' })
  put('a', 'updated')
  remove('nested/new')
  sync()
  expect(readFileSync(file, 'utf8')).toBe('updated')
  expect(existsSync(join(directory, 'nested/new.MD'))).toBe(false)
  rmSync(directory, { recursive: true })
  expect(readFileSync(join(sync(), 'a.md'), 'utf8')).toBe('updated')
})

it('imports surviving files after rebuilding even a partially populated database', () => {
  put('note', 'survives')
  const directory = sync()
  unlinkSync(db)
  put('other', 'new')
  sync()
  expect(readFileSync(join(directory, 'note.md'), 'utf8')).toBe('survives')
  expect(read('note')).toMatchObject({ content: 'survives' })
  expect(readFileSync(join(directory, 'other.md'), 'utf8')).toBe('new')
})

it('treats different content in a rebuilt database as a conflicting creation', () => {
  put('note', 'original')
  const file = join(sync(), 'note.md')
  unlinkSync(db)
  put('note', 'rebuilt')
  expect(() => sync()).toThrow(/conflict/)
  expect(readFileSync(file, 'utf8')).toBe('original')
  expect(read('note')).toMatchObject({ content: 'rebuilt' })
})

it.each(['missing', 'moved'])('restores pages under a %s subtree but honors individual deletes', mode => {
  put('docs/sub/a', 'one')
  put('docs/sub/b', 'two')
  put('keep/c', 'three')
  const directory = sync()
  const docs = join(directory, 'docs')
  if (mode === 'missing') rmSync(docs, { recursive: true })
  else renameSync(docs, join(directory, 'moved'))
  unlinkSync(join(directory, 'keep/c.md'))
  sync()
  expect(read('docs/sub/a')).toMatchObject({ content: 'one' })
  expect(readFileSync(join(docs, 'sub/b.md'), 'utf8')).toBe('two')
  expect(() => read('keep/c')).toThrow(/not found/)
  if (mode === 'moved') expect(read('moved/sub/a')).toMatchObject({ content: 'one' })
})

it('protects live legacy locks and rejects linked SQLite lock files', () => {
  const directory = sync()
  writeFileSync(directory + '.lock', String(process.pid))
  expect(() => sync()).toThrow(/locked/)
  unlinkSync(directory + '.lock')
  linkSync(directory + '.lock.sqlite', join(home, 'alias'))
  expect(() => sync()).toThrow(/link/)
})

it('blocks a live SQLite lock and recovers after abrupt exit despite a stale PID file', async () => {
  const directory = sync()
  const child = spawn(process.execPath, ['-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1])
    db.exec('BEGIN IMMEDIATE')
    process.stdout.write('locked')
    setInterval(() => {}, 1000)
  `, directory + '.lock.sqlite'])
  const exited = once(child, 'exit')
  try {
    await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error('Lock failed') })])
    expect(() => sync()).toThrow(/locked/)
  } finally {
    child.kill('SIGKILL')
    await exited
  }
  writeFileSync(directory + '.lock', String(child.pid))
  expect(sync()).toBe(directory)
})

it('preserves both sides of conflicting creations, edits and deletions until resolved', () => {
  const file = join(sync(), 'a.md')
  put('a', 'db')
  writeFileSync(file, 'disk')
  expect(() => sync()).toThrow(/conflict.*a/)
  writeFileSync(file, 'db')
  sync()
  put('a', 'db2')
  writeFileSync(file, 'disk2')
  expect(() => sync()).toThrow(/conflict/)
  expect(readFileSync(file, 'utf8')).toBe('disk2')
  expect(read('a')).toMatchObject({ content: 'db2' })
  unlinkSync(file)
  expect(() => sync()).toThrow(/conflict/)
  expect(read('a')).toMatchObject({ content: 'db2' })
  writeFileSync(file, 'disk2')
  put('a', 'disk2')
  sync()
  expect(read('a')).toMatchObject({ content: 'disk2' })
  remove('a')
  writeFileSync(file, 'disk3')
  expect(() => sync()).toThrow(/conflict/)
  expect(readFileSync(file, 'utf8')).toBe('disk3')
})

it.each(['CON', 'aux.txt', 'Lpt²/x', 'foo./bar', 'dir/Nul .txt', 'LONGNA~1'])('rejects unsafe path %s', path => {
  put(path, 'unsafe')
  expect(() => sync()).toThrow(/Unsafe/)
})

it('rejects case and file/directory collisions before exporting', () => {
  put('Docs/a', 'one')
  put('docs/b', 'two')
  expect(() => sync()).toThrow(/collision/)
  remove('docs/b')
  put('Docs/a.md/sub', 'three')
  expect(() => sync()).toThrow(/collision/)
})

it('rejects junctions at each level and hard links without touching their targets', () => {
  const directory = sync()
  const outside = join(home, 'outside')
  mkdirSync(outside)
  const target = join(outside, 'private.md')
  writeFileSync(target, 'private')
  const file = join(directory, 'page.md')
  linkSync(target, file)
  expect(() => sync()).toThrow(/link/)
  unlinkSync(file)
  const nested = join(directory, 'nested')
  symlinkSync(outside, nested, 'junction')
  expect(() => sync()).toThrow(/link/)
  expect(() => read('nested/private')).toThrow(/not found/)
  for (const dir of [directory, dirname(directory)]) {
    rmSync(dir, { recursive: true })
    symlinkSync(outside, dir, 'junction')
    expect(() => sync()).toThrow(/link/)
  }
  expect(readFileSync(target, 'utf8')).toBe('private')
})

it('refuses invalid Markdown before applying pending deletes', () => {
  put('keep', 'original')
  const directory = sync()
  unlinkSync(join(directory, 'keep.md'))
  for (const content of [' ', 'a'.repeat(65_537), Buffer.from([255])]) {
    writeFileSync(join(directory, 'bad.md'), content)
    expect(() => sync()).toThrow()
    expect(read('keep')).toMatchObject({ content: 'original' })
  }
})
