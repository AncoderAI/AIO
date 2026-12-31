import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { it } from 'vitest'
import { openPackages, packageDigest } from '../../research/tauri-spike/platform/plugins/packages'

const cap = { name: 'symbols', version: 1 }

function resource(id: string, kind = 'panel', fields = {}, manifest = {}) {
  return JSON.stringify({
    publisher: 'aio', id, version: '1.0.0', hostApi: 1,
    contributions: [{
      id, kind, entry: kind === 'query' ? 'symbols.lookup' : 'plain text',
      activation: 'manual', permissions: ['symbols.read'],
      provides: kind === 'query' ? [cap] : [], requires: kind === 'query' ? [] : [cap],
      optional: [], ...fields,
    }],
    ...manifest,
  })
}

const query = resource('index', 'query')
const panel = resource('view')
const skill = resource('help', 'skill')
const provider = packageDigest(query)
const view = packageDigest(panel)

function fixture(...extra: string[]) {
  const db = new DatabaseSync(':memory:')
  const trust = new Set([query, panel, skill, ...extra].map(packageDigest))
  return { db, trust, store: openPackages(db, trust) }
}

it('rejects untrusted bytes and non-static entries even with a trusted digest', () => {
  const invalid = [
    '{}', '{', resource('bad', 'script'), resource('bad', 'query', { entry: '../secret' }),
    resource('bad', 'panel', { script: 'run()' }), resource('bad', 'skill', { permissions: ['fs'] }),
    resource('bad', 'query', {}, { path: 'C:/secret' }), resource('bad', 'query', {}, { hostApi: 2 }),
    resource('bad', 'query', { provides: [cap, cap] }),
  ]
  const { store, db } = fixture(...invalid)
  assert.throws(() => store.install(query + ' '), /trust/)
  for (const json of invalid) assert.throws(() => store.install(json))
  assert.deepEqual(store.installed(), [])
  db.close()
})

it('preflights conflicts without writes, including cycles and incompatible versions', () => {
  const other = { name: 'other', version: 1 }
  const left = resource('left', 'query', { requires: [other] })
  const right = resource('right', 'query', { provides: [other], requires: [cap] })
  const wrong = resource('wrong', 'command', { requires: [{ ...cap, version: 2 }] })
  const next = resource('index', 'query', {}, { version: '2.0.0' })
  const { store, db } = fixture(left, right, wrong, next, query + ' ')
  assert.throws(() => store.preview('p', { bind: [left, right] }), /cycle.*left.*right.*left/)
  assert.throws(() => store.preview('p', { bind: [query, wrong] }), /wrong.*symbols@2/)
  assert.throws(() => store.apply('p', { bind: [query, next] }), /conflict/)
  assert.throws(() => store.apply('p', { bind: [query, query + ' '] }), /digest/)
  assert.deepEqual(store.installed(), [])
  db.close()
})

it('persists exact choices and never silently substitutes another provider', () => {
  const alt = resource('alt', 'query')
  const { db, store, trust } = fixture(alt)
  const bind = [query, panel, alt]
  const edge = 'aio/view#view:symbols'
  assert.throws(() => store.preview('p', { bind }), /ambiguous.*alt.*index/)
  const select = { [edge]: 'aio/index#index' }
  const plan = store.preview('p', { bind, select })
  assert.deepEqual(store.installed(), [])
  assert.deepEqual(store.apply('p', { bind, select }), plan)
  const restarted = openPackages(db, trust)
  assert.deepEqual(restarted.project('p'), plan)
  assert.equal(plan.locks[0].digest, provider)
  assert.throws(() => restarted.apply('p', { unbind: [provider] }), /required/)
  const switched = restarted.apply('p', { unbind: [provider], select: { [edge]: 'aio/alt#alt' } })
  assert.equal(switched.locks[0].digest, packageDigest(alt))
  db.close()
})

it('resolves each contribution independently and drops only unavailable optional edges', () => {
  const command = JSON.parse(resource('find', 'command')).contributions[0]
  const offline = JSON.parse(resource('report', 'panel', { requires: [], optional: [cap] })).contributions[0]
  const bundle = resource('bundle', 'skill', {}, { contributions: [command, offline] })
  const { store, db } = fixture(bundle)
  assert.equal(store.apply('p', { bind: [bundle, query] }).locks.length, 2)
  assert.throws(() => store.apply('p', { unbind: [provider] }), /required/)
  const report = resource('report', 'panel', { requires: [], optional: [cap] })
  const second = fixture(report)
  second.store.apply('p', { bind: [report, query] })
  const remaining = second.store.apply('p', { unbind: [provider] })
  assert.equal(remaining.packages.length, 1)
  assert.deepEqual(remaining.locks, [])
  second.db.close()
  db.close()
})

