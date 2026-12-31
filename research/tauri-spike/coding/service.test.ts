import { interleaveSteeredInputs } from '../../../src/lib/steered-inputs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { CodingDelta, CodingSession } from '../../../src/types/coding'
import { CodingCliService, detectCodingExecutable, type CodingRunner } from './service'
import { HeadlessService } from '../headless/headless-service'

const testService = async (run: CodingRunner, opts: { available?: boolean; retention?: number } = {}) => {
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
  }, undefined, undefined, undefined, () => opts.retention ?? 200)
  const cleanup = async () => { await rm(directory, { recursive: true, force: true }) }
  return { file, directory, cwd, updates, deltas, timeline, terminal, make, cleanup }
}

test('checkpoints a streaming turn and flushes newer text before runner shutdown', async (t) => {
  let emit!: (text: string) => void
  const harness = await testService(async (turn) => {
    emit = turn.onDelta
    emit('partial')
    await new Promise<void>((resolve) => turn.signal.addEventListener('abort', () => resolve(), { once: true }))
    return { nativeId: 'interrupted', text: '', finalText: '' }
  })
  const service = harness.make()
  t.after(async () => { await service.stopAll(); await harness.cleanup() })
  const started = await service.send({ cwd: harness.cwd, provider: 'codex', prompt: 'stream' })
  const savedText = async () => JSON.parse(await readFile(harness.file, 'utf8'))[0].messages.at(-1).text
  for (let attempt = 0; attempt < 60 && !await savedText(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.equal(await savedText(), 'partial')
  const interrupted = await harness.make().read(harness.cwd, started.id)
  assert.equal(interrupted.status, 'failed')
  assert.equal(interrupted.messages.at(-1)?.text, 'partial')
  emit(' plus latest')
  await service.checkpointBeforeShutdown()
  assert.equal(await savedText(), 'partial plus latest')
  await service.stopAll()
  assert.equal(await savedText(), 'partial plus latest')
})

test('recovered interrupted text survives a second restart without the provider log', async (t) => {
  const harness = await testService(async () => { throw new Error('Unexpected launch') })
  const original = process.env.CODEX_HOME
  process.env.CODEX_HOME = harness.directory
  t.after(async () => {
    if (original === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = original
    await harness.cleanup()
  })
  const id = 'restart-test'
  const nativeId = 'restart-native'
  await writeFile(harness.file, JSON.stringify([{
    id, nativeId, cwd: harness.cwd, provider: 'codex', status: 'running', revision: 2,
    messages: [{ role: 'user', text: 'inspect' }, { role: 'assistant', text: 'part' }],
  }]))
  const directory = join(harness.directory, 'sessions')
  await mkdir(directory)
  const transcript = join(directory, 'rollout-restart-native.jsonl')
  await writeFile(transcript, [
    { type: 'session_meta', payload: { id: nativeId, cwd: harness.cwd } },
    { type: 'event_msg', payload: { type: 'task_started' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'inspect' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'partial response' }] } },
  ].map((entry) => JSON.stringify(entry)).join('\n'))
  await harness.make().restore()
  await rm(transcript)
  const session = await harness.make().read(harness.cwd, id)
  assert.equal(session.messages.at(-1)?.text, 'partial response')
  assert.equal(session.status, 'failed')
})

test('keeps repaired archive history after deleting the native log and restarting twice', async (t) => {
  const harness = await testService(async () => { throw new Error('Unexpected launch') })
  const original = process.env.CODEX_HOME
  process.env.CODEX_HOME = harness.directory
  t.after(async () => {
    if (original === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = original
    await harness.cleanup()
  })
  const record = { id: 'archive', nativeId: 'archived-native', cwd: harness.cwd, provider: 'codex', status: 'idle',
    revision: 7, messages: [{ role: 'user', text: 'inspect' }, { role: 'assistant', text: '' }] }
  const archive = harness.file + '.archive'
  await mkdir(archive)
  await writeFile(join(archive, 'page-000001.jsonl'), JSON.stringify(record) + '\n')
  const directory = join(harness.directory, 'sessions')
  await mkdir(directory)
  await writeFile(join(directory, 'rollout-archived-native.jsonl'), [
    { type: 'session_meta', payload: { id: record.nativeId, cwd: harness.cwd } },
    { type: 'event_msg', payload: { type: 'task_started' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'inspect' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'recovered' }] } },
  ].map((entry) => JSON.stringify(entry)).join('\n'))
  const service = harness.make()
  const both = await Promise.all([service.read(harness.cwd, record.id), service.read(harness.cwd, record.id)])
  for (const session of both) assert.equal(session.messages[1].text, 'recovered')
  await rm(directory, { recursive: true })
  const again = await harness.make().readHeadlessHistory('project', record.id, async () => true)
  assert.equal(again?.messages[1].text, 'recovered')
  assert.equal((await harness.make().read(harness.cwd, record.id)).revision, 8)
})

