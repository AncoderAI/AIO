import type { UsageApp, UsageRequest } from '../../../src/types/usage'

type Fields = Record<string, unknown>
export function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {}
}
function label(...values: unknown[]): string {
  for (const value of values) if (typeof value === 'string' && value.trim()) return value.trim()
  return 'unknown'
}
function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

function originalCost(...sources: Fields[]) {
  for (const source of sources) {
    const cost = fields(source.cost)
    for (const n of [source.costUSD, source.costUsd, source.cost_usd, source.cost]) {
      if (typeof n === 'number' && Number.isFinite(n) && n >= 0) return n
    }
    if (typeof cost.total === 'number' && Number.isFinite(cost.total) && (cost.total > 0 || (cost.total === 0 && cost.totalFromProvider === true))) return cost.total
    const parts = [cost.input, cost.output, cost.cacheRead, cost.cacheWrite]
    if (parts.every((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0)) {
      const sum = parts.reduce((a, b) => a + b, 0)
      if (sum > 0) return sum
    }
  }
  return null
}

function counters(u: Fields) {
  return [count(u.input_tokens), count(u.output_tokens), count(u.cached_input_tokens ?? u.cache_read_input_tokens), count(u.cache_write_input_tokens ?? u.cache_creation_input_tokens)]
}

export interface Context {
  app: UsageApp
  session: string
  sessionCwd?: string | null
  provider?: string
  model?: string
  cumulative?: number[]
  lastOnly?: string
  started?: number
  parent?: string
  live?: boolean
  generation?: number
}

export function parseLine(line: string, state: Context, replay?: (parent: string, key: string, time: number) => boolean): UsageRequest | undefined {
  if (!/session_meta|turn_context|token_count|"assistant"|"session"|"title"|model_usage/.test(line)) return
  let row: Fields
  try {
    row = fields(JSON.parse(line))
  } catch {
    return
  }
  const p = fields(row.payload)
  const m = row.type === 'model_usage' ? row : fields(row.message)
  const app = state.app
  if (app === 'codex') {
    if (row.type === 'session_meta') {
      state.session = label(p.id, p.session_id, state.session)
      const spawn = fields(fields(fields(p.source).subagent).thread_spawn)
      const parent = label(p.forked_from_id, spawn.parent_thread_id)
      if (parent !== 'unknown' && parent !== state.session && fields(p.history_base).thread_id !== state.session) state.parent = parent
      const started = row.timestamp ?? p.timestamp
      const time = typeof started === 'number' ? started : Date.parse(String(started))
      if (Number.isFinite(time)) state.started ??= time
      state.provider = label(p.model_provider, p.provider, 'openai')
      state.model = label(p.model)
      return
    }
    if (row.type === 'turn_context') {
      state.model = label(p.model, state.model)
      state.provider = label(p.model_provider, state.provider, 'openai')
      return
    }
    if (row.type !== 'event_msg' || p.type !== 'token_count') return
  } else if (app === 'claude') {
    if (row.type !== 'assistant' || m.model === '<synthetic>') return
  } else {
    if (row.type === 'title') state.app = 'omp'
    if (row.type === 'session') {
      state.session = label(row.id, state.session)
      state.sessionCwd = state.sessionCwd === undefined && typeof row.cwd === 'string' && row.id === state.session
        ? row.cwd : null
    }
    if (!(row.type === 'message' && m.role === 'assistant') && !(app === 'omp' && row.type === 'model_usage')) return
  }

  const time = row.timestamp ?? m.timestamp
  const timestamp = typeof time === 'number' ? time : Date.parse(String(time))
  if (!Number.isFinite(timestamp)) return
  const info = fields(p.info)
  let usage = fields(m.usage)
  let inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number
  let key: string
  let model = label(m.model, row.model)
  let provider = label(m.provider, row.provider)
  if (app === 'codex') {
    state.started ??= timestamp
    model = label(info.model, p.model, state.model)
    provider = label(info.model_provider, p.model_provider, state.provider, 'openai')
    usage = fields(info.last_token_usage)
    const last = counters(usage)
    const total = counters(fields(info.total_token_usage))
    let previous = state.cumulative
    let values = last
    if (total.some(Boolean)) {
      key = total.join(',')
      if (previous && previous.join(',') === key) return
      state.cumulative = total
      state.lastOnly = undefined
      if (previous && total[0] + total[1] < previous[0] + previous[1]) {
        state.generation = (state.generation ?? 0) + 1
        previous = undefined
      }
      if (!state.live && state.parent && replay?.(state.parent, key, Math.min(state.started, timestamp))) return
      if (state.generation) key = `${key}:reset-${state.generation}`
      // A resumed session may start at a large cumulative value. Prefer the exact request.
      if (!last.some(Boolean)) values = total.map((v, i) => Math.max(0, v - (previous?.[i] ?? 0)))
    } else {
      key = `${timestamp}:${last.join(',')}`
      if (state.lastOnly === key) return
      state.lastOnly = key
    }
    state.live = true
    ;[inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens] = values
    inputTokens = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens)
    key = `${state.session}:${key}`
  } else if (app === 'claude') {
    provider = label(m.provider, row.provider, model.startsWith('claude-') ? 'anthropic' : 'unknown')
    inputTokens = count(usage.input_tokens)
    outputTokens = count(usage.output_tokens)
    cacheReadTokens = count(usage.cache_read_input_tokens)
    cacheWriteTokens = count(usage.cache_creation_input_tokens)
    key = label(m.id, row.requestId, row.requestRef, row.uuid, `${state.session}:${timestamp}`)
  } else {
    inputTokens = count(usage.input)
    outputTokens = count(usage.output)
    cacheReadTokens = count(usage.cacheRead)
    cacheWriteTokens = count(usage.cacheWrite)
    key = `${state.session}:${label(row.id, m.responseId, String(timestamp))}`
  }
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
  if (!totalTokens) return
  const costUsd = originalCost(row, m, usage, info, p)
  return {
    id: `${app}:${key}`,
    source: 'session',
    requestId: [row.requestId, row.request_id, p.request_id, info.request_id, m.responseId, m.id, row.id].find((v): v is string => typeof v === 'string' && !!v),
    timestamp,
    app,
    provider,
    model,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    costUsd,
    costSource: costUsd === null ? 'unknown' : 'original',
  }
}

