import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'

import { createCodexRunner, runCodexCommand } from '../../research/tauri-spike/cli-plugins/codex/coding'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))

const session = {
  executable: process.execPath, cwd: tmpdir(), nativeId: 'thread-1', prompt: '',
  signal: new AbortController().signal, onDelta: vi.fn(),
}

function mockSession(thread?: object) {
  const calls: unknown[] = []
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null,
  })
  child.stdin.on('data', (chunk: Buffer) => {
    const { id, method, params } = JSON.parse(chunk.toString())
    if (id === undefined) return
    if (method !== 'initialize') calls.push([method, params])
    const results: Record<string, unknown> = {
      initialize: {},
      'thread/read': thread && { thread },
      'thread/start': { thread },
      'thread/resume': { thread },
      'turn/start': { turn: { id: 't' } },
      'experimentalFeature/list': params.cursor
        ? { data: [{ name: 'other', enabled: false }] }
        : { data: [{ name: 'test', enabled: true, description: 'private' }], nextCursor: 'next' },
      'account/rateLimits/read': {
        accountId: 'private', rateLimits: { credits: 'private', primary: { usedPercent: 20, resetsAt: 123, extra: 'private' } },
      },
      'skills/list': { data: [{ cwd: session.cwd, skills: [{ name: 'test', enabled: true, path: 'private' }] }] },
      'model/list': { data: [{ model: 'a', isDefault: true, description: 'private' }, { model: 'b', hidden: true }] },
    }
    const response = results[method] ? { result: results[method] } : { error: { message: 'private' } }
    child.stdout.write(JSON.stringify({ id, ...response }) + '\n')
    if (method === 'turn/start') setImmediate(() => {
      const threadId = session.nativeId
      child.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId, turnId: 't', itemId: 'm', delta: 'done' } }) + '\n')
      child.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId, turn: { id: 't', status: 'completed' } } }) + '\n')
    })
  })
  vi.mocked(spawn).mockImplementationOnce(() => {
    setImmediate(() => child.emit('spawn'))
    return child as unknown as ReturnType<typeof spawn>
  })
  return calls
}

it.each([
  ['thread/read', { id: session.nativeId, cwd: session.cwd, status: 'idle' }],
  ['skills/list', [{ name: 'test', enabled: true }]],
  ['model/list', [{ model: 'a', isDefault: true }]],
] as const)('limits %s to session metadata', async (command, expected) => {
  const calls = mockSession({
    id: session.nativeId, cwd: session.cwd, status: { type: 'idle' }, preview: 'private', turns: ['private'],
  })
  const text = JSON.stringify(expected)
  await expect(runCodexCommand(session, command)).resolves.toEqual({ nativeId: session.nativeId, text, finalText: text })
  expect(session.onDelta).toHaveBeenLastCalledWith(text)
  expect(calls).toEqual([
    ['thread/read', { threadId: session.nativeId, includeTurns: false }],
    ...(command === 'thread/read' ? [] : [[command, command === 'skills/list'
      ? { cwds: [session.cwd] } : { limit: 100, includeHidden: false }]]),
  ])
})

it.each([{ id: 'other', cwd: session.cwd }, { id: session.nativeId, cwd: 'relative' }])(
  'rejects a mismatched Codex session before catalog access', async (thread) => {
    const calls = mockSession(thread)
    await expect(runCodexCommand(session, 'model/list')).rejects.toMatchObject({ code: 'invalid-input' })
    expect(calls).toHaveLength(1)
  },
)

it('keeps private server diagnostics out of command errors', async () => {
  mockSession()
  await expect(runCodexCommand(session, 'thread/read')).rejects.toMatchObject({
    code: 'protocol', message: 'Codex thread/read failed',
  })
})

it('refuses a think turn before resuming a thread from another workspace', async () => {
  const calls = mockSession({ id: session.nativeId, cwd: session.cwd + '/different' })
  await expect(runCodexCommand(session, 'think high check')).rejects.toThrow()
  expect(calls).toEqual([['thread/read', { threadId: session.nativeId, includeTurns: false }]])
})

