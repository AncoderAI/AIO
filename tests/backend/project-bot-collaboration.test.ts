import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { handoff, assertReplacements, recoveryPrompt } from '../../research/tauri-spike/project-bot/handoff'
import { reviewCommits } from '../../research/tauri-spike/project-bot/review'
import { projectMessage } from '../../research/tauri-spike/project-bot/messaging'
import { resources } from '../../research/tauri-spike/project-bot/resources'
import { writeProjectState } from '../../research/tauri-spike/project-bot/lifecycle'
import { instructions, metadataPath, withRegistryLock } from '../../research/tauri-spike/project-bot/tools'

let root: string
const signal = new AbortController().signal
const authorize = async () => {}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'aio-project-'))
  const bundle: Record<string, string> = {}
  for (const name of ['handoff', 'review', 'messaging', 'resources']) {
    const dir = 'research/tauri-spike/project-bot/skills/project-' + name
    bundle[name] = await readFile(dir + '/SKILL.md', 'utf8')
    bundle[name + 'Script'] = await readFile(dir + '/scripts/' + name + '.mjs', 'utf8')
  }
  vi.stubGlobal('AIO_PROJECT_TOOLS', bundle)
  for (const name of ['handoff', 'review', 'messaging', 'resources']) expect(instructions(name)).toContain('project-tool')
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(root, { recursive: true, force: true })
})

it('PB17 fences duplicate successors and keeps external effects unknown', async () => {
  const row = { task: 'first', generation: 1, status: 'failed' as const, agent: 'codex' as const,
    cwd: root, createdAt: '', updatedAt: '' }
  const next = { ...row, task: 'second', replaces: 'first' }
  expect(() => assertReplacements([row], [next])).not.toThrow()
  expect(() => assertReplacements([row], [next, next])).toThrow()
  expect(() => assertReplacements([{ ...row, unconfirmed: true }], [next])).toThrow()
  expect(() => assertReplacements([row, next], [next])).toThrow()
  expect(await handoff([row, next], row, root, signal)).toMatchObject({
    decision: 'reconcile_effects', chain: [{ task: 'first' }, { task: 'second' }],
  })
})

it('PB17 binds operator evidence to the entire failed chain and rejects stale or conflicting receipts', async () => {
  const scope = { root, projectId: 'p', ownerId: 'owner' }
  const row = { task: 'first', generation: 1, status: 'failed' as const, agent: 'codex' as const,
    dispatchId: 'd', cwd: root, createdAt: '', updatedAt: '' }
  const chain = [row, { ...row, task: 'second', replaces: 'first', dispatchId: 'd2' }]
  const recover = () => recoveryPrompt(chain, 'second', root, signal, scope)
  await expect(recover()).rejects.toThrow()
  const effect = { id: 'publish', state: 'applied', receipt: 'r' }
  const save = (effects: unknown[]) => writeProjectState(metadataPath(root, 'p', 'handoffs'), {
    projectId: 'p', ownerId: 'owner', cwd: root, entries: [{ chain, effects, effectsComplete: true,
      goal: 'release', accepted: 'tests', changes: 'patch', remaining: 'inspect receipt' }],
  })
  await save([effect, { ...effect, state: 'not-applied' }])
  await expect(recover()).rejects.toThrow()
  await save([effect])
  expect(await recover()).toContain('"doNotRepeat":["publish"]')
  expect(await recover()).toContain('inspect receipt')
  row.generation++
  await expect(recover()).rejects.toThrow()
})

it('PB19 refuses concurrent registry writers and checks access even on inbox reads', async () => {
  const path = join(root, 'project-bot', 'messages.json')
  const inbox = (auth = authorize) => projectMessage(root, 'p', root, { action: 'inbox' }, signal, auth)
  await withRegistryLock(path, async () => { await expect(inbox()).rejects.toThrow() })
  await expect(inbox(async () => { throw new Error('expired') })).rejects.toThrow('expired')
  expect(await inbox()).toEqual([])
})

it('PB18 pins Git objects, separates review directories and preserves one failure', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  git('init')
  const commit = async (value: string) => {
    await writeFile(join(root, 'a.txt'), value)
    git('add', 'a.txt')
    git('-c', 'user.name=A', '-c', 'user.email=a@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', value)
    return git('rev-parse', 'HEAD')
  }
  const data = { base: await commit('before'), head: await commit('after'), agent: 'claude' }
  await writeFile(join(root, 'a.txt'), 'private-marker')
  const dirs = new Set<string>()
  const prompts = new Set<string>()
  const run = async (directory: string, prompt: string) => {
    dirs.add(directory)
    prompts.add(prompt)
    if (dirs.size === 1) throw new Error('failed')
    return JSON.stringify({ verdict: 'pass', findings: [] })
  }
  await expect(reviewCommits('p', root, { ...data, head: 'HEAD' }, signal, run)).rejects.toThrow()
  expect(await reviewCommits('p', root, data, signal, run)).toMatchObject({ complete: false, passed: false })
  expect(dirs.size).toBe(2)
  expect(prompts.size).toBe(1)
  expect([...prompts][0]).toContain('+after')
  expect([...prompts][0]).not.toContain('private-marker')
})

