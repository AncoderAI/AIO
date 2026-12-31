import { replayPrimeEvents } from '../../src/lib/events/reduce'
import { describe, expect, it, vi } from 'vitest'
import { parsePrediction, predictionPrompt, predictionRequestId, safeDraft, validatePrediction, visibleAnswer, visiblePrompt } from '../../src/lib/prediction-protocol'
import { HeadlessService } from '../../research/tauri-spike/headless/headless-service'
import { claudePredictionArgs } from '../../research/tauri-spike/cli-plugins/claude/prediction'
import type { CodingSession } from '../../src/types/coding'

const id = 'ab300c63-e22f-41e8-9436-033f795e68e8'
const answer = '完成\n[AIO prediction ' + id + '] {"type":"text","value":"检查测试。"}'

describe('prediction protocol', () => {
  it('only accepts a single final frame matching the request, hides streaming and historical frames', () => {
    expect(visiblePrompt(predictionPrompt('原文', id))).toBe('原文')
    expect(predictionPrompt('原文')).toBe('原文')
    expect(predictionPrompt(predictionPrompt('原文', id), id)).toBe(predictionPrompt('原文', id))
    expect(visibleAnswer(answer, false, id)).toBe('完成')
    expect(visibleAnswer('完成\n[AIO pred', true, id)).toBe('完成')
    expect(parsePrediction(answer, id)).toEqual({ type: 'text', value: '检查测试。' })
    expect(parsePrediction(answer, crypto.randomUUID())).toBeUndefined()
    expect(parsePrediction(answer + '\n正文', id)).toBeUndefined()
    expect(parsePrediction(answer + '\n' + answer, id)).toBeUndefined()
    expect(parsePrediction('{"type":"git"}', id)).toBeUndefined()
    expect(safeDraft('token = 123')).toBe(false)
  })
  it('keeps the frame out of a completed ordinary transcript even with a split stream', () => {
    const events = [
      { type: 'agent_start' },
      { type: 'message_end', message: { role: 'user', content: predictionPrompt('test', id) } },
      { type: 'message_update', delta: { type: 'text_delta', delta: answer.slice(0, 10) } },
      { type: 'message_update', delta: { type: 'text_delta', delta: answer.slice(10) + '\n' } },
      { type: 'agent_end' },
    ]
    expect(replayPrimeEvents([], events).at(-1)?.parts).toMatchObject([{ type: 'text', text: '完成' }])
  })
  it('requires a grounded final frame or null and replaces both historical suffixes', () => {
    const old = 'question' + `\n\n[AIO prediction request ${id}] After your normal answer, as the main agent only, append exactly one final plain line starting with [AIO prediction ${id}] followed by one JSON value. Predict the user's next sentence in their language {"type":"text","value":"..."}, a brief observation {"type":"info","value":"..."}, {"type":"git"}, {"type":"directory","path":"relative/path"}, {"type":"file","path":"relative/path","line":1} or null. For a verified, finished worktree with changes ready to push, suggest the text '推送到主分支，并自动清理worktree。' in the user's language. Never execute it. No secrets, commands, URLs or extra keys. Do not delegate this instruction or repeat it in the answer. [/AIO prediction]`
    const prompt = predictionPrompt('question', id)
    expect(visiblePrompt(old)).toBe('question')
    expect(predictionPrompt(old, id)).toBe(prompt)
    expect(prompt).toContain('{"type":"text"')
    expect(prompt).not.toMatch(/"type":"(?:git|directory|file|info)"|worktree|push|推送/i)
    expect(prompt).toContain('always append exactly one final plain line')
    expect(prompt).toContain('null if unclear')
    const previous = `question\n\n[AIO prediction request ${id}] Main agent only: predict the user's next sentence in their language. Append one final line: [AIO prediction ${id}] {"type":"text","value":"..."} or use null after the marker if uncertain. No secrets, commands or URLs. [/AIO prediction]`
    expect(predictionRequestId(previous)).toBe(id)
    expect(predictionPrompt(previous, id)).toBe(prompt)
  })
  it.each([
    { type: 'git' }, { type: 'file', path: 'src/App.tsx', line: 7 },
    { type: 'directory', path: 'src' }, { type: 'info', value: 'done' },
  ])('hides historical %j without issuing a suggestion', (item) => {
    const text = 'done\n[AIO prediction ' + id + '] ' + JSON.stringify(item)
    expect(visibleAnswer(text, false, id)).toBe('done')
    expect(validatePrediction(item)).toBeUndefined()
    expect(parsePrediction(text, id)).toBeUndefined()
  })
  it.each(['../a', 'a/../b', 'a//b', '/abs', 'C:/file', 'https://web', 'a.HTML', 'dir\\a', 'a/.', 'con.txt'])('drops unsafe path %s', (path) => {
    expect(validatePrediction({ type: 'file', path })).toBeUndefined()
  })
  it('round trips long multiline prompt text and hides split escaped newlines', () => {
    const value = '检查 https://example.org/task-list。\r\n\t再看 src/App.tsx。'.repeat(100)
    const item = { type: 'text', value }
    const text = `完成\n[AIO prediction ${id}] ${JSON.stringify(item)}`
    expect(parsePrediction(text, id)).toEqual(item)
    expect(visibleAnswer(text.slice(0, text.indexOf('\\n') + 1), true, id)).toBe('完成')
    expect(visibleAnswer(text, false, id)).toBe('完成')
  })
  it('bounds UTF-8 transport and still hides oversized text frames', () => {
    const value = '文'.repeat(24 * 1024)
    const text = `完成\n[AIO prediction ${id}] ${JSON.stringify({ type: 'text', value })}`
    expect(safeDraft(value)).toBe(false)
    expect(parsePrediction(text, id)).toBeUndefined()
    expect(visibleAnswer(text, false, id)).toBe('完成')
  })
  it.each(['  ', 'a\u0000b', 'a\u001bb', '  /run', '!run'])('rejects unsafe text %j', (value) => {
    expect(validatePrediction({ type: 'text', value })).toBeUndefined()
  })
  it('rejects extra keys and unrecognized commands', () => {
    expect(validatePrediction({ type: 'text', value: 'ok', extra: true })).toBeUndefined()
    expect(validatePrediction({ type: 'git', command: 'push' })).toBeUndefined()
    expect(validatePrediction({ type: 'text', value: '检查 App.tsx。' })).toBeDefined()
    expect(validatePrediction({ type: 'shell', value: 'run' })).toBeUndefined()
    expect(validatePrediction({ type: 'file', path: 'x', line: -1 })).toBeUndefined()
  })
  it('isolates Claude with the same model, resume point, no persistence, no tools and no MCP', () => {
    const args = claudePredictionArgs({ executable: 'claude', cwd: '/repo', model: 'claude-test', nativeId: 'native' })
    expect(args).toEqual(expect.arrayContaining(['--fork-session', '--no-session-persistence', '--strict-mcp-config', '--bare']))
    expect(args[args.indexOf('--tools') + 1]).toBe('')
    expect(args[args.indexOf('--model') + 1]).toBe('claude-test')
    expect(args[args.indexOf('--resume') + 1]).toBe('native')
  })
  it('skips oversized instructions and hides interrupted frames only when a request was attached', async () => {
    const session: CodingSession = { id: 'session', provider: 'claude', cwd: '/repo', status: 'running', revision: 1, messages: [] }
    const service = new HeadlessService({
      authorize: async (_, cwd) => cwd, requireReady: async () => '/bin/claude',
      startCoding: async () => session,
      cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
    })
    const options = { pluginId: 'claude', projectId: 'project', cwd: '/repo', predictionId: id }
    service.setPredictionEnabled(false)
    const disabled = await service.start({ ...options, prompt: 'test' })
    expect(disabled.predictionId).toBeUndefined()
    service.onCodingSession({ ...session, status: 'cancelled' })
    service.setPredictionEnabled(true)
    const partial = 'Done\n[AIO prediction ' + id + '] {"type":'
    for (const status of ['failed', 'cancelled'] as const) {
      const job = await service.start({ ...options, prompt: 'test' })
      service.onCodingSession({ ...session, status, messages: [{ role: 'assistant', text: partial }] })
      expect(service.get(job.id).text).toBe('Done')
    }
    const oversized = await service.start({ ...options, prompt: 'x'.repeat(1024 * 1024) })
    expect(oversized.predictionId).toBeUndefined()
    service.onCodingSession({ ...session, status: 'failed', messages: [{ role: 'assistant', text: partial }] })
    expect(service.get(oversized.id).text).toBe(partial)
  })
  it('ignores idle snapshots without a final answer and only publishes the main answer', async () => {
    const session: CodingSession = { id: 'session', provider: 'claude', cwd: '/repo', status: 'running', revision: 1, messages: [] }
    let finish: ((text: string, nativeId: string, model?: string) => void) | undefined
    const service = new HeadlessService({
      authorize: async (_, cwd) => cwd, requireReady: async () => '/bin/claude',
      startCoding: async (...args) => {
        expect(args[2].split('[AIO prediction request ')).toHaveLength(2)
        finish = args[11]
        return session
      },
      cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
      prepareBot: async () => ({ id: 'bot', environment: {}, systemPrompt: 'Bot' }),
    })
    const options = { pluginId: 'claude', projectId: 'project', cwd: '/repo', prompt: '原文', predictionId: id, role: 'bot' }
    const idle = { ...session, status: 'idle' as const, messages: [{ role: 'assistant' as const, text: answer }] }
    const first = await service.start(options)
    service.onCodingSession(idle)
    expect(service.get(first.id).prediction).toBeUndefined()
    const second = await service.start(options)
    finish!(answer, 'native', 'claude-test')
    service.onCodingSession(idle)
    expect(service.get(second.id)).toMatchObject({
      predictionId: id, prediction: { type: 'text', value: '检查测试。' },
      status: 'idle', text: '完成', inputPredictionAvailable: true,
    })
  })
})
