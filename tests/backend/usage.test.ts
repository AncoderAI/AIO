import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { usageQuery } from '../../research/tauri-spike/project-bot/usage'
import { createUsageQuery, recordUsage } from '../../research/tauri-spike/usage'

const now = Date.parse('2026-12-23T12:30:00Z')
const hour = 3600000
const timestamp = new Date(now).toISOString()
let home: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aio-usage-'))
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})
function lines(...rows: unknown[]) {
  return rows.map((row) => `${JSON.stringify(row)}\n`).join('')
}
async function file(dir: string, name: string, content: string) {
  await mkdir(dir, { recursive: true })
  const path = join(dir, name)
  await writeFile(path, content)
  return path
}
function tokens(input_tokens: number, cached_input_tokens: number, output_tokens: number, cache_write_input_tokens = 0) {
  return { input_tokens, cached_input_tokens, output_tokens, cache_write_input_tokens }
}
function event(total_token_usage: unknown, last_token_usage?: unknown) {
  return { timestamp, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage, last_token_usage } } }
}

const proxy = { source: 'gateway', app: 'codex', provider: 'proxy', model: 'demo', id: 'p', timestamp: now, inputTokens: 7, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0 } as const

it('persists only metering data and resumes Codex counters after restart', async () => {
  const profile = join(home, 'profile')
  const restart = () => createUsageQuery({}, home, () => now, profile)
  const first = event(tokens(10, 3, 2))
  const path = await file(
    join(home, '.codex', 'sessions'),
    'a.jsonl',
    lines(
      { type: 'session_meta', payload: { id: 's', base_instructions: 'PRIVATE_PROMPT' } },
      { type: 'turn_context', payload: { model: 'demo' } },
      { type: 'response_item', payload: { text: 'PRIVATE_PROMPT' } },
      first,
    ),
  )
  expect((await restart()()).overview.requests).toBe(1)
  const dbPath = join(profile, 'usage', 'usage-v1.sqlite3')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const meta = JSON.parse(String(db.prepare('SELECT metadata FROM cursors').get()?.metadata))
    expect(meta.context).toMatchObject({ model: 'demo', cumulative: [10, 2, 3, 0] })
    expect(meta.offset).toBe((await readFile(path)).length)
    expect(db.prepare('SELECT count(*) AS n FROM requests').get()?.n).toBe(1)
  } finally {
    db.close()
  }
  await appendFile(path, lines(first, event(tokens(20, 6, 4))))
  expect((await restart()()).overview).toMatchObject({ requests: 2, totalTokens: 24 })
  const captured = { ...proxy, content: 'PRIVATE_PROMPT' }
  await recordUsage(profile, captured)
  await recordUsage(profile, captured)
  const result = await restart()()
  expect(result.overview.requests).toBe(2)
  expect(result.requests.items.map((r) => r.source).sort()).toEqual(['gateway', 'session'])
  expect((await restart()()).overview).toEqual(result.overview)
  expect((await createUsageQuery({}, home, () => now, join(home, 'second'))()).requests.items.every((r) => r.source === 'session')).toBe(true)
  for (const name of [dbPath, join(profile, 'usage', 'measurements.jsonl')]) expect((await readFile(name)).includes('PRIVATE_PROMPT')).toBe(false)
})

it('reserves exact IDs before one-to-one late gateway matches and degrades without SQLite', async () => {
  const profile = join(home, 'profile')
  await file(join(profile, 'usage'), 'usage-v1.sqlite3', 'invalid database')
  const query = createUsageQuery({}, home, () => now, profile)
  const block = (id: string, age: number, input = 7) => ({
    type: 'assistant',
    timestamp: now - age * 1000,
    message: { id, model: 'demo', usage: { input_tokens: input, output_tokens: 2, cache_read_input_tokens: 3 } },
  })
  await file(join(home, '.claude', 'projects'), 's.jsonl', lines(block('exact', 30, 50), block('a', 0), block('b', 600), block('c', 601)))
  expect((await query()).overview.requests).toBe(4)
  for (const id of ['exact', 'second', 'third', 'fourth']) await recordUsage(profile, { ...proxy, app: 'claude', id })
  const result = await query({ refresh: true })
  expect(result.overview.requests).toBe(5)
  expect(result.requests.items.filter((r) => r.source === 'session').map((r) => r.id)).toEqual(['claude:c'])
  expect((await query({ refresh: true })).overview).toEqual(result.overview)
  const dbPath = join(profile, 'usage', 'usage-v1.sqlite3')
  await rm(dbPath)
  await query({ refresh: true })
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    expect(db.prepare('SELECT count(*) AS n FROM requests').get()?.n).toBe(8)
  } finally {
    db.close()
  }
  expect((await createUsageQuery({}, home, () => now, profile)()).overview).toEqual(result.overview)
})