test('isolates damaged records without discarding their original content', async (t) => {
  const harness = await testService(async () => { throw new Error('Unexpected launch') })
  t.after(harness.cleanup)
  const good = { id: 'good', cwd: harness.cwd, provider: 'codex', status: 'running', revision: 1,
    messages: [{ role: 'user', text: 'valid' }] }
  const broken = { ...good, id: 'bad', messages: [{ role: 'assistant', text: null }] }
  await writeFile(harness.file, JSON.stringify([broken, good]))
  const session = await harness.make().read(harness.cwd, good.id)
  assert.equal(session.messages[0].text, 'valid')
  const rejected = (await readdir(harness.directory)).find((name) => name.includes('.rejected-'))
  assert.ok(rejected)
  assert.deepEqual(JSON.parse(await readFile(join(harness.directory, rejected), 'utf8')), [broken])
  assert.equal((await harness.make().read(harness.cwd, good.id)).status, 'failed')
})

test('admits only one simultaneous resume of an archived session', async (t) => {
  const harness = await testService(async () => ({ nativeId: 'native', text: 'done', finalText: 'done' }))
  t.after(harness.cleanup)
  const archive = harness.file + '.archive'
  await mkdir(archive)
  await writeFile(join(archive, 'page-000001.jsonl'), JSON.stringify({
    id: 'race', nativeId: 'native', provider: 'codex', cwd: harness.cwd, status: 'idle', revision: 1,
    messages: [{ role: 'user', text: 'before' }],
  }) + '\n')
  const service = harness.make()
  const done = harness.terminal()
  const results = await Promise.allSettled(['first', 'second'].map((prompt) =>
    service.send({ provider: 'codex', cwd: harness.cwd, sessionId: 'race', prompt })))
  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected'])
  await done
  assert.deepEqual((await harness.make().read(harness.cwd, 'race')).messages.map((m) => m.text), ['before', 'first', 'done'])
})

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

test('Bot history keeps the actual job ID on replies and accepted steers across pages and restart', async (t) => {
  const harness = await testService(async (turn) => {
    turn.onDelta('reply')
    await new Promise<void>((resolve) => {
      turn.onSteerReady?.(async () => { resolve(); return true })
      turn.signal.addEventListener('abort', () => resolve(), { once: true })
    })
    return { nativeId: 'native', text: 'reply', finalText: 'reply' }
  })
  const coding = harness.make()
  t.after(async () => { await coding.stopAll(); await harness.cleanup() })
  const headless = new HeadlessService({
    authorize: async (_, cwd) => cwd,
    requireReady: async () => process.execPath,
    prepareBot: async () => ({ id: 'bot', environment: {}, systemPrompt: 'Bot' }),
    startCoding: (provider, cwd, prompt, _images, _model, _resume, admitted, _env, executable, _effort, role) =>
      coding.send({ provider, cwd, prompt, headlessJobId: 'forged' }, admitted, executable,
        { role, headlessJobId: admitted.headlessJobId }),
    cancelCoding: (id) => coding.cancel(id),
    startOmp: async () => { throw new Error('Unexpected OMP launch') },
    cancelOmp: async () => false,
    publish: () => {},
  })
  const settled = harness.terminal()
  const job = await headless.start({
    projectId: 'project', cwd: harness.cwd, pluginId: 'codex', role: 'bot', prompt: 'task', headlessJobId: 'forged',
  })
  assert.ok(job.resume)
  assert.equal(await coding.steer(job.resume, 'more context'), true)
  await settled
  await coding.stopAll()
  const reopened = harness.make()
  await reopened.restore()
  const read = (before?: string, limit?: number) =>
    reopened.readHeadlessHistory('project', job.resume!, async () => true, before, limit)
  const history = await read()
  assert.deepEqual(history?.messages.map(({ role, headlessJobId }) => [role, headlessJobId]), [
    ['user', undefined], ['user', job.id], ['assistant', job.id],
  ])
  const latest = await read(undefined, 1)
  assert.equal(latest?.messages[0].headlessJobId, job.id)
  assert.ok(latest?.olderCursor)
  const previous = await read(latest.olderCursor, 1)
  assert.equal(previous?.messages[0].text, 'more context')
  assert.equal(previous?.messages[0].headlessJobId, job.id)
})