it('PB19 serializes single-use delivery and binds reads, replies and revocation', async () => {
  const path = join(root, 'project-bot', 'message-grants.json')
  const send = { action: 'send', grantId: 'g' }
  const call = (p: string, data: Record<string, unknown>) => projectMessage(root, p, root, data, signal, authorize)
  await expect(call('a', send)).rejects.toThrow()
  const grant = { id: 'g', from: 'a', to: 'b', body: 'question', status: 'active' }
  await writeProjectState(path, [grant])
  await expect(call('b', send)).rejects.toThrow()
  const [first, second] = await Promise.all([call('a', send), call('a', send)])
  const { requestId } = first as { requestId: string }
  expect(second).toEqual({ requestId, replayed: true })
  expect(await call('b', { action: 'inbox' })).toHaveLength(1)
  const read = { action: 'read', requestId }
  const reply = { action: 'reply', requestId, reply: 'answer' }
  await expect(call('c', read)).rejects.toThrow()
  await call('b', reply)
  await expect(call('b', reply)).rejects.toThrow()
  expect(await call('a', read)).toMatchObject({ reply: 'answer' })
  await writeProjectState(path, [{ ...grant, status: 'revoked' }])
  await expect(call('a', read)).rejects.toThrow()
  expect(await call('b', { action: 'inbox' })).toEqual([])
})

it('PB20 limits transfer, persists cancellation over disconnect and settles exactly once', async () => {
  const path = metadataPath(root, 'p', 'nodes')
  const node = { nodeId: 'n', kind: 'remote', tools: ['node'], allowedDataIds: ['bundle'] }
  const job = { id: 'j', slots: 1, tools: ['node'], dataIds: ['bundle'], localOnly: false }
  const registry = { projectId: 'p', cwd: root, workspaceId: 'w', nodes: [node], jobs: [job] }
  await writeProjectState(path, registry)
  const calls: unknown[] = []
  let status = 'offline'
  const call = (action: string, localOnly = false) => resources(root, 'p', root, { action, jobId: 'j', localOnly },
    signal, authorize, async (_, body) => {
      calls.push(body)
      if (body.action === 'query' && status === 'offline') throw new Error('offline')
      return { projectId: 'p', jobId: 'j', nodeId: 'n', freeSlots: 1, runId: body.runId, status, accepted: true }
    })
  expect(await call('start', true)).toMatchObject({ selected: null })
  expect(calls).toHaveLength(0)
  await writeProjectState(path, { ...registry, nodes: [{ ...node, allowedDataIds: [] }] })
  expect(await call('start')).toMatchObject({ selected: null })
  await writeProjectState(path, registry)
  const started = await call('start')
  expect(await call('start')).toEqual(started)
  expect(await call('cancel')).toMatchObject({ next: 'recheck', cancelRequested: true, cancelAccepted: false })
  status = 'running'
  expect(await call('query')).toMatchObject({ next: 'request_cancel' })
  expect(await call('query')).toMatchObject({ next: 'monitor', cancelAccepted: true })
  expect(calls.filter(item => (item as { action: string }).action === 'cancel')).toHaveLength(1)
  status = 'cancelled'
  expect(await call('query')).toMatchObject({ terminal: true, status })
  const count = calls.length
  await call('query')
  expect(calls).toHaveLength(count)
  expect(JSON.stringify(calls)).not.toContain(root)
  expect(calls.filter(item => (item as { action: string }).action === 'start')).toHaveLength(1)
})

it('PB19 rejects missing, rolled back, rebound and ambiguous deliveries without rewriting them', async () => {
  const path = join(root, 'project-bot', 'messages.json')
  const grants = join(root, 'project-bot', 'message-grants.json')
  const grant = { id: 'g', from: 'a', to: 'b', status: 'active', body: 'question' }
  await writeProjectState(grants, [grant])
  const send = { action: 'send', grantId: 'g' }
  const call = (p: string, data: Record<string, unknown>, auth = authorize) =>
    projectMessage(root, p, root, data, signal, auth)
  await expect(call('a', { ...send, reply: 'forward' })).rejects.toThrow()
  const { requestId } = await call('a', send) as { requestId: string }
  const [row] = JSON.parse(await readFile(path, 'utf8'))
  await rm(path)
  await expect(call('a', send)).rejects.toThrow('message_unavailable')
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
  for (const bad of [null, [], [{ ...row, grantId: 'other' }], [row, { ...row, id: 'dup' }],
    [row, { ...row, grantId: 'other' }], [{ ...row, reply: 'unbound' }]]) {
    await writeProjectState(path, bad)
    await expect(call('a', send)).rejects.toThrow('message_unavailable')
    await expect(call('a', { action: 'read', requestId })).rejects.toThrow()
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(bad)
  }
  await writeProjectState(path, [row, { id: 'unrelated', from: 'c', to: 'd' }])
  expect(await call('a', send)).toEqual({ requestId, replayed: true })
  const reply = { action: 'reply', requestId, reply: 'done' }
  await call('b', reply)
  await writeProjectState(path, [row])
  await expect(call('b', reply)).rejects.toThrow('message_unavailable')
})

