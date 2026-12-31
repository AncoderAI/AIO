import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { it } from 'vitest'
import { openPackages, packageDigest } from '../../research/tauri-spike/platform/plugins/packages'

const symbols = { name: 'symbols', version: 1 }

function resource(id: string, role: 'provider' | 'consumer' | 'standalone') {
  const query = role === 'provider'
  return JSON.stringify({
    publisher: 'aio',
    id,
    version: '1.0.0',
    hostApi: 1,
    contributions: [
      {
        id,
        kind: query ? 'query' : 'panel',
        entry: query ? 'symbols.lookup' : 'text',
        activation: 'manual',
        permissions: query ? ['symbols.read'] : [],
        provides: query ? [symbols] : [],
        requires: role === 'consumer' ? [symbols] : [],
        optional: [],
      },
    ],
  })
}

it.each([30, 50, 100])('shares %i static packages across three projects without losing locks', (size) => {
  const bind = Array.from({ length: size }, (_, i) => resource(`pkg${i}`, i ? 'consumer' : 'provider'))
  const digests = bind.map(packageDigest)
  const extra = resource('extra', 'standalone')
  const conflict = `${bind[0]} `
  const db = new DatabaseSync(':memory:')
  try {
    const store = openPackages(db, new Set([...digests, packageDigest(extra), packageDigest(conflict)]))
    const expected = store.apply('a', { bind })
    assert.deepEqual(new Set(expected.packages.map((p) => p.digest)), new Set(digests))
    assert.equal(expected.locks.length, size - 1)
    assert.ok(expected.locks.every((lock) => lock.digest === digests[0]))
    assert.deepEqual(store.apply('b', { bind: [...bind].reverse() }), expected)
    assert.deepEqual(store.apply('c', { bind }), expected)
    const tickets = store.installed()
    assert.equal(tickets.length, size)

    const samples = Array.from({ length: 30 }, () => {
      const start = performance.now()
      const projects = ['a', 'b', 'c'].map(store.project)
      const elapsed = performance.now() - start
      for (const project of projects) assert.deepEqual(project, expected)
      return elapsed
    })
    console.info(`${size} packages, three SQLite project reads (ms): ${Math.min(...samples).toFixed(3)}–${Math.max(...samples).toFixed(3)}`)

    const changes = db.prepare('SELECT total_changes() AS writes')
    const before = changes.get()
    for (const run of [store.preview, store.apply]) {
      assert.throws(() => run('a', { bind: [extra], unbind: [digests[0]] }), /Provider required/)
      assert.throws(() => run('a', { bind: [extra, conflict] }), /Conflicting digest/)
      assert.deepEqual(changes.get(), before)
    }
    assert.deepEqual(store.project('a'), expected)
    for (let round = 0; round < 100; round++) {
      store.apply('a', { unbind: digests })
      assert.deepEqual(store.project('a'), { packages: [], locks: [] })
      assert.equal(store.collect(tickets[round % size]), false)
      assert.deepEqual(store.project('b'), expected)
      assert.deepEqual(store.project('c'), expected)
      if (round < 99) assert.deepEqual(store.apply('a', { bind }), expected)
    }
    for (const ticket of tickets) assert.equal(store.collect(ticket), false)
    store.apply('b', { unbind: digests })
    store.apply('c', { unbind: digests })
    for (const ticket of tickets) assert.equal(store.collect(ticket), true)
    assert.deepEqual(store.installed(), [])
  } finally {
    db.close()
  }
})

it('covers all 19,600 slot pairs and states over 100 install and removal rounds', () => {
  // Rotate each seed through every slot. Together they contain all 16 ordered
  // state pairs at every cyclic distance. P3a models active use with a hold.
  // - absent, D installed only, I bound, A bound and held.
  const seeds = ['IDI-ADDA-AA-I-DDI-AIA-AI-D---DA-A--DIDIDA-II--DDII', 'DDDDDAI-AAII-AI-DADDII-D---IAII-DI-AA-I-D--AIA-IDI']
  const slots = Array.from({ length: 50 }, (_, i) => resource(`slot${i}`, 'standalone'))
  const covered = new Set<string>()
  const db = new DatabaseSync(':memory:')
  try {
    const store = openPackages(db, new Set(slots.map(packageDigest)))
    for (const seed of seeds) {
      assert.equal(seed.length, slots.length)
      assert.match(seed, /^[-DIA]+$/)
      for (let offset = 0; offset < slots.length; offset++) {
        const row = seed.slice(offset) + seed.slice(0, offset)
        const bind = slots.filter((_, i) => row[i] === 'I' || row[i] === 'A')
        for (const [i, json] of slots.entries()) {
          if (row[i] === 'D') store.install(json)
        }
        store.apply('p', { bind })
        const tickets = store.installed()
        const installed = slots.filter((_, i) => row[i] !== '-').map(packageDigest)
        assert.deepEqual(
          tickets.map((t) => t.digest),
          installed.sort(),
        )
        const unbind = bind.map(packageDigest)
        assert.deepEqual(
          store
            .project('p')
            .packages.map((p) => p.digest)
            .sort(),
          unbind.sort(),
        )
        const active = new Set(slots.filter((_, i) => row[i] === 'A').map(packageDigest))
        assert.equal(active.size, 10)
        for (const ticket of tickets) {
          if (!active.has(ticket.digest)) continue
          store.hold(ticket, 'lease')
          assert.throws(() => store.apply('p', { unbind: [ticket.digest] }), /Artifact held/)
          store.release(ticket, 'lease')
        }
        store.apply('p', { unbind })
        for (const ticket of tickets) assert.equal(store.collect(ticket), true)
        assert.deepEqual(store.project('p'), { packages: [], locks: [] })
        assert.deepEqual(store.installed(), [])
        for (let i = 0; i < row.length; i++) {
          for (let j = i + 1; j < row.length; j++) covered.add(`${i},${j}:${row[i]}${row[j]}`)
        }
      }
    }
    assert.equal(covered.size, 1225 * 16)
  } finally {
    db.close()
  }
})
