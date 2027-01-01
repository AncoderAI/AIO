import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createResourceRpc } from './resource-rpc.ts'

const scope = { subject: 'alice', projectId: 'a', generation: 1, id: 'review-checklist' } as const
const request = { ...scope, method: 'resource.read', version: 1 }
const subscribe = { ...request, method: 'resource.subscribe', eventVersion: 1 }
const denied = { ok: false, error: 'denied' }
const busy = { ok: false, error: 'busy' }
const success = { ok: true }
const allow = () => true

function deferredRead() {
  let resolve!: (text: string) => void
  let reject!: (error: Error) => void
  const promise = new Promise<string>((accept, fail) => {
    resolve = accept
    reject = fail
  })
  return { promise, resolve, reject }
}

function fixture() {
  const events: unknown[] = []
  const reads: unknown[] = []
  const router = createResourceRpc(async binding => {
    reads.push(binding)
    return '内置清单'
  })
  const channel = router.bind(scope, allow, event => events.push(event))
  return { router, channel, events, reads }
}

test('only an explicit host grant permits the frozen binding', async () => {
  const { router, reads } = fixture()
  for (const authorize of [undefined, () => false, () => { throw Error('private') }]) {
    assert.deepEqual(await router.bind(scope, authorize).dispatch(request), denied)
  }
  const mutable = { ...scope, projectId: 'a' }
  const channel = router.bind(mutable, allow)
  mutable.projectId = 'b'
  assert.deepEqual(await channel.dispatch(request), { ok: true, text: '内置清单' })
  assert.deepEqual(reads, [scope])
  assert.ok(Object.isFrozen(reads[0]))
})

test('reject malformed or forged messages before calling the reader', async () => {
  const { channel, reads, events } = fixture()
  for (const change of [
    { subject: 'bob' }, { projectId: 'b' }, { generation: 2 }, { generation: '1' },
    { id: 'handoff-checklist' }, { id: 'onboarding-guide' }, { id: 'wiki-search' }, { id: 'trace-summary' },
    { id: '../secret' }, { version: 2 }, { version: '1' },
    { method: 'resource.write' }, { method: 'constructor' }, { command: 'run' },
    { eventVersion: 1 }, { [Symbol()]: true },
  ]) assert.deepEqual(await channel.dispatch({ ...request, ...change }), denied)
  let accessed = false
  for (const input of [
    null, [], 'read', Object.create(request), { ...subscribe, eventVersion: 2 },
    { ...request, get id() { accessed = true; return scope.id } },
  ]) assert.deepEqual(await channel.dispatch(input), denied)
  channel.invalidate()
  assert.equal(accessed, false)
  assert.deepEqual([reads, events], [[], []])
})

test('binds the onboarding guide resource independently', async () => {
  const onboarding = { ...scope, id: 'onboarding-guide' } as const
  const router = createResourceRpc(async binding => `${binding.id} text`)
  const channel = router.bind(onboarding, allow)
  assert.deepEqual(await channel.dispatch({ ...request, ...onboarding }), { ok: true, text: 'onboarding-guide text' })
  assert.deepEqual(await channel.dispatch({ ...request, ...onboarding, id: 'handoff-checklist' }), denied)
})

test('binds wiki search and trace summary resources independently', async () => {
  const router = createResourceRpc(async binding => `${binding.id} text`)
  for (const id of ['wiki-search', 'trace-summary'] as const) {
    const binding = { ...scope, id } as const
    const channel = router.bind(binding, allow)
    assert.deepEqual(await channel.dispatch({ ...request, ...binding }), { ok: true, text: `${id} text` })
    assert.deepEqual(await channel.dispatch({ ...request, ...binding, id: 'handoff-checklist' }), denied)
    assert.deepEqual(await channel.dispatch({ ...request, ...binding, id: 'onboarding-guide' }), denied)
  }
})

