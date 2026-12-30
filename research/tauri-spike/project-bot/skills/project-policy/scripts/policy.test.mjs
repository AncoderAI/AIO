import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./policy.mjs', import.meta.url))
const coordinator = { agent: 'pi', model: 'other' }
const executor = { agent: 'codex', model: 'first', reasoningEffort: 'medium' }
const fixture = {
  action: 'resolve',
  role: 'executor',
  policy: { coordinator, executor },
  agents: [{ id: 'pi', ready: true }, { id: 'codex', ready: true }],
  catalog: {
    agent: 'codex',
    models: [
      { id: 'first', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }] },
      { id: 'second' },
    ],
  },
}

function run(overrides, status = 0) {
  const input = typeof overrides === 'string' ? overrides : JSON.stringify({ ...fixture, ...overrides })
  const result = spawnSync(process.execPath, [script], { input, encoding: 'utf8' })
  assert.equal(result.status, status, result.stderr || result.stdout)
  return JSON.parse(result.stdout)
}

test('a serialized update retains both roles across separate invocations', () => {
  const changes = { reasoningEffort: 'high' }
  const { policy } = run({ action: 'update', changes })
  assert.deepEqual(policy, { coordinator, executor: { ...executor, ...changes } })
  assert.deepEqual(run({ policy }), { selection: policy.executor })
  const catalog = { agent: 'pi', models: [{ id: 'other' }] }
  assert.deepEqual(run({ policy, role: 'coordinator', catalog }), { selection: coordinator })
})

test('one-time choices never produce a policy write or leak incompatible defaults', () => {
  assert.deepEqual(run({ changes: { reasoningEffort: 'high' } }),
    { selection: { ...executor, reasoningEffort: 'high' } })
  assert.deepEqual(run({ changes: { model: 'second' } }), { selection: { agent: 'codex', model: 'second' } })
  assert.deepEqual(run({ changes: { agent: 'pi' } }), { selection: { agent: 'pi' } })
  assert.deepEqual(run({}), { selection: executor })
  assert.deepEqual(run({ policy: {} }), { selection: {} })
})

test('clearing stale preferences needs no live provider and preserves unrelated fields', () => {
  const update = { action: 'update', agents: [] }
  const { policy } = run({ ...update, changes: { reasoningEffort: null } })
  assert.deepEqual(policy, { coordinator, executor: { agent: 'codex', model: 'first' } })
  assert.deepEqual(run({ ...update, policy, changes: { agent: null, model: null } }), { policy: { coordinator } })
})

test('offline clears cannot orphan a model or effort, or silently discard preferences', () => {
  const update = { action: 'update', agents: [] }
  assert.deepEqual(run({ ...update, changes: { agent: null } }, 1), { error: 'agent_required' })
  assert.deepEqual(run({ ...update, changes: { model: null } }, 1), { error: 'model_required' })
  assert.deepEqual(run({ ...update, changes: { model: null, reasoningEffort: null } }),
    { policy: { coordinator, executor: { agent: 'codex' } } })
})

test('missing evidence and unsupported choices fail without fallback', () => {
  for (const [input, error] of [
    [{ agents: undefined }, 'agents_unknown'],
    [{ agents: [{ id: 'codex', ready: false }] }, 'agent_unavailable'],
    [{ changes: { agent: 'missing' } }, 'agent_unavailable'],
    [{ catalog: { ...fixture.catalog, agent: 'pi' } }, 'models_unknown'],
    [{ changes: { model: 'missing' } }, 'model_unavailable'],
    [{ action: 'update', changes: { model: 'second' } }, 'efforts_unknown'],
    [{ changes: { reasoningEffort: 'extreme' } }, 'effort_unsupported'],
    [{ policy: {}, changes: { model: 'first' } }, 'agent_required'],
    [{ changes: { agent: 'pi', reasoningEffort: 'high' } }, 'model_required'],
  ]) assert.deepEqual(run(input, 1), { error })
})

test('rejects malformed data, session mutations and unknown fields', () => {
  for (const input of [
    '{', { action: 'resume' }, { sessionId: 'existing' }, { role: 'admin' },
    { policy: null }, { changes: { agent: null } }, { changes: { model: ' ' } },
    { action: 'update', changes: { cwd: 'untrusted' } }, { action: 'update', changes: {} },
  ]) assert.deepEqual(run(input, 1), { error: 'invalid_input' })
})