it('keeps matched costs under the gateway identity and recalculates estimates on refresh', async () => {
  const model = 'gpt-6.3-astra'
  const query = () => createUsageQuery({}, home, () => now, home)
  await file(
    join(home, '.codex', 'sessions'),
    'a.jsonl',
    lines(
      { type: 'session_meta', payload: { id: 's', model_provider: 'openai' } },
      { type: 'turn_context', payload: { model } },
      { ...event(tokens(10, 3, 2)), requestId: 'exact', costUSD: 0.02 },
      event(tokens(20, 6, 4)),
    ),
  )
  await recordUsage(home, { ...proxy, model, id: 'exact', inputTokens: 50 })
  await recordUsage(home, { ...proxy, model, id: 'similar' })
  const result = await query()({ provider: 'proxy' })
  const estimated = (7 * 8 + 2 * 40 + 3 * 0.4) / 1e6
  expect(result.requests.items).toMatchObject([
    { source: 'gateway', requestId: 'exact', inputTokens: 50, costUsd: 0.02, costSource: 'original' },
    { source: 'gateway', requestId: 'similar', costUsd: estimated, costSource: 'estimated' },
  ])
  for (const summary of [result.overview, result.providers[0], result.models[0], result.trend[0]]) {
    expect(summary).toMatchObject({ requests: 2, costUsd: 0.02 + estimated, estimatedRequests: 1, unpricedRequests: 0 })
  }
  expect((await query()()).overview).toEqual(result.overview)
  // A clean v2 cache has hidden rows but no links to their gateway winners.
  const db = new DatabaseSync(join(home, 'usage', 'usage-v1.sqlite3'))
  try {
    db.exec('DROP INDEX matched_gateway; ALTER TABLE hidden DROP COLUMN gateway; PRAGMA user_version=2')
  } finally {
    db.close()
  }
  expect((await query()()).overview).toEqual(result.overview)
  const cost = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }
  await file(join(home, '.pi', 'agent'), 'models.json', JSON.stringify({ providers: { proxy: { models: [{ id: model, cost }] } } }))
  expect((await query()()).requests.items.map((r) => r.costUsd)).toEqual([0.02, 12 / 1e6])
  await recordUsage(home, { ...proxy, model, id: 'exact', inputTokens: 50, costUsd: 0 })
  expect((await query()()).requests.items[0]).toMatchObject({ costUsd: 0, costSource: 'original' })
})