test('persists steered input between the reply text streamed before and after it', async (t) => {
  let finish!: () => void
  const harness = await testService(async (turn) => {
    turn.onDelta('before ')
    turn.onSteerReady(async () => {
      turn.onDelta('after')
      finish()
      return true
    })
    await new Promise<void>((resolve) => { finish = resolve })
    return { nativeId: 'steered-native', text: 'before after', finalText: 'before after' }
  })
  t.after(harness.cleanup)
  const service = harness.make()
  const settled = harness.terminal()
  const started = await service.send({ cwd: harness.cwd, provider: 'codex', prompt: 'start' })
  await assert.doesNotReject(service.steer(started.id, 'more context'))
  const result = await settled
  assert.equal(result.messages.at(-1)?.text, 'before after')
  assert.deepEqual(interleaveSteeredInputs(result.messages).map(message => [message.role, message.text]), [
    ['user', 'start'], ['assistant', 'before '], ['user', 'more context'], ['assistant', 'after'],
  ])
  const restored = await harness.make().read(harness.cwd, started.id)
  assert.deepEqual(interleaveSteeredInputs(restored.messages).map(message => [message.role, message.text]), [
    ['user', 'start'], ['assistant', 'before '], ['user', 'more context'], ['assistant', 'after'],
  ])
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

test('retries an unavailable transcript on the next read without a restart', async (t) => {
  const harness = await testService(async () => { throw new Error('Unexpected launch') })
  const original = process.env.CODEX_HOME
  process.env.CODEX_HOME = harness.directory
  t.after(async () => {
    if (original === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = original
    await harness.cleanup()
  })
  const service = harness.make()
  const id = 'delayed-log'
  await writeFile(harness.file, JSON.stringify([{
    id, nativeId: id, cwd: harness.cwd, provider: 'codex', status: 'failed', revision: 1,
    messages: [{ role: 'user', text: 'inspect' }, { role: 'assistant', text: '' }],
  }]))
  assert.equal((await service.read(harness.cwd, id)).messages[1].text, '')
  const directory = join(harness.directory, 'sessions')
  await mkdir(directory)
  await writeFile(join(directory, 'rollout-delayed-log.jsonl'), [
    { type: 'session_meta', payload: { id, cwd: harness.cwd } },
    { type: 'event_msg', payload: { type: 'task_started' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'inspect' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'found' }] } },
  ].map(entry => JSON.stringify(entry)).join('\n'))
  const stream = t.mock.method(fs, 'createReadStream')
  const transcript = join(directory, 'rollout-delayed-log.jsonl')
  const reads = () => stream.mock.calls.filter(call => call.arguments[0] === transcript).length
  assert.equal((await service.read(harness.cwd, id, '2')).messages[1].text, 'found')
  assert.equal((await service.read(harness.cwd, id)).messages[1].text, 'found')
  assert.equal(reads(), 1)
  await writeFile(transcript, (await readFile(transcript, 'utf8')).replace('found', 'found later'))
  const recovered = await service.readHeadlessHistory('project', id, async () => true, '2')
  assert.equal(recovered?.messages.at(-1)?.text, 'found later')
  assert.equal(reads(), 2)
})

test('archives message-count overflow and pages the complete history after restart', async (t) => {
  const harness = await testService(async () => ({ nativeId: 'resume-test', text: 'continued', finalText: 'continued' }))
  t.after(harness.cleanup)
  const id = 'overflow-session'
  const messages = Array.from({ length: 10_402 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    text: `message-${index}`,
  }))
  await writeFile(harness.file, JSON.stringify([{
    id,
    provider: 'codex',
    nativeId: 'resume-test',
    cwd: harness.cwd,
    status: 'idle',
    revision: 1,
    messages,
  }]), 'utf8')

  const service = harness.make()
  await service.restore()
  const finished = harness.terminal()
  await service.send({ cwd: harness.cwd, sessionId: id, provider: 'codex', prompt: 'continue' })
  const completed = await finished
  assert.ok('olderCursor' in completed && typeof completed.olderCursor === 'string')
  const prior = await service.read(harness.cwd, id, completed.olderCursor)
  const boundary = messages.length + 2 - completed.messages.length
  assert.equal(prior.messages.at(-1)?.text, messages[boundary - 1].text)
  messages.push({ role: 'user', text: 'continue' }, { role: 'assistant', text: 'continued' })
  const restored = harness.make()
  await restored.restore()
  let cursor: string | undefined
  const read: typeof messages = []
  do {
    const page = await restored.readHeadlessHistory('project', id, async () => true, cursor)
    assert.ok(page)
    read.unshift(...page.messages)
    cursor = page.olderCursor
  } while (cursor)

  assert.equal(read.length, messages.length)
  assert.deepEqual(read.map(({ role, text }) => ({ role, text })), messages)
  let ordinary = await restored.read(harness.cwd, id)
  const ordinaryText = ordinary.messages.map((message) => message.text)
  let pages = 1
  while (ordinary.olderCursor) {
    ordinary = await restored.read(harness.cwd, id, ordinary.olderCursor)
    ordinaryText.unshift(...ordinary.messages.map((message) => message.text))
    pages++
  }
  assert.ok(pages >= 4)
  assert.deepEqual(ordinaryText, messages.map((message) => message.text))
  assert.match(await readFile(harness.file, 'utf8'), /archivedMessageCount/)
})

