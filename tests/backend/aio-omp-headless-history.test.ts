import { describe, expect, it } from 'vitest'
import type { TranscriptMessage } from '../../src/types/api'
import { ompHeadlessConversationId, ompHeadlessSummary, ompHeadlessTranscript } from '../../research/tauri-spike/headless-history'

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
    const summary = ompHeadlessSummary('project-one', session)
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
})