it('imports independent Grok turns, settles for a minute and limits takeover to the same model', async () => {
  let time = now
  const query = createUsageQuery({}, home, () => time, home)
  const counters = { inputTokens: 10, outputTokens: 5, cachedReadTokens: 4, reasoningTokens: 2, costUsdTicks: 10000000 }
  const turn = (prompt_id: string, age: number, usage: unknown, sessionUpdate = 'turn_completed') => ({
    timestamp: (now - age * 1000) / 1000,
    method: '_x.ai/session/update',
    params: { update: { prompt_id, sessionUpdate, usage } },
  })
  const usage = { modelUsage: { a: counters, b: counters }, ...counters }
  const data = lines(turn('first', 120, usage), turn('next', 100, usage), turn('ignored', 100, usage, 'partial'), turn('fresh', 5, counters))
  for (const root of ['sessions', 'archived_sessions']) await file(join(home, '.grok', root, 'cwd', 'same'), 'updates.jsonl', data)
  await file(join(home, '.grok', 'archived_sessions', 'other'), 'updates.jsonl', lines(turn('old', 900, { ...counters, costIsPartial: true })))
  await file(join(home, '.grok', 'sessions'), 'other.jsonl', data)
  const result = await query()
  expect(result.overview).toMatchObject({ requests: 5, totalTokens: 95, costUsd: 0.005 })
  expect(result.requests.items.at(-1)).toMatchObject({ source: 'session', app: 'grok-build', model: 'unknown', costIsPartial: true })
  const partial = await query({}, [{ agent: 'grok-build', session: 'other', task: 'review', generation: 1 }])
  expect(partial.requests.items).toEqual(result.requests.items.slice(-1))
  expect(partial.project?.partialRequests).toBe(1)
  expect(partial.overview).toMatchObject({ totalTokens: 19, costUsd: 0.001, unpricedRequests: 0 })
  time += 60000
  expect((await query()).overview.requests).toBe(6)
  await recordUsage(home, { ...proxy, app: 'grok-build', model: 'different', id: 'first' })
  expect((await query({ refresh: true })).overview.requests).toBe(7)
  await recordUsage(home, { ...proxy, app: 'grok-build', model: 'a' })
  await recordUsage(home, { ...proxy, app: 'grok-build', source: 'grok-sdk', id: 'sdk', timestamp: now - 2 * hour })
  const rows = (await query({ refresh: true })).requests.items
  expect(rows.filter((r) => r.source === 'session').map((r) => r.model)).toEqual(['unknown', 'b', 'b', 'unknown'])
  expect(rows.filter((r) => r.source === 'gateway')).toHaveLength(2)
  expect(rows.at(-1)?.source).toBe('grok-sdk')
})
it('prices GPT-6.3 Astra only for OpenAI Codex logs and respects recorded and configured costs', async () => {
  const model = 'gpt-6.3-astra'
  const dir = join(home, '.codex', 'sessions')
  const query = createUsageQuery({}, home, () => now)
  for (const provider of ['openai', 'openai-codex', 'custom']) {
    const meta = { type: 'session_meta', payload: { id: provider, model_provider: provider } }
    const context = { type: 'turn_context', payload: { model } }
    await file(dir, `${provider}.jsonl`, lines(meta, context, event(tokens(1000, 600, 50, 100))))
  }
  const result = await query()
  expect(result.overview).toMatchObject({ requests: 3, estimatedRequests: 2, unpricedRequests: 1 })
  for (const row of result.requests.items) {
    if (row.provider === 'custom') expect(row.costUsd).toBeNull()
    else expect(row.costUsd).toBeCloseTo((300 * 8 + 50 * 40 + 600 * 0.4 + 100 * 10) / 1e6, 12)
  }
  const cost = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }
  await file(join(home, '.pi', 'agent'), 'models.json', JSON.stringify({ providers: { openai: { models: [{ id: model, cost }] } } }))
  await appendFile(join(dir, 'openai.jsonl'), lines({ ...event(tokens(1100, 600, 60, 100)), costUSD: 0.5 }))
  const configured = await query({ provider: 'openai', refresh: true })
  expect(configured.overview).toMatchObject({ requests: 2, estimatedRequests: 1, costUsd: 0.50105 })
})

it('uses Codex last once, differences totals across appends, and drops archived duplicates', async () => {
  const env = { CODEX_HOME: join(home, 'custom') }
  const query = createUsageQuery(env, home, () => now)
  const total = tokens(1000, 700, 40, 30)
  const first = event(total, tokens(100, 70, 4, 3))
  const content = lines({ type: 'session_meta', payload: { id: 's', model_provider: 'openai' } }, { type: 'turn_context', payload: { model: 'gpt-4o' } }, first, first, event(total))
  const path = await file(join(env.CODEX_HOME, 'sessions', '2026'), 'a.jsonl', content)
  await file(join(env.CODEX_HOME, 'archived_sessions'), 'copy.jsonl', content)
  const result = await query()
  expect(result.overview).toMatchObject({ requests: 1, inputTokens: 27, outputTokens: 4, cacheReadTokens: 70, cacheWriteTokens: 3, totalTokens: 104, cacheHitRate: 0.7, estimatedRequests: 1 })
  expect(result.overview.costUsd).toBeCloseTo((27 * 2.5 + 70 * 1.25 + 40) / 1e6, 10)
  const more = JSON.stringify(event(tokens(1010, 701, 42, 30)))
  await appendFile(path, more.slice(0, 50))
  expect(await query({ refresh: true })).toEqual(result)
  await appendFile(path, more.slice(50))
  expect(await query()).toEqual(result)
  const [a, b] = await Promise.all([query({ refresh: true }), query({ refresh: true })])
  expect(a).toEqual(b)
  expect(a.overview).toMatchObject({ requests: 2, inputTokens: 36, outputTokens: 6, totalTokens: 116 })
  expect(a.overview.cacheHitRate).toBeCloseTo(71 / 110)
  await appendFile(path, '\n{broken\n')
  expect(await query({ refresh: true })).toEqual(a)
  await writeFile(path, '{}\n')
  expect(await query({ refresh: true })).toEqual(result)
  await rm(join(env.CODEX_HOME, 'archived_sessions'), { recursive: true })
  expect((await query({ refresh: true })).overview.requests).toBe(0)
})

