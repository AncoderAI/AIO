import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const script = resolve('research/tauri-spike/upgrade-memory.ps1')
const header = '// AIO project-memory API 1 version '
const original = `${header}1.0.0\nmodule.exports = {}\n`
const candidate = `${header}2.3.4\r\nrequire('node:fs').writeFileSync('executed', 'yes')\n// 中文`
const digest = (data: string) => createHash('sha256').update(data).digest('hex')
const read = (file: string) => readFileSync(file, 'utf8')

describe.skipIf(process.platform !== 'win32')(
  'Windows PowerShell memory upgrade',
  { timeout: 50000 },
  () => {
    let root: string
    let sidecar: string
    let source: string
    let target: string
    let backup: string
    let workbench: string

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'aio memory [test] '))
      sidecar = join(root, 'probe-sidecar')
      mkdirSync(sidecar)
      workbench = join(sidecar, 'workbench-service.cjs')
      target = join(sidecar, 'project-memory.cjs')
      backup = `${target}.bak`
      source = join(root, 'project-memory.cjs')
      writeFileSync(workbench, 'untouched')
      writeFileSync(target, original)
      writeFileSync(source, candidate)
    })

    afterEach(() => {
      rmSync(root, { recursive: true, force: true })
    })

    function run(...args: string[]) {
      const result = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          script,
          '-SidecarDirectory',
          sidecar,
          ...args,
        ],
        { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 15000 },
      )
      if (result.error) throw result.error
      return result
    }

    function upgrade(data = candidate) {
      return run('-ModulePath', source, '-Sha256', digest(data))
    }

    it('replaces only the module, backs up the latest version and rolls back', () => {
      const first = upgrade()
      expect(first.status, first.stderr).toBe(0)
      expect(read(backup)).toBe(original)
      expect(read(target)).toBe(candidate)
      writeFileSync(source, original)
      const second = upgrade(original)
      expect(second.status, second.stderr).toBe(0)
      expect(read(backup)).toBe(candidate)
      expect(read(target)).toBe(original)
      const rollback = run('-Rollback')
      expect(rollback.status, rollback.stderr).toBe(0)
      expect(read(target)).toBe(candidate)
      expect(read(backup)).toBe(candidate)
      expect(read(workbench)).toBe('untouched')
      expect(readdirSync(root).sort()).toEqual(['probe-sidecar', 'project-memory.cjs'])
      expect(readdirSync(sidecar).sort()).toEqual([
        'project-memory.cjs',
        'project-memory.cjs.bak',
        'workbench-service.cjs',
      ])
    })

    it.each([
      ['wrong digest', candidate, original],
      ['incompatible API', candidate.replace('API 1', 'API 10')],
      ['non-ASCII prefix', `\uFEFF${candidate}`],
      ['later header', `// other\n${candidate}`],
      ['invalid version', `${header}1.0.0 extra\n`],
    ])('preserves installed files on %s', (_, data, hashed = data) => {
      writeFileSync(source, data)
      writeFileSync(backup, original)
      expect(upgrade(hashed).status).toBe(1)
      expect(read(target)).toBe(original)
      expect(read(backup)).toBe(original)
    })

    it('requires an installed workbench and module', () => {
      rmSync(workbench)
      expect(upgrade().status).toBe(1)
      expect(read(target)).toBe(original)
      writeFileSync(workbench, 'untouched')
      rmSync(target)
      expect(upgrade().status).toBe(1)
      expect(readdirSync(sidecar)).toEqual(['workbench-service.cjs'])
    })

    it('keeps the last backup if the installed module is incompatible', () => {
      const incompatible = original.replace('API 1', 'API 2')
      writeFileSync(target, incompatible)
      writeFileSync(backup, original)
      expect(upgrade().status).toBe(1)
      expect(read(target)).toBe(incompatible)
      expect(read(backup)).toBe(original)
    })

    it('rejects missing and incompatible backups', () => {
      expect(run('-Rollback').status).toBe(1)
      writeFileSync(backup, candidate.replace('API 1', 'API 2'))
      expect(run('-Rollback').status).toBe(1)
      expect(read(target)).toBe(original)
    })

    it('rejects a junction above the sidecar', () => {
      const alias = join(root, 'alias')
      symlinkSync(root, alias, 'junction')
      sidecar = join(alias, 'probe-sidecar')
      expect(upgrade().status).toBe(1)
      expect(read(target)).toBe(original)
    })

    it('rejects a hard-linked backup for upgrade and rollback', () => {
      const outside = join(root, 'outside')
      writeFileSync(outside, candidate)
      linkSync(outside, backup)
      expect(upgrade().status).toBe(1)
      expect(run('-Rollback').status).toBe(1)
      expect(read(target)).toBe(original)
      expect(read(outside)).toBe(candidate)
    })
  },
)
