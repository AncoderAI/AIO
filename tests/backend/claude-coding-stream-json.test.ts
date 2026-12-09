import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { beforeEach, expect, it, vi } from 'vitest'

import { createClaudeRunner, runClaude } from '../../research/tauri-spike/cli-plugins/claude/coding'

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
      setImmediate(() => output.forEach((frame) => { child.stdout.write(`${JSON.stringify(frame)}\n`) }))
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
  return { input: () => input }
}

beforeEach(() => start.mockReset())

it('keeps parallel native subagent and Skill streams out of the parent result', async () => {
  fakeClaude(() => [
    { type: 'system', subtype: 'init', session_id: sessionId, parent_tool_use_id: null },
    { type: 'assistant', uuid: 'root-tools', session_id: sessionId, parent_tool_use_id: null, message: { content: [
      { type: 'tool_use', id: 'agent-a', name: 'Agent', input: { prompt: 'inspect A' } },
      { type: 'tool_use', id: 'agent-b', name: 'Agent', input: { prompt: 'inspect B' } },
      { type: 'tool_use', id: 'skill-a', name: 'Skill', input: { skill: 'review' } },
    ] } },
    { type: 'assistant', uuid: 'nested-a', session_id: 'nested-session-a', parent_tool_use_id: 'agent-a', message: { content: [{ type: 'text', text: 'private A' }] } },
    { type: 'stream_event', session_id: 'nested-session-b', parent_tool_use_id: 'agent-b', event: {
      type: 'content_block_delta', delta: { type: 'text_delta', text: 'private B' },
    } },
    { type: 'result', subtype: 'error', is_error: true, session_id: 'nested-session-b', parent_tool_use_id: 'agent-b', result: 'nested failure' },
    { type: 'assistant', uuid: 'nested-skill', session_id: 'nested-skill-session', parent_tool_use_id: 'skill-a', message: { content: [{ type: 'text', text: 'private skill output' }] } },
    { type: 'user', session_id: sessionId, parent_tool_use_id: null, message: { content: [
      { type: 'tool_result', tool_use_id: 'agent-a', content: 'A done' },
      { type: 'tool_result', tool_use_id: 'agent-b', content: 'B handled' },
      { type: 'tool_result', tool_use_id: 'skill-a', content: 'skill done' },
    ] } },
    { type: 'system', subtype: 'compact_boundary', session_id: sessionId, parent_tool_use_id: null },
    { type: 'assistant', uuid: 'root-answer', session_id: sessionId, parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'public parent answer' }] } },
    { type: 'result', subtype: 'success', session_id: sessionId, parent_tool_use_id: null, result: 'public parent answer' },
  ])
  const deltas: string[] = []
  const activities: unknown[] = []
  const receipt = await runClaude({
    executable: process.execPath, cwd: tmpdir(), prompt: 'delegate', role: 'bot', signal: new AbortController().signal,
    onDelta: (text) => deltas.push(text), onActivity: (activity) => activities.push(activity),
  })
  expect(receipt).toEqual({ nativeId: sessionId, text: 'public parent answer', finalText: 'public parent answer' })
  expect(deltas.join('')).toBe('public parent answer')
  expect(deltas.join('')).not.toMatch(/private|nested failure/)
  expect(activities).toEqual(expect.arrayContaining([
    expect.objectContaining({ activity: expect.objectContaining({ id: 'agent-a', name: 'Agent', status: 'completed' }) }),
    expect.objectContaining({ activity: expect.objectContaining({ id: 'agent-b', name: 'Agent', status: 'completed' }) }),
    expect.objectContaining({ activity: expect.objectContaining({ id: 'skill-a', name: 'Skill', status: 'completed' }) }),
  ]))
  const args = start.mock.calls[0]![1] as string[]
  expect(args).toContain('--forward-subagent-text')
  expect(args).not.toContain('--bare')
  expect(args.slice(args.indexOf('--settings'), args.indexOf('--settings') + 2)).toEqual(['--settings', '{"hooks":{}}'])
  expect(args).not.toContain('--disable-slash-commands')
  expect(args[args.indexOf('--allowedTools') + 1]).toContain('Agent,Skill')
})

