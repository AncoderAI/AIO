import { randomUUID } from 'node:crypto'
import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { UsageQuery, UsageResult } from '../../../src/types/usage'

export const snapshotPageSize = 25

export function isDefaultUsageView(q: UsageQuery) {
  return (q.range ?? '24h') === '24h' && (q.page ?? 1) === 1 && !q.app && !q.provider && !q.model
}

function snapshotFile(profile: string) {
  return join(profile, 'usage', 'snapshot-v1.json')
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function timestamp(value: unknown): value is number {
  return finite(value) && Number.isSafeInteger(value) && value > 0
}

function tokens(value: Record<string, unknown>) {
  return [value.inputTokens, value.outputTokens, value.cacheReadTokens, value.cacheWriteTokens, value.totalTokens].every(finite)
    && (value.costUsd === null || finite(value.costUsd))
}

function summary(value: unknown): value is Record<string, unknown> {
  return record(value) && tokens(value)
    && [value.requests, value.cacheHitRate, value.estimatedRequests, value.unpricedRequests].every(finite)
}

function strings(value: unknown) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isSnapshot(value: unknown): value is UsageResult {
  if (!record(value)) return false
  const { asOf, intervalMs, skippedFiles, overview, options, trend, providers, models, requests } = value
  return timestamp(asOf) && intervalMs === 3_600_000 && finite(skippedFiles) && summary(overview)
    && record(options) && [options.apps, options.providers, options.models].every(strings)
    && Array.isArray(trend) && trend.every((item) => summary(item) && timestamp(item.timestamp))
    && Array.isArray(providers) && providers.every((item) => summary(item) && typeof item.provider === 'string')
    && Array.isArray(models) && models.every((item) => summary(item) && typeof item.model === 'string')
    && record(requests) && requests.page === 1 && requests.pageSize === snapshotPageSize
    && finite(requests.total) && requests.total === overview.requests
    && Array.isArray(requests.items) && requests.items.length === Math.min(requests.total, snapshotPageSize)
    && requests.items.every((item) => record(item) && tokens(item) && timestamp(item.timestamp)
      && [item.id, item.app, item.provider, item.model, item.source, item.costSource].every((field) => typeof field === 'string'))
}

export async function readUsageSnapshot(profile: string, env?: NodeJS.ProcessEnv, home?: string, clock?: () => number): Promise<UsageResult | null> {
  try {
    const data: unknown = JSON.parse(await readFile(snapshotFile(profile), 'utf8'))
    if (isSnapshot(data)) return data
  } catch {
    // A missing, unreadable or partially corrupted cache can fall back to SQLite.
  }
  const { queryCleanUsage } = await import('./index')
  return queryCleanUsage(profile, env, home, clock)
}

export async function publishUsageSnapshot(profile: string, result: UsageResult) {
  const file = snapshotFile(profile)
  const temporary = `${file}.${randomUUID()}.tmp`
  const requests = { ...result.requests, pageSize: snapshotPageSize, items: result.requests.items.slice(0, snapshotPageSize) }
  try {
    await writeFile(temporary, JSON.stringify({ ...result, requests }), { flag: 'wx', mode: 0o600 })
    await rename(temporary, file)
  } catch {
    // A snapshot is optional. Keep the prior file and return the refreshed result.
    await unlink(temporary).catch(() => {})
  }
}