it('merges Claude blocks including subagents and excludes unmetered traces', async () => {
  const env = { CLAUDE_CONFIG_DIR: join(home, 'cc') }
  const dir = join(env.CLAUDE_CONFIG_DIR, 'projects', 'p', 'subagents')
  const assistant = {
    type: 'assistant',
    timestamp,
    costUSD: 0.2,
    message: {
      id: 'm',
      model: 'claude-test',
      usage: {
        input_tokens: 4,
        output_tokens: 3,
        cache_read_input_tokens: 6,
        cache_creation_input_tokens: 2,
      },
    },
  }
  await file(
    dir,
    'a.jsonl',
    lines(assistant, assistant, { type: 'trace', timestamp }, { type: 'assistant', timestamp, message: {} }, { ...assistant, message: { ...assistant.message, usage: { output_tokens: 1 } } }),
  )
  const result = await createUsageQuery(env, home, () => now)()
  expect(result.requests.items).toMatchObject([{ app: 'claude', provider: 'anthropic', costSource: 'original', costUsd: 0.2, totalTokens: 15 }])
  expect(result.overview.cacheHitRate).toBe(0.5)
})

function message(id: string, age: number, cost: unknown = { total: 0 }) {
  return {
    type: 'message',
    id,
    timestamp: now - age * hour,
    message: { role: 'assistant', provider: 'custom', model: 'demo', usage: { input: 10, output: 5, cacheRead: 5, cacheWrite: 2, totalTokens: 999, cost } },
  }
}
it('partitions a shared store, estimates local prices and pages after filtering', async () => {
  const dir = join(home, 'shared')
  const env = { PI_CODING_AGENT_SESSION_DIR: dir, PI_CODING_AGENT_DIR: join(home, 'custom') }
  await file(env.PI_CODING_AGENT_DIR, 'models.json', JSON.stringify({ providers: { custom: { models: [{ id: 'demo', cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 3 } }] } } }))
  await file(
    dir,
    'omp.jsonl',
    lines({ type: 'title', v: 1 }, { type: 'session', id: 's' }, message('a', 1, { total: 1 }), { type: 'model_usage', timestamp, id: 'b', provider: 'other', model: 'x', usage: { output: 2 } }),
  )
  await file(dir, 'pi.jsonl', lines({ type: 'session', id: 's' }, message('a', 2), message('b', 24), message('c', 25), message('d', 200), message('e', 800)))
  const query = createUsageQuery(env, home, () => now)
  const data = await query()
  expect(data.options).toEqual({ apps: ['omp', 'pi'], providers: ['custom', 'other'], models: ['demo', 'x'] })
  expect(data.overview).toMatchObject({ requests: 4, totalTokens: 68, unpricedRequests: 1, estimatedRequests: 2 })
  expect(data.overview.costUsd).toBeCloseTo(1 + 53 / 1e6, 10)
  expect(data.trend.map((r) => r.requests)).toEqual([1, 1, 1, 1])
  expect(data.providers[0]).toMatchObject({ provider: 'custom', requests: 3 })
  expect(data.models[0]).toMatchObject({ model: 'demo', totalTokens: 66 })
  expect(data.requests.items[0]).toMatchObject({ costSource: 'unknown', costUsd: null })
  const filtered = await query({ range: '7d', app: 'pi', provider: 'custom', model: 'demo', page: 2, pageSize: 1 })
  expect(filtered.requests).toMatchObject({ total: 3, items: [{ timestamp: now - 24 * hour, costSource: 'estimated' }] })
  expect(filtered.overview.requests).toBe(3)
  expect((await query({ range: '30d' })).overview.requests).toBe(6)
  expect((await query({ range: 'all' })).overview.requests).toBe(7)
  expect((await query({ provider: 'other', model: 'demo' })).overview.requests).toBe(0)
})

