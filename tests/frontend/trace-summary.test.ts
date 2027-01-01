import { describe, expect, it } from 'vitest'
import {
  MAX_TRACE_BYTES,
  MAX_TRACE_LINES,
  MAX_TRACE_LINE_LENGTH,
  summarizeTrace,
  validateTraceFiles,
} from '../../src/lib/trace-summary'

const secret = 'SYNTHETIC-SECRET-PAYLOAD-DO-NOT-ECHO'

describe('trace summary', () => {
  it('summarizes guide and Claude Code JSONL without double counting or echoing raw text', () => {
    const sample = [
      JSON.stringify({ type: 'step', prompt: secret, usage: { inputTokens: 12, outputTokens: 3 } }),
      JSON.stringify({ type: 'step', usage: { input_tokens: 0, output_tokens: 0 } }),
      JSON.stringify({ type: 'step', text: secret }),
      JSON.stringify({ type: 'error', message: secret, usage: { inputTokens: 5, outputTokens: 2 } }),
      JSON.stringify({ type: 'assistant', message: { id: 'msg_1', usage: { input_tokens: 10, output_tokens: 5 } } }),
      JSON.stringify({ type: 'assistant', message: { id: 'msg_1', usage: { input_tokens: 10, output_tokens: 5 } } }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_2',
          usage: { input_tokens: 4, output_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 },
        },
      }),
      JSON.stringify({ type: 'assistant', message: { id: 'msg_3' } }),
      JSON.stringify({ type: 'assistant', message: { id: 'msg_3', usage: { input_tokens: 1, output_tokens: 1 } } }),
      JSON.stringify({ type: 'system', content: secret }),
      JSON.stringify([secret]),
      `{broken ${secret}`,
      JSON.stringify({ type: 'assistant' }),
    ].join('\n')

    expect(summarizeTrace(sample)).toEqual({
      steps: 6,
      errors: 1,
      knownTokens: 49,
      unknownUsage: 1,
      malformedLines: 3,
      unsupportedLines: 1,
    })
    expect(JSON.stringify(summarizeTrace(sample))).not.toContain(secret)
    expect(summarizeTrace(sample)).not.toHaveProperty('messages')
  })

  it('accepts UTF-8 bytes, BOM and CRLF and counts damaged and unsupported lines separately', () => {
    const valid = `\uFEFF${JSON.stringify({ type: 'step', usage: { inputTokens: 1, outputTokens: 2 } })}\r\n`
    const bytes = new TextEncoder().encode(valid)
    expect(summarizeTrace(bytes)).toEqual({
      steps: 1,
      errors: 0,
      knownTokens: 3,
      unknownUsage: 0,
      malformedLines: 0,
      unsupportedLines: 0,
    })
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf])

    const longLine = JSON.stringify({ type: 'step', text: 'x'.repeat(MAX_TRACE_LINE_LENGTH) })
    expect(longLine.length).toBeGreaterThan(MAX_TRACE_LINE_LENGTH)
    expect(summarizeTrace(`${valid}${longLine}\r\n{\n${JSON.stringify({ type: 'unknown' })}`)).toEqual({
      steps: 1,
      errors: 0,
      knownTokens: 3,
      unknownUsage: 0,
      malformedLines: 2,
      unsupportedLines: 1,
    })
    expect(summarizeTrace('')).toEqual({
      steps: 0,
      errors: 0,
      knownTokens: 0,
      unknownUsage: 0,
      malformedLines: 0,
      unsupportedLines: 0,
    })
  })

  it('rejects invalid and oversized bounded inputs', () => {
    expect(() => summarizeTrace(42 as never)).toThrow(/text or bytes/)
    expect(() => summarizeTrace(new Uint8Array([0xff]))).toThrow(/UTF-8/)
    expect(() => summarizeTrace(' '.repeat(MAX_TRACE_BYTES + 1))).toThrow(/byte limit/)
    expect(() => summarizeTrace(new Uint8Array(MAX_TRACE_BYTES + 1))).toThrow(/byte limit/)
    const lines = Array.from({ length: MAX_TRACE_LINES + 1 }, () => '{"type":"step"}').join('\n')
    expect(() => summarizeTrace(lines)).toThrow(/line limit/)
    const atLimit = `${Array.from({ length: MAX_TRACE_LINES }, () => '{"type":"step"}').join('\n')}\n`
    expect(summarizeTrace(atLimit)).toEqual({
      steps: MAX_TRACE_LINES,
      errors: 0,
      knownTokens: 0,
      unknownUsage: MAX_TRACE_LINES,
      malformedLines: 0,
      unsupportedLines: 0,
    })
  })

  it('enforces one JSONL file and its extension and byte limits', () => {
    expect(validateTraceFiles([])).toBe('count')
    expect(validateTraceFiles([{ name: 'a.jsonl', size: 1 }, { name: 'b.jsonl', size: 1 }])).toBe('count')
    expect(validateTraceFiles([{ name: 'trace.txt', size: 1 }])).toBe('type')
    expect(validateTraceFiles([{ name: 'trace.jsonl', size: MAX_TRACE_BYTES + 1 }])).toBe('size')
    expect(validateTraceFiles([{ name: 'trace.jsonl', size: -1 }])).toBe('size')
    expect(validateTraceFiles([{ name: 'TRACE.JSONL', size: MAX_TRACE_BYTES }])).toBeNull()
  })
})
