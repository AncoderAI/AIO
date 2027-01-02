import type { ProjectPackages } from '../../../research/tauri-spike/contracts/plugins/packages'
import { packageDigest } from '../../../research/tauri-spike/platform/plugins/packages'

// Synthetic trace pilot. Every call is gated by a real project binding from openPackages.
export const manifest = JSON.stringify({
  publisher: 'aio',
  id: 'pilot-trace',
  version: '1.0.0',
  hostApi: 1,
  contributions: [
    {
      id: 'summary',
      kind: 'skill',
      entry: 'trace.summarize',
      activation: 'manual',
      permissions: [],
      provides: [],
      requires: [],
      optional: [],
    },
  ],
})

export const traceDigest = packageDigest(manifest)
export const MAX_TRACE_BYTES = 262_144
export const MAX_TRACE_LINES = 2048
export const MAX_TRACE_LINE_LENGTH = 8192

export interface TraceStore {
  readonly readOnly: boolean
  project(id: string): ProjectPackages
}

export interface TraceSummary {
  steps: number
  errors: number
  knownTokens: number
  unknownUsage: number
  malformedLines: number
}

const decoder = new TextDecoder('utf-8', { fatal: true })

function decode(input: string | Uint8Array) {
  if (typeof input === 'string') {
    if (input.length > MAX_TRACE_BYTES || Buffer.byteLength(input, 'utf8') > MAX_TRACE_BYTES) {
      throw new RangeError('Trace input exceeds byte limit')
    }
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

// Usage is known only when a complete count is present. Missing or partial data is never zero.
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

export function summarizeTrace(input: string | Uint8Array): TraceSummary {
  let text = decode(input)
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  if (text.endsWith('\n')) text = text.slice(0, -1)
  const summary: TraceSummary = { steps: 0, errors: 0, knownTokens: 0, unknownUsage: 0, malformedLines: 0 }
  if (!text) return summary
  const lines = text.split(/\r?\n/)
  if (lines.length > MAX_TRACE_LINES) throw new RangeError('Trace input exceeds line limit')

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
    if (!record(parsed) || (parsed.type !== 'step' && parsed.type !== 'error')) {
      summary.malformedLines++
      continue
    }
    const tokens = eventTokens(parsed)
    if (tokens === null) summary.unknownUsage++
    else if (!Number.isSafeInteger(summary.knownTokens + tokens)) throw new RangeError('Trace token total exceeds safe range')
    else summary.knownTokens += tokens
    if (parsed.type === 'step') summary.steps++
    else summary.errors++
  }
  return summary
}

export function createTracePilot(store: TraceStore) {
  return {
    digest: traceDigest,
    run(project: string, input: string | Uint8Array): TraceSummary {
      if (store.readOnly) throw Error('Trace catalog is read-only')
      const binding = store
        .project(project)
        .packages.find(
          (item) =>
            item.digest === traceDigest &&
            item.manifest.publisher === 'aio' &&
            item.manifest.id === 'pilot-trace' &&
            item.manifest.contributions.some((part) => part.id === 'summary' && part.kind === 'skill' && part.entry === 'trace.summarize'),
        )
      if (!binding) throw Error('Trace plugin is not bound to project')
      return summarizeTrace(input)
    },
  }
}
