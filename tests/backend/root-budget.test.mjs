// node --test tests/backend/root-budget.test.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { build } from 'esbuild'
import { RootAdmission, freshRoot } from '../../research/tauri-spike/headless/root-admission.ts'

const { outputFiles } = await build({
  entryPoints: ['research/tauri-spike/headless/root-budget.ts'],
  bundle: true, write: false, platform: 'node', format: 'esm',
})
const { RootBudget } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

const limits = { mode: 'strict', steps: 10, durationMs: 60_000, tokens: 10_000 }
const request = (id, input = 2000, output = 1000) => ({
  id, kind: 'model', payload: 'final request', input, output, controlled: true,
})

function fixture(t, policy = limits) {
  const root = freshRoot('project')
  const uri = 'file:' + root.id + '?mode=memory&cache=shared'
  let now = 100
  function connect() {
    const db = new DatabaseSync(uri)
    t.after(() => { if (db.isOpen) db.close() })
    return { db, budget: new RootBudget(db, () => now), admission: new RootAdmission(db) }
  }
  const host = connect()
  host.budget.open(root, policy)
  return { ...host, root, connect, tick: ms => { now += ms } }
}

test('one step per attempt across descendants, duplicate calls never give a second dispatch', t => {
  const { budget, root } = fixture(t)
  for (let i = 0; i < 10; i++) {
    const call = { ...request(String(i), 0, 0), kind: ['tool', 'delegate', 'model'][i % 3] }
    const digest = budget.reserve(root, call)
    assert.equal(budget.reserve(root, call), digest)
    const permit = budget.claim(root, call)
    assert.equal(permit.digest, digest)
    assert.ok(Object.isFrozen(permit))
    assert.throws(() => budget.claim(root, call), /claimed/)
    budget.settle(root, call.id, digest, 0)
    assert.equal(budget.reserve(root, call), digest)
    assert.throws(() => budget.claim(root, call), /claimed/)
  }
  assert.throws(() => budget.reserve(root, request('retry')), /steps/)
})

test('changed final bytes or bounds need fresh admission, scope and generation bind receipts', t => {
  const { budget, root } = fixture(t)
  const call = request('same')
  const digest = budget.reserve(root, call)
  for (const change of [{ payload: 'append' }, { output: 2 }, { kind: 'tool' }, { controlled: false }]) {
    assert.throws(() => budget.reserve(root, { ...call, ...change }))
    assert.throws(() => budget.claim(root, { ...call, ...change }))
  }
  assert.throws(() => budget.settle(root, call.id, digest, 1))
  const permit = budget.claim(root, call)
  call.payload = 'changed'
  assert.equal(permit.payload, 'final request')
  for (const other of [{ ...root, scope: 'other' }, freshRoot(root.scope)]) {
    budget.open(other, limits)
    assert.notEqual(budget.reserve(other, request('same')), digest)
    budget.claim(other, request('same'))
    assert.throws(() => budget.settle(other, 'same', digest, 1))
  }
})

test('reopening cannot reset elapsed queue time or loosen policy', t => {
  const { root, budget, connect, db, tick } = fixture(t)
  const peer = connect()
  budget.reserve(root, request('queued'))
  db.close()
  tick(59_999)
  peer.budget.open(root, limits)
  assert.throws(() => peer.budget.open(root, { ...limits, mode: 'observe' }))
  peer.budget.reserve(root, request('last'))
  tick(1)
  assert.throws(() => peer.budget.claim(root, request('queued')), /deadline/)
  assert.throws(() => peer.budget.reserve(root, request('next')), /deadline/)
})

test('two connections compete for 4000 remaining, pending reservations survive reconnect', t => {
  const { root, budget, connect } = fixture(t)
  const first = request('first', 6000, 4000)
  budget.reserve(root, first)
  const { digest } = budget.claim(root, first)
  budget.settle(root, first.id, digest, 6000)
  const peer = connect().budget
  // Enter the competing connection while the first is checking time under its write lock.
  let raced = false
  const parent = new RootBudget(connect().db, () => {
    assert.throws(() => peer.reserve(root, request('child')), /locked|busy/i)
    raced = true
    return 100
  })
  parent.reserve(root, request('parent'))
  assert.ok(raced)
  assert.throws(() => peer.reserve(root, request('child')), /tokens/)
  const recovered = connect().budget
  assert.throws(() => recovered.reserve(root, request('too much', 1)), /tokens/)
  recovered.reserve(root, request('exact', 0))
})

test('stop and advance fence dispatch, verified late usage only affects its original generation once', t => {
  const { root, budget, admission, tick, connect } = fixture(t)
  const call = request('sent')
  const digest = budget.reserve(root, call)
  budget.claim(root, call)
  budget.reserve(root, request('queued'))
  admission.stop(root)
  assert.throws(() => budget.claim(root, request('queued')), /cancelled/)
  assert.throws(() => budget.reserve(root, request('new')), /cancelled/)
  tick(60_000)
  const next = { ...root, generation: 2 }
  admission.advance(next)
  assert.throws(() => budget.claim(root, request('queued')), /stale/)
  budget.open(next, limits)
  assert.notEqual(budget.reserve(next, call), digest)
  budget.claim(next, call)
  assert.throws(() => budget.settle(next, call.id, digest, 1))
  assert.equal(budget.settle(root, call.id, digest, 2400), true)
  assert.equal(connect().budget.settle(root, call.id, digest, 2400), false)
  assert.throws(() => budget.settle(root, call.id, digest, 200))
  budget.reserve(next, request('rest', 6000))
})

