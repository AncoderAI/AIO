import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'

import { createCodexRunner } from '../../research/tauri-spike/cli-plugins/codex/coding'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))

it('keeps a warm Codex connection usable after 32 MiB of valid output frames', async () => {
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