it('PB19 rechecks inbox and replay authorization after loading the ledger', async () => {
  const path = join(root, 'project-bot', 'message-grants.json')
  const grant = { id: 'g', from: 'a', to: 'b', status: 'active', body: 'question' }
  const send = { action: 'send', grantId: 'g' }
  await writeProjectState(path, [grant])
  await projectMessage(root, 'a', root, send, signal, authorize)
  const revoke = () => {
    let checks = 0
    return async () => { if (++checks === 2) await writeProjectState(path, []) }
  }
  expect(await projectMessage(root, 'b', root, { action: 'inbox' }, signal, revoke())).toEqual([])
  await writeProjectState(path, [grant])
  await expect(projectMessage(root, 'a', root, send, signal, revoke())).rejects.toThrow()
})

async function remoteFixture() {
  const path = metadataPath(root, 'p', 'nodes')
  const node = { nodeId: 'n', kind: 'remote', tools: [], allowedDataIds: [] }
  const jobs = ['j', 'k'].map(id => ({ id, slots: 1, tools: [], dataIds: [], localOnly: false }))
  const registry = { projectId: 'p', cwd: root, workspaceId: 'w', nodes: [node], jobs }
  const restore = () => writeProjectState(path, registry)
  const revoke = () => writeProjectState(path, { ...registry, nodes: [] })
  await restore()
  const calls: Record<string, unknown>[] = []
  const response: Record<string, unknown> = { status: 'running' }
  const call = (action: string, auth = authorize, jobId = 'j') =>
    resources(root, 'p', root, { action, jobId, localOnly: false }, signal, auth, async (_, body) => {
      calls.push(body)
      if (body.action === 'capacity') {
        if (action === 'plan') await revoke()
        return { nodeId: 'n', freeSlots: 1 }
      }
      if (body.action === 'start' || body.action === 'cancel') throw new Error('lost acknowledgement')
      return { ...body, ...response }
    })
  const file = (id: string) => metadataPath(root, 'p', 'run-' + createHash('sha256').update(JSON.stringify(id)).digest('hex'))
  const read = async (id: string) => JSON.parse(await readFile(file(id), 'utf8'))
  return { call, calls, response, file, read, revoke, restore }
}

it('PB20 retries only a provably unsent start and rechecks plan and cancellation authority', async () => {
  const { call, calls, revoke, restore, response } = await remoteFixture()
  await expect(call('plan')).rejects.toThrow('Node authorization changed')
  await restore()
  let checks = 0
  await expect(call('start', async () => {
    if (++checks === 4) throw new Error('disconnected')
  })).rejects.toThrow('disconnected')
  expect(calls.some(c => c.action === 'start')).toBe(false)
  const started = await call('start')
  expect(await call('start')).toEqual(started)
  expect(calls.filter(c => c.action === 'start')).toHaveLength(1)
  calls.length = 0
  checks = 0
  await expect(call('cancel', async () => {
    if (++checks === 3) await revoke()
  })).rejects.toThrow('Node authorization changed')
  expect(calls).toEqual([])
  await restore()
  expect(await call('query')).toMatchObject({ cancelRequested: true, cancelAccepted: false })
  await call('query')
  expect(calls.map(c => c.action)).toEqual(['query', 'cancel', 'query'])
  response.status = 'succeeded'
  expect(await call('query')).toMatchObject({ terminal: true, status: 'succeeded' })
  calls.length = 0
  expect(await call('cancel')).toMatchObject({ status: 'succeeded' })
  expect(calls).toEqual([])
})

it('PB20 blocks missing and damaged runs, swapped IDs and unbound remote receipts', async () => {
  const { call, calls, file, read, response } = await remoteFixture()
  await call('start')
  await call('start', authorize, 'k')
  const run = await read('j')
  const other = await read('k')
  calls.length = 0
  await rm(file('j'))
  await expect(call('start')).rejects.toThrow()
  for (const bad of [null, false, { ...run, status: 'running' }, { ...run, runId: other.runId }]) {
    await writeProjectState(file('j'), bad)
    await expect(call('start')).rejects.toThrow()
    await expect(call('cancel')).rejects.toThrow()
    expect(await read('j')).toEqual(bad)
  }
  expect(calls).toEqual([])
  await writeProjectState(file('j'), run)
  response.status = 'succeeded'
  for (const key of ['projectId', 'jobId', 'nodeId', 'runId']) {
    response[key] = key === 'projectId' ? undefined : 'other'
    await expect(call('cancel')).rejects.toThrow('receipt_mismatch')
    expect((await read('j')).status).toBeUndefined()
    delete response[key]
  }
  expect(calls.every(c => c.action === 'query' && c.runId === run.runId)).toBe(true)
  expect(await call('query')).toMatchObject({ terminal: true, status: 'succeeded', runId: run.runId })
})
