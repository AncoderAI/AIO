import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./messaging.mjs', import.meta.url))
const grant = { id: 'g', from: 'a', to: 'b', status: 'active', mode: 'once', used: false }
const send = { action: 'send', projectId: 'a', targetProjectId: 'b', origin: 'user', grant }
const used = { ...grant, used: true, requestId: 'm' }
const request = {
  id: 'm', grantId: 'g', from: 'a', to: 'b', kind: 'request', status: 'delivered', replyId: null,
}
const reply = { action: 'reply', projectId: 'b', requestId: 'm', grant: used, request }
const read = { ...reply, action: 'read', projectId: 'a' }

function check(input, expected = { error: 'message_unavailable' }) {
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8', input: typeof input === 'string' ? input : JSON.stringify(input),
  })
  assert.equal(result.status, expected.error ? 1 : 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), expected)
}

test('default closed, denied and revoked grants block every action', () => {
  for (const input of [send, reply, read]) {
    check({ ...input, grant: undefined })
    for (const status of ['denied', 'revoked', 'expired', 'pending']) {
      check({ ...input, grant: { ...input.grant, status } })
    }
  }
  check('{', { error: 'invalid_input' })
})

test('only the granted direction matches and once cannot be reused', () => {
  const expected = { action: 'send', grantId: 'g', targetProjectId: 'b' }
  check({ ...send, body: 'private', manage: true }, expected)
  check({ ...send, grant: { ...grant, mode: 'ongoing', used: true } }, expected)
  check({ ...send, grant: used })
  check({ ...send, grant: { ...grant, used: true } })
  check({ ...send, grant: { ...grant, mode: 'unknown' } })
  check({ ...send, projectId: 'b', targetProjectId: 'a' })
  check({ ...send, targetProjectId: 'c' })
  check({ ...send, targetProjectId: 'a', grant: { ...grant, to: 'a' } })
})

test('a consumed grant matches only the original request and its first reply', () => {
  check(reply, { action: 'reply', grantId: 'g', requestId: 'm', targetProjectId: 'a' })
  check({ ...reply, grant })
  check({ ...reply, projectId: 'a' })
  check({ ...reply, targetProjectId: 'c' })
  check({ ...reply, request: { ...request, replyId: 'r' } })
  for (const input of [read, reply]) {
    check({ ...input, requestId: 'other' })
    check({ ...input, grant: { ...used, requestId: 'other' } })
    for (const change of [{ grantId: 'other' }, { from: 'c' }, { to: 'c' }, { status: 'failed' }]) {
      check({ ...input, request: { ...request, ...change } })
    }
  }
})

test('no forwarding, reply chains or management actions', () => {
  check({ ...send, origin: 'message' })
  check({ ...send, origin: undefined })
  check({ ...send, requestId: 'm' })
  check({ ...reply, request: { ...request, kind: 'reply' } })
  check({ ...send, action: 'manage' })
  check({ ...read, action: 'task-read' })
})

test('only the sender can look up the correlated reply without disclosing content', () => {
  const expected = { action: 'read', grantId: 'g', requestId: 'm', replyId: null }
  check(read, expected)
  const answered = { ...read, request: { ...request, replyId: 'r', body: 'private' } }
  check(answered, { ...expected, replyId: 'r' })
  for (const projectId of ['b', 'c']) check({ ...answered, projectId })
  check({ ...read, request: { ...request, replyId: 'm' } })
  check({ ...read, request: undefined })
})
