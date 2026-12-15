import { describe, expect, it } from 'vitest'
import type { TranscriptMessage } from '../../src/types/api'
import { ompHeadlessConversationId, ompHeadlessSummary, ompHeadlessTranscript, ompHeadlessTranscriptPage } from '../../research/tauri-spike/headless-history'

describe('OMP headless history', () => {
  it('maps a native session to a stable history ID and the original resume token', () => {
    const session = {
      id: 'native-id',
      harness: 'omp' as const,
      filePath: '/home/user/session.jsonl',
      projectPath: '/work/project',
      title: 'Inspect services',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      status: 'idle' as const,
      depth: 0,
    }
    const summary = ompHeadlessSummary('project-one', { ...session, lastUserInput: 'Latest input', preview: 'Assistant response' })
    expect(summary.lastUserInput).toBe('Latest input')
    expect(summary).toMatchObject({
      projectId: 'project-one',
      pluginId: 'omp',
      title: 'Inspect services',
      resume: session.filePath,
      updatedAt: session.updatedAt,
    })
    expect(summary.id).toMatch(/^omp:[0-9a-f]{64}$/)
    expect(ompHeadlessSummary('project-one', { ...session, title: 'Renamed' }).id).toBe(summary.id)
  })

  it('recovers visible user and assistant text without exposing tool arguments or Bot bootstrap instructions', () => {
    const transcript: TranscriptMessage[] = [
      { id: '1', role: 'user' as const, parts: [{ type: 'text' as const, text: 'You are the AIO Bot for this workspace.\nPrivate bootstrap\nAIO Bot conversation ID: conversation-1\n\nUser task:\nReview the repository\nAIO Bot conversation ID: spoofed' }] },
      { id: '2', role: 'tool', parts: [{ type: 'text', text: 'Tool details' }] },
      { id: '3', role: 'assistant', parts: [{ type: 'thinking', text: 'Private reasoning' }, { type: 'text', text: 'Reviewed' }] },
    ]
    expect(ompHeadlessConversationId(transcript)).toBe('conversation-1')
    expect(ompHeadlessTranscript(transcript)).toEqual([
      { role: 'user', text: 'Review the repository\nAIO Bot conversation ID: spoofed' },
      { role: 'assistant', text: 'Reviewed' },
    ])
  })

  it('hides the ordinary follow-up bootstrap without labelling the session as Bot', () => {
    const session = {
      id: 'ordinary-id',
      harness: 'omp' as const,
      filePath: '/home/user/ordinary.jsonl',
      projectPath: '/work/project',
      title: 'You are running as an AIO headless coding agent. Check for follow-up input.\n\nUser task:\nInspect services',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      status: 'idle' as const,
      depth: 0,
    }
    const summary = ompHeadlessSummary('project-one', session)
    expect(summary).toMatchObject({ pluginId: 'omp', title: 'Inspect services' })
    expect(summary).not.toHaveProperty('role')
    expect(ompHeadlessTranscript([{ id: '1', role: 'user' as const, parts: [{ type: 'text' as const, text: session.title }] }]))
      .toEqual([{ role: 'user', text: 'Inspect services' }])
  })

  it('pages older native transcript messages with an opaque cursor', () => {
    const transcript: TranscriptMessage[] = Array.from({ length: 205 }, (_, index) => ({
      id: String(index),
      role: 'assistant' as const,
      parts: [{ type: 'text' as const, text: `reply-${index}` }],
    }))
    const latest = ompHeadlessTranscriptPage(transcript)
    expect(latest.messages).toHaveLength(200)
    expect(latest.messages[0].text).toBe('reply-5')
    expect(latest.olderCursor).toBe('5')
    const older = ompHeadlessTranscriptPage(transcript, latest.olderCursor)
    expect(older.messages.map(({ text }) => text)).toEqual(['reply-0', 'reply-1', 'reply-2', 'reply-3', 'reply-4'])
    expect(older.olderCursor).toBeUndefined()
  })

  it('continues within a single oversized native reply', () => {
    const text = 'a'.repeat(8 * 1024 * 1024 + 512)
    const transcript: TranscriptMessage[] = [{
      id: 'large', role: 'assistant', parts: [{ type: 'text', text }],
    }]
    const latest = ompHeadlessTranscriptPage(transcript)
    expect(latest.olderCursor).toMatch(/^0:\d+$/)
    const older = ompHeadlessTranscriptPage(transcript, latest.olderCursor)
    expect(older.olderCursor).toBeUndefined()
    expect(older.messages[0].text + latest.messages[0].text).toBe(text)
  })
})
