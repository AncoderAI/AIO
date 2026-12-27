import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { readTranscript, textFromContent } from '../../electron/main/sessions/transcript'
import { replayPrimeEvents, visibleAssistantParts } from '../../src/lib/events/reduce'
import { CodingCliService } from '../../research/tauri-spike/coding/service'
import { ingestMessageActivity } from '../../electron/main/sessions/metadata'
import { safeDraft, validatePrediction, predictionPrompt, visibleAnswer, visibleParts, visiblePrompt } from '../../src/lib/prediction-protocol'

const id = 'ab300c63-e22f-41e8-9436-033f795e68e8'
const marker = `[AIO prediction ${id}]`
const frame = `${marker} {"type":"git"}`
const block = (text: string) => ({ type: 'text' as const, text })

it.each(['请确认\n123456\n再继续', 'https://example.org/?api_key=abc', 'PIN: 4321', 'otp=123456', 'TOTP 123456', 'ＰＩＮ码 1234', '123456', '动态码 7788',
  'https://alice:p%40ss@example.org', 'ssh://user@host', 'postgres://db/app', 'mongodb+srv://cluster/db',
  'DATABASE_URL=local', 'Server=db;User Id=test;Pwd=short', 'jdbc:mysql://db', 'redis://localhost',
])('blocks sensitive input %s', (value) => {
  expect(safeDraft(value)).toBe(false)
  expect(validatePrediction({ type: 'text', value })).toBeUndefined()
})

it('allows normal code and prose without interpreting embedded words as credentials', () => {
  expect(safeDraft('Check spinning and hotpatch in App.tsx')).toBe(true)
  for (const value of ['检查 App.tsx。', '“验证完成。”', 'Run tests (v1.2).', '推送到主分支，并自动清理worktree。']) {
    expect(validatePrediction({ type: 'text', value })).toBeDefined()
  }
})

it.each(['“好了。”再检查。', '完成。（继续）', 'Done. "Next."', '(Done.) Next.', 'Done!Next', '完成？「继续」',
  '第一句。“第二句。”', 'Done. (Next.)', '完成。🚀'])('allows natural follow-ups %s', (value) => {
  expect(validatePrediction({ type: 'text', value })).toEqual({ type: 'text', value })
})

it('keeps examples without a request and after the request changes', () => {
  const answer = `body\n${frame}`
  for (const requestId of [undefined, crypto.randomUUID()]) {
    expect(visibleAnswer(answer, true, requestId)).toBe(answer)
    expect(visibleAnswer(answer, false, requestId)).toBe(answer)
    const events = [
      { type: 'message_end', message: { role: 'user', content: predictionPrompt('show example', requestId) } },
      { type: 'message_end', message: { role: 'assistant', content: answer } },
      { type: 'agent_end' },
    ]
    expect(replayPrimeEvents([], events)[0].parts).toMatchObject([block(answer)])
  }
  const state = { createdAt: '', firstUser: '', preview: '' }
  for (const prompt of [predictionPrompt('test', id), 'show example']) {
    ingestMessageActivity(state, { message: { role: 'user', content: prompt } })
    ingestMessageActivity(state, { message: { role: 'assistant', content: [block(`body\n${frame.slice(0, 9)}`), block(frame.slice(9))] } })
    expect(state.preview).toBe(prompt === 'show example' ? answer : 'body')
  }
})

it.each(['cancelled', 'failed', 'idle'])('keeps frames out of coding checkpoints and %s profiles', async (status) => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-prediction-'))
  const file = join(dir, 'coding.json')
  let resume!: () => void
  let ready!: () => void
  const gate = new Promise<void>((resolve) => { resume = resolve })
  const streamed = new Promise<void>((resolve) => { ready = resolve })
  const chunks: string[] = []
  const final = vi.fn()
  const service = new CodingCliService(file, async () => dir, () => {}, async () => process.execPath,
    { claude: vi.fn(), codex: vi.fn() }, (delta) => chunks.push(delta.chunk))
  try {
    const text = `body\n${status === 'cancelled' ? frame.slice(0, -3) : frame}`
    await service.send({ cwd: dir, provider: 'claude', prompt: predictionPrompt('test', id) }, undefined, process.execPath, {
      onFinalAnswer: final,
      run: async ({ onDelta, signal }) => {
        for (const char of text) onDelta(char)
        ready()
        await gate
        if (status === 'failed' || signal.aborted) throw new Error('stopped')
        return { nativeId: 'native', text, finalText: text }
      },
    })
    await streamed
    await service.checkpointBeforeShutdown()
    const check = async (expected: string) => {
      const raw = await readFile(file, 'utf8')
      expect(raw).not.toContain('AIO prediction')
      expect(JSON.parse(raw)[0]).toMatchObject({ status: expected, messages: [{ text: 'test' }, { text: 'body' }] })
    }
    await check('running')
    const stopping = status === 'cancelled' ? service.stopAll() : undefined
    resume()
    await stopping
    await vi.waitFor(() => check(status))
    expect(chunks.join('')).toBe('body')
    if (status === 'idle') expect(final.mock.calls[0][0]).toBe(text)
    else expect(final).not.toHaveBeenCalled()
  } finally {
    resume()
    await service.stopAll()
    await rm(dir, { recursive: true, force: true })
  }
})