test('archives byte overflow and restores it through headless history', async (t) => {
  const harness = await testService(async () => { throw new Error('Unexpected launch') })
  t.after(harness.cleanup)
  const id = 'byte-overflow-session'
  const large = 'x'.repeat(8 * 1024 * 1024 - 1_024)
  await writeFile(harness.file, JSON.stringify([{
    id,
    provider: 'claude',
    cwd: harness.cwd,
    status: 'idle',
    revision: 1,
    messages: [
      { role: 'user', text: 'first prompt' },
      { role: 'assistant', text: large },
      { role: 'user', text: large },
    ],
  }]), 'utf8')

  const service = harness.make()
  await service.restore()
  let cursor: string | undefined
  const text: string[] = []
  do {
    const page = await service.readHeadlessHistory('project', id, async () => true, cursor)
    assert.ok(page)
    text.unshift(...page.messages.map((message) => message.text))
    cursor = page.olderCursor
  } while (cursor)
  assert.equal(text.join(''), 'first prompt' + large + large)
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

test('persists interrupted status normalization without a native recovery log', async (t) => {
  const harness = await testService(async () => { throw new Error('Unexpected launch') })
  t.after(harness.cleanup)
  await writeFile(harness.file, JSON.stringify([{
    id: 'interrupted', provider: 'codex', cwd: harness.cwd, status: 'running', revision: 4,
    messages: [{ role: 'user', text: 'prompt' }, { role: 'assistant', text: 'partial' }],
  }]))

  await harness.make().restore()
  const [saved] = JSON.parse(await readFile(harness.file, 'utf8'))
  assert.equal(saved.status, 'failed')
  assert.equal(saved.revision, 5)
  assert.match(saved.error, /closed before the turn completed/)
})

test('separates an incomplete archive tail before displacing another session', async (t) => {
  const harness = await testService(async () => { throw new Error('Unexpected launch') }, { retention: 20 })
  t.after(harness.cleanup)
  const sessions = Array.from({ length: 21 }, (_, index) => ({
    id: `session-${index}`, provider: 'codex', cwd: harness.cwd, status: 'idle', revision: index + 1,
    messages: [{ role: 'user', text: `prompt-${index}` }, { role: 'assistant', text: `reply-${index}` }],
  }))
  await writeFile(harness.file, JSON.stringify(sessions))
  const archive = harness.file + '.archive'
  await mkdir(archive)
  const existing = { ...sessions[20], id: 'already-archived' }
  await writeFile(join(archive, 'page-000001.jsonl'), `${JSON.stringify(existing)}\n{"id":"partial`)

  await harness.make().restore()
  const raw = await readFile(join(archive, 'page-000001.jsonl'), 'utf8')
  assert.ok(raw.endsWith('\n'))
  const lines = raw.trim().split('\n')
  assert.equal(JSON.parse(lines[0]).id, 'already-archived')
  assert.throws(() => JSON.parse(lines[1]))
  assert.equal(JSON.parse(lines[2]).id, 'session-0')
  assert.equal(JSON.parse(await readFile(harness.file, 'utf8')).length, 20)
  assert.ok((await harness.make().listSummaries(harness.cwd, 'codex')).some(({ id }) => id === 'session-0'))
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
  const { messages } = await service.read(harness.cwd, codex.id)
  assert.equal(typeof messages[0].timestamp, 'number')
  assert.equal(typeof messages[1].timestamp, 'number')
  assert.equal(typeof messages[1].durationMs, 'number')
  assert.deepEqual(messages.map(({ role, text }) => ({ role, text })), [
    { role: 'user', text: 'Inspect startup history loading' },
    { role: 'assistant', text: 'reply' },
  ])
  await assert.rejects(service.listSummaries(harness.cwd, 'omp'), /Invalid coding CLI provider/)
  await assert.rejects(service.read(harness.cwd, 'missing'), /not found/)
})
