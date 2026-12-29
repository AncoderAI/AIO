import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./routing.mjs', import.meta.url))
const first = {
  agent: 'a', model: 'one', ready: true, admitted: true, capabilities: ['review'],
  price: { value: 2, currency: 'USD', unit: 'million-input-tokens', source: 'rate-a' },
  quota: { value: 10, unit: 'requests', current: true, source: 'limit-a' },
  latency: { value: 800, task: 'review', samples: 4, source: 'runs-a' },
}
const second = {
  ...first, agent: 'b',
  price: { ...first.price, value: 1, source: 'rate-b' },
  quota: { ...first.quota, value: 5, source: 'limit-b' },
  latency: { ...first.latency, value: 900, source: 'runs-b' },
}
const fixture = { task: 'review', required: ['review'], selection: {}, candidates: [first, second] }

function run(changes, status = 0) {
  const input = typeof changes === 'string' ? changes : JSON.stringify({ ...fixture, ...changes })
  const result = spawnSync(process.execPath, [script], { input, encoding: 'utf8' })
  assert.equal(result.status, status, result.stderr || result.stdout)
  return JSON.parse(result.stdout)
}

test('keeps evidence in catalog order and compares only the requested metric', () => {
  const result = run({})
  assert.deepEqual(result.eligible, [first, second])
  assert.deepEqual(result.best, [])
  assert.deepEqual(run({ prefer: 'price' }).best, [{ agent: 'b', model: 'one' }])
  for (const prefer of ['quota', 'latency']) {
    assert.deepEqual(run({ prefer, candidates: [second, first] }).best, [{ agent: 'a', model: 'one' }])
  }
})

test('resolved one-off selection takes precedence over price and keeps effort', () => {
  const selection = { agent: 'a', model: 'one', reasoningEffort: 'high' }
  const result = run({ selection, prefer: 'price' })
  assert.deepEqual(result.selection, selection)
  assert.deepEqual(result.eligible, [first])
  assert.deepEqual(result.best, [])
  const missing = run({ selection: { agent: 'a', model: 'missing' } })
  assert.deepEqual(missing.eligible, [])
  assert.equal(missing.excluded[0].reason, 'selection_not_found')
})

test('exhaustion explains a changed pool without silently replacing a pinned agent', () => {
  const exhausted = { ...first, quota: { ...first.quota, value: 0 } }
  const candidates = [exhausted, second]
  assert.deepEqual(run({ candidates }).eligible, [second])
  const pinned = run({ candidates, selection: { agent: 'a' } })
  assert.deepEqual(pinned.eligible, [])
  assert.deepEqual(pinned.excluded, [{ agent: 'a', model: 'one', reason: 'quota_exhausted' }])
})

test('requires readiness, host admission and every required capability', () => {
  for (const [changes, reason] of [
    [{ ready: false }, 'unavailable'],
    [{ admitted: null }, 'not_admitted'],
    [{ capabilities: [] }, 'capability_missing'],
  ]) {
    const result = run({ candidates: [{ ...first, ...changes }] })
    assert.deepEqual(result.eligible, [])
    assert.equal(result.excluded[0].reason, reason)
  }
})

test('unknown, stale or unrelated evidence cannot win or exclude a candidate', () => {
  for (const [prefer, evidence] of [
    ['price', undefined], ['price', { ...first.price, source: '' }],
    ['quota', { ...first.quota, value: 0, current: false }],
    ['latency', { ...first.latency, task: 'build' }],
    ['latency', { ...first.latency, samples: 0 }],
  ]) {
    const result = run({ prefer, candidates: [{ ...first, [prefer]: evidence }, second] })
    assert.equal(result.eligible[0][prefer], null)
    assert.deepEqual(result.best, [])
    assert.equal(result.comparison, 'unknown')
  }
})

test('does not mix denominations or break ties by agent name', () => {
  for (const [prefer, change] of [
    ['price', { currency: 'EUR' }], ['price', { unit: 'output' }], ['quota', { unit: 'tokens' }],
  ]) {
    const other = { ...second, [prefer]: { ...second[prefer], ...change } }
    const result = run({ prefer, candidates: [first, other] })
    assert.equal(result.comparison, 'incompatible')
    assert.deepEqual(result.best, [])
  }
  const tie = { ...second, price: { ...second.price, value: 2 } }
  assert.deepEqual(run({ prefer: 'price', candidates: [tie, first] }).best, [
    { agent: 'b', model: 'one' }, { agent: 'a', model: 'one' },
  ])
})

test('malformed input or ambiguous identities fail without fallback', () => {
  for (const input of ['{', { selection: null }, { selection: { model: 'one' } },
    { selection: { agentId: 'a' } }, { candidates: [first, first] }, { prefer: 'vendor' }, { agent: 'a' }]) {
    assert.deepEqual(run(input, 1), { error: 'invalid_input' })
  }
})
