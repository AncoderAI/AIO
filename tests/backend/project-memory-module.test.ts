import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { projectMemory } from '../../research/tauri-spike/project-memory/project-memory'
import {
  manageProjectMemory,
  memorySettings,
  prepareMemory,
} from '../../research/tauri-spike/project-memory/project-memory-module'

it('keeps UI, Project Bot and Markdown sync on one versioned project memory store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aio-memory-integration-'))
  const db = join(dir, 'project-memory.sqlite3')
  const page = 'decisions/build'
  try {
    await manageProjectMemory(db, 'alpha', {
      action: 'put',
      path: page,
      content: '界面写入',
      expectedVersion: 0,
    })
    const botRead = await manageProjectMemory(db, 'alpha', { action: 'read', path: page })
    expect(botRead).toMatchObject({ content: '界面写入', version: 1 })

    await manageProjectMemory(db, 'alpha', {
      action: 'put',
      path: page,
      content: 'Bot 更新',
      expectedVersion: 1,
    })
    const uiRead = await manageProjectMemory(db, 'alpha', { action: 'read', path: page })
    expect(uiRead).toMatchObject({ content: 'Bot 更新', version: 2 })
    expect(await manageProjectMemory(db, 'alpha', { action: 'list', offset: 0 })).toMatchObject({
      items: [{ path: page, excerpt: 'Bot 更新' }],
    })

    await expect(manageProjectMemory(db, 'alpha', {
      action: 'put', path: page, content: '过期覆盖', expectedVersion: 1,
    })).rejects.toThrow(/conflict/)
    expect(await manageProjectMemory(db, 'alpha', { action: 'read', path: page })).toMatchObject({
      content: 'Bot 更新', version: 2,
    })

    await manageProjectMemory(db, 'alpha', {
      action: 'restore', path: page, version: 1, expectedVersion: 2,
    })
    expect(await manageProjectMemory(db, 'alpha', { action: 'read', path: page })).toMatchObject({
      content: '界面写入', version: 3,
    })

    const { directory } = await manageProjectMemory(db, 'alpha', { action: 'sync' }) as { directory: string }
    writeFileSync(join(directory, 'decisions', 'build.md'), '文件更新')
    await manageProjectMemory(db, 'alpha', { action: 'sync' })
    expect(await manageProjectMemory(db, 'alpha', { action: 'read', path: page })).toMatchObject({
      content: '文件更新', version: 4,
    })
    await expect(manageProjectMemory(db, 'beta', { action: 'read', path: page })).rejects.toThrow(/not found/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('shares project settings with prompt recall and honors disabled and minimal budgets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aio-memory-policy-'))
  const db = join(dir, 'project-memory.sqlite3')
  const history = async () => ({ list: async () => [], read: async () => ({ messages: [] }) })
  try {
    await manageProjectMemory(db, 'alpha', {
      action: 'put', path: 'rules/build', content: 'alpha-only-build-rule', expectedVersion: 0,
    })
    memorySettings(db, 'alpha', {
      action: 'configure', enabled: false, managerBudget: 500, botBudget: 200, strategy: 'relevant',
    })
    expect((await prepareMemory(db, 'alpha', 'build', 'manager', undefined, history, () => {})).text).toBe('')

    memorySettings(db, 'alpha', {
      action: 'configure', enabled: true, managerBudget: 180, botBudget: 0, strategy: 'relevant',
    })
    const manager = await prepareMemory(db, 'alpha', 'build', 'manager', undefined, history, () => {})
    expect(manager.text).toContain('alpha-only')
    expect(Buffer.byteLength(manager.text)).toBeLessThanOrEqual(180)
    expect((await prepareMemory(db, 'alpha', 'build', 'worker', undefined, undefined, () => {})).text).toBe('')
    expect((await prepareMemory(db, 'beta', 'build', 'manager', undefined, history, () => {})).text)
      .not.toContain('alpha-only')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('builds the engine and worker as one versioned module and reopens the existing database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aio-memory-build-'))
  try {
    const db = join(dir, 'project-memory.sqlite3')
    projectMemory(db, 'a', { action: 'put', path: 'core/test', content: '旧版本' })
    execFileSync(process.execPath, ['research/tauri-spike/build-memory.mjs', dir])
    const file = join(dir, 'project-memory.cjs')
    const hash = createHash('sha256').update(readFileSync(file)).digest('hex')
    expect(readFileSync(join(dir, 'SHA256SUMS-memory.txt'), 'utf8').trim()).toBe(`${hash}  project-memory.cjs`)
    execFileSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict')
      const fs = require('node:fs')
      const engine = require('./project-memory.cjs')
      assert.equal(engine.apiVersion, 1)
      const db = process.argv[1]
      const run = (action, args = {}) => engine.manageProjectMemory(db, 'a', {action, ...args})
      ;(async () => {
        const path = 'core/test'
        const old = await run('read', {path})
        assert.equal(old.content, '旧版本')
        const {directory} = await run('sync')
        fs.writeFileSync(directory + '/core/test.md', '新版本')
        await run('sync')
        assert.equal((await run('read', {path})).content, '新版本')
        assert.equal((await run('history', {path})).items[1].content, old.content)
        const result = await engine.prepareMemory(db, 'a', 'test', 'thread', undefined, undefined, console.error)
        assert.ok(result.text.includes('新版本'))
      })().catch(error => { console.error(error); process.exitCode = 1 })
    `, db], { cwd: dir, timeout: 30_000 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 45_000)