it('appends without rewriting earlier batches and skips oversized lines', async () => {
  const profile = join(home, 'profile')
  const query = createUsageQuery({}, home, () => now, profile)
  const path = await file(join(home, '.pi', 'agent', 'sessions'), 's.jsonl', lines(...Array.from({ length: 520 }, (_, i) => message(String(i), 0))))
  expect((await query()).overview.requests).toBe(520)
  const database = join(profile, 'usage', 'usage-v1.sqlite3')
  const db = new DatabaseSync(database)
  try {
    db.exec(`CREATE TABLE mutations(kind TEXT);
      CREATE TRIGGER audit_delete AFTER DELETE ON requests BEGIN INSERT INTO mutations VALUES('delete'); END;
      CREATE TRIGGER audit_update AFTER UPDATE ON requests BEGIN INSERT INTO mutations VALUES('update'); END;
      CREATE TRIGGER audit_insert AFTER INSERT ON requests BEGIN INSERT INTO mutations VALUES('insert'); END;`)
  } finally {
    db.close()
  }
  const oversized = { ...message('skip', 0), content: 'x'.repeat(4 * 1024 * 1024) }
  await appendFile(path, lines(oversized, message('new', 0)))
  expect((await query({ refresh: true })).overview.requests).toBe(521)
  expect((await createUsageQuery({}, home, () => now, profile)()).overview.requests).toBe(521)
  const check = new DatabaseSync(database, { readOnly: true })
  try {
    expect(check.prepare('SELECT kind FROM mutations').all()).toEqual([{ kind: 'insert' }])
  } finally {
    check.close()
  }
})

it('resumes inside UTF-8 and orders a large profile history across read batches', async () => {
  const env = { OMP_PROFILE: 'work', PI_CONFIG_DIR: 'agents' }
  const dir = join(home, 'agents', 'profiles', 'work', 'agent', 'sessions')
  const query = createUsageQuery(env, home, () => now)
  const bytes = Buffer.from(lines(message('中文', 0, 0.001)))
  const cut = bytes.indexOf('中') + 1
  await mkdir(dir, { recursive: true })
  const path = join(dir, 'session.jsonl')
  await writeFile(path, bytes.subarray(0, cut))
  expect((await query()).overview.requests).toBe(0)
  await appendFile(path, bytes.subarray(cut))
  const history = Array.from({ length: 8500 }, (_, i) => ({ ...message(String(i), 0, 0.01), timestamp: now - 8500 + i }))
  await appendFile(path, lines(...history))
  const result = await query({ refresh: true, pageSize: 2 })
  expect(result.requests).toMatchObject({ total: 8501, items: [{ timestamp: now, app: 'omp' }, { timestamp: now - 1 }] })
  expect((await query({ page: 43, pageSize: 200 })).requests.items.at(-1)?.timestamp).toBe(now - 8500)
})