it('counts only root results when appended input overlaps forwarded subagent output', async () => {
  fakeClaude((turn) => turn === 0 ? [] : [
    { type: 'system', subtype: 'init', session_id: sessionId, parent_tool_use_id: null },
    { type: 'assistant', uuid: 'root-first', session_id: sessionId, parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'first answer' }] } },
    { type: 'result', subtype: 'success', session_id: sessionId, parent_tool_use_id: null, result: 'first answer' },
    { type: 'result', subtype: 'success', session_id: 'nested-session', parent_tool_use_id: 'agent-a', result: 'nested answer' },
    { type: 'assistant', uuid: 'root-second', session_id: sessionId, parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'second answer' }] } },
    { type: 'result', subtype: 'success', session_id: sessionId, parent_tool_use_id: null, result: 'second answer' },
  ])
  let steer!: (text: string) => Promise<boolean>
  const running = runClaude({
    executable: process.execPath, cwd: tmpdir(), prompt: 'first request', role: 'bot', signal: new AbortController().signal,
    onDelta: () => undefined, onSteerReady: (send) => { steer = send },
  })
  await vi.waitFor(() => expect(steer).toBeTypeOf('function'))
  await expect(steer('additional context')).resolves.toBe(true)
  await expect(running).resolves.toEqual({ nativeId: sessionId, text: 'first answer\n\nsecond answer', finalText: 'second answer' })
})

it('completes when several appended inputs share one root result', async () => {
  fakeClaude((turn) => turn < 2 ? [] : [
    { type: 'assistant', uuid: 'root-initial', session_id: sessionId, parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'initial answer' }] } },
    { type: 'result', subtype: 'success', session_id: sessionId, parent_tool_use_id: null, result: 'initial answer' },
    { type: 'system', subtype: 'init', session_id: sessionId, parent_tool_use_id: null },
    { type: 'assistant', uuid: 'root-combined', session_id: sessionId, parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'combined answer' }] } },
    { type: 'result', subtype: 'success', session_id: sessionId, parent_tool_use_id: null, result: 'combined answer' },
  ])
  let steer!: (text: string) => Promise<boolean>
  const running = runClaude({
    executable: process.execPath, cwd: tmpdir(), prompt: 'first request', role: 'bot',
    signal: new AbortController().signal, onDelta: () => undefined,
    onSteerReady: (send) => { steer = send },
  })
  await vi.waitFor(() => expect(steer).toBeTypeOf('function'))
  await expect(steer('first follow-up')).resolves.toBe(true)
  await expect(steer('second follow-up')).resolves.toBe(true)
  const timeout = new Promise<never>((_resolve, reject) => {
    setTimeout(() => reject(new Error('runClaude did not complete after coalesced append')), 2_000)
  })
  await expect(Promise.race([running, timeout])).resolves.toEqual({
    nativeId: sessionId, text: 'initial answer\n\ncombined answer', finalText: 'combined answer',
  })
})

