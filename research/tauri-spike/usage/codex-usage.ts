import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import type { SubscriptionUsage } from '../../../src/types/api'

const TIMEOUT_MS = 15_000
const MAX_OUTPUT_BYTES = 256 * 1024
const WINDOW_FIELDS = ['primary', 'secondary'] as const

type UsageLimit = SubscriptionUsage['limits'][number]

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function windowLabel(minutes: unknown, field: (typeof WINDOW_FIELDS)[number]): string {
  if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes <= 0) {
    return field === 'primary' ? 'Primary window' : 'Secondary window'
  }
  if (minutes % 1440 === 0) return `${minutes / 1440} Day`
  if (minutes % 60 === 0) return `${minutes / 60} Hour`
  return `${minutes} Minute`
}

function readWindow(value: unknown, field: (typeof WINDOW_FIELDS)[number]): UsageLimit | undefined {
  const window = record(value)
  if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) return undefined

  const limit: UsageLimit = {
    label: windowLabel(window.windowDurationMins, field),
    remainingPercent: Math.max(0, Math.min(100, 100 - window.usedPercent)),
  }
  const seconds = window.resetsAt
  if (typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 8.64e12) {
    limit.resetsAt = seconds * 1000
  }
  return limit
}

function readCredits(value: unknown): UsageLimit | undefined {
  const credits = record(value)
  if (!credits) return undefined
  if (credits.unlimited === true) return { label: 'Unlimited credits' }

  const raw = credits.balance
  if (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim())) {
    const remaining = Number(raw)
    if (Number.isFinite(remaining)) return { label: 'Credits', remaining, unit: 'credits' }
  }
  if (credits.hasCredits === false) return { label: 'Credits', remaining: 0, unit: 'credits' }
  return undefined
}

function parseUsage(value: unknown): SubscriptionUsage | undefined {
  const result = record(value)
  if (!result) return undefined

  const legacy = record(result.rateLimits)
  const mainId = typeof legacy?.limitId === 'string' ? legacy.limitId : 'codex'
  const buckets = new Map<string, Record<string, unknown>>()
  if (legacy) buckets.set(mainId, legacy)
  for (const [id, value] of Object.entries(record(result.rateLimitsByLimitId) ?? {})) {
    const bucket = record(value)
    if (bucket) buckets.set(id, bucket)
  }

  const limits: UsageLimit[] = []
  let bucketIndex = 0
  for (const [id, bucket] of buckets) {
    const fallback = id === mainId ? legacy : undefined
    const bucketLimits = WINDOW_FIELDS.map(field => readWindow(bucket[field], field) ?? readWindow(fallback?.[field], field))
    const credits = readCredits(bucket.credits) ?? readCredits(fallback?.credits)
    for (const limit of [...bucketLimits, credits]) {
      if (!limit) continue
      // Bucket IDs and display names may contain account or workspace identifiers.
      limits.push(bucketIndex === 0 ? limit : { ...limit, label: `Limit ${bucketIndex + 1} · ${limit.label}` })
    }
    bucketIndex += 1
  }

  const resetCredits = record(result.rateLimitResetCredits)?.availableCount
  if (typeof resetCredits === 'number' && Number.isSafeInteger(resetCredits) && resetCredits >= 0) {
    limits.push({ label: 'Rate-limit reset credits', remaining: resetCredits, unit: 'credits' })
  }
  return limits.length ? { provider: 'Codex', limits } : undefined
}

function canonicalProvider(provider: string): string {
  if (/^(openai-)?codex$/i.test(provider)) return 'Codex'
  if (/^cursor$/i.test(provider)) return 'Cursor'
  return provider
}

function hasCodexLimits(reports: readonly SubscriptionUsage[]): boolean {
  return reports.some((report) => canonicalProvider(report.provider) === 'Codex' && report.limits.length > 0)
}

/** Canonicalize provider aliases before assigning account positions. */
export function mergeSubscriptionUsage(reports: readonly SubscriptionUsage[] | undefined, codex?: SubscriptionUsage): SubscriptionUsage[] {
  let usage = (reports ?? []).map((report) => ({ ...report, provider: canonicalProvider(report.provider) }))
  if (codex && !hasCodexLimits(usage)) {
    usage = [{ ...codex, provider: 'Codex' }, ...usage.filter((report) => report.provider !== 'Codex')]
  }
  const totals = new Map<string, number>()
  for (const report of usage) totals.set(report.provider, (totals.get(report.provider) ?? 0) + 1)
  const positions = new Map<string, number>()
  return usage.map((report) => {
    const position = (positions.get(report.provider) ?? 0) + 1
    positions.set(report.provider, position)
    const numbered = (totals.get(report.provider) ?? 0) > 1 || report.accountIndex !== undefined
    return { ...report, ...(numbered ? { accountIndex: position } : { accountIndex: undefined }) }
  })
}

export async function listSubscriptionUsage(
  readReports: () => Promise<SubscriptionUsage[]>,
  readFallback: (signal: AbortSignal) => Promise<SubscriptionUsage | undefined>,
): Promise<SubscriptionUsage[]> {
  const fallbackController = new AbortController()
  const reportsPending = readReports().catch(() => undefined)
  const fallbackPending = readFallback(fallbackController.signal).catch(() => undefined)
  const reports = await reportsPending
  if (reports && hasCodexLimits(reports)) {
    fallbackController.abort()
    return mergeSubscriptionUsage(reports)
  }
  const codex = await fallbackPending
  if (!reports && !codex) throw new Error('Subscription usage is unavailable')
  return mergeSubscriptionUsage(reports, codex)
}

export function readCodexUsage(executable = 'codex', signal?: AbortSignal): Promise<SubscriptionUsage | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined)
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(executable, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    } catch {
      resolve(undefined)
      return
    }

    const { stdin, stdout } = child
    const decoder = new StringDecoder('utf8')
    let settled = false
    let initialized = false
    let outputBytes = 0
    let pending = ''

    const finish = (usage?: SubscriptionUsage) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', unavailable)
      stdin?.destroy()
      stdout?.destroy()
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      resolve(usage)
    }
    const unavailable = () => finish()
    const timer = setTimeout(unavailable, TIMEOUT_MS)
    signal?.addEventListener('abort', unavailable, { once: true })
    const send = (message: Record<string, unknown>) => stdin?.write(`${JSON.stringify(message)}\n`)

    child.on('error', unavailable)
    child.once('close', unavailable)
    stdin?.on('error', unavailable)
    stdout?.on('error', unavailable)
    stdout?.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length
      if (outputBytes > MAX_OUTPUT_BYTES) return unavailable()

      pending += decoder.write(chunk)
      let newline = pending.indexOf('\n')
      while (newline !== -1 && !settled) {
        const line = pending.slice(0, newline)
        pending = pending.slice(newline + 1)
        newline = pending.indexOf('\n')

        let message: Record<string, unknown> | undefined
        try {
          message = record(JSON.parse(line))
        } catch {
          continue
        }
        if (!message || 'method' in message) continue
        if (message.id === 1 && !initialized) {
          if ('error' in message || !record(message.result)) return unavailable()
          initialized = true
          send({ method: 'initialized', params: {} })
          send({ id: 2, method: 'account/rateLimits/read', params: {} })
        } else if (message.id === 2 && initialized) {
          return finish('error' in message ? undefined : parseUsage(message.result))
        }
      }
    })

    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'aio', version: '0.1.0' } } })
  })
}