it('reconciles project usage before pagination and excludes unrelated and ambiguous matches', async () => {
  const profile = join(home, 'project-scope')
  const query = createUsageQuery({}, home, () => now, profile)
  const dir = join(home, '.codex', 'sessions')
  const session = (id: string) => ({ type: 'session_meta', payload: { id, model: 'demo' } })
  const request = (requestId: string, count: number) => ({ ...event(tokens(count, 3, 2, 1), tokens(count === 27 ? 16 : count, 3, 2, 1)), requestId })
  await file(dir, 'a.jsonl', lines(session('parent'), request('one', 11), request('one', 11), request('retry', 27)))
  await file(dir, 'b.jsonl', lines(session('child'), request('two', 14)))
  await recordUsage(profile, { ...proxy, cacheWriteTokens: 1, id: 'one', costUsd: 0 })
  const scope = [
    { agent: 'codex', session: 'parent', task: 'build', generation: 2 },
    { agent: 'codex', session: 'child', task: 'test', generation: 1 },
  ]
  const baseline = await query()
  expect(baseline.overview).toMatchObject({ requests: 3, cacheWriteTokens: 3, cacheReadTokens: 9,
    inputTokens: 29, outputTokens: 6, totalTokens: 47, unpricedRequests: 2, costUsd: 0 })
  await file(dir, 'foreign.jsonl', lines(session('foreign'), request('other', 101)))
  const first = await query({ refresh: true, pageSize: 1 }, scope)
  const second = await query(usageQuery({ pageSize: 1, page: 2, snapshot: first.snapshot }), scope)
  expect(() => usageQuery({ page: 2 })).toThrow(/snapshot/)
  expect(second.snapshot).toBe(first.snapshot)
  expect(first.overview).toEqual(baseline.overview)
  expect(first.models).toEqual(baseline.models)
  expect(first.trend).toEqual(baseline.trend)
  expect(first.requests.total).toBe(3)
  expect(first.requests.items).toEqual(baseline.requests.items.slice(0, 1))
  expect(second.requests.items).toEqual(baseline.requests.items.slice(1, 2))
  expect(first).toMatchObject({ project: { agents: { codex: baseline.overview },
    tasks: { build: { requests: 2 }, test: { requests: 1 } } } })
  expect((await query({}, [])).options).toEqual({ apps: [], providers: [], models: [] })
  expect((await query({}, [...scope, scope[0]])).overview.requests).toBe(1)
  expect((await query()).overview.requests).toBe(4)
  const disputed = await query({}, [...scope, { ...scope[0], foreign: true, task: '' }])
  expect(disputed.project?.coverage).toContain('Conflicting')
  expect(disputed.overview.requests).toBe(1)
  await recordUsage(profile, { ...proxy, id: 'unrelated', inputTokens: 10, cacheWriteTokens: 1 })
  expect((await query({ refresh: true }, scope)).overview.requests).toBe(2)
})

it('rejects stale global and scoped pages after a project refresh changes the timeline', async () => {
  const query = createUsageQuery({}, home, () => now)
  const dir = join(home, '.pi', 'agent', 'sessions')
  const path = await file(dir, 's.jsonl', lines({ type: 'session', id: 's' }, message('a', 2), message('b', 3)))
  const scope = [{ agent: 'pi', task: 'build', generation: 1, session: 's' }]
  const global = await query({ pageSize: 1 })
  const first = await query({ pageSize: 1 }, scope)
  expect((await query({ pageSize: 25 })).snapshot).toBe(global.snapshot)
  await appendFile(path, lines(message('new', 1)))
  const latest = await query({ refresh: true, pageSize: 1 }, scope)
  await expect(query({ pageSize: 1, page: 2, snapshot: global.snapshot })).rejects.toThrow(/Restart/)
  await expect(query({ pageSize: 1, page: 2, snapshot: first.snapshot }, scope)).rejects.toThrow(/Restart/)
  const ids = [latest.requests.items[0].id]
  for (const page of [2, 3]) {
    const next = await query({ pageSize: 1, page, snapshot: latest.snapshot }, scope)
    expect(next.overview).toEqual(latest.overview)
    ids.push(next.requests.items[0].id)
  }
  expect(ids).toEqual((await query()).requests.items.map(row => row.id))
  expect(new Set(ids).size).toBe(3)
})

it('attributes indexed OMP files only when the native header and task workspace agree', async () => {
  const dir = join(home, '.omp', 'agent', 'sessions', 'bucket')
  const id = '01234567-89ab-4cde-8123-456789abcdef'
  const session = await file(dir, '2026-12-23_' + id + '.jsonl', lines(
    { type: 'title', v: 1 }, { type: 'session', id, cwd: home }, message('one', 1, { total: 1 }),
  ))
  const owner = { agent: 'omp', task: 'build', generation: 1, session, cwd: home }
  for (let run = 0; run < 2; run++) {
    const query = createUsageQuery({}, home, () => now)
    const global = await query()
    expect(global.overview.requests).toBe(1)
    expect((await query({}, [owner])).project?.tasks.build).toEqual(global.overview)
    expect((await query({}, [{ ...owner, cwd: dir }])).overview.requests).toBe(0)
    expect((await query({}, [owner, { ...owner, session: id, foreign: true }])).overview.requests).toBe(0)
  }
})
