import { replayPrimeEvents } from '../../src/lib/events/reduce'
import { describe, expect, it, vi } from 'vitest'
import { parsePrediction, predictionPrompt, safeDraft, validatePrediction, visibleAnswer, visiblePrompt } from '../../src/lib/prediction-protocol'
import { HeadlessService } from '../../research/tauri-spike/headless-service'
import { claudePredictionArgs } from '../../research/tauri-spike/cli-plugins/claude/prediction'
import type { CodingSession } from '../../src/types/coding'

const id = 'ab300c63-e22f-41e8-9436-033f795e68e8'
const answer = '完成\n[AIO prediction ' + id + '] {"type":"file","path":"src/App.tsx","line":7}'

describe('prediction protocol', () => {
  it('only accepts a single final frame matching the request, hides streaming and historical frames', () => {
    expect(visiblePrompt(predictionPrompt('原文', id))).toBe('原文')
    expect(predictionPrompt('原文')).toBe('原文')
    expect(predictionPrompt(predictionPrompt('原文', id), id)).toBe(predictionPrompt('原文', id))
    expect(visibleAnswer(answer, false, id)).toBe('完成')
    expect(visibleAnswer('完成\n[AIO pred', true, id)).toBe('完成')
    expect(parsePrediction(answer, id)).toEqual({ type: 'file', path: 'src/App.tsx', line: 7 })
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
  it.each(['../a', 'a/../b', 'a//b', '/abs', 'C:/file', 'https://web', 'a.HTML', 'dir\\a', 'a/.', 'con.txt'])('drops unsafe path %s', (path) => {
    expect(validatePrediction({ type: 'file', path })).toBeUndefined()
  })
  it('rejects extra keys, multiline text and unrecognized commands', () => {
    expect(validatePrediction({ type: 'git', command: 'push' })).toBeUndefined()
    expect(validatePrediction({ type: 'text', value: 'a\nb' })).toBeUndefined()
    expect(validatePrediction({ type: 'text', value: '检查测试。再推送。' })).toBeUndefined()
    expect(validatePrediction({ type: 'text', value: 'Check tests. Then push.' })).toBeUndefined()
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
      predictionId: id, prediction: { type: 'file', path: 'src/App.tsx', line: 7 },
      status: 'idle', text: '完成', inputPredictionAvailable: true,
    })
  })
})