it('resumes the native thread with one decorated think prompt and a per-turn effort', async () => {
  const calls = mockSession({ id: session.nativeId, cwd: session.cwd })
  const decorate = vi.fn((body: string) => 'context ' + body)
  await expect(runCodexCommand(session, 'think high check\nthis', decorate)).resolves.toMatchObject({
    nativeId: session.nativeId, text: 'done',
  })
  expect(decorate).toHaveBeenCalledWith('check\nthis')
  expect(calls).toEqual([
    ['thread/read', { threadId: session.nativeId, includeTurns: false }],
    ['thread/resume', expect.objectContaining({ threadId: session.nativeId })],
    ['turn/start', expect.objectContaining({
      threadId: session.nativeId, effort: 'high', input: [{ type: 'text', text: 'context check\nthis', text_elements: [] }],
    })],
  ])
})

it.each([
  ['experimentalFeature/list', [{ name: 'test', enabled: true }, { name: 'other', enabled: false }],
    [{ limit: 100 }, { limit: 100, cursor: 'next' }]],
  ['account/rateLimits/read', { primary: { usedPercent: 20, windowDurationMins: null, resetsAt: 123 }, secondary: null },
    [{ excludeResetCreditDetails: true }]],
] as const)('sanitizes %s without starting a turn', async (command, expected, pages) => {
  const calls = mockSession({ id: session.nativeId, cwd: session.cwd })
  const decorate = vi.fn()
  const result = await runCodexCommand(session, command, decorate)
  expect(JSON.parse(result.text)).toEqual(expected)
  expect(decorate).not.toHaveBeenCalled()
  expect(calls).toEqual([
    ['thread/read', { threadId: session.nativeId, includeTurns: false }],
    ...pages.map(params => [command, params]),
  ])
})

it('rejects arbitrary RPC, arguments and missing sessions before launch', async () => {
  vi.mocked(spawn).mockClear()
  for (const command of ['account/read', 'thread/read --includeTurns', 'thread/compact/start', 'think high  ', 'think bogus test']) {
    await expect(runCodexCommand(session, command)).rejects.toMatchObject({ code: 'invalid-input' })
  }
  await expect(runCodexCommand({ ...session, nativeId: undefined }, 'skills/list')).rejects.toMatchObject({ code: 'invalid-input' })
  expect(spawn).not.toHaveBeenCalled()
})

it('can request reasoning effort on the very first dispatch', async () => {
  const calls = mockSession({ id: session.nativeId, cwd: session.cwd })
  await runCodexCommand({ ...session, nativeId: undefined }, 'think high inspect')
  expect(calls).toEqual([
    ['thread/start', expect.anything()],
    ['turn/start', expect.objectContaining({ effort: 'high' })],
  ])
})

it('keeps a warm Codex connection usable after 32 MiB of valid output frames', async () => {
  vi.mocked(spawn).mockClear()
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null as number | null, signalCode: null, kill: vi.fn(),
  })
  const threadId = 'thread-1'
  let turns = 0
  const write = (frame: unknown) => child.stdout.write(JSON.stringify(frame) + '\n')
  const largeFrame = JSON.stringify({ method: 'unhandled', params: { text: 'x'.repeat(1024 * 1024) } }) + '\n'
  child.stdin.on('data', (chunk: Buffer) => {
    const { id, method } = JSON.parse(chunk.toString('utf8'))
    if (id === undefined) return
    setImmediate(() => {
      if (method === 'turn/start') {
        const turnId = String(++turns)
        write({ id, result: { turn: { id: turnId } } })
        setImmediate(() => {
          for (let frame = 0; frame < 17; frame++) child.stdout.write(largeFrame)
          write({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'message', delta: 'done' } })
          write({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
        })
      } else {
        write({ id, result: method === 'thread/start' ? { thread: { id: threadId } } : {} })
      }
    })
  })
  child.stdin.on('finish', () => {
    child.exitCode = 0
    child.emit('close', 0, null)
  })
  vi.mocked(spawn).mockImplementation(() => {
    setImmediate(() => child.emit('spawn'))
    return child as unknown as ReturnType<typeof spawn>
  })

  const runner = createCodexRunner()
  const turn = {
    executable: process.execPath, cwd: tmpdir(), prompt: 'continue', role: 'bot' as const,
    signal: new AbortController().signal, onDelta: () => undefined,
  }
  try {
    await expect(runner.run(turn)).resolves.toMatchObject({ nativeId: threadId, text: 'done' })
    await expect(runner.run({ ...turn, nativeId: threadId })).resolves.toMatchObject({ nativeId: threadId, text: 'done' })
    expect(spawn).toHaveBeenCalledTimes(1)
  } finally {
    await runner.close()
  }
})
