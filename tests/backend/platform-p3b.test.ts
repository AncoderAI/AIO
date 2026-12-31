import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { it } from 'vitest'
import { packageDigest } from '../../research/tauri-spike/platform/plugins/packages'
import { openPrototype, readResources } from './p3b/host'

const { index, tools, view } = readResources()
const orders = [
  [index, tools, view], [index, view, tools],
  [tools, index, view], [tools, view, index],
  [view, index, tools], [view, tools, index],
]

function checkBoth(host: ReturnType<typeof openPrototype>) {
  for (const project of ['alpha', 'beta'] as const) {
    const hit = project === 'alpha' ? 'Alpha.run' : 'Beta.run'
    assert.equal(host.command(project, 'run'), hit)
    assert.deepEqual(host.panel(project, 'run'), [hit])
    assert.deepEqual(host.panel(project, '../secret'), [])
  }
  assert.equal(host.cacheSize(), 2)
}

it('shares a local index per project across all 36 install and removal orders', () => {
  for (const bind of orders) {
    for (const removal of orders) {
      const db = new DatabaseSync(':memory:')
      try {
        const host = openPrototype(db)
        const tickets = bind.map(json => host.install(json))
        assert.throws(() => host.bind('alpha', [tools]), /Missing dependency/)
        for (const project of ['alpha', 'beta'] as const) host.bind(project, bind)
        assert.equal(host.cacheSize(), 0)
        checkBoth(host)
        for (const json of removal) {
          if (json === index && host.entries('alpha').length) {
            const before = host.entries('alpha')
            assert.throws(() => host.remove('alpha', index), /required/)
            assert.deepEqual(host.entries('alpha'), before)
            continue
          }
          host.remove('alpha', json)
          const entries = host.entries('alpha')
          if (entries.includes('Find symbol')) assert.equal(host.command('alpha', 'run'), 'Alpha.run')
          else assert.throws(() => host.command('alpha', 'run'), /Unavailable/)
          if (entries.includes('Symbol results')) assert.deepEqual(host.panel('alpha', 'run'), ['Alpha.run'])
          else assert.throws(() => host.panel('alpha', 'run'), /Unavailable/)
          assert.equal(host.cacheSize(), entries.length ? 2 : 1)
          assert.equal(host.command('beta', 'run'), 'Beta.run')
        }
        if (removal[2] !== index) host.remove('alpha', index)
        for (const ticket of tickets) assert.equal(host.collect(ticket), false)
        for (const json of [view, tools, index]) host.remove('beta', json)
        assert.equal(host.cacheSize(), 0)
        for (const ticket of tickets) assert.equal(host.collect(ticket), true)
      } finally {
        db.close()
      }
    }
  }
})

it('rejects altered bytes, missing locks and incompatible catalogs even with a warm cache', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const host = openPrototype(db)
    assert.throws(() => host.install(tools + ' '), /Untrusted/)
    host.bind('alpha', [index, tools, view])
    assert.equal(host.command('alpha', 'run'), 'Alpha.run')
    db.exec(`
      CREATE TRIGGER fail_second BEFORE INSERT ON holds WHEN EXISTS (SELECT 1 FROM holds)
      BEGIN SELECT RAISE(ABORT, 'second hold failed'); END;
    `)
    assert.throws(() => host.panel('alpha', 'run'), /second hold failed/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM holds').get()?.n, 0)
    db.exec('DROP TRIGGER fail_second')
    db.exec("UPDATE resolutions SET locks='[]'")
    assert.throws(() => host.command('alpha', 'run'), /Unavailable/)
    assert.throws(() => host.panel('alpha', 'run'), /Unavailable/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM holds').get()?.n, 0)
    db.exec('UPDATE catalog SET min_writer=2')
    assert.throws(() => host.command('alpha', 'run'), /read-only/)
    assert.throws(() => host.remove('alpha', tools), /read-only/)
  } finally {
    db.close()
  }
})

it('reopens a disk catalog without restoring removed entries or old generations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aio-p3b-'))
  const path = join(dir, 'catalog.sqlite')
  let db = new DatabaseSync(path)
  try {
    let host = openPrototype(db)
    const old = host.install(tools)
    for (const project of ['alpha', 'beta'] as const) host.bind(project, [index, tools, view])
    checkBoth(host)
    host.remove('alpha', tools)
    db.close()
    db = new DatabaseSync(path)
    host = openPrototype(db)
    assert.equal(host.cacheSize(), 0)
    assert.deepEqual(host.entries('alpha'), ['Symbol results'])
    assert.throws(() => host.command('alpha', 'run'), /Unavailable/)
    assert.deepEqual(host.panel('alpha', 'run'), ['Alpha.run'])
    assert.equal(host.command('beta', 'run'), 'Beta.run')
    host.remove('beta', tools)
    const fresh = host.install(tools)
    assert.equal(fresh.digest, packageDigest(tools))
    assert.equal(host.collect(old), false)
    assert.equal(host.collect(fresh), true)
    assert.throws(() => host.command('beta', 'run'), /Unavailable/)
    for (const project of ['alpha', 'beta'] as const) {
      host.remove(project, view)
      host.remove(project, index)
    }
    db.close()
    db = new DatabaseSync(path)
    host = openPrototype(db)
    for (const project of ['alpha', 'beta'] as const) {
      assert.deepEqual(host.entries(project), [])
      assert.throws(() => host.panel(project, 'run'), /Unavailable/)
    }
  } finally {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
