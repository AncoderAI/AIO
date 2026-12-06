import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { beforeEach, expect, it, vi } from 'vitest'
import { createClaudeRunner, runClaude } from './claude'
import { CodingCliService } from './service'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))
const start = vi.mocked(spawn)
const sessionId = 'df5c5a70-929e-44f0-a7a6-67bb056c5c47'

function fakeClaude(frames: (turn: number) => unknown[]) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null as number | null, signalCode: null, pid: 54321, kill: vi.fn(),
  })
  let input = ''
  let pending = ''
  let turn = 0
  child.stdin.on('data', (buffer) => {
    input += buffer.toString('utf8')
    pending += buffer.toString('utf8')
    while (pending.includes('\n')) {
      const newline = pending.indexOf('\n')
      const line = pending.slice(0, newline)
      pending = pending.slice(newline + 1)
      if (!line) continue
      JSON.parse(line)
      const output = frames(turn++)
      setImmediate(() => {
        for (const frame of output) child.stdout.write(JSON.stringify(frame) + '\n')
      })
    }
  })
  child.stdin.on('finish', () => {
    child.exitCode = 0
    child.emit('close', 0, null)
  })
  start.mockImplementation(() => {
    setImmediate(() => child.emit('spawn'))
    return child as unknown as ReturnType<typeof spawn>
  })
  return {
    input: () => input,
    exit: (code: number) => {
      child.exitCode = code
      child.emit('close', code, null)
    },
  }
}

beforeEach(() => start.mockReset())

it('keeps a long Claude Bot turn running and resumes it after an interrupted turn', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'aio-claude-resume-'))
  const file = join(cwd, 'coding-sessions.json')
  const makeService = () => new CodingCliService(file, async () => cwd, () => undefined, async () => process.execPath)
  const trusted = { role: 'bot' as const, environment: { AIO_BOT_CAPABILITY: 'fixture' } }
  try {
    const fixture = fakeClaude(() => [
      { type: 'system', subtype: 'init', session_id: sessionId },
      { type: 'assistant', session_id: sessionId, message: { content: [{ type: 'text', text: 'Partial reply' }] } },
    ])
    const service = makeService()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const first = await service.send({ provider: 'claude', cwd, prompt: 'Start' }, undefined, undefined, trusted)
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ status: 'running', nativeId: sessionId })
    })
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    fixture.exit(1)
    vi.useRealTimers()
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({
        status: 'failed', nativeId: sessionId, error: expect.stringContaining('Claude Code exited (1)'),
        messages: [expect.anything(), expect.objectContaining({ text: 'Partial reply' })],
      })
    })

    fakeClaude(() => [{ type: 'result', subtype: 'success', session_id: sessionId, result: 'Continued' }])
    const reopened = makeService()
    const next = await reopened.send({ provider: 'claude', cwd, prompt: 'Continue', sessionId: first.id }, undefined, undefined, trusted)
    expect(next.id).toBe(first.id)
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ status: 'idle', nativeId: sessionId })
    })
    const args = start.mock.calls[1][1] as string[]
    expect(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2)).toEqual(['--resume', sessionId])
  } finally {
    vi.useRealTimers()
    await rm(cwd, { recursive: true, force: true })
  }
})

it('gives ordinary Claude full file access and loads user settings for login', async () => {
  const configDir = await mkdtemp(join(tmpdir(), 'aio-claude-settings-'))
  const settings = join(configDir, 'settings.json')
  await writeFile(settings, '{}')
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = configDir
  try {
    fakeClaude(() => [{ type: 'result', subtype: 'success', session_id: sessionId, result: 'test' }])
    await runClaude({ executable: process.execPath, cwd: tmpdir(), prompt: 'test', model: 'claude-test-model',
      signal: new AbortController().signal, onDelta: () => undefined })
    const args = start.mock.calls[0][1] as string[]
    expect(args).not.toContain('--restricted')
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('bypassPermissions')
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,Glob,Grep,Edit,Write,Bash')
    expect(args).toContain('stream-json')
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', 'claude-test-model'])
    expect(args[args.indexOf('--settings') + 1]).toBe(settings)
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    await unlink(settings)
    await rmdir(configDir)
  }
})

