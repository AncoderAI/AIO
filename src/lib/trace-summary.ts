export const MAX_TRACE_BYTES = 262_144
export const MAX_TRACE_LINES = 2048
export const MAX_TRACE_LINE_LENGTH = 8192

export type TraceFileSelectionError = 'count' | 'type' | 'size'

export interface TraceFileLike {
  name: string
  size: number
}

export interface TraceSummary {
  steps: number
  errors: number
  knownTokens: number
  unknownUsage: number
  malformedLines: number
  unsupportedLines: number
}

export function validateTraceFiles(files: readonly TraceFileLike[]): TraceFileSelectionError | null {
  if (files.length !== 1) return 'count'
  const file = files[0]
  if (!file.name.toLowerCase().endsWith('.jsonl')) return 'type'
  if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_TRACE_BYTES) return 'size'
  return null
}

const decoder = new TextDecoder('utf-8', { fatal: true })

function decode(input: string | Uint8Array) {
  if (typeof input === 'string') {
    if (input.length > MAX_TRACE_BYTES) throw new RangeError('Trace input exceeds byte limit')
    const bytes = new TextEncoder().encode(input)
    if (bytes.byteLength > MAX_TRACE_BYTES) throw new RangeError('Trace input exceeds byte limit')
    return input
  }
  if (!(input instanceof Uint8Array)) throw new TypeError('Trace input must be text or bytes')
  if (input.byteLength > MAX_TRACE_BYTES) throw new RangeError('Trace input exceeds byte limit')
  try {
    return decoder.decode(input)
  } catch {
    throw new TypeError('Trace input is not valid UTF-8')
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function pick(source: Record<string, unknown>, camel: string, snake: string) {
  if (Object.hasOwn(source, camel)) return { present: true, value: source[camel] }
  if (Object.hasOwn(source, snake)) return { present: true, value: source[snake] }
  return { present: false, value: undefined }
}

function usageTokens(source: Record<string, unknown>): number | null {
  const input = pick(source, 'inputTokens', 'input_tokens')
  const output = pick(source, 'outputTokens', 'output_tokens')
  if (input.present || output.present) {
    if (!count(input.value) || !count(output.value)) return null
    const total = input.value + output.value
    return Number.isSafeInteger(total) ? total : null
  }
  const total = pick(source, 'totalTokens', 'total_tokens')
  if (total.present) return count(total.value) ? total.value : null
  return null
}

function eventTokens(event: Record<string, unknown>): number | null {
  if (event.usage === undefined) return usageTokens(event)
  return record(event.usage) ? usageTokens(event.usage) : null
}

function requiredCount(source: Record<string, unknown>, camel: string, snake: string) {
  const field = pick(source, camel, snake)
  return field.present && count(field.value) ? field.value : null
}

function optionalCount(source: Record<string, unknown>, camel: string, snake: string) {
  const field = pick(source, camel, snake)
  if (!field.present || field.value == null) return 0
  return count(field.value) ? field.value : null
}

function claudeUsageTokens(value: unknown): number | null {
  if (!record(value)) return null
  const input = requiredCount(value, 'inputTokens', 'input_tokens')
  const output = requiredCount(value, 'outputTokens', 'output_tokens')
  if (input === null || output === null) return null
  const cacheRead = optionalCount(value, 'cacheReadInputTokens', 'cache_read_input_tokens')
  const cacheWrite = optionalCount(value, 'cacheCreationInputTokens', 'cache_creation_input_tokens')
  if (cacheRead === null || cacheWrite === null) return null
  const total = input + output + cacheRead + cacheWrite
  return Number.isSafeInteger(total) ? total : null
}

function assistantIdentity(recordValue: Record<string, unknown>, message: Record<string, unknown>) {
  for (const value of [message.id, recordValue.requestId, recordValue.requestRef, recordValue.uuid]) {
    if (typeof value === 'string' && value.trim()) return value
  }
  return null
}

function addTokens(summary: TraceSummary, tokens: number | null) {
  if (tokens === null) {
    summary.unknownUsage++
    return
  }
  if (!Number.isSafeInteger(summary.knownTokens + tokens)) {
    throw new RangeError('Trace token total exceeds safe range')
  }
  summary.knownTokens += tokens
}

export function summarizeTrace(input: string | Uint8Array): TraceSummary {
  let text = decode(input)
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  if (text.endsWith('\n')) text = text.slice(0, -1)
  const summary: TraceSummary = {
    steps: 0,
    errors: 0,
    knownTokens: 0,
    unknownUsage: 0,
    malformedLines: 0,
    unsupportedLines: 0,
  }
  if (!text) return summary
  const lines = text.split(/\r?\n/)
  if (lines.length > MAX_TRACE_LINES) throw new RangeError('Trace input exceeds line limit')

  const assistantMessages = new Map<string, boolean>()

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (line.length > MAX_TRACE_LINE_LENGTH) {
      summary.malformedLines++
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      summary.malformedLines++
      continue
    }
    if (!record(parsed)) {
      summary.malformedLines++
      continue
    }
    if (parsed.type === 'step' || parsed.type === 'error') {
      addTokens(summary, eventTokens(parsed))
      if (parsed.type === 'step') summary.steps++
      else summary.errors++
      continue
    }
    if (parsed.type === 'assistant') {
      if (!record(parsed.message)) {
        summary.malformedLines++
        continue
      }
      const tokens = claudeUsageTokens(parsed.message.usage)
      const key = assistantIdentity(parsed, parsed.message)
      if (key !== null) {
        const previousKnown = assistantMessages.get(key)
        if (previousKnown !== undefined) {
          if (!previousKnown && tokens !== null) {
            if (!Number.isSafeInteger(summary.knownTokens + tokens)) {
              throw new RangeError('Trace token total exceeds safe range')
            }
            assistantMessages.set(key, true)
            summary.unknownUsage--
            summary.knownTokens += tokens
          }
          continue
        }
        assistantMessages.set(key, tokens !== null)
      }
      summary.steps++
      addTokens(summary, tokens)
      continue
    }
    summary.unsupportedLines++
  }
  return summary
}
