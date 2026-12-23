import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { UsageMeasurement, UsageRequest } from '../../../src/types/usage'

export function measurementFile(profile: string) {
  return join(profile, 'usage', 'measurements.jsonl')
}

// Whitelist metadata even when the caller passes a richer SDK response.
function normalize(value: UsageMeasurement): UsageMeasurement | undefined {
  if (!value || !['gateway', 'grok-sdk'].includes(value.source) || !['codex', 'claude', 'omp', 'pi', 'grok-build'].includes(value.app) || (value.source === 'grok-sdk' && value.app !== 'grok-build'))
    return
  const { id, timestamp, app, provider, model, source, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd } = value
  if (![id, provider, model].every((s) => typeof s === 'string' && s.trim().length && s.length <= 512)) return
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) return
  const counts = [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens]
  if (!counts.every((n) => Number.isSafeInteger(n) && n >= 0) || !counts.some(Boolean)) return
  if (costUsd != null && (!Number.isFinite(costUsd) || costUsd < 0)) return
  return { id, timestamp, app, provider, model, source, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd }
}

export async function recordUsage(profile: string, measurement: UsageMeasurement) {
  const row = normalize(measurement)
  if (!row) throw new TypeError('Invalid usage measurement')
  await mkdir(join(profile, 'usage'), { recursive: true, mode: 0o700 })
  await appendFile(measurementFile(profile), `${JSON.stringify(row)}\n`, { mode: 0o600 })
}

export function parseMeasurement(line: string): UsageRequest | undefined {
  let row: UsageMeasurement | undefined
  try {
    row = normalize(JSON.parse(line))
  } catch {
    return
  }
  if (!row) return
  return {
    ...row,
    id: [row.source, row.app, row.id].join(':'),
    requestId: row.id,
    totalTokens: row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens,
    costUsd: row.costUsd ?? null,
    costSource: row.costUsd == null ? 'unknown' : 'original',
  }
}