it('merges the gateway environment into bot settings without user hooks', async () => {
  const configDir = await mkdtemp(join(tmpdir(), 'aio-claude-bot-settings-'))
  const settings = join(configDir, 'settings.json')
  await writeFile(settings, JSON.stringify({
    env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:62657', ANTHROPIC_AUTH_TOKEN: 'gateway-token' },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }] },
  }))
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = configDir
  let merged: Record<string, any> | undefined
  try {
    fakeClaude(() => {
      const args = start.mock.calls[0][1] as string[]
      const settingsPath = args[args.indexOf('--settings') + 1]
      merged = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, any>
      return [{ type: 'result', subtype: 'success', session_id: sessionId, result: 'ok' }]
    })
    await runClaude({
      executable: process.execPath, cwd: tmpdir(), prompt: 'test', role: 'bot',
      signal: new AbortController().signal, onDelta: () => undefined,
      environment: { AIO_BOT_CAPABILITY: 'fixture' },
    })
    expect(merged?.env).toMatchObject({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:62657', ANTHROPIC_AUTH_TOKEN: 'gateway-token' })
    expect(merged?.hooks).toEqual({})
    const args = start.mock.calls[0][1] as string[]
    expect(args[args.indexOf('--settings') + 1]).not.toBe(settings)
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    await rm(configDir, { recursive: true, force: true })
  }
})

it('publishes Claude commands and file changes as structured activities', async () => {
  fakeClaude(() => [
    { type: 'assistant', session_id: sessionId, message: { content: [
      { type: 'tool_use', id: 'cmd', name: 'Bash', input: { command: 'npm test' } },
      { type: 'tool_use', id: 'edit', name: 'Edit', input: { file_path: 'src/example.ts' } },
    ] } },
    { type: 'user', session_id: sessionId, message: { content: [
      { type: 'tool_result', tool_use_id: 'cmd', content: [{ type: 'text', text: 'PASS' }] },
      { type: 'tool_result', tool_use_id: 'edit', content: 'updated' },
    ] } },
    { type: 'result', subtype: 'success', session_id: sessionId, result: 'done' },
  ])
  const onActivity = vi.fn()
  await runClaude({ executable: process.execPath, cwd: tmpdir(), prompt: 'test',
    signal: new AbortController().signal, onDelta: () => undefined, onActivity })
  expect(onActivity).toHaveBeenCalledWith({ type: 'upsert', activity: { id: 'cmd', kind: 'command', command: 'npm test', output: '', status: 'running' } })
  expect(onActivity).toHaveBeenCalledWith({ type: 'upsert', activity: { id: 'cmd', kind: 'command', command: 'npm test', output: 'PASS', status: 'completed' } })
  expect(onActivity).toHaveBeenCalledWith({ type: 'upsert', activity: { id: 'edit', kind: 'tool', name: 'Edit', filePaths: ['src/example.ts'], status: 'completed' } })
})

it('gives a trusted Bot the same file tools and passes its scoped environment', async () => {
  fakeClaude(() => [{ type: 'result', subtype: 'success', session_id: sessionId, result: 'bot' }])
  await runClaude({
    executable: process.execPath,
    cwd: tmpdir(),
    prompt: 'bot',
    environment: { AIO_BOT_CAPABILITY: 'secret' },
    signal: new AbortController().signal,
    onDelta: () => undefined,
  })
  const args = start.mock.calls[0][1] as string[]
  const options = start.mock.calls[0][2]
  expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,Glob,Grep,Edit,Write,Bash')
  expect(args[args.indexOf('--permission-mode') + 1]).toBe('bypassPermissions')
  expect(args[args.indexOf('--permission-prompts') + 1]).toBe('none')
  expect(options?.env?.AIO_BOT_CAPABILITY).toBe('secret')
})

it('sends validated images as native Claude base64 content blocks', async () => {
  const fixture = fakeClaude(() => [{ type: 'result', subtype: 'success', session_id: sessionId, result: 'seen' }])
  await runClaude({
    executable: process.execPath,
    cwd: tmpdir(),
    prompt: 'inspect image',
    images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
    signal: new AbortController().signal,
    onDelta: () => undefined,
  })
  const frame = JSON.parse(fixture.input().trim())
  expect(frame.message.content).toEqual([
    { type: 'text', text: 'inspect image' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
  ])
})

it('keeps one process warm and preserves distinct public assistant messages', async () => {
  const fixture = fakeClaude((turn) => turn === 0 ? [
    { type: 'system', subtype: 'init', session_id: sessionId },
    { type: 'stream_event', session_id: sessionId, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'A' } } },
    { type: 'assistant', uuid: 'a', session_id: sessionId, message: { content: [{ type: 'text', text: 'A' }, { type: 'tool_use', input: { secret: true } }] } },
    { type: 'assistant', uuid: 'a', session_id: sessionId, message: { content: [{ type: 'text', text: 'A' }] } },
    { type: 'assistant', uuid: 'b', session_id: sessionId, message: { content: [{ type: 'text', text: 'B' }] } },
    { type: 'result', subtype: 'success', session_id: sessionId, result: 'B' },
  ] : [
    { type: 'stream_event', session_id: sessionId, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'warm' } } },
    { type: 'result', subtype: 'success', session_id: sessionId, result: 'warm' },
  ])
  const launches: unknown[] = []
  const runner = createClaudeRunner({ onLaunch: (launch) => { launches.push(launch) } })
  const deltas: string[] = []
  const first = await runner.run({ executable: process.execPath, cwd: tmpdir(), prompt: 'first',
    signal: new AbortController().signal, onDelta: (delta) => deltas.push(delta) })
  expect(first).toEqual({ nativeId: sessionId, text: 'A\n\nB', finalText: 'B' })
  expect(deltas.join('')).toBe('A\n\nB')
  expect(deltas.join('')).not.toContain('secret')
  const second = await runner.run({ executable: process.execPath, cwd: tmpdir(), prompt: 'second',
    nativeId: sessionId, signal: new AbortController().signal, onDelta: () => undefined })
  expect(second.text).toBe('warm')
  expect(start).toHaveBeenCalledTimes(1)
  expect(launches).toEqual([{ agent: 'claude', cwd: tmpdir() }])
  expect(fixture.input().trim().split('\n')).toHaveLength(2)
  await runner.close()
})

