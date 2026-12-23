import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createUsageQuery } from '../../research/tauri-spike/usage'

let home: string
let dir: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aio-codex-'))
  dir = join(home, '.codex', 'sessions')
  await mkdir(dir, { recursive: true })
})
afterEach(() => rm(home, { recursive: true, force: true }))

const now = Date.parse('2026-07-10T04:00:00Z')
const query = () => createUsageQuery({}, home, () => now)()
function meta(id: string, timestamp: number, extra = {}) {
  return `${JSON.stringify({ type: 'session_meta', timestamp: now - 100 + timestamp, payload: { id, ...extra } })}\n`
}
function event(time: number, input_tokens: number, cached_input_tokens = 0, output_tokens = 0, last?: number) {
  const info = {
    total_token_usage: { input_tokens, cached_input_tokens, output_tokens },
    last_token_usage: last && { input_tokens: last, cached_input_tokens: last / 2, output_tokens: last / 10 },
  }
  return `${JSON.stringify({ type: 'event_msg', timestamp: now - 100 + time, payload: { type: 'token_count', info } })}\n`
}

it.each([{ forked_from_id: 'parent' }, { source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } } }])(
  'strips only the replay prefix and keeps a paginated continuation for %j',
  async (source) => {
    await writeFile(join(dir, 'child.jsonl'), meta('child', 5, source) + event(6, 1000, 900, 100) + event(7, 1300, 1050, 150))
    await query()
    await writeFile(join(dir, 'parent.jsonl'), meta('parent', 0) + event(1, 1000, 900, 100))
    const result = await query()
    expect(result.overview.requests).toBe(2)
    expect(result.requests.items[0]).toMatchObject({ inputTokens: 150, cacheReadTokens: 150, outputTokens: 50 })
    const page = meta('child', 9, { ...source, history_mode: 'paginated', history_base: { thread_id: 'child' } })
    await writeFile(join(dir, 'page.jsonl'), page + event(10, 200, 150, 50))
    expect((await query()).overview).toMatchObject({ requests: 3, totalTokens: 1700 })
  },
)

it('carries cumulative counters across files, late discovery and append', async () => {
  const page = join(dir, 'a.jsonl')
  await writeFile(page, meta('s', 3) + event(4, 1300).trimEnd())
  await query()
  await writeFile(join(dir, 'z.jsonl'), meta('s', 1) + event(2, 1000))
  expect((await query()).overview).toMatchObject({ requests: 2, inputTokens: 1300 })
  await appendFile(page, `\n${event(5, 1400)}`)
  expect((await query()).overview).toMatchObject({ requests: 3, inputTokens: 1400 })
})

it('deduplicates adjacent snapshots but keeps last usage after a reset across restarts', async () => {
  const path = join(dir, 'reset.jsonl')
  const first = event(2, 100, 50, 10, 100)
  await writeFile(path, meta('s', 0) + first + first + event(4, 200, 100, 20, 100))
  expect((await query()).overview.requests).toBe(2)
  await appendFile(path, event(5, 100, 50, 10, 50))
  const result = await query()
  expect(result.overview).toMatchObject({ requests: 3, inputTokens: 125, cacheReadTokens: 125, outputTokens: 25 })
  expect((await query()).overview).toEqual(result.overview)
})