test('another project or generation cannot reuse the original channel', async () => {
  const { router, channel } = fixture()
  for (const change of [{ projectId: 'b' }, { generation: 2 }]) {
    const other = router.bind({ ...scope, ...change }, allow)
    assert.deepEqual(await other.dispatch(request), denied)
    assert.deepEqual(await channel.dispatch({ ...request, ...change }), denied)
    assert.equal((await other.dispatch({ ...request, ...change })).ok, true)
  }
  assert.throws(() => router.bind({ ...scope, generation: NaN }, allow))
  assert.throws(() => router.bind({ ...scope, subject: 'x'.repeat(1024) }, allow))
})

test('check live grants again after await and suppress stale results', async () => {
  let active = true
  const router = createResourceRpc(async () => 'secret')
  const channel = router.bind(scope, () => active)
  const result = channel.dispatch(request)
  active = false
  assert.deepEqual(await result, denied)
  active = true
  assert.deepEqual(await channel.dispatch(request), denied)
})

test('timeout aborts but a non-cooperative read retains its global slot', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = deferredRead()
  let signal: AbortSignal | undefined
  const router = createResourceRpc((_, cancellation) => {
    if (signal) return Promise.resolve('fresh')
    signal = cancellation
    return pending.promise
  }, 1, 20)
  const first = router.bind(scope, allow).dispatch(request)
  const second = router.bind(scope, allow)
  assert.deepEqual(await second.dispatch(request), busy)
  t.mock.timers.tick(20)
  assert.deepEqual(await first, { ok: false, error: 'timeout' })
  assert.ok(signal?.aborted)
  assert.deepEqual(await second.dispatch(request), busy)
  pending.resolve('late')
  await pending.promise
  assert.deepEqual(await second.dispatch(request), { ok: true, text: 'fresh' })
})

test('explicit revocation cancels pending reads and drops subscriptions', async () => {
  const pending = deferredRead()
  const router = createResourceRpc(() => pending.promise)
  const channel = router.bind(scope, allow, () => assert.fail('stale event'))
  assert.deepEqual(await channel.dispatch(subscribe), success)
  const result = channel.dispatch(request)
  channel.revoke()
  channel.revoke()
  assert.deepEqual(await result, denied)
  channel.invalidate()
  assert.deepEqual(await channel.dispatch(subscribe), denied)
  pending.reject(Error('late'))
})

test('one subscription per binding, explicit cleanup and event reauthorization', async () => {
  const { channel, events, router } = fixture()
  for (let i = 0; i < 2; i++) assert.deepEqual(await channel.dispatch(subscribe), success)
  channel.invalidate()
  assert.deepEqual(events.slice(), [{ ...scope, method: 'resource.changed', version: 1 }])
  assert.deepEqual(await channel.dispatch({ ...subscribe, method: 'resource.unsubscribe' }), success)
  channel.invalidate()
  let active = true
  const other = router.bind(scope, () => active, event => events.push(event))
  await other.dispatch(subscribe)
  active = false
  other.invalidate()
  active = true
  other.invalidate()
  assert.equal(events.length, 1)
})

test('invalid limits fail closed and reader failures release capacity without leaking details', async () => {
  const read = async () => { throw Error('private') }
  assert.throws(() => createResourceRpc(read, Infinity))
  assert.throws(() => createResourceRpc(read, 1, 0))
  const channel = createResourceRpc(read, 1).bind(scope, allow)
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await channel.dispatch(request), { ok: false, error: 'failed' })
  }
})

test('read permission cannot authorize subscriptions', async () => {
  const { router } = fixture()
  const channel = router.bind(scope, (_, method) => method === 'resource.read', () => assert.fail('event'))
  assert.equal((await channel.dispatch(request)).ok, true)
  assert.deepEqual(await channel.dispatch(subscribe), denied)
  channel.invalidate()
})

test('oversized results and synchronous reader errors fail closed', async () => {
  const router = createResourceRpc(() => {
    if (attempt++ === 0) throw Error('private')
    return Promise.resolve('x'.repeat(65537))
  }, 1)
  let attempt = 0
  const channel = router.bind(scope, allow)
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await channel.dispatch(request), { ok: false, error: 'failed' })
  }
})