it('accepts supplemental input while Claude is still replying', async () => {
  fakeClaude((turn) => turn === 0 ? [] : [
    { type: 'system', subtype: 'init', session_id: sessionId },
    { type: 'assistant', uuid: 'first', session_id: sessionId, message: { content: [{ type: 'text', text: 'first' }] } },
    { type: 'result', subtype: 'success', session_id: sessionId, result: 'first' },
    { type: 'assistant', uuid: 'second', session_id: sessionId, message: { content: [{ type: 'text', text: 'second' }] } },
    { type: 'result', subtype: 'success', session_id: sessionId, result: 'second' },
  ])
  let steer!: (text: string) => Promise<boolean>
  const running = runClaude({
    executable: process.execPath,
    cwd: tmpdir(),
    prompt: 'first request',
    signal: new AbortController().signal,
    onDelta: () => undefined,
    onSteerReady: (send) => { steer = send },
  })
  await vi.waitFor(() => expect(steer).toBeTypeOf('function'))
  await expect(steer('more context')).resolves.toBe(true)
  await expect(running).resolves.toEqual({ nativeId: sessionId, text: 'first\n\nsecond', finalText: 'second' })
})

it('uses native resume when a warm process is unavailable', async () => {
  fakeClaude(() => [{ type: 'system', subtype: 'init', session_id: sessionId },
    { type: 'result', subtype: 'success', session_id: sessionId, result: 'resumed' }])
  const runner = createClaudeRunner()
  await runner.run({ executable: process.execPath, cwd: tmpdir(), prompt: 'resume',
    nativeId: sessionId, signal: new AbortController().signal, onDelta: () => undefined })
  expect((start.mock.calls[0][1] as string[]).slice(-2)).toEqual(['--resume', sessionId])
  await runner.close()
})

it('does not record a failed spawn and closes a process when recording fails', async () => {
  const failedChild = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null as number | null, signalCode: null, pid: undefined, kill: vi.fn(),
  })
  start.mockImplementation(() => {
    setImmediate(() => failedChild.emit('error', new Error('spawn denied')))
    return failedChild as unknown as ReturnType<typeof spawn>
  })
  const failedLaunch = vi.fn()
  const failedRunner = createClaudeRunner({ onLaunch: failedLaunch })
  const failedRun = failedRunner.run({ executable: process.execPath, cwd: tmpdir(), prompt: 'failed spawn',
    signal: new AbortController().signal, onDelta: () => undefined })
  await expect(failedRun).rejects.toThrow('spawn denied')
  expect(failedLaunch).not.toHaveBeenCalled()

  const fixture = fakeClaude(() => [])
  const rejectedRunner = createClaudeRunner({ onLaunch: async () => { throw new Error('history unavailable') } })
  await expect(rejectedRunner.run({ executable: process.execPath, cwd: tmpdir(), prompt: 'record failure',
    signal: new AbortController().signal, onDelta: () => undefined }))
    .rejects.toThrow('history unavailable')
  expect(fixture.input()).toBe('')
  await rejectedRunner.close()
})

it('publishes only the active Claude task summary by its owned process id', async () => {
  fakeClaude(() => [])
  const runner = createClaudeRunner()
  const controller = new AbortController()
  const run = runner.run({ executable: process.execPath, cwd: tmpdir(), prompt: '  inspect   the project\ncarefully  ',
    signal: controller.signal, onDelta: () => undefined })
  await vi.waitFor(() => expect(runner.taskSummaries()).toEqual(new Map([
    [54321, { agent: 'claude', summary: 'inspect the project carefully' }],
  ])))
  controller.abort()
  await expect(run).rejects.toThrow()
  expect(runner.taskSummaries()).toEqual(new Map())
  await runner.close()
})

it('keeps a streamed message when the next assistant snapshot has different text', async () => {
  fakeClaude(() => [
    { type: 'system', subtype: 'init', session_id: sessionId },
    { type: 'stream_event', session_id: sessionId, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'first' } } },
    { type: 'assistant', uuid: 'next', session_id: sessionId, message: { content: [{ type: 'text', text: 'second' }] } },
    { type: 'result', subtype: 'success', session_id: sessionId, result: 'second' },
  ])
  const deltas: string[] = []
  const receipt = await runClaude({ executable: process.execPath, cwd: tmpdir(), prompt: 'test',
    signal: new AbortController().signal, onDelta: (delta) => deltas.push(delta) })
  expect(receipt.text).toBe('first\n\nsecond')
  expect(deltas.join('')).toBe(receipt.text)
})

it('reports failed terminal results', async () => {
  fakeClaude(() => [{ type: 'result', subtype: 'success', is_error: true, session_id: sessionId, result: 'denied' }])
  await expect(runClaude({ executable: process.execPath, cwd: tmpdir(), prompt: 'test',
    signal: new AbortController().signal, onDelta: () => undefined })).rejects.toThrow(/denied/)
})
