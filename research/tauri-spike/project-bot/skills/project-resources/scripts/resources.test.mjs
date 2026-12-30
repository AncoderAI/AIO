import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./resources.mjs', import.meta.url))
function invoke(value, expectedExit = 0) {
  const input = typeof value === 'string' ? value : JSON.stringify(value)
  const result = spawnSync(process.execPath, [script], { input, encoding: 'utf8' })
  assert.equal(result.status, expectedExit, result.stderr)
  assert.equal(result.stderr, '')
  assert.doesNotMatch(result.stdout, /private-marker/)
  return JSON.parse(result.stdout)
}

const scope = { projectId: 'p1', workspaceId: 'w1' }
const remote = {
  ...scope, nodeId: 'remote1', kind: 'remote', authorized: true, online: true,
  tools: ['node24', 'git'], freeSlots: 2, allowedDataIds: ['bundle1', 'bundle2'],
}
const local = { ...remote, kind: 'local', nodeId: 'local1', allowedDataIds: [] }
const plan = {
  ...scope, action: 'plan', tools: ['node24'], slots: 2, dataIds: ['bundle1'], nodes: [remote, local],
}

test('defaults to local and never spills a busy local task to remote', () => {
  assert.deepEqual(invoke({ ...plan, nodes: [remote, { ...local, freeSlots: 1 }] }), {
    selected: null, eligible: [],
    excluded: [{ nodeId: 'remote1', reason: 'local_only' }, { nodeId: 'local1', reason: 'capacity' }],
  })
  assert.equal(invoke({ ...plan, nodeId: 'remote1', localOnly: true }).selected, null)
})

test('prefers local, preserves host order and respects explicit selection', () => {
  const request = { ...plan, localOnly: false, nodes: [remote, { ...remote, nodeId: 'r2' }, local] }
  assert.deepEqual(invoke(request).eligible, ['local1', 'remote1', 'r2'])
  assert.equal(invoke({ ...request, nodeId: 'r2' }).selected, 'r2')
  assert.equal(invoke({ ...request, nodeId: 'unknown' }).selected, null)
})

test('does not disclose unauthorized or unrelated nodes', () => {
  const nodes = [
    { ...remote, authorized: 'true', nodeId: 'private-marker' },
    { ...remote, projectId: 'p2' },
    { ...local, workspaceId: 'w2' },
  ]
  assert.deepEqual(invoke({ ...plan, localOnly: false, nodes }), { selected: null, eligible: [], excluded: [] })
})

test('checks readiness, exact tools, capacity and every remote data grant', () => {
  const nodes = [
    { ...remote, online: false },
    { ...remote, nodeId: 'r2', tools: ['node240'] },
    { ...remote, nodeId: 'r3', freeSlots: '2' },
    { ...remote, nodeId: 'r4', allowedDataIds: ['bundle1', 'bundle20'] },
    { ...remote, nodeId: 'r5', allowedDataIds: undefined },
  ]
  const result = invoke({ ...plan, localOnly: false, nodes, dataIds: ['bundle1', 'bundle2'] })
  assert.equal(result.selected, null)
  assert.deepEqual(result.excluded.map(item => item.reason), [
    'offline', 'missing_tool', 'capacity', 'data_scope', 'data_scope',
  ])
})

test('rejects ambiguous snapshots and malformed or unexpected inputs without echoing secrets', () => {
  for (const patch of [
    { nodes: [remote, remote] }, { localOnly: 'false' }, { slots: 0 }, { dataIds: undefined },
    { dataIds: ['../private-marker'] }, { credentials: 'private-marker' }, { run: {} },
  ]) assert.deepEqual(invoke({ ...plan, ...patch }, 1), { error: 'invalid_input' })
  assert.deepEqual(invoke('{"private-marker":', 1), { error: 'invalid_input' })
})

const run = { projectId: 'p1', nodeId: 'remote1', runId: 'attempt1' }
const request = { action: 'reconcile', run, cancelRequested: true, receipt: null }
const receipt = { ...run, status: 'running' }

test('retains cancellation through disconnect and requests it against the same live run', () => {
  assert.deepEqual(invoke(request), { next: 'recheck', terminal: false })
  assert.deepEqual(invoke({ ...request, receipt }), { next: 'request_cancel', terminal: false })
  assert.deepEqual(invoke({ ...request, receipt, cancelRequested: false }), { next: 'monitor', terminal: false })
})

test('uses actual terminal outcome even after cancellation and returns stable replay advice', () => {
  for (const status of ['succeeded', 'failed', 'cancelled']) {
    const input = { ...request, receipt: { ...run, status, log: 'private-marker' } }
    const expected = { next: 'settle', terminal: true, status }
    assert.deepEqual(invoke(input), expected)
    assert.deepEqual(invoke(input), expected)
  }
})

test('rejects unrelated terminal receipts and unknown states', () => {
  for (const key of Object.keys(run)) {
    const other = { ...run, [key]: 'other', status: 'succeeded' }
    assert.deepEqual(invoke({ ...request, receipt: other }, 1), { error: 'receipt_mismatch' })
  }
  assert.deepEqual(invoke({ ...request, receipt: { ...run, status: 'lost' } }, 1), { error: 'invalid_input' })
})
