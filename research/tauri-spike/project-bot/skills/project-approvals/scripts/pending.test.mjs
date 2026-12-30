import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./pending.mjs', import.meta.url))
const request = {
  projectId: 'p', kind: 'task', target: 'review', generation: 2, currentGeneration: 2,
  requestId: 'r', revision: 'v1', status: 'pending', action: 'write', resource: 'src/a',
  risk: 'overwrite', expiresAt: null, remote: true,
}

function run(input, code = 0) {
  const result = spawnSync(process.execPath, [script], { input, encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, code, result.stderr || result.stdout)
  return JSON.parse(result.stdout)
}

function snapshot(requests, selected, code) {
  return run(JSON.stringify({ projectId: 'p', requests, selected }), code)
}

test('deduplicates per executor, preserves session fallback and omits unrelated fields', () => {
  const bot = { ...request, kind: 'bot', generation: 'g', currentGeneration: 'g', remote: false, risk: null }
  const report = snapshot([request, bot, { ...request, token: 'private' }])
  assert.deepEqual(report, snapshot([bot, request]))
  assert.equal(report.count, 2)
  const [manual, native] = report.pending
  assert.equal(manual.route, 'session')
  assert.equal(manual.risk, null)
  assert.equal(native.route, 'native')
  assert.deepEqual(snapshot([bot], manual), { match: manual })
  assert.deepEqual(snapshot([request], native), { match: native })
})

test('rejects replay, scope changes, replacement runs and altered decisions', () => {
  const [selected] = snapshot([request]).pending
  for (const change of [
    { projectId: 'other' }, { target: 'other' }, { requestId: 'other' },
    { currentGeneration: 3 }, { currentGeneration: 3, generation: 3 },
    { status: 'approved' }, { status: 'denied' }, { status: 'revoked' },
    { expiresAt: 1 }, { revision: 'v2' }, { action: 'delete' },
    { resource: 'src/b' }, { risk: 'unknown' }, { remote: false },
  ]) {
    assert.deepEqual(snapshot([{ ...request, ...change }], selected, 1), { error: 'stale_selection' })
  }
  assert.deepEqual(snapshot([], selected, 1), { error: 'stale_selection' })
})

test('lists only live local requests and rejects inconsistent snapshots in either order', () => {
  assert.deepEqual(snapshot([
    { ...request, projectId: 'other' }, { ...request, expiresAt: 1 },
    { ...request, generation: 1 }, { ...request, status: 'approved' },
  ]), { count: 0, pending: [] })
  for (const change of [{ status: 'approved' }, { resource: 'other' }, { currentGeneration: 3 }]) {
    const other = { ...request, ...change }
    for (const rows of [[other, request], [request, other]]) {
      assert.deepEqual(snapshot(rows, undefined, 1), { error: 'conflict' })
    }
  }
})

test('malformed input fails without echoing sensitive data', () => {
  assert.deepEqual(run('private', 1), { error: 'invalid_input' })
  for (const change of [{ remote: 'yes' }, { expiresAt: 'never' }, { revision: '' }, { generation: 0 }]) {
    assert.deepEqual(snapshot([{ ...request, ...change }], undefined, 1), { error: 'invalid_request' })
  }
})