export function grokTurn(line: string, session: string, offset: number): UsageRequest[] {
  if (!line.includes('usage')) return []
  let record: Fields
  try {
    record = fields(JSON.parse(line))
  } catch {
    return []
  }
  if (record.method !== '_x.ai/session/update') return []
  const update = fields(fields(record.params).update)
  if (update.sessionUpdate !== undefined && update.sessionUpdate !== 'turn_completed') return []
  const time = record.timestamp
  const timestamp = typeof time === 'number' ? (time > 1e11 ? time : time * 1000) : Date.parse(String(time))
  if (!Number.isFinite(timestamp)) return []
  const usage = fields(update.usage)
  // Keep one atomic turn within a single database batch, even for malformed logs.
  const breakdown = fields(usage.modelUsage)
  const models: [string, unknown][] = []
  for (const model in breakdown) {
    if (models.length === 256) return []
    models.push([model, breakdown[model]])
  }
  models.sort(([a], [b]) => a.localeCompare(b))
  if (!models.length) models.push(['unknown', usage])
  const turn = label(update.prompt_id, `offset-${offset}`)
  const rows: UsageRequest[] = []
  for (const [model, value] of models) {
    const u = fields(value)
    const inputTokens = count(u.inputTokens),
      outputTokens = count(u.outputTokens),
      cacheReadTokens = count(u.cachedReadTokens)
    const totalTokens = inputTokens + outputTokens + cacheReadTokens
    if (!totalTokens) continue
    const costUsd = count(u.costUsdTicks) / 1e10 || null
    rows.push({
      id: `grok-build:${session}:${turn}:${model}`,
      requestId: turn,
      timestamp,
      app: 'grok-build',
      source: 'session',
      provider: 'xai',
      model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
      totalTokens,
      costUsd,
      costSource: costUsd === null ? 'unknown' : 'original',
      costIsPartial: usage.costIsPartial === true || u.costIsPartial === true,
    })
  }
  return rows
}
