import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./limits.mjs', import.meta.url))
const hold = { id: 'run-1', slots: 1, reserved: 30 }
const snapshot = {
  maxConcurrent: 2, budget: 100, spent: 50, holds: [hold],
  enforceable: true, reconciled: true, request: { slots: 1, upperBound: 20 },
}

function run(patch, status = 0) {
  const input = typeof patch === 'string' ? patch : JSON.stringify({ ...snapshot, ...patch })
  const child = spawnSync(process.execPath, [script], { input, encoding: 'utf8' })
  assert.equal(child.status, status, child.stderr)
  return JSON.parse(child.stdout)
}

function expectBlocked(patch, reason) {
  const result = run(patch)
  assert.equal(result.decision, 'blocked')
  assert.equal(result.reason, reason)
}

test('exact fit still requires host admission and duplicate receipts count once', () => {
  assert.deepEqual(run({ holds: [hold, hold] }), {
    decision: 'host_check', available: { slots: 1, amount: 20 },
  })
  expectBlocked({ holds: [hold, { ...hold, reserved: 0 }] }, 'conflicting_reservation')
  expectBlocked({ holds: [hold, { ...hold, slots: 0 }] }, 'conflicting_reservation')
})

test('a competing reservation in the refreshed snapshot occupies the last slot', () => {
  const competing = { id: 'run-2', slots: 1, reserved: 0 }
  expectBlocked({ holds: [hold, competing] }, 'concurrency_full')
  expectBlocked({ request: { slots: 2, upperBound: 20 } }, 'concurrency_full')
  expectBlocked({ maxConcurrent: 0 }, 'request_exceeds_limit')
})

test('restart requires reconciliation and slot release alone does not settle money', () => {
  expectBlocked({ reconciled: false, holds: [] }, 'reconcile_required')
  expectBlocked({ reconciled: undefined }, 'reconcile_required')
  const request = { slots: 2, upperBound: 21 }
  expectBlocked({ holds: [{ ...hold, slots: 0 }], request }, 'insufficient_budget')
  assert.deepEqual(run({ holds: [], spent: 79, request }), {
    decision: 'host_check', available: { slots: 2, amount: 21 },
  })
})

test('missing enforcement or incomplete costs block restricted work', () => {
  for (const enforceable of [false, undefined, 'true']) expectBlocked({ enforceable }, 'unsupported')
  expectBlocked({ spent: null }, 'unknown_spend')
  expectBlocked({ holds: [{ ...hold, reserved: undefined }] }, 'unknown_reservation')
  for (const upperBound of [undefined, null, -1, 0.5, '0', Number.MAX_SAFE_INTEGER + 1]) {
    expectBlocked({ request: { slots: 1, upperBound } }, 'unknown_upper_bound')
  }
})

test('exhaustion takes precedence over a queue even at zero estimated cost', () => {
  for (const budget of [0, 49, 80]) {
    expectBlocked({ budget, maxConcurrent: 1, request: { slots: 1, upperBound: 0 } }, 'budget_exhausted')
  }
})

test('only explicit null disables a dimension', () => {
  assert.deepEqual(run({ budget: null, spent: undefined, request: { slots: 1 } }), {
    decision: 'host_check', available: { slots: 1, amount: null },
  })
  expectBlocked({ maxConcurrent: null, spent: 71 }, 'budget_exhausted')
  assert.deepEqual(run({ budget: null, maxConcurrent: null, enforceable: false }), { decision: 'host_check' })
})

test('malformed JSON, missing limits and invalid counts fail the CLI', () => {
  for (const patch of ['{', 'null', { budget: undefined }, { maxConcurrent: undefined },
    { budget: -1 }, { maxConcurrent: 1.2 }, { holds: null }, { holds: [{ ...hold, id: '' }] },
    { holds: [{ ...hold, slots: -1 }] }, { request: { slots: 0 } }]) {
    assert.deepEqual(run(patch, 1), { error: 'invalid_input' })
  }
})
