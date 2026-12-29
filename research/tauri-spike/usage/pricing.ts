import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { load } from 'js-yaml'
import { getModels, getProviders } from 'prime-agent-ai'
import type { UsageRequest } from '../../../src/types/usage'
import { fields } from './parse'

type Rates = Record<string, unknown>
// CC Switch model_pricing snapshot, USD per million tokens. No runtime database access.
const codexFallback = new Map<string, Rates>([
  ['gpt-6-luna', { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }],
  ['gpt-6-astra', { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 }],
  ['gpt-6-sol', { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }],
  ['gpt-6.1-sol', { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
  ['gpt-6.1-terra', { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 }],
  ['gpt-6.2-astra', { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }],
  ['gpt-6.2-sol', { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
  ['gpt-6.3-astra', { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }],
])

export function codexInputRate(model: string) {
  const rate = catalog.get('openai/' + model)?.input ?? codexFallback.get(model)?.input
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? rate : undefined
}

const catalog = new Map<string, Rates>()
for (const provider of getProviders()) {
  for (const model of getModels(provider)) catalog.set(`${provider}/${model.id}`, { ...model.cost })
}

async function prices(file: string) {
  const rates = new Map<string, Rates>()
  try {
    const config = fields(load(await readFile(file, 'utf8')))
    for (const [provider, value] of Object.entries(fields(config.providers))) {
      const models = fields(value).models
      if (!Array.isArray(models)) continue
      for (const model of models) {
        const { id, cost } = fields(model)
        if (typeof id === 'string' && cost) rates.set(`${provider}/${id}`, fields(cost))
      }
    }
  } catch {
    /* Optional provider files may be missing or mid-write. */
  }
  return rates
}

export async function pricing({ omp, pi }: { omp: string; pi: string }) {
  const [ompRates, piRates] = await Promise.all([prices(join(omp, 'models.yml')), prices(join(pi, 'models.json'))])
  return (row: UsageRequest): UsageRequest => {
    if (row.costUsd !== null) return row
    const key = `${row.provider}/${row.model}`
    const local = row.app === 'omp' ? ompRates : piRates
    const openaiCodex = row.app === 'codex' && (row.provider === 'openai' || row.provider === 'openai-codex')
    const rates = local.get(key) ?? catalog.get(key) ?? (row.app === 'codex' || row.app === 'claude' ? ompRates.get(key) : undefined) ?? (openaiCodex ? codexFallback.get(row.model) : undefined)
    if (!rates) return row
    const counts = { input: row.inputTokens, output: row.outputTokens, cacheRead: row.cacheReadTokens, cacheWrite: row.cacheWriteTokens }
    let cost = 0
    for (const [name, tokens] of Object.entries(counts)) {
      if (!tokens) continue
      const rate = rates[name]
      if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) return row
      cost += tokens * rate
    }
    return cost > 0 && Number.isFinite(cost) ? { ...row, costUsd: cost / 1_000_000, costSource: 'estimated' } : row
  }
}
