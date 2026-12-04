import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { CodingDelta, CodingSession } from '../../../src/types/coding'
import { CodingCliService, detectCodingExecutable, type CodingRunner } from './service'

const testService = async (run: CodingRunner, opts: { available?: boolean } = {}) => {
  const directory = await mkdtemp(join(tmpdir(), 'aio-coding-'))
  const file = join(directory, 'history.json')
  const cwd = join(directory, 'project')
  const updates: CodingSession[] = []
  const deltas: CodingDelta[] = []
  const timeline: string[] = []
  let resolveTerminal: (session: CodingSession) => void
  const terminal = () => new Promise<CodingSession>((resolve) => { resolveTerminal = resolve })
  const make = () => new CodingCliService(file, async (requested) => {
    if (requested !== cwd) throw new Error('Unauthorized test project')
    return cwd
  }, (session) => {
    updates.push(session)
    timeline.push(session.status === 'running' ? 'snapshot:running' : 'snapshot:terminal')
    if (session.status !== 'running') resolveTerminal?.(session)
  }, async (provider) => opts.available === false ? undefined : provider, { codex: run, claude: run }, (delta) => {
    deltas.push(delta)
    timeline.push('delta:' + delta.chunk)
  })
  const cleanup = async () => { await rm(file, { force: true }); await rmdir(directory) }
  return { file, directory, cwd, updates, deltas, timeline, terminal, make, cleanup }
}

test('validates an explicitly configured native CLI with its version command', async () => {
  const detected = await detectCodingExecutable('claude', { explicitPath: process.execPath })
  assert.equal(detected?.path, await realpath(process.execPath), JSON.stringify(detected))
  assert.equal(detected?.source, 'configured')
  assert.match(detected?.version ?? '', /^\d+\.\d+\.\d+/)
})

test('rejects a missing explicitly configured CLI', async () => {
  assert.deepEqual(
    await detectCodingExecutable('claude', { explicitPath: join(tmpdir(), 'missing-claude') }),
    { issue: 'invalid-path' },
  )
})

test('streams replies and resumes the original provider session after restart', async (t) => {
  const inputs: (string | undefined)[] = []
  const harness = await testService(async (turn) => {
    inputs.push(turn.nativeId)
    turn.onDelta('first ')
    turn.onDelta('seg')
    turn.onDelta('ment')
    return { nativeId: 'native-id', text: 'first segment', finalText: 'first segment' }
  })
  t.after(harness.cleanup)
  const first = harness.make()
  let settled = harness.terminal()
  const started = await first.send({ cwd: harness.cwd, provider: 'codex', prompt: 'hello' })
  assert.equal((await settled).status, 'idle')
  assert.deepEqual(harness.deltas.map((delta) => delta.chunk), ['first ', 'segment'])
  assert.equal(harness.updates.filter((item) => item.status === 'running').length, 1)
  assert.equal(harness.timeline.at(-1), 'snapshot:terminal')
  const restored = harness.make()
  await restored.restore()
  const history = await restored.list(harness.cwd)
  assert.equal(history[0].id, started.id)
  assert.equal('nativeId' in history[0], false)
  assert.match(await readFile(harness.file, 'utf8'), /native-id/)
  await assert.rejects(restored.send({ cwd: harness.cwd, provider: 'claude', sessionId: started.id, prompt: 'wrong provider' }), /different project or provider/)
  settled = harness.terminal()
  await restored.send({ cwd: harness.cwd, provider: 'codex', sessionId: started.id, prompt: 'next' })
  assert.equal((await settled).messages.length, 4)
  assert.deepEqual(inputs, [undefined, 'native-id'])
})

