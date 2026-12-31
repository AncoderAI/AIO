import { describe, expect, it } from 'vitest'

import { ProjectActivity } from '../../research/tauri-spike/projects/project-activity'

describe('ProjectActivity', () => {
  it('resets a previous process cursor even after the journal has refilled', () => {
    const previous = new ProjectActivity(100)
    previous.record('a', 'task', '1', 'running')
    const current = new ProjectActivity(200)
    current.record('a', 'task', '2', 'done')
    expect(current.changes('a')).toMatchObject({ reset: false, cursor: 201 })
    expect(current.changes('a', previous.changes('a').cursor)).toMatchObject({
      reset: true, changes: [{ id: '2' }],
    })
  })

  it('isolates project cursors and suppresses only unchanged state for the same kind and ID', () => {
    const journal = new ProjectActivity(0)
    expect(journal.changes('a')).toEqual({ cursor: 0, reset: false, changes: [] })
    journal.record('a', 'task', '1', 'running')
    const first = journal.changes('a')
    journal.record('b', 'task', '1', 'running')
    expect(journal.changes('b')).toEqual(first)
    journal.record('a', 'session', '1', 'running')
    journal.record('a', 'task', '2', 'running')
    journal.record('a', 'task', '1', 'running')
    journal.record('a', 'task', '1', 'idle')
    journal.record('a', 'task', '1', 'running')

    const delta = journal.changes('a', first.cursor)
    expect(delta).toEqual({
      cursor: 5,
      reset: false,
      changes: [
        { cursor: 2, kind: 'session', id: '1', status: 'running' },
        { cursor: 3, kind: 'task', id: '2', status: 'running' },
        { cursor: 4, kind: 'task', id: '1', status: 'idle' },
        { cursor: 5, kind: 'task', id: '1', status: 'running' },
      ],
    })
    delta.changes[0].status = 'modified'
    expect(journal.changes('a', first.cursor).changes[0].status).toBe('running')
    expect(journal.changes('a', delta.cursor)).toEqual({ cursor: 5, reset: false, changes: [] })
  })

  it('distinguishes the last resumable cursor from a gap and bounds retained state', () => {
    const journal = new ProjectActivity(0)
    for (let i = 0; i < 257; i++) journal.record('a', 'task', String(i), 'done')
    const expired = journal.changes('a', 0)
    expect(expired.reset).toBe(true)
    expect(expired.changes).toHaveLength(256)
    expect(expired.changes[0].cursor).toBe(2)
    expect(journal.changes('a', 1)).toEqual({ ...expired, reset: false })
    journal.record('a', 'task', '0', 'done')
    expect(journal.changes('a', expired.cursor).changes).toHaveLength(1)
  })

  it('signals a reset for invalid or future cursors, including after history loss', () => {
    const journal = new ProjectActivity()
    for (const since of [-1, 0.5, Number.NaN, Infinity, 1]) {
      expect(journal.changes('a', since)).toEqual({ cursor: 0, reset: true, changes: [] })
    }
  })

  it('evicts inactive projects without accepting their old cursors on return', () => {
    const journal = new ProjectActivity()
    journal.record('a', 'task', '1', 'running')
    const { cursor } = journal.changes('a')
    for (let i = 0; i < 128; i++) journal.record(String(i), 'task', '1', 'running')
    expect(journal.changes('a', cursor)).toEqual({ cursor: 0, reset: true, changes: [] })
    journal.record('a', 'task', '1', 'done')
    const restored = journal.changes('a', cursor)
    expect(restored.reset).toBe(true)
    expect(restored.changes.map((event) => event.status)).toEqual(['done'])
    expect(journal.changes('a', restored.cursor).reset).toBe(false)
  })

  it('rejects free-form state, multiline IDs and oversized metadata', () => {
    const journal = new ProjectActivity()
    journal.record('a', 'task', '1', 'raw terminal output')
    journal.record('a', 'session', '1\ntranscript', 'idle')
    journal.record('a', 'task', 'x'.repeat(513), 'idle')
    journal.record('a', 'x'.repeat(65), '1', 'idle')
    expect(journal.changes('a').changes).toEqual([])
  })
})
