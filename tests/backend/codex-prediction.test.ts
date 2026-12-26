import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { predictCodexAfterAction, predictCodexInput } from '../../research/tauri-spike/cli-plugins/codex/prediction'

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(), spawn: vi.fn(),
}))

const context = { executable: 'codex', cwd: process.cwd(), nativeId: 'source', model: 'gpt-5.6' }
const identity = { model: context.model, modelProvider: 'openai' }
const thread = { id: 'temporary', ephemeral: true, path: null }
const result = { ...identity, isolatedDynamicTools: true, thread }
const answer = JSON.stringify({ type: 'text', value: '通过' })
const predict = (signal = new AbortController().signal) => predictCodexInput(context, '是否。', 2, signal)

function server(start = {}, text = answer, event?: object, source = {}) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const kill = vi.fn()
  const child = Object.assign(new EventEmitter(), { stdin, stdout, kill })
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>)
  const requests: { method: string; params: Record<string, unknown> }[] = []
  stdin.on('data', (data) => requests.push(JSON.parse(data.toString())))
  const messages = [
    { id: 1, result: { userAgent: 'aio/0.180.0 (Windows)' } },
    { id: 2, result: { thread: { ...identity, id: 'source', cwd: context.cwd, preview: '运行测试', ...source } } },
    { id: 3, result: { ...result, ...start } },
    { id: 4, result: { turn: { id: 'turn' } } },
    event,
    { method: 'item/completed', params: { threadId: thread.id, turnId: 'turn', item: { type: 'agentMessage', text } } },
    { method: 'turn/completed', params: { threadId: thread.id, turn: { id: 'turn', status: 'completed' } } },
  ]
  stdout.end(`${messages.filter(Boolean).map((message) => JSON.stringify(message)).join('\n')}\n`)
  return { requests, kill }
}

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
})

it('reads only a preview and sends the split draft only to a confirmed isolated thread', async () => {
  vi.stubEnv('AIO_BOT_CLI', 'private')
  const { requests, kill } = server()
  expect(await predict()).toBe('通过')
  expect(requests.map(({ method }) => method)).toEqual(['initialize', 'initialized', 'thread/read', 'thread/start', 'turn/start'])
  expect(requests[2].params).toEqual({ threadId: 'source', includeTurns: false })
  expect(requests[3].params).toMatchObject({
    model: context.model, ephemeral: true, isolatedDynamicTools: true, dynamicTools: [], environments: [],
  })
  expect(requests[4].params).toEqual({
    threadId: thread.id, input: [{ type: 'text', text: JSON.stringify({ summary: '运行测试', before: '是否', after: '。' }) }],
  })
  expect(vi.mocked(spawn).mock.calls[0][2]?.env).not.toHaveProperty('AIO_BOT_CLI')
  expect(kill).toHaveBeenCalled()
})

it.each([
  { isolatedDynamicTools: undefined }, { model: 'other' }, { modelProvider: 'other' },
  { thread: { ...thread, ephemeral: false } }, { thread: { ...thread, id: 'source' } },
  { thread: { ...thread, path: 'rollout.jsonl' } },
])('withholds the draft on unsafe startup %j', async (start) => {
  const { requests } = server(start)
  expect(await predict()).toBeUndefined()
  expect(requests.some(({ method }) => method === 'turn/start')).toBe(false)
})

it('uses the isolated thread for non-text follow-ups and rejects tool activity', async () => {
  const next = { type: 'file', path: 'src/example.ts', line: 7 }
  const action = { type: 'git' } as const
  const follow = () => predictCodexAfterAction(context, action, 'Predict', new AbortController().signal)
  const { requests } = server({}, JSON.stringify(next))
  expect(await follow()).toEqual(next)
  expect(requests[3].params).toMatchObject({ model: context.model, isolatedDynamicTools: true, dynamicTools: [], environments: [] })
  expect(requests[4].params.input).toEqual([{ type: 'text', text: JSON.stringify({ summary: '运行测试', action }) }])
  server({}, answer, { id: 10, method: 'item/tool/call' })
  expect(await follow()).toBeUndefined()
})

it('rejects mismatched source metadata before starting a thread', async () => {
  const { requests } = server({}, answer, undefined, { model: 'other' })
  expect(await predict()).toBeUndefined()
  expect(requests.at(-1)?.method).toBe('thread/read')
})

it('keeps a bounded topic without forwarding long instructions or sensitive previews', async () => {
  const { requests } = server({}, answer, undefined, {
    preview: `# AGENTS.md instructions\n${'x'.repeat(3000)}</INSTRUCTIONS>\npassword: hidden`, name: '测试',
  })
  await predict()
  const turn = JSON.stringify(requests.at(-1))
  expect(turn).toContain('测试')
  expect(turn).not.toContain('hidden')
})

it.each(['null', 'invalid', '{"type":"git"}', '{"type":"text","value":"!run"}'])('rejects %s', async (text) => {
  server({}, text)
  expect(await predict()).toBeUndefined()
})

it.each([
  { method: 'model/rerouted' }, { id: 10, method: 'item/tool/call' },
  { method: 'item/started', params: { threadId: thread.id, turnId: 'turn', item: { type: 'commandExecution' } } },
])('stops on unexpected activity %j', async (event) => {
  server({}, answer, event)
  expect(await predict()).toBeUndefined()
})

it('rejects sensitive drafts, invalid cursors and cancellation before spawn', async () => {
  await predictCodexInput(context, 'password', 1, new AbortController().signal)
  await predictCodexInput(context, 'test', 5, new AbortController().signal)
  await predict(AbortSignal.abort())
  expect(spawn).not.toHaveBeenCalled()
})

it('kills the isolated server on cancellation', async () => {
  const { kill } = server()
  const controller = new AbortController()
  const pending = predict(controller.signal)
  controller.abort()
  expect(await pending).toBeUndefined()
  expect(kill).toHaveBeenCalled()
})
