import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { parsePackage } from '../../../research/tauri-spike/contracts/plugins/packages'
import { openPackages, packageDigest } from '../../../research/tauri-spike/platform/plugins/packages'
import { createTracePilot, MAX_TRACE_BYTES, MAX_TRACE_LINE_LENGTH, MAX_TRACE_LINES, manifest, summarizeTrace, traceDigest } from './trace'

const secret = 'SYNTHETIC-SECRET-PAYLOAD-DO-NOT-ECHO'
const sample = [
  JSON.stringify({ type: 'step', prompt: secret, usage: { inputTokens: 12, outputTokens: 3 } }),
  JSON.stringify({ type: 'step', usage: { input_tokens: 0, output_tokens: 0 } }),
  JSON.stringify({ type: 'step', text: secret }),
  JSON.stringify({ type: 'error', message: secret, usage: { inputTokens: 5, outputTokens: 2 } }),
  JSON.stringify({ type: 'error', usage: { inputTokens: 10 } }),
  `{broken ${secret}`,
  '',
  JSON.stringify([secret]),
  JSON.stringify({ type: secret }),
  JSON.stringify({ type: 'step', usage: { inputTokens: -1, outputTokens: 2 } }),
  JSON.stringify({ type: 'step', usage: { inputTokens: 1.5, outputTokens: 2 } }),
  JSON.stringify({ type: 'step', usage: { inputTokens: '5', outputTokens: 2 } }),
  JSON.stringify({ type: 'step', usage: { total_tokens: 7 } }),
].join('\n')

it('summarizes steps, errors and only known tokens without echoing input text', () => {
  const summary = summarizeTrace(sample)
  expect(summary).toEqual({ steps: 7, errors: 2, knownTokens: 29, unknownUsage: 5, malformedLines: 3 })
  expect(JSON.stringify(summary)).not.toContain(secret)
  expect(summary).not.toHaveProperty('message')
})

it('accepts UTF-8 bytes, BOM and CRLF, and treats oversized lines and damaged records as malformed', () => {
  const valid = `\uFEFF${JSON.stringify({ type: 'step', usage: { inputTokens: 1, outputTokens: 2 } })}\r\n`
  const bytes = new TextEncoder().encode(valid)
  expect(summarizeTrace(bytes)).toEqual({ steps: 1, errors: 0, knownTokens: 3, unknownUsage: 0, malformedLines: 0 })
  expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf])

  const longLine = JSON.stringify({ type: 'step', text: 'x'.repeat(MAX_TRACE_LINE_LENGTH) })
  expect(longLine.length).toBeGreaterThan(MAX_TRACE_LINE_LENGTH)
  expect(summarizeTrace(`${valid}${longLine}\r\n{`)).toEqual({ steps: 1, errors: 0, knownTokens: 3, unknownUsage: 0, malformedLines: 2 })
  expect(summarizeTrace('')).toEqual({ steps: 0, errors: 0, knownTokens: 0, unknownUsage: 0, malformedLines: 0 })
})

it('rejects invalid and oversized bounded inputs', () => {
  expect(() => summarizeTrace(42 as never)).toThrow(/text or bytes/)
  expect(() => summarizeTrace(new Uint8Array([0xff]))).toThrow(/UTF-8/)
  expect(() => summarizeTrace(' '.repeat(MAX_TRACE_BYTES + 1))).toThrow(/byte limit/)
  expect(() => summarizeTrace(new Uint8Array(MAX_TRACE_BYTES + 1))).toThrow(/byte limit/)
  const lines = Array.from({ length: MAX_TRACE_LINES + 1 }, () => '{"type":"step"}').join('\n')
  expect(() => summarizeTrace(lines)).toThrow(/line limit/)
  const atLimit = `${Array.from({ length: MAX_TRACE_LINES }, () => '{"type":"step"}').join('\n')}\n`
  expect(summarizeTrace(atLimit)).toEqual({ steps: MAX_TRACE_LINES, errors: 0, knownTokens: 0, unknownUsage: MAX_TRACE_LINES, malformedLines: 0 })
})