test('uncontrolled CLI and unknown bounds require explicit observation', t => {
  const { budget, root } = fixture(t)
  const cli = { ...request('cli'), controlled: false }
  for (const change of [cli, { input: null }, { output: null }, { input: -1 }, { output: Infinity },
    { input: 0.5 }, { input: Number.MAX_SAFE_INTEGER }]) {
    assert.throws(() => budget.reserve(root, { ...request('bad'), ...change }))
  }
  const observer = fixture(t, { ...limits, mode: 'observe' })
  const unbounded = { ...cli, output: null }
  observer.budget.reserve(observer.root, unbounded)
  assert.equal(observer.budget.claim(observer.root, unbounded).mode, 'observe')
})

test('unknown usage blocks even queued work until reconciliation, overrun remains charged', t => {
  const { budget, root, connect } = fixture(t)
  const call = request('sent')
  const digest = budget.reserve(root, call)
  budget.claim(root, call)
  budget.reserve(root, request('queued'))
  budget.settle(root, call.id, digest, null)
  assert.throws(() => connect().budget.reserve(root, request('more')), /usage/)
  assert.throws(() => budget.claim(root, request('queued')), /usage/)
  budget.settle(root, call.id, digest, 2000)
  const queued = budget.claim(root, request('queued'))
  budget.settle(root, queued.id, queued.digest, 3001)
  assert.throws(() => budget.reserve(root, request('more')), /usage/)
})

test('deadline passing during commit burns the claim without a permit', t => {
  const { root, budget, db } = fixture(t)
  const call = request('slow')
  const digest = budget.reserve(root, call)
  const slow = new RootBudget(db, () => db.isTransaction ? 60_099 : 60_100)
  assert.throws(() => slow.claim(root, call), /deadline/)
  assert.throws(() => budget.claim(root, call), /claimed/)
  assert.equal(budget.settle(root, call.id, digest, 0), true)
})

test('invalid policy and usage cannot mint capacity or reset a reservation', t => {
  const { root, budget } = fixture(t)
  const call = request('full', 9000)
  const digest = budget.reserve(root, call)
  budget.claim(root, call)
  for (const value of [-1, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => budget.open(freshRoot(root.scope), { ...limits, steps: value }))
    assert.throws(() => budget.settle(root, call.id, digest, value))
  }
  assert.throws(() => budget.reserve(root, request('extra')), /tokens/)
  budget.settle(root, call.id, digest, 0)
  budget.reserve(root, request('extra'))
})

test('disk recovery retains pending costs, single-use claims and the original deadline', t => {
  const dir = mkdtempSync(join(tmpdir(), 'aio-budget-disk-'))
  const path = join(dir, 'ledger.sqlite')
  const root = freshRoot('project')
  const call = request('first', 8000, 1000)
  let db = new DatabaseSync(path)
  t.after(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let budget = new RootBudget(db, () => 100)
  budget.open(root, limits)
  const digest = budget.reserve(root, call)
  budget.claim(root, call)
  db.close()

  db = new DatabaseSync(path)
  let now = 60000
  budget = new RootBudget(db, () => now)
  budget.open(root, limits)
  assert.throws(() => budget.claim(root, call), /claimed/)
  assert.throws(() => budget.reserve(root, request('too-large')), /tokens/)
  assert.equal(budget.settle(root, call.id, digest, 6000), true)
  budget.reserve(root, request('queued'))
  now = 60100
  assert.throws(() => budget.claim(root, request('queued')), /deadline/)
})

test('host restart fences unconfirmed sends until a verified receipt arrives', t => {
  const { root, budget, connect } = fixture(t)
  const sent = request('started')
  const queued = request('queued')
  const digest = budget.reserve(root, sent)
  budget.claim(root, sent)
  budget.reserve(root, queued)
  const next = connect().budget
  next.recoverUnsettled()
  assert.throws(() => next.claim(root, queued), /usage/)
  assert.throws(() => next.reserve(root, request('extra')), /usage/)
  assert.equal(next.settle(root, sent.id, digest, 2400), true)
  assert.equal(next.claim(root, queued).id, queued.id)
})

test('a measured overrun on an opaque call blocks already queued dispatches', t => {
  const { root, budget } = fixture(t, { ...limits, mode: 'observe' })
  const sent = { ...request('opaque'), controlled: false, input: null, output: null }
  const queued = request('queued', 0, 0)
  const digest = budget.reserve(root, sent)
  budget.claim(root, sent)
  budget.reserve(root, queued)
  budget.settle(root, sent.id, digest, 12000)
  assert.throws(() => budget.claim(root, queued), /usage/)
})
