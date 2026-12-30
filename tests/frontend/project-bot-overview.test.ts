import { describe, expect, it } from 'vitest'
import { projectBotOverview, projectBotResultRows } from '../../src/lib/project-bot'
import type { BotRecoveryResult } from '../../src/types/api'

const row = (value: Partial<BotRecoveryResult> & Pick<BotRecoveryResult, 'id' | 'task' | 'status' | 'updatedAt'>): BotRecoveryResult => ({
  agent: 'codex', canContinue: false, generation: 1, ...value,
})

it('orders receipts without letting a late running update replace a finished generation', () => {
  const done = row({ id: 'a', task: 'Build', status: 'completed', updatedAt: '2026-12-01T00:00:01Z' })
  const next = { ...done, generation: 2, status: 'running' as const, updatedAt: '2026-12-01T00:00:02Z' }
  expect(projectBotResultRows([next, done, { ...next, generation: 1 }])).toEqual([done, next])
})

describe('projectBotOverview', () => {
  it('groups exact work items, keeps case distinct, and uses only the latest generation state', () => {
    const overview = projectBotOverview([
      row({ id: 'first', task: 'Check API', status: 'failed', updatedAt: '2026-12-01T00:00:00Z', canContinue: true }),
      row({ id: 'second', task: 'Check API', status: 'completed', updatedAt: '2026-12-01T00:00:01Z', generation: 2 }),
      row({ id: 'third', task: 'check API', status: 'idle', updatedAt: '2026-12-01T00:00:02Z' }),
    ])
    expect(overview.counts).toEqual({ total: 2, resolved: 0, review: 1, running: 0, idle: 1, attention: 0 })
    expect(overview.items.find(({ task }) => task === 'Check API')).toMatchObject({ status: 'review', canContinue: false })
  })

  it('deduplicates Bot receipts by native session and requires explicit acceptance to resolve', () => {
    const overview = projectBotOverview([
      row({ id: 'job:one', task: 'Created Bot', source: 'bot', sessionId: 'coding:native', status: 'completed', updatedAt: '2026-12-01T00:00:00Z' }),
      row({ id: 'job:two', task: 'Bot frontend', source: 'bot', sessionId: 'coding:native', status: 'idle', accepted: true, updatedAt: '2026-12-01T00:00:01Z' }),
    ])
    expect(overview.items).toHaveLength(1)
    expect(overview.items[0]).toMatchObject({ task: 'Bot frontend', status: 'resolved' })
    expect(overview.counts.resolved).toBe(1)
  })

  it('orders attention before active and review items', () => {
    const overview = projectBotOverview([
      row({ id: 'review', task: 'Review', status: 'completed', updatedAt: '2026-12-01T00:00:03Z' }),
      row({ id: 'idle', task: 'Idle', status: 'idle', updatedAt: '2026-12-01T00:00:02Z' }),
      row({ id: 'running', task: 'Running', status: 'running', updatedAt: '2026-12-01T00:00:01Z' }),
      row({ id: 'failed', task: 'Failed', status: 'failed', updatedAt: '2026-12-01T00:00:00Z' }),
    ])
    expect(overview.items.map(({ status }) => status)).toEqual(['attention', 'running', 'idle', 'review'])
  })
})