it('exports a valid static manifest with the unique pilot-trace package id', () => {
  const parsed = parsePackage(manifest)
  expect(parsed.publisher).toBe('aio')
  expect(parsed.id).toBe('pilot-trace')
  expect(parsed.contributions).toHaveLength(1)
  expect(parsed.contributions[0]).toMatchObject({
    id: 'summary',
    kind: 'skill',
    entry: 'trace.summarize',
    activation: 'manual',
    permissions: [],
    provides: [],
    requires: [],
    optional: [],
  })
  expect(packageDigest(manifest)).toBe(traceDigest)
})

it('requires a real SQLite project binding for every call across bind, isolation, unbind and reinstall', () => {
  const db = new DatabaseSync(':memory:')
  try {
    expect(() => openPackages(db, new Set()).apply('alpha', { bind: [manifest] })).toThrow(/Untrusted/)
    const store = openPackages(db, new Set([traceDigest]))
    const pilot = createTracePilot(store)
    const expected = summarizeTrace(sample)

    expect(() => pilot.run(' ', sample)).toThrow(/Invalid key/)
    expect(() => pilot.run('alpha', sample)).toThrow(/not bound/)
    expect(store.preview('alpha', { bind: [manifest] }).packages.map((item) => item.digest)).toEqual([traceDigest])
    expect(store.installed()).toEqual([])
    expect(() => pilot.run('alpha', sample)).toThrow(/not bound/)

    store.apply('alpha', { bind: [manifest] })
    expect(pilot.run('alpha', sample)).toEqual(expected)
    expect(() => pilot.run('beta', sample)).toThrow(/not bound/)

    store.apply('beta', { bind: [manifest] })
    expect(pilot.run('beta', sample)).toEqual(expected)
    expect(pilot.run('alpha', sample)).toEqual(expected)

    const first = store.installed().find((ticket) => ticket.digest === traceDigest)
    expect(first).toBeDefined()
    store.hold(first!, 'lease')
    expect(() => store.apply('beta', { unbind: [traceDigest] })).toThrow(/held/)
    expect(pilot.run('beta', sample)).toEqual(expected)
    store.release(first!, 'lease')

    store.apply('alpha', { unbind: [traceDigest] })
    expect(() => pilot.run('alpha', sample)).toThrow(/not bound/)
    expect(pilot.run('beta', sample)).toEqual(expected)

    store.apply('beta', { unbind: [traceDigest] })
    expect(store.collect(first!)).toBe(true)
    expect(store.installed()).toEqual([])
    expect(() => pilot.run('beta', sample)).toThrow(/not bound/)

    const reinstalled = store.install(manifest)
    expect(reinstalled.generation).not.toBe(first!.generation)
    expect(store.collect(first!)).toBe(false)
    expect(() => pilot.run('alpha', sample)).toThrow(/not bound/)
    store.apply('alpha', { bind: [manifest] })
    expect(pilot.run('alpha', sample)).toEqual(expected)
    expect(store.collect(reinstalled)).toBe(false)
  } finally {
    db.close()
  }
})

it('rejects a read-only catalog before reading project data', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const store = openPackages(db, new Set([traceDigest]))
    const pilot = createTracePilot(store)
    store.apply('alpha', { bind: [manifest] })
    expect(store.readOnly).toBe(false)
    expect(pilot.run('alpha', sample)).toEqual(summarizeTrace(sample))

    db.exec('UPDATE catalog SET format=2')
    expect(store.readOnly).toBe(true)
    const project = vi.spyOn(store, 'project')
    expect(() => pilot.run('alpha', sample)).toThrow(/read-only/i)
    expect(project).not.toHaveBeenCalled()
    project.mockRestore()
  } finally {
    db.close()
  }
})
