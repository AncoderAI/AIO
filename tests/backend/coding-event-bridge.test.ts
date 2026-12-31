import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCodingEventBridge } from '../../research/tauri-spike/coding/coding-event-bridge'
import type { CodingSession } from '../../src/types/coding'

function session(id: string): CodingSession {
  return { id, provider: 'codex', cwd: '/repo', revision: 1, messages: [], status: 'running' }
}

function stream(id: string, revision: number) {
  const base = { id, provider: 'codex' as const, cwd: '/repo', revision, messageIndex: 1 }
  return revision % 2 === 0
    ? { event: 'coding:delta' as const, payload: { ...base, offset: revision / 2 - 1, chunk: 'x' } }
    : { event: 'coding:activity' as const, payload: { ...base,
      updates: [{ type: 'command-output' as const, id: 'cmd', delta: 'ok' }] } }
}

function setup(count: number) {
  vi.useFakeTimers()
  const frames: string[] = []
  const bridge = createCodingEventBridge((frame) => frames.push(frame))
  const ids = Array.from({ length: count }, (_, i) => String(i))
  for (const id of ids) bridge.admit(session(id))
  return { ...bridge, frames, ids }
}

describe('Tauri coding event transport', () => {
  afterEach(() => { vi.useRealTimers() })

  it('rejoins split code points across flushes and running snapshots at UTF-16 offsets', () => {
    const { frames, publish, flush } = setup(2)
    const base = { id: '0', provider: 'codex' as const, cwd: '/repo', messageIndex: 0 }
    function send(revision: number, offset: number, chunk: string) {
      publish({ event: 'coding:delta', payload: { ...base, revision, offset, chunk } })
      flush()
    }
    send(2, 0, 'a\ud83d')
    expect(JSON.parse(frames[0]).payload.chunk).toBe('a')
    send(3, 2, '\ude80b')
    expect(JSON.parse(frames[1]).payload).toMatchObject({ offset: 1, chunk: '\ud83d\ude80b' })
    publish({ event: 'coding:changed', payload: { ...session('0'), revision: 4,
      messages: [{ role: 'assistant', text: 'abc\ud83d' }] } })
    expect(JSON.parse(frames[2]).payload.messages[0].text).toBe('abc')
    send(5, 4, '\ude80')
    expect(JSON.parse(frames[3]).payload).toMatchObject({ offset: 3, chunk: '\ud83d\ude80' })
    send(6, 5, '\ud83d')
    expect(frames).toHaveLength(4)
    send(7, 6, '\ude80')
    expect(JSON.parse(frames[4]).payload).toMatchObject({ offset: 5, chunk: '\ud83d\ude80' })
  })

  it('keeps interleaved activity tails independent and sanitizes terminal fields', () => {
    const { frames, publish, flush } = setup(2)
    const base = { id: '0', provider: 'codex' as const, cwd: '/repo', messageIndex: 1 }
    for (const [index, delta] of ['start\ud83d', '\ude80'].entries()) {
      publish({ event: 'coding:activity', payload: { ...base, revision: index + 2, updates: [
        { type: 'reasoning-delta', id: 'r', delta },
        { type: 'command-output', id: 'c', delta: index ? '\udf0d' : '\ud83c' },
      ] } })
      flush()
      const updates = JSON.parse(frames[index]).payload.updates
      expect(updates[0].delta).toBe(index ? '\ud83d\ude80' : 'start')
      expect(updates[1].delta).toBe(index ? '\ud83c\udf0d' : '')
    }
    publish({ event: 'coding:changed', payload: { ...session('0'), revision: 4, status: 'failed',
      error: 'failed\ud800', messages: [{ role: 'assistant', text: '\udc00end' }] } })
    expect(JSON.parse(frames[2]).payload).toMatchObject({ error: 'failed\ufffd', messages: [{ text: '\ufffdend' }] })
  })

  it('sends first output immediately and replays every interleaved revision in order before completion', () => {
    const { frames, ids, publish } = setup(16)
    const events = Array.from({ length: 40 }, (_, i) => ids.map((id) => stream(id, i + 2))).flat()
    for (const [i, event] of events.entries()) {
      publish(event)
      if (i < 32) expect(JSON.parse(frames[i])).toEqual(event)
    }
    const final = { event: 'coding:changed' as const, payload: { ...session('0'), revision: 42, status: 'cancelled' as const } }
    publish(final)
    expect(frames).toHaveLength(32 + 5 + 1)
    expect(frames.flatMap((frame) => {
      const message = JSON.parse(frame)
      return message.event === 'coding:batch' ? message.payload : [message]
    })).toEqual([...events, final])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('bounds latency, flushes before interactive CLI events and resets on resume', () => {
    const { frames, admit, publish, flush } = setup(2)
    publish(stream('0', 2))
    publish(stream('0', 4))
    publish(stream('0', 6))
    expect(frames).toHaveLength(1)
    vi.advanceTimersByTime(16)
    expect(JSON.parse(frames[1]).payload).toEqual([stream('0', 4), stream('0', 6)])
    publish(stream('0', 8))
    publish(stream('cli', 2))
    expect(frames.slice(2).map((frame) => JSON.parse(frame))).toEqual([stream('0', 8), stream('cli', 2)])
    publish({ event: 'coding:changed', payload: { ...session('0'), status: 'idle', revision: 9 } })
    admit(session('0'))
    publish(stream('0', 10))
    expect(JSON.parse(frames[frames.length - 1])).toEqual(stream('0', 10))
    publish(stream('0', 12))
    flush()
    expect(JSON.parse(frames[frames.length - 1])).toEqual(stream('0', 12))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('batches across sessions even when each round is separated by a timer flush', () => {
    const { frames, ids, publish } = setup(16)
    for (let revision = 2; revision < 42; revision++) {
      for (const id of ids) publish(stream(id, revision))
      vi.advanceTimersByTime(50)
    }
    expect(frames).toHaveLength(32 + 38)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('splits on encoded bytes and forwards oversized events individually', () => {
    const { frames, publish, flush } = setup(2)
    const delta = stream('0', 2)
    if (delta.event !== 'coding:delta') throw new Error('Expected text')
    publish(delta)
    for (const revision of [4, 6, 8]) {
      publish({ ...delta, payload: { ...delta.payload, revision, chunk: '界'.repeat(revision === 8 ? 100_000 : 50_000) } })
    }
    flush()
    expect(frames.map((frame) => JSON.parse(frame).payload.revision)).toEqual([2, 4, 6, 8])
  })

  it('keeps lone turns immediate and excludes bots and Grok Build', () => {
    const { frames, publish } = setup(1)
    for (const revision of [2, 3, 4, 5]) publish(stream('0', revision))
    for (const extra of [{ role: 'bot' as const }, { provider: 'grok-build' as const }]) {
      publish({ event: 'coding:changed', payload: { ...session('hidden'), ...extra } })
    }
    expect(frames).toHaveLength(4)
    expect(vi.getTimerCount()).toBe(0)
  })
})
