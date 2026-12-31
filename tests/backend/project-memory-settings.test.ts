import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { memorySettings, recordMemoryUsage } from '../../research/tauri-spike/project-memory/project-memory-settings'

let home: string
let db: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aio-memory-settings-'))
  db = join(home, 'data', 'memory.sqlite')
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const defaults = {
  enabled: true,
  managerBudget: 500,
  botBudget: 200,
  strategy: 'relevant',
  turns: 0,
  totalTokens: 0,
  lastTokens: 0,
}
const config = { enabled: false, managerBudget: 0, botBudget: 2000, strategy: 'recent' }
const configure = { action: 'configure', ...config }
const read = (id = 'a') => memorySettings(db, id, { action: 'settings' })

it('persists settings and usage separately for exact project IDs and database files', () => {
  expect(read()).toEqual(defaults)
  expect(memorySettings(db, 'a', configure)).toEqual({ ...defaults, ...config })
  const id = "A' OR 1=1 --"
  recordMemoryUsage(db, id, 9)
  expect(read(id)).toEqual({ ...defaults, turns: 1, totalTokens: 9, lastTokens: 9 })
  expect(read('A')).toEqual(defaults)
  expect(read()).toEqual({ ...defaults, ...config })
  expect(memorySettings(join(home, 'other.sqlite'), 'a', { action: 'settings' })).toEqual(defaults)
})

it('counts only positive injections and preserves counters across configuration changes', () => {
  const bytes = Buffer.byteLength('记忆🌍', 'utf8')
  recordMemoryUsage(db, 'a', bytes)
  const settings = { enabled: true, managerBudget: 2000, botBudget: 0, strategy: 'relevant' }
  expect(memorySettings(db, 'a', { action: 'configure', ...settings })).toEqual({
    ...settings,
    turns: 1,
    totalTokens: bytes,
    lastTokens: bytes,
  })
  recordMemoryUsage(db, 'a', 3)
  recordMemoryUsage(db, 'a', 0)
  const usage = { turns: 2, totalTokens: bytes + 3, lastTokens: 3 }
  expect(read()).toEqual({ ...settings, ...usage })
  expect(memorySettings(db, 'a', configure)).toEqual({ ...config, ...usage })
  expect(read()).toEqual({ ...config, ...usage })
})

it('rejects unexpected fields, incomplete configuration and coercion without changing saved data', () => {
  const saved = memorySettings(db, 'a', configure)
  const invalid: Record<string, unknown>[] = [
    {},
    { action: 'toString' },
    { action: 'settings', enabled: false },
    { ...configure, turns: 1 },
    { ...configure, enabled: 1 },
    { ...configure, enabled: 'false' },
    { ...configure, strategy: 'Recent' },
  ]
  for (const field of Object.keys(config)) {
    const partial: Record<string, unknown> = { ...configure }
    delete partial[field]
    invalid.push(partial)
  }
  for (const value of [-1, 2001, 1.5, NaN, Infinity, '500', false, null, undefined]) {
    invalid.push({ ...configure, managerBudget: value }, { ...configure, botBudget: value })
  }
  for (const data of invalid) expect(() => memorySettings(db, 'a', data)).toThrow(TypeError)
  expect(read()).toEqual(saved)
})

it('rejects invalid project IDs on both paths', () => {
  for (const id of ['', '  ', 'a\0b', '\ud800', 'x'.repeat(513)]) {
    expect(() => memorySettings(db, id, configure)).toThrow(/projectId/)
    expect(() => recordMemoryUsage(db, id, 1)).toThrow(/projectId/)
  }
})

it('rejects invalid usage and rolls back an overflowing increment', () => {
  for (const tokens of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '3']) {
    expect(() => recordMemoryUsage(db, 'a', tokens as number)).toThrow(/tokens/)
  }
  expect(read()).toEqual(defaults)
  recordMemoryUsage(db, 'a', Number.MAX_SAFE_INTEGER)
  const saved = read()
  expect(() => recordMemoryUsage(db, 'a', 1)).toThrow()
  expect(read()).toEqual(saved)
})
