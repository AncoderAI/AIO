import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { plan } from './plan.mjs'

const tree = { worktreeId: 'main-tree', branch: 'main' }
const api = { repositoryId: 'api', targets: [tree, { worktreeId: 'other', branch: 'dev' }] }
const ui = { repositoryId: 'ui', targets: [tree] }
const repositories = [api, ui]
const first = { ...tree, repositoryId: 'api', workItemId: 'a', state: 'pending', file: 'src/index.ts' }
const second = { ...first, repositoryId: 'ui', workItemId: 'b' }

test('same relative file and tree names stay scoped to the chosen repository', () => {
  const items = [first, second, { ...second, workItemId: 'c', ...api.targets[1] },
    { ...first, workItemId: 'd', branch: 'dev' }, { ...first, workItemId: 'e', ...api.targets[1] }]
  const rows = plan({ repositories, items })
  assert.deepEqual(rows.map((row) => [row.repositoryId, row.decision]), [
    ['api', 'candidate'], ['ui', 'candidate'], ['ui', 'target_changed'],
    ['api', 'target_changed'], ['api', 'candidate'],
  ])
  assert.ok(rows.every((row) => !('file' in row)))
})

test('partial failure blocks dependents only, without replaying previous work', () => {
  const items = [
    { ...second, dependsOn: ['a', 'missing', 'a'] },
    { ...first, state: 'failed' },
    { ...second, workItemId: 'c' },
    { ...second, workItemId: 'd', state: 'active' },
    { ...first, workItemId: 'e', state: 'unknown' },
  ]
  const rows = plan({ repositories, items })
  assert.deepEqual(rows.map((row) => row.decision), ['blocked', 'hold', 'candidate', 'hold', 'hold'])
  assert.deepEqual(rows[0].blockers, [
    { workItemId: 'a', state: 'failed' }, { workItemId: 'missing', state: 'missing' },
  ])
})

test('unlink stops new dispatch while preserving accepted cross-repository evidence', () => {
  const items = [{ ...second, dependsOn: ['a'] }, { ...first, state: 'accepted' },
    { ...first, workItemId: 'c' }]
  const rows = plan({ repositories: [ui], items })
  assert.deepEqual(rows.map((row) => row.decision), ['candidate', 'hold', 'unlinked'])
  assert.equal(rows[1].linked, false)
  assert.equal(rows[1].state, 'accepted')
  assert.equal(plan({ repositories, items })[2].decision, 'candidate')
})

test('pending cycles cannot produce candidates', () => {
  const items = [{ ...first, dependsOn: ['b'] }, { ...second, dependsOn: ['a'] }]
  assert.deepEqual(plan({ repositories, items }).map((row) => row.decision), ['blocked', 'blocked'])
})

test('reject ambiguous snapshots and missing state', () => {
  for (const input of [
    { repositories: [api, api], items: [] },
    { repositories: [{ ...api, targets: [tree, tree] }], items: [] },
    { repositories, items: [first, { ...second, workItemId: 'a' }] },
    { repositories, items: [{ ...first, state: undefined }] },
    { repositories, items: [{ ...first, dependsOn: ['a'] }] },
    { repositories, items: [{ ...first, branch: '' }] },
  ]) assert.throws(() => plan(input), /invalid_input/)
})

test('CLI returns stable JSON and redacts malformed input', () => {
  const script = fileURLToPath(new URL('./plan.mjs', import.meta.url))
  const run = (input) => spawnSync(process.execPath, [script], { input, encoding: 'utf8' })
  const snapshot = { repositories, items: [first] }
  const ok = run(JSON.stringify(snapshot))
  assert.equal(ok.status, 0)
  assert.deepEqual(JSON.parse(ok.stdout), plan(snapshot))
  const bad = run('private invalid data')
  assert.equal(bad.status, 1)
  assert.deepEqual(JSON.parse(bad.stdout), { error: 'invalid_input' })
  assert.equal(bad.stderr, '')
})
