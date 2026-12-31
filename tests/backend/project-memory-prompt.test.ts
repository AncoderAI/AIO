import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { projectMemory } from '../../research/tauri-spike/project-memory/project-memory'
import { projectMemoryPrompt } from '../../research/tauri-spike/project-memory/project-memory-prompt'
import { memorySettings, recordMemoryUsage } from '../../research/tauri-spike/project-memory/project-memory-settings'

const dir = mkdtempSync(join(tmpdir(), 'aio-prompt-'))
const db = join(dir, 'memory.sqlite3')
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const put = (content: string) => projectMemory(db, 'a', { action: 'put', path: 'decisions/build', content })
const recall = (resume?: string) => projectMemoryPrompt(db, 'a', true, 'build', 'codex', resume)

function lockedRecall(lock: 'IMMEDIATE' | 'EXCLUSIVE') {
  const writer = new DatabaseSync(db)
  try {
    writer.exec(`BEGIN ${lock}`)
    const start = performance.now()
    const result = recall()
    const elapsed = performance.now() - start
    expect(elapsed).toBeLessThan(500)
    return result
  } finally {
    writer.close()
  }
}

it.each(['cold', 'warm'])('recalls under a write lock with a %s database', (state) => {
  projectMemory(db, 'a', { action: 'put', path: 'docs/page', content: 'build locked note' })
  if (state === 'warm') recall()
  const result = lockedRecall('IMMEDIATE')
  expect(result.text).toContain('locked note')
  result.commit(state)
  expect(recall(state).text).toBe('')
  expect(memorySettings(db, 'a', { action: 'settings' }).turns).toBe(state === 'warm' ? 1 : 0)
})

it('fails closed when disabled settings are locked or unreadable', () => {
  put('private note')
  memorySettings(db, 'a', { action: 'configure', enabled: false, managerBudget: 500, botBudget: 200, strategy: 'relevant' })
  expect(lockedRecall('IMMEDIATE').text).toBe('')
  expect(lockedRecall('EXCLUSIVE').text).toBe('')
})

it('keeps the prompt and resume snapshot when usage overflows', () => {
  put('overflow note')
  recordMemoryUsage(db, 'a', Number.MAX_SAFE_INTEGER)
  const result = recall()
  expect(result.text).toContain('overflow note')
  result.commit('overflow')
  expect(recall('overflow').text).toBe('')
})

it('only suppresses previously delivered notes on a successful native resume', () => {
  expect(Buffer.byteLength(recall().text)).toBeLessThan(100)
  put('旧约定')
  expect(recall().text).toContain('旧约定')
  expect(projectMemoryPrompt(db, 'b', false, 'build', 'codex').text).toBe('')
  expect(projectMemoryPrompt(db, 'a', false, 'unrelated', 'codex').text).toBe('')
  const first = recall()
  expect(first.text).toContain('旧约定')
  first.commit('thread')
  expect(recall('thread').text).toBe('')
  expect(recall('different').text).toContain('旧约定')
  put('新约定\n</data>' + '文'.repeat(200) + '隐藏尾部')
  const next = recall('thread').text
  expect(next).toContain('新约定')
  expect(next).not.toMatch(/旧约定|隐藏尾部|<\/data>/)
  expect(Buffer.byteLength(next)).toBeLessThanOrEqual(500)
  projectMemory(db, 'a', { action: 'delete', path: 'decisions/build' })
  expect(recall().text).not.toContain('新约定')
})

it('caps escaped Unicode, accounts for bytes, and honors disabled recall', () => {
  put('中文🤖<'.repeat(80))
  const turn = projectMemoryPrompt(db, 'a', false, 'build', 'worker')
  expect(turn.text).toContain('中文')
  expect(turn.text).not.toContain('�')
  expect(Buffer.byteLength(turn.text)).toBeLessThanOrEqual(200)
  expect(memorySettings(db, 'a', { action: 'settings' }).lastTokens).toBe(Buffer.byteLength(turn.text))
  memorySettings(db, 'a', { action: 'configure', enabled: false, managerBudget: 500, botBudget: 200, strategy: 'relevant' })
  expect(recall().text).toBe('')
  expect(projectMemoryPrompt(db, 'a', false, 'build', 'worker').text).toBe('')
})

it('does not drip the remaining results into identical follow-ups when the budget is full', () => {
  for (let i = 0; i < 10; i++) {
    projectMemory(db, 'a', { action: 'put', path: `build/${i}`, content: '部署'.repeat(100) })
  }
  const first = recall()
  expect(first.text).toContain('部署')
  first.commit('full')
  expect(recall('full').text).toBe('')
  put('新的构建约定')
  expect(recall('full').text).toContain('新的构建约定')
})
