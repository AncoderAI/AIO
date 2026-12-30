import { afterEach, expect, it, vi } from 'vitest'
import { projectBotQuery } from '../../research/tauri-spike/project-bot/commands'
import { overviewPage } from '../../research/tauri-spike/project-bot/results'
import type { BotRecoveryResult } from '../../src/types/api'

const rows: BotRecoveryResult[] = ['a', 'b'].map((id) => ({
  id, task: id, source: 'agent', agent: 'pi', generation: 1,
  status: 'completed', canContinue: true, updatedAt: new Date(500).toISOString(),
}))

afterEach(() => { vi.unstubAllGlobals() })

it('keeps the first request compatible and binds subsequent pages to the same overview', () => {
  vi.stubGlobal('AIO_PROJECT_OVERVIEW_SKILL', 'overview')
  const firstQuery = projectBotQuery('project-overview', new URLSearchParams('limit=1'))
  expect(firstQuery).not.toHaveProperty('snapshot')
  const first = overviewPage(rows, firstQuery.offset, firstQuery.limit)
  expect(first.nextOffset).toBe(1)
  const query = projectBotQuery('project-overview', new URLSearchParams(
    `offset=${first.nextOffset}&snapshot=${first.snapshot}`,
  ))
  const second = overviewPage(rows, query.offset, query.limit, query.snapshot)
  expect(second.snapshot).toBe(first.snapshot)
  expect([...first.rows, ...second.rows].map(({ id }) => id)).toEqual(['a', 'b'])
  expect(() => overviewPage(rows, 1, 1)).toThrow(/snapshot/)
  const changed = rows.map((row) => row.id === 'b' ? { ...row, result: 'updated' } : row)
  expect(() => overviewPage(changed, 1, 1, first.snapshot)).toThrow(/snapshot/)
})

it('rejects missing, malformed, duplicate and unrelated snapshot options', () => {
  const token = 'a'.repeat(64)
  for (const params of ['offset=1', 'snapshot=', 'snapshot=bad', `snapshot=${token}&snapshot=${token}`]) {
    expect(() => projectBotQuery('project-overview', new URLSearchParams(params))).toThrow(TypeError)
  }
  expect(() => projectBotQuery('project-board', new URLSearchParams({ snapshot: token }))).toThrow(TypeError)
})
