import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { recoverNativeHistory, type RecoverableNativeSession } from './native-recovery'

const roots: string[] = []

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), 'aio-native-recovery-'))
  roots.push(value)
  return value
}

test.after(async () => {
  await Promise.all(roots.map((value) => rm(value, { recursive: true, force: true })))
})

async function jsonl(path: string, values: unknown[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${values.map((value) => JSON.stringify(value)).join('\n')}\n`)
}

function session(overrides: Partial<RecoverableNativeSession> = {}): RecoverableNativeSession {
  return {
    provider: 'codex',
    nativeId: 'native-123',
    cwd: join(tmpdir(), 'project'),
    messages: [
      { role: 'user', text: 'one' },
      { role: 'assistant', text: 'complete' },
      { role: 'user', text: 'two' },
      { role: 'assistant', text: 'partial' },
      { role: 'user', text: 'three' },
      { role: 'assistant', text: '' },
    ],
    ...overrides,
  }
}

function codexTurn(prompt: string, texts: string[], terminal: 'task_complete' | 'turn_aborted' | undefined = 'task_complete'): unknown[] {
  return [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } },
    { type: 'event_msg', payload: { type: 'task_started' } },
    ...texts.map((text, index) => ({
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', phase: index === texts.length - 1 ? 'final_answer' : 'commentary', content: [{ type: 'output_text', text }] },
    })),
    ...(terminal ? [{ type: 'event_msg', payload: { type: terminal } }] : []),
  ]
}

test('recovers empty and prefix-truncated Codex turns, including an aborted turn', async () => {
  const codexRoot = await root()
  const value = session()
  const file = join(codexRoot, '2026', '12', '17', `rollout-${value.nativeId}.jsonl`)
  await jsonl(file, [
    { type: 'session_meta', payload: { id: value.nativeId, cwd: value.cwd } },
    ...codexTurn('one', ['complete']),
    ...codexTurn('two', ['partial', 'restored'], undefined),
    ...codexTurn('three', ['progress before interruption'], 'turn_aborted'),
  ])

  assert.equal(await recoverNativeHistory(value, { codexRoot }), true)
  assert.deepEqual(value.messages.filter((message) => message.role === 'assistant').map((message) => message.text), [
    'complete', 'partial\n\nrestored', 'progress before interruption',
  ])
})

test('refuses ambiguous repeated prompts instead of copying an earlier reply', async () => {
  const codexRoot = await root()
  const value = session({ messages: [{ role: 'user', text: 'continue' }, { role: 'assistant', text: '' }] })
  await jsonl(join(codexRoot, `rollout-${value.nativeId}.jsonl`), [
    { type: 'session_meta', payload: { id: value.nativeId, cwd: value.cwd } },
    ...codexTurn('continue', ['first']),
    ...codexTurn('continue', ['second']),
  ])
  assert.equal(await recoverNativeHistory(value, { codexRoot }), false)
  assert.equal(value.messages[1].text, '')
})

test('does not reuse a native reply already owned by a completed repeated prompt', async () => {
  const codexRoot = await root()
  const value = session({ messages: [
    { role: 'user', text: 'continue' }, { role: 'assistant', text: '' },
    { role: 'user', text: 'continue' }, { role: 'assistant', text: 'only answer', timestamp: Date.now() },
  ] })
  await jsonl(join(codexRoot, `rollout-${value.nativeId}.jsonl`), [
    { type: 'session_meta', payload: { id: value.nativeId, cwd: value.cwd } },
    ...codexTurn('continue', ['only answer']),
  ])
  assert.equal(await recoverNativeHistory(value, { codexRoot }), false)
  assert.equal(value.messages[1].text, '')
  assert.equal(value.messages[3].text, 'only answer')
})

test('uses stored turn order when repeated prompts have prefix-related replies', async () => {
  const codexRoot = await root()
  const now = Date.now()
  const value = session({ messages: [
    { role: 'user', text: 'continue', timestamp: now },
    { role: 'assistant', text: 'OK', timestamp: now + 1_000 },
    { role: 'user', text: 'continue', timestamp: now + 30_000 },
    { role: 'assistant', text: '' },
  ] })
  await jsonl(join(codexRoot, `rollout-${value.nativeId}.jsonl`), [
    { type: 'session_meta', payload: { id: value.nativeId, cwd: value.cwd } },
    ...codexTurn('continue', ['OK']),
    ...codexTurn('continue', ['OK more']),
  ])
  assert.equal(await recoverNativeHistory(value, { codexRoot }), true)
  assert.deepEqual(value.messages.filter(({ role }) => role === 'assistant').map(({ text }) => text), [
    'OK', 'OK more',
  ])
})

test('recovers the last of three repeated prompts after exact prefix owners are claimed', async () => {
  const codexRoot = await root()
  const now = Date.now()
  const value = session({ messages: [
    { role: 'user', text: 'continue', timestamp: now },
    { role: 'assistant', text: 'OK', timestamp: now + 1_000 },
    { role: 'user', text: 'continue', timestamp: now + 30_000 },
    { role: 'assistant', text: 'OK more', timestamp: now + 31_000 },
    { role: 'user', text: 'continue', timestamp: now + 60_000 },
    { role: 'assistant', text: '' },
  ] })
  await jsonl(join(codexRoot, `rollout-${value.nativeId}.jsonl`), [
    { type: 'session_meta', payload: { id: value.nativeId, cwd: value.cwd } },
    ...codexTurn('continue', ['OK']),
    ...codexTurn('continue', ['OK more']),
    ...codexTurn('continue', ['OK more again']),
  ])
  assert.equal(await recoverNativeHistory(value, { codexRoot }), true)
  assert.deepEqual(value.messages.filter(({ role }) => role === 'assistant').map(({ text }) => text), [
    'OK', 'OK more', 'OK more again',
  ])
})

test('preserves global order when repeated replies cross exact and prefix matches', async () => {
  const codexRoot = await root()
  const now = Date.now()
  const value = session({ messages: [
    { role: 'user', text: 'continue', timestamp: now }, { role: 'assistant', text: 'a', timestamp: now + 1 },
    { role: 'user', text: 'continue', timestamp: now + 2 }, { role: 'assistant', text: 'a', timestamp: now + 3 },
    { role: 'user', text: 'continue', timestamp: now + 4 }, { role: 'assistant', text: '' },
  ] })
  await jsonl(join(codexRoot, `rollout-${value.nativeId}.jsonl`), [
    { type: 'session_meta', payload: { id: value.nativeId, cwd: value.cwd } },
    ...codexTurn('continue', ['a']), ...codexTurn('continue', ['ab']), ...codexTurn('continue', ['a']),
  ])
  assert.equal(await recoverNativeHistory(value, { codexRoot }), true)
  assert.equal(value.messages.at(-1)?.text, 'a')
})

test('a missing earlier transcript segment does not hide an identifiable later reply', async () => {
  const codexRoot = await root()
  const value = session()
  await jsonl(join(codexRoot, `rollout-${value.nativeId}.jsonl`), [
    { type: 'session_meta', payload: { id: value.nativeId, cwd: value.cwd } },
    ...codexTurn('two', ['partial restored']),
  ])
  assert.equal(await recoverNativeHistory(value, { codexRoot }), true)
  assert.deepEqual(value.messages.filter(message => message.role === 'assistant').map(message => message.text),
    ['complete', 'partial restored', ''])
})

test('recovers the third reply after two identical complete replies', async () => {
  const codexRoot = await root()
  const value = session({ messages: [
    { role: 'user', text: 'go' }, { role: 'assistant', text: 'OK', timestamp: 1000 },
    { role: 'user', text: 'go' }, { role: 'assistant', text: 'OK', timestamp: 2000 },
    { role: 'user', text: 'go' }, { role: 'assistant', text: '' },
  ] })
  await jsonl(join(codexRoot, `rollout-${value.nativeId}.jsonl`), [
    { type: 'session_meta', payload: { id: value.nativeId, cwd: value.cwd } },
    ...codexTurn('go', ['OK']), ...codexTurn('go', ['OK']), ...codexTurn('go', ['third']),
  ])
  assert.equal(await recoverNativeHistory(value, { codexRoot }), true)
  assert.equal(value.messages.at(-1)?.text, 'third')
})

test('keeps a prompt after an unterminated turn with the next native turn', async () => {
  const codexRoot = await root()
  const value = session({ messages: [{ role: 'user', text: 'second' }, { role: 'assistant', text: '' }] })
  await jsonl(join(codexRoot, `rollout-${value.nativeId}.jsonl`), [
    { type: 'session_meta', payload: { id: value.nativeId, cwd: value.cwd } },
    ...codexTurn('first', ['first answer']).slice(0, -1),
    ...codexTurn('second', ['second answer']),
  ])
  assert.equal(await recoverNativeHistory(value, { codexRoot }), true)
  assert.equal(value.messages[1].text, 'second answer')
})

test('does not guess which of two missing repeated prompts owns one native reply', async () => {
  const codexRoot = await root()
  const value = session({ messages: [
    { role: 'user', text: 'continue' }, { role: 'assistant', text: '' },
    { role: 'user', text: 'continue' }, { role: 'assistant', text: '' },
  ] })
  await jsonl(join(codexRoot, `rollout-${value.nativeId}.jsonl`), [
    { type: 'session_meta', payload: { id: value.nativeId, cwd: value.cwd } },
    ...codexTurn('continue', ['only answer']),
  ])
  assert.equal(await recoverNativeHistory(value, { codexRoot }), false)
  assert.deepEqual(value.messages.filter(({ role }) => role === 'assistant').map(({ text }) => text), ['', ''])
})

test('streams recovery from transcripts larger than the former 64 MiB limit', async () => {
  const codexRoot = await root()
  const value = session({ messages: [{ role: 'user', text: 'large log' }, { role: 'assistant', text: '' }] })
  const padding = 'x'.repeat(1024 * 1024)
  const file = join(codexRoot, `rollout-${value.nativeId}.jsonl`)
  await mkdir(dirname(file), { recursive: true })
  const records = [
    { type: 'session_meta', payload: { id: value.nativeId, cwd: value.cwd } },
    ...Array.from({ length: 65 }, (_, index) => ({ type: 'irrelevant', index, padding })),
    ...codexTurn('large log', ['recovered']),
  ]
  await writeFile(file, `${records.map((entry) => JSON.stringify(entry)).join('\n')}\n`)
  assert.equal(await recoverNativeHistory(value, { codexRoot }), true)
  assert.equal(value.messages[1].text, 'recovered')
})

test('discovers a matching transcript below deeply nested provider directories', async () => {
  const codexRoot = await root()
  const value = session({ messages: [{ role: 'user', text: 'deep log' }, { role: 'assistant', text: '' }] })
  const directory = Array.from({ length: 16 }, (_, index) => `level-${index}`).reduce((current, part) => join(current, part), codexRoot)
  await jsonl(join(directory, `rollout-${value.nativeId}.jsonl`), [
    { type: 'session_meta', payload: { id: value.nativeId, cwd: value.cwd } },
    ...codexTurn('deep log', ['found']),
  ])
  assert.equal(await recoverNativeHistory(value, { codexRoot }), true)
  assert.equal(value.messages[1].text, 'found')
})

test('refuses Codex logs with a different identity or workspace', async () => {
  for (const mismatch of ['identity', 'cwd'] as const) {
    const codexRoot = await root()
    const value = session({ messages: [{ role: 'assistant', text: '' }] })
    await jsonl(join(codexRoot, `rollout-${value.nativeId}.jsonl`), [
      { type: 'session_meta', payload: {
        id: mismatch === 'identity' ? 'other-native' : value.nativeId,
        cwd: mismatch === 'cwd' ? join(tmpdir(), 'other-project') : value.cwd,
      } },
      ...codexTurn('one', ['must not cross sessions']),
    ])
    assert.equal(await recoverNativeHistory(value, { codexRoot }), false)
    assert.equal(value.messages[0].text, '')
  }
})

test('does not overwrite divergent assistant text', async () => {
  const codexRoot = await root()
  const value = session({ messages: [{ role: 'assistant', text: 'locally complete answer' }] })
  await jsonl(join(codexRoot, `rollout-${value.nativeId}.jsonl`), [
    { type: 'session_meta', payload: { id: value.nativeId, cwd: value.cwd } },
    ...codexTurn('one', ['different native answer']),
  ])

  assert.equal(await recoverNativeHistory(value, { codexRoot }), false)
  assert.equal(value.messages[0].text, 'locally complete answer')
})

test('does not recover an empty message by position alone', async () => {
  const codexRoot = await root()
  const value = session({ messages: [{ role: 'user', text: 'unrelated' }, { role: 'assistant', text: '' }] })
  await jsonl(join(codexRoot, `rollout-${value.nativeId}.jsonl`), [
    { type: 'session_meta', payload: { id: value.nativeId, cwd: value.cwd } },
    ...codexTurn('different prompt', ['different turn']),
  ])

  assert.equal(await recoverNativeHistory(value, { codexRoot }), false)
  assert.equal(value.messages[1].text, '')
})

test('uses the native turn time window when prompt text is unavailable', async () => {
  const codexRoot = await root()
  const value = session({ messages: [{ role: 'assistant', text: '', timestamp: Date.parse('2026-12-17T01:00:05Z') }] })
  await jsonl(join(codexRoot, `rollout-${value.nativeId}.jsonl`), [
    { type: 'session_meta', payload: { id: value.nativeId, cwd: value.cwd } },
    { type: 'event_msg', timestamp: '2026-12-17T01:00:00Z', payload: { type: 'task_started' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'timed turn' }] } },
    { type: 'event_msg', timestamp: '2026-12-17T01:00:10Z', payload: { type: 'task_complete' } },
  ])

  assert.equal(await recoverNativeHistory(value, { codexRoot }), true)
  assert.equal(value.messages[0].text, 'timed turn')
})

test('recovers only root Claude text and ignores tool results and sidechains', async () => {
  const claudeRoot = await root()
  const value = session({
    provider: 'claude', nativeId: 'claude-456',
    messages: [
      { role: 'user', text: 'one' }, { role: 'assistant', text: 'first' },
      { role: 'user', text: 'two' }, { role: 'assistant', text: '' },
    ],
  })
  const common = { sessionId: value.nativeId, cwd: value.cwd, isSidechain: false }
  await jsonl(join(claudeRoot, 'encoded-project', `${value.nativeId}.jsonl`), [
    { ...common, type: 'user', message: { role: 'user', content: 'one' } },
    { ...common, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'first' }] } },
    { ...common, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ignored' }] } },
    { ...common, type: 'user', message: { role: 'user', content: 'two' } },
    { ...common, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'progress' }, { type: 'tool_use' }] } },
    { ...common, type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'child' }] } },
    { ...common, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'finished' }] } },
  ])

  assert.equal(await recoverNativeHistory(value, { claudeRoot }), true)
  assert.deepEqual(value.messages.filter((message) => message.role === 'assistant').map((message) => message.text), [
    'first', 'progress\n\nfinished',
  ])
})

test('returns safely for unsupported sessions and malformed transcripts', async () => {
  const codexRoot = await root()
  const invalid = session({ nativeId: '../escape', messages: [{ role: 'assistant', text: '' }] })
  assert.equal(await recoverNativeHistory(invalid, { codexRoot }), false)

  const malformed = session({ messages: [{ role: 'assistant', text: '' }] })
  await writeFile(join(codexRoot, `rollout-${malformed.nativeId}.jsonl`), '{bad json\n')
  assert.equal(await recoverNativeHistory(malformed, { codexRoot }), false)
  assert.equal(malformed.messages[0].text, '')
})

test('recovers complete native records before an unterminated crash fragment', async () => {
  const codexRoot = await root()
  const value = session({ messages: [{ role: 'user', text: 'recover me' }, { role: 'assistant', text: '' }] })
  const file = join(codexRoot, `rollout-${value.nativeId}.jsonl`)
  const records = [
    { type: 'session_meta', payload: { id: value.nativeId, cwd: value.cwd } },
    ...codexTurn('recover me', ['durable streamed output'], undefined),
  ]
  await writeFile(file, `${records.map((entry) => JSON.stringify(entry)).join('\n')}\n{"type":"response_item"`)

  assert.equal(await recoverNativeHistory(value, { codexRoot }), true)
  assert.equal(value.messages[1].text, 'durable streamed output')
})