it('buffers appended input while a root tool runs and flushes it after the result', async () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null as number | null, signalCode: null, pid: 54322, kill: vi.fn(),
  })
  const texts: string[] = []
  let releaseTool!: () => void
  const toolGate = new Promise<void>((resolveGate) => { releaseTool = resolveGate })
  let firstFrame!: () => void
  const firstFrameSeen = new Promise<void>((resolveFrame) => { firstFrame = resolveFrame })
  let pending = ''
  child.stdin.on('data', (buffer) => {
    pending += buffer.toString('utf8')
    while (pending.includes('\n')) {
      const newline = pending.indexOf('\n')
      const line = pending.slice(0, newline)
      pending = pending.slice(newline + 1)
      if (!line) continue
      const frame = JSON.parse(line) as { message: { content: Array<{ text?: string }> } }
      texts.push(frame.message.content[0]?.text ?? '')
      if (texts.length === 1) {
        firstFrame()
        child.stdout.write(`${JSON.stringify({
          type: 'assistant', uuid: 'root-tool', session_id: sessionId, parent_tool_use_id: null,
          message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 3' } }] },
        })}\n`)
        void toolGate.then(() => {
          child.stdout.write(`${JSON.stringify({
            type: 'user', session_id: sessionId, parent_tool_use_id: null,
            message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }] },
          })}\n`)
          child.stdout.write(`${JSON.stringify({
            type: 'assistant', uuid: 'root-tool-answer', session_id: sessionId, parent_tool_use_id: null,
            message: { content: [{ type: 'text', text: 'tool answer' }] },
          })}\n`)
          child.stdout.write(`${JSON.stringify({
            type: 'result', subtype: 'success', session_id: sessionId, parent_tool_use_id: null, result: 'tool answer',
          })}\n`)
        })
      } else if (texts.length === 2) {
        child.stdout.write(`${JSON.stringify({
          type: 'assistant', uuid: 'root-steer', session_id: sessionId, parent_tool_use_id: null,
          message: { content: [{ type: 'text', text: 'steer answer' }] },
        })}\n`)
        child.stdout.write(`${JSON.stringify({
          type: 'result', subtype: 'success', session_id: sessionId, parent_tool_use_id: null, result: 'steer answer',
        })}\n`)
      }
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
  let steer!: (text: string) => Promise<boolean>
  const running = runClaude({
    executable: process.execPath, cwd: tmpdir(), prompt: 'initial request', role: 'bot',
    signal: new AbortController().signal, onDelta: () => undefined,
    onSteerReady: (send) => { steer = send },
  })
  await firstFrameSeen
  await vi.waitFor(() => expect(steer).toBeTypeOf('function'))
  await new Promise((resolveTick) => setTimeout(resolveTick, 20))
  await expect(steer('during tool')).resolves.toBe(true)
  await new Promise((resolveTick) => setTimeout(resolveTick, 50))
  expect(texts).toEqual(['initial request'])
  releaseTool()
  await expect(running).resolves.toEqual({ nativeId: sessionId, text: 'tool answer\n\nsteer answer', finalText: 'steer answer' })
  expect(texts).toEqual(['initial request', 'during tool'])
})

it('cancels safely across a compaction boundary and resumes the root session in a new process', async () => {
  let nativeId: string | undefined
  fakeClaude(() => [
    { type: 'system', subtype: 'init', session_id: sessionId, parent_tool_use_id: null },
    { type: 'system', subtype: 'compact_boundary', session_id: sessionId, parent_tool_use_id: null },
    { type: 'assistant', session_id: 'nested-session', parent_tool_use_id: 'agent-a', message: { content: [{ type: 'text', text: 'stale nested output' }] } },
  ])
  const controller = new AbortController()
  const first = runClaude({
    executable: process.execPath, cwd: tmpdir(), prompt: 'long turn', role: 'bot', signal: controller.signal,
    onDelta: () => undefined, onNativeSession: (id) => { nativeId = id },
  })
  await vi.waitFor(() => expect(nativeId).toBe(sessionId))
  controller.abort()
  await expect(first).rejects.toThrow('cancelled')

  fakeClaude(() => [
    { type: 'system', subtype: 'init', session_id: sessionId, parent_tool_use_id: null },
    { type: 'result', subtype: 'success', session_id: sessionId, parent_tool_use_id: null, result: 'resumed parent' },
  ])
  const runner = createClaudeRunner()
  const resumed = await runner.run({
    executable: process.execPath, cwd: tmpdir(), prompt: 'resume', nativeId: sessionId, role: 'bot',
    signal: new AbortController().signal, onDelta: () => undefined,
  })
  expect(resumed).toEqual({ nativeId: sessionId, text: 'resumed parent', finalText: 'resumed parent' })
  const args = start.mock.calls[1]![1] as string[]
  expect(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2)).toEqual(['--resume', sessionId])
  await runner.close()
})

it('keeps ordinary Claude coding isolated without enabling nested Agent or Skill tools', async () => {
  fakeClaude(() => [
    { type: 'system', subtype: 'init', session_id: sessionId, parent_tool_use_id: null },
    { type: 'result', subtype: 'success', session_id: sessionId, parent_tool_use_id: null, result: 'ordinary' },
  ])
  await runClaude({
    executable: process.execPath, cwd: tmpdir(), prompt: 'ordinary',
    signal: new AbortController().signal, onDelta: () => undefined,
  })
  const args = start.mock.calls[0]![1] as string[]
  expect(args).toContain('--safe-mode')
  expect(args).toContain('--disable-slash-commands')
  expect(args).not.toContain('--forward-subagent-text')
  expect(args).not.toContain('--bare')
  expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,Glob,Grep,Edit,Write,Bash')
})

it('applies the configured stdout budget on the next turn and allows disabling it', async () => {
  fakeClaude(() => [
    { type: 'system', subtype: 'init', session_id: sessionId },
    { type: 'system', subtype: 'ignored', padding: 'x'.repeat(1200) },
    { type: 'assistant', session_id: sessionId, message: { content: [{ type: 'text', text: 'done' }] } },
    { type: 'result', subtype: 'success', session_id: sessionId, result: 'done' },
  ])
  let maxStdoutBytes = 0
  const runner = createClaudeRunner({ maxStdoutBytes: () => maxStdoutBytes })
  const turn = {
    executable: process.execPath, cwd: tmpdir(), prompt: 'test budget', role: 'bot' as const,
    signal: new AbortController().signal, onDelta: () => undefined,
  }
  try {
    await expect(runner.run(turn)).resolves.toMatchObject({ nativeId: sessionId, text: 'done' })
    maxStdoutBytes = 1024
    await expect(runner.run({ ...turn, nativeId: sessionId })).rejects.toThrow('Claude Code stdout exceeded')
    expect(start).toHaveBeenCalledTimes(1)
  } finally {
    await runner.close()
  }
})