it('protects both projects, live references and reinstall generations across handles', () => {
  const { store, db, trust } = fixture(query + ' ')
  const old = store.install(query)
  const second = openPackages(db, trust)
  store.apply('a', { bind: [panel, query, skill] })
  second.apply('b', { bind: [query, panel] })
  assert.equal(store.apply('a', { unbind: [view] }).locks.length, 1)
  assert.throws(() => store.apply('a', { unbind: [provider] }), /required/)
  store.apply('a', { unbind: [provider, packageDigest(skill)] })
  assert.equal(second.project('b').locks.length, 1)
  assert.equal(store.collect(old), false)
  const live = store.installed().find(row => row.digest === provider)
  assert.ok(live)
  assert.equal(store.collect(live), false)
  store.hold(live, 'lease:1')
  assert.throws(() => second.apply('b', { unbind: [provider, view] }), /held/)
  store.release(live, 'lease:1')
  second.apply('b', { unbind: [provider, view] })
  store.hold(live, 'checkpoint:2')
  assert.equal(second.collect(live), false)
  store.release(live, 'checkpoint:2')
  const fresh = second.install(query)
  assert.equal(store.collect(live), false)
  assert.equal(store.collect(fresh), true)
  assert.throws(() => store.install(query + ' '), /digest/)
  assert.notEqual(store.install(query).generation, fresh.generation)
  assert.deepEqual(store.project('b').packages, [])
  db.close()
})

it('rolls back staged resources and locks on a late SQLite failure', () => {
  const { store, db, trust } = fixture()
  const before = store.apply('a', { bind: [query] })
  db.exec("CREATE TRIGGER fault BEFORE INSERT ON bindings BEGIN SELECT RAISE(ABORT, 'power loss'); END")
  assert.throws(() => store.apply('a', { bind: [panel] }), /power loss/)
  assert.deepEqual(openPackages(db, trust).project('a'), before)
  assert.equal(store.installed().length, 1)
  db.close()
})

it('rechecks format, writer floor and migration marker on already open handles', () => {
  for (const field of ['format=2', 'min_writer=2', 'committed=0']) {
    const { db, store, trust } = fixture()
    const ticket = store.install(query)
    db.exec('UPDATE catalog SET ' + field)
    const changes = () => db.prepare('SELECT total_changes() AS n').get()?.n
    const before = changes()
    const old = openPackages(db, trust)
    assert.equal(old.readOnly, true)
    assert.throws(() => store.install(query), /read.only/)
    assert.throws(() => old.collect(ticket), /read.only/)
    assert.throws(() => old.apply('p', { bind: [query] }), /read.only/)
    assert.equal(changes(), before)
    db.close()
  }
})

it('keeps an optional consumer degraded until a replacement is selected explicitly', () => {
  const report = resource('report', 'panel', { requires: [], optional: [cap] })
  const alt = resource('alt', 'query')
  const { store, db } = fixture(report, alt)
  store.apply('p', { bind: [report, query] })
  store.apply('p', { unbind: [provider], bind: [alt] })
  assert.deepEqual(store.apply('p', {}).locks, [])
  const select = { 'aio/report#report:symbols': 'aio/alt#alt' }
  assert.equal(store.apply('p', { select }).locks[0].digest, packageDigest(alt))
  db.close()
})

it('covers all 36 orders of staging and removing three shared packages', () => {
  const entries = [query, panel, skill]
  const orders = entries.flatMap(a => entries.filter(b => b !== a).map(b => [a, b, ...entries.filter(c => c !== a && c !== b)]))
  for (const add of orders) {
    for (const remove of orders) {
      const { store, db } = fixture()
      for (const json of add) store.install(json)
      assert.equal(store.apply('p', { bind: add }).locks.length, 2)
      let consumers = 2
      for (const json of remove) {
        const delta = { unbind: [packageDigest(json)] }
        if (json === query && consumers) {
          assert.throws(() => store.apply('p', delta), /required/)
          continue
        }
        if (json !== query) consumers--
        assert.equal(store.apply('p', delta).locks.length, consumers)
      }
      if (store.project('p').packages.length) store.apply('p', { unbind: [provider] })
      for (const ticket of store.installed()) assert.equal(store.collect(ticket), true)
      assert.deepEqual(store.installed(), [])
      db.close()
    }
  }
})