test('persists complete long replies and more than sixteen historic messages', async (t) => {
  let turn = 0
  const longReply = 'Claude response '.repeat(1_400)
  const harness = await testService(async (request) => {
    const text = turn++ === 0 ? longReply : 'follow-up-' + turn
    request.onDelta(text.slice(0, 7))
    request.onDelta(text.slice(7))
    return { nativeId: 'durable-native', text, finalText: text }
  })
  t.after(harness.cleanup)
  const service = harness.make()
  let sessionId: string | undefined
  for (let index = 0; index < 10; index += 1) {
    const settled = harness.terminal()
    const started = await service.send({ cwd: harness.cwd, provider: 'claude', sessionId, prompt: 'turn-' + index })
    sessionId = started.id
    await settled
  }
  const restored = harness.make()
  await restored.restore()
  const [history] = await restored.list(harness.cwd)
  assert.equal(history.messages.length, 20)
  assert.equal(history.messages[1].text, longReply)
  assert.ok(history.messages[1].text.length > 16_000)
  assert.doesNotMatch(await readFile(harness.file, 'utf8'), /truncated/i)
})

test('excludes ungranted projects and cancels only the owning turn', async (t) => {
  const harness = await testService((turn) => new Promise((_resolve, reject) => {
    turn.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
  }))
  t.after(harness.cleanup)
  const service = harness.make()
  await assert.rejects(service.send({ cwd: harness.directory, provider: 'claude', prompt: 'hello' }), /Unauthorized/)
  const settled = harness.terminal()
  const started = await service.send({ cwd: harness.cwd, provider: 'claude', prompt: 'hello' })
  await assert.rejects(service.send({ cwd: harness.cwd, provider: 'claude', sessionId: started.id, prompt: 'busy' }), /already running/)
  assert.equal(service.cancel('other-session'), false)
  assert.equal(service.cancel(started.id), true)
  assert.equal((await settled).status, 'cancelled')
  await assert.rejects(service.send({ cwd: harness.cwd, provider: 'claude', sessionId: started.id, prompt: 'resume' }), /no native resume point/)
})

test('reports unavailable CLIs and preserves an unreadable history', async (t) => {
  const harness = await testService(async () => { throw new Error('Unexpected launch') }, { available: false })
  t.after(harness.cleanup)
  const service = harness.make()
  assert.equal((await service.status()).claude.available, false)
  await assert.rejects(service.send({ cwd: harness.cwd, provider: 'claude', prompt: 'hello' }), /not installed/)
  await writeFile(harness.file, '{invalid', 'utf8')
  await assert.rejects(service.restore())
  assert.equal(await readFile(harness.file, 'utf8'), '{invalid')
})

test('does not read or rewrite coding history until history is accessed', async (t) => {
  const harness = await testService(async () => { throw new Error('Unexpected launch') })
  t.after(harness.cleanup)
  await writeFile(harness.file, '{invalid', 'utf8')

  const service = harness.make()
  await service.status()
  await service.stopAll()

  assert.equal(await readFile(harness.file, 'utf8'), '{invalid')
  await assert.rejects(harness.make().list(harness.cwd), /JSON/)
})

test('lists lightweight provider summaries and reads one selected conversation', async (t) => {
  const harness = await testService(async (turn) => ({ nativeId: 'native-' + turn.prompt, text: 'reply', finalText: 'reply' }))
  t.after(harness.cleanup)
  const service = harness.make()

  let settled = harness.terminal()
  const codex = await service.send({ cwd: harness.cwd, provider: 'codex', prompt: 'Inspect startup history loading' })
  await settled
  settled = harness.terminal()
  await service.send({ cwd: harness.cwd, provider: 'claude', prompt: 'Review another provider' })
  await settled

  const summaries = await service.listSummaries(harness.cwd, 'codex')
  assert.deepEqual(summaries, [{
    id: codex.id,
    provider: 'codex',
    cwd: harness.cwd,
    status: 'idle',
    revision: 2,
    title: 'Inspect startup history loading',
  }])
  assert.equal('messages' in summaries[0], false)
  assert.deepEqual((await service.read(harness.cwd, codex.id)).messages, [
    { role: 'user', text: 'Inspect startup history loading' },
    { role: 'assistant', text: 'reply' },
  ])
  await assert.rejects(service.listSummaries(harness.cwd, 'omp'), /Invalid coding CLI provider/)
  await assert.rejects(service.read(harness.cwd, 'missing'), /not found/)
})
