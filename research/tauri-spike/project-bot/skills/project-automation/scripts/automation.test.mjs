import assert from 'node:assert/strict'
import test from 'node:test'
import { decide } from './automation.mjs'

const request = { projectId: 'p', agentId: 'a', requestId: 'r', action: 'create', fingerprint: 'daily' }
const input = { request, operations: ['create', 'query'], record: null }
const receipt = { outcome: 'confirmed', nativeId: 'n', state: 'active' }

test('only the advertised native action is eligible for a new request', () => {
  assert.deepEqual(decide(input), { decision: 'invoke' })
  assert.deepEqual(decide({ ...input, operations: ['query'] }), { decision: 'unsupported', action: 'create' })
  for (const action of ['update', 'pause', 'resume', 'cancel']) {
    const change = { ...input, request: { ...request, action }, operations: [action] }
    assert.throws(() => decide(change), /invalid_input/)
    assert.deepEqual(decide({ ...change, request: { ...change.request, nativeId: 'n' } }), { decision: 'invoke' })
  }
  assert.throws(() => decide({ ...input, request: { ...request, action: 'schtasks' } }), /invalid_input/)
})

test('a replay returns only native evidence even if the operation is no longer available', () => {
  const replay = { ...input, operations: [], record: { request, receipt } }
  const expected = { decision: 'confirmed', nativeId: 'n', state: 'active' }
  assert.deepEqual(decide(replay), expected)
  const nextRunAt = '2027-01-01T09:00:00+08:00'
  assert.deepEqual(decide({ ...input, record: { request, receipt: { ...receipt, nextRunAt, raw: 'private' } } }),
    { ...expected, nextRunAt })
})

test('missing lookup, pending intent and ambiguous native responses never authorize a retry', () => {
  for (const record of [undefined, {}, { request }, { request, receipt: { outcome: 'accepted' } },
    { request, receipt: { ...receipt, nativeId: '' } }, { request, receipt: { ...receipt, state: null } }]) {
    assert.deepEqual(decide({ ...input, record }), { decision: 'unknown', canQuery: true })
  }
  assert.deepEqual(decide({ ...input, operations: ['create'], record: { request } }),
    { decision: 'unknown', canQuery: false })
  assert.deepEqual(decide({ ...input, record: { request, receipt: { outcome: 'rejected' } } }),
    { decision: 'rejected' })
})

test('a changed scope, operation, target or schedule cannot reuse a receipt', () => {
  const original = { ...request, action: 'pause', nativeId: 'n' }
  for (const key of Object.keys(original)) {
    const record = { request: { ...original, [key]: 'different' }, receipt }
    assert.deepEqual(decide({ ...input, request: original, record }), { decision: 'conflict' })
  }
  const record = { request: original, receipt: { ...receipt, nativeId: 'other' } }
  assert.deepEqual(decide({ ...input, request: original, record }), { decision: 'unknown', canQuery: true })
})

test('read-only reconciliation requires current query support', () => {
  const query = { ...input, request: { ...request, action: 'query' }, record: undefined }
  assert.deepEqual(decide(query), { decision: 'invoke' })
  assert.deepEqual(decide({ ...query, operations: ['create'] }), { decision: 'unsupported', action: 'query' })
})