it('fits the exact prompt budget and returns the untouched input one character over', () => {
  const limit = 1024 * 1024
  const prompt = 'x'.repeat(limit - predictionPrompt('', id).length)
  expect(predictionPrompt(prompt, id)).toHaveLength(limit)
  expect(predictionPrompt(`${prompt} `, id)).toBe(`${prompt} `)
})

it('preserves ordinary prose, quoted examples and incomplete final prefixes', () => {
  const prompt = `example\n\n[AIO prediction request ${id}] ordinary prose [/AIO prediction]`
  expect(visiblePrompt(prompt)).toBe(prompt)
  const ordinary = `${marker} {"type":"example"}`
  expect(visibleAnswer(ordinary, true, id)).toBe(ordinary)
  expect(visibleAnswer(ordinary, false, id)).toBe(ordinary)
  for (const tail of ['[', '[AIO pred', marker, `${marker} notes`, `${marker} {}`, `${marker} {invalid}`, `${frame}\nmore`]) {
    const text = `body\n${tail}`
    expect(visibleAnswer(text, false, id)).toBe(text)
  }
  const parts = [block(`body\n${frame}`), block('\nmore')]
  expect(visibleParts(parts, 'assistant', false, id)).toBe(parts)
  expect(visibleAnswer(`body\n${marker} null`, false, id)).toBe('body')
})

it('hides every split of a streaming frame without losing raw text or non-text parts', () => {
  const thinking = { type: 'thinking' as const, text: 'unchanged' }
  for (let i = 1; i < frame.length; i++) {
    const first = { ...block(`body\n${frame.slice(0, i)}`), partId: 'first' }
    const parts = [first, thinking, block(frame.slice(i))]
    const expected = [{ ...block('body'), partId: 'first' }, thinking]
    expect(visibleParts([first, thinking], 'assistant', true, id)).toEqual(expected)
    expect(visibleParts(parts, 'assistant', true, id)).toEqual(expected)
    expect(visibleParts(parts, 'assistant', false, id)).toEqual(expected)
    expect(first.text).toBe(`body\n${frame.slice(0, i)}`)
  }
})

it('filters batched and separately finalized messages even with a trailing tool', () => {
  const content = [block(`body\n${frame.slice(0, 8)}`), block(frame.slice(8)), { type: 'toolCall', name: 'read' }]
  const start = { type: 'message_end', message: { role: 'assistant', content } }
  const end = { type: 'agent_end' }
  const request = { type: 'message_end', message: { role: 'user', content: predictionPrompt('test', id) } }
  const live = replayPrimeEvents([], [request, start])
  expect(visibleAssistantParts(live[0])).toMatchObject([block('body'), { type: 'toolCall' }])
  for (const result of [replayPrimeEvents(live, [end]), replayPrimeEvents([], [request, start, end])]) {
    expect(result[0].parts).toMatchObject([block('body'), { type: 'toolCall', name: 'read' }])
  }
  expect(live[0].parts).toHaveLength(3)
})

it('filters split prompts and answers in saved transcripts and previews', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'prediction-'))
  try {
    const file = join(dir, 'session.jsonl')
    const prompt = predictionPrompt('question', id)
    const user = [block(prompt.slice(0, 32)), block(prompt.slice(32))]
    const assistant = [block(`body\n${frame.slice(0, 18)}`), block(frame.slice(18))]
    await writeFile(file, `${[
      { type: 'session', id: 'session', cwd: dir },
      { type: 'message', id: 'u', parentId: null, message: { role: 'user', content: user } },
      { type: 'message', id: 'a', parentId: 'u', message: { role: 'assistant', content: assistant } },
    ].map((entry) => JSON.stringify(entry)).join('\n')}\n`)
    for (const streaming of [true, false]) {
      const messages = await readTranscript(file, streaming)
      expect(messages.map((message) => message.parts)).toEqual([[block('question')], [block('body')]])
    }
    expect(visiblePrompt(textFromContent(user))).toBe('question')
    expect(visibleAnswer(textFromContent(assistant), false, id)).toBe('body')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
