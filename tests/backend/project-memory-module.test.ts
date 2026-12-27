import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { projectMemory } from '../../research/tauri-spike/project-memory'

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
