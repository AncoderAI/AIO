import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./handoff.mjs', import.meta.url))
const source = { task: 'inspect', generation: 2 }
const original = { ...source, status: 'failed', dispatchId: 'req-1' }
const replacement = { task: 'next', generation: 1, replaces: 'inspect', status: 'failed', dispatchId: 'req-2' }
const applied = { id: 'push-1', state: 'applied', receipt: 'ref-1' }

function check(overrides, expectedExit = 0) {
  const input = { source, tasks: [original], effectsComplete: true, effects: [], ...overrides }
  const run = spawnSync(process.execPath, [script], { input: JSON.stringify(input), encoding: 'utf8' })
  assert.equal(run.status, expectedExit, run.stderr)
  return JSON.parse(run.stdout)
}

test('disconnect and unconfirmed restart cannot establish a stopped generation', () => {
  for (const change of [{ status: 'running' }, { unconfirmed: true }]) {
    assert.equal(check({ tasks: [{ ...original, ...change }] }).decision, 'pending')
  }
  assert.equal(check({ tasks: [] }).decision, 'refresh')
  assert.equal(check({ tasks: [{ ...original, generation: 3 }] }).decision, 'refresh')
  assert.equal(check({ tasks: [{ ...original, status: 'idle' }] }).decision, 'verify_result')
})

test('review preserves applied actions once and omits raw task and receipt content', () => {
  const result = check({
    tasks: [{ ...original, error: 'secret', resume: 'private', lastResult: 'retry push' }],
    effects: [applied, applied, { id: 'create', state: 'not-applied', receipt: 'absent' }],
  })
  assert.deepEqual(result, { decision: 'review', chain: [original], doNotRepeat: ['push-1'], unresolved: [] })
})

test('missing evidence, unknown outcomes and late contradictory receipts block review', () => {
  assert.equal(check({ effectsComplete: undefined }).decision, 'reconcile_effects')
  for (const effect of [{ ...applied, receipt: '' }, { ...applied, state: 'unknown' },
    { ...applied, state: 'not-applied', receipt: 'late' }]) {
    const result = check({ effects: [applied, effect] })
    assert.equal(result.decision, 'reconcile_effects')
    assert.deepEqual(result.unresolved, ['push-1'])
    assert.deepEqual(result.doNotRepeat, ['push-1'])
  }
})

test('late predecessor success cannot replace the successor or leak its output', () => {
  const late = { ...original, status: 'idle', lastResult: 'success' }
  const current = { ...replacement, status: 'running' }
  const result = check({ tasks: [current, late] })
  assert.equal(result.decision, 'pending')
  assert.deepEqual(result.chain, [{ ...original, status: 'idle' }, current])
  assert.equal(check({ tasks: [late, { ...current, status: 'idle' }] }).decision, 'verify_replacement')
})

test('failed replacement retains both receipts and prior effects without a new plan', () => {
  assert.deepEqual(check({ tasks: [replacement, original], effects: [applied] }), {
    decision: 'replacement_failed', chain: [original, replacement], doNotRepeat: ['push-1'], unresolved: [],
  })
})

test('duplicate names, competing successors and incomplete ancestry cannot produce review', () => {
  assert.equal(check({ tasks: [original, original] }).decision, 'ambiguous_history')
  const competing = { ...replacement, task: 'another' }
  assert.equal(check({ tasks: [original, replacement, competing] }).decision, 'ambiguous_history')
  assert.equal(check({ tasks: [replacement], source: replacement }).decision, 'refresh')
  assert.deepEqual(check({ effects: [null] }, 1), { error: 'invalid_input' })
})
