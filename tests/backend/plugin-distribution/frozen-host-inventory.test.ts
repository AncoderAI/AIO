import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  classifyHostFile, inventoryExtractedTree, inventoryFrozenHost, sha256Hex,
} from '../../../scripts/plugin-p8/inventory-frozen-host.mjs'

const tempRoots: string[] = []

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aio-plugin-p8-host-test-'))
  tempRoots.push(dir)
  return dir
}

function writeHostTree(root: string): void {
  mkdirSync(join(root, 'probe-sidecar'), { recursive: true })
  writeFileSync(join(root, 'ancoder-tauri-spike.exe'), 'exe-bytes')
  writeFileSync(join(root, 'probe-sidecar/node.exe'), 'node-bytes')
  writeFileSync(join(root, 'probe-sidecar/aio-terminal-host.exe'), 'term-bytes')
  writeFileSync(join(root, 'probe-sidecar/workbench-service.cjs'), 'service-bytes')
}

describe('P8 frozen host inventory tool', () => {
  it('classifies immutable host files and records SHA-256 without mixing mutable policy', () => {
    expect(classifyHostFile('ancoder-tauri-spike.exe').class).toBe('executable')
    expect(classifyHostFile('probe-sidecar/node.exe').class).toBe('bundled-node')
    expect(classifyHostFile('probe-sidecar/workbench-service.cjs').class).toBe('sidecar')
    const root = tempDir()
    writeHostTree(root)
    const inventory = inventoryExtractedTree(root)
    expect(inventory.missingRequired).toEqual([])
    expect(inventory.files.map(file => file.path)).toEqual([
      'ancoder-tauri-spike.exe',
      'probe-sidecar/aio-terminal-host.exe',
      'probe-sidecar/node.exe',
      'probe-sidecar/workbench-service.cjs',
    ])
    expect(inventory.files[0].sha256).toBe(sha256Hex(Buffer.from('exe-bytes')))
  })

  it('writes a blocked freeze record when packages are absent and does not claim L11', () => {
    const output = tempDir()
    const setupRoot = tempDir()
    const portableRoot = tempDir()
    writeHostTree(setupRoot)
    writeHostTree(portableRoot)
    const report = inventoryFrozenHost({
      setupRoot,
      portableRoot,
      outputDirectory: output,
    })
    expect(report.status).toBe('blocked')
    expect(report.freeze).toMatchObject({ status: 'blocked' })
    const blocked = report.blocked as { id: string, status: string }[]
    expect(blocked.map(item => item.id)).toEqual([
      'f-not-merged',
      'no-frozen-host-packages',
      'real-acl',
      'native-confirmation',
      'third-party-signature',
      'dual-package-l11',
      'sdk-release-signature',
    ])
    expect(blocked.every(item => item.status === 'blocked')).toBe(true)
    expect(report.notSubstitutedBy).toEqual(['P3b', 'P7', 'L12'])
    const index = JSON.parse(readFileSync(join(output, 'index.json'), 'utf8')) as { status: string, mutable: { externalPolicy: { status: string } } }
    expect(index.status).toBe('blocked')
    expect(index.mutable.externalPolicy.status).toBe('listed-separately')
    const format = readFileSync(join(output, 'FORMAT.txt'), 'utf8')
    expect(format).toContain('aio.plugin-p8.frozen-host-inventory.v1')
    expect(format).toContain('P3b, P7 and L12')
    expect(readFileSync(join(output, 'SHA256SUMS.txt'), 'utf8')).toBe('')
    const extracted = report.extracted as {
      setup: { missingRequired: string[], files: { path: string, sha256: string, immutable: boolean }[] }
      portable: { missingRequired: string[], files: { path: string, sha256: string }[] }
    }
    expect(extracted.setup.missingRequired).toEqual([])
    expect(extracted.portable.missingRequired).toEqual([])
    expect(extracted.setup.files.every(file => file.immutable && /^[0-9a-f]{64}$/.test(file.sha256))).toBe(true)
    expect(extracted.setup.files.find(file => file.path === 'ancoder-tauri-spike.exe')?.sha256)
      .toBe(sha256Hex(Buffer.from('exe-bytes')))
    expect(existsSync(join(output, 'setup.files.SHA256SUMS.txt'))).toBe(true)
    const setupSums = readFileSync(join(output, 'setup.files.SHA256SUMS.txt'), 'utf8')
    expect(setupSums.includes('\r')).toBe(false)
    expect(setupSums).toContain(`${sha256Hex(Buffer.from('exe-bytes'))}  ancoder-tauri-spike.exe\n`)
    expect(setupSums).toContain(`${sha256Hex(Buffer.from('node-bytes'))}  probe-sidecar/node.exe\n`)
  })
})
