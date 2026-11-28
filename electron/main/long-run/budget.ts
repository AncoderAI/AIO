import { readFile } from 'node:fs/promises'
import { isRecord } from '../validation'

/** Accumulated usage for one long-run task (or one of its session files). */
export interface IterationUsage {
  costUsd: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Assistant turns whose usage had tokens but no pricing — a spend cap cannot be enforced. */
  unpricedRequests: number
}

const MAX_SESSION_BYTES = 16 * 1024 * 1024

export function emptyUsage(): IterationUsage {
  return { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, unpricedRequests: 0 }
}

export function addUsage(left: IterationUsage, right: IterationUsage): IterationUsage {
  return {
    costUsd: left.costUsd + right.costUsd,
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    unpricedRequests: left.unpricedRequests + right.unpricedRequests,
  }
}

/** Cache-read share of (input + cache-read). Undefined when there is nothing to ratio. */
export function cacheHitRate(usage: IterationUsage): number | undefined {
  const denom = usage.inputTokens + usage.cacheReadTokens
  if (denom <= 0) return undefined
  return usage.cacheReadTokens / denom
}

/** Linear projection of spend to the wall-clock budget. Undefined until something has been spent and time has passed. */
export function projectCostUsd(usage: IterationUsage, elapsedMs: number, budgetMs: number): number | undefined {
  if (elapsedMs <= 0 || budgetMs <= 0 || usage.costUsd <= 0) return undefined
  return usage.costUsd / elapsedMs * budgetMs
}

function nonNeg(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function addRecord(acc: IterationUsage, usage: Record<string, unknown>): void {
  acc.inputTokens += nonNeg(usage.input)
  acc.outputTokens += nonNeg(usage.output)
  acc.cacheReadTokens += nonNeg(usage.cacheRead)
  acc.cacheWriteTokens += nonNeg(usage.cacheWrite)
  const cost = usage.cost
  if (!isRecord(cost)) {
    acc.unpricedRequests += 1
    return
  }
  acc.costUsd += typeof cost.total === 'number' && Number.isFinite(cost.total) && cost.total >= 0
    ? cost.total
    : nonNeg(cost.input) + nonNeg(cost.output) + nonNeg(cost.cacheRead) + nonNeg(cost.cacheWrite)
}

/**
 * Sums assistant-message usage from an OMP session JSONL. Missing files and
 * unreadable lines are treated as zero rather than failing the long-run loop.
 */
export async function readSessionUsage(sessionFile: string): Promise<IterationUsage> {
  const acc = emptyUsage()
  let text: string
  try {
    text = await readFile(sessionFile, 'utf8')
  } catch {
    return acc
  }
  if (Buffer.byteLength(text) > MAX_SESSION_BYTES) text = text.slice(0, MAX_SESSION_BYTES)
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let record: unknown
    try { record = JSON.parse(line) as unknown } catch { continue }
    if (!isRecord(record) || record.type !== 'message') continue
    const nested = isRecord(record.message) ? record.message : undefined
    const role = typeof record.role === 'string' ? record.role : typeof nested?.role === 'string' ? nested.role : undefined
    if (role !== 'assistant') continue
    const usage = isRecord(record.usage) ? record.usage : nested && isRecord(nested.usage) ? nested.usage : undefined
    if (!usage) continue
    addRecord(acc, usage)
  }
  return acc
}
