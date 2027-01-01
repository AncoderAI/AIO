import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import {
  assertNoPrivateKeys, buildSdkArtifact, collectSdkArtifactFiles, isExcludedSdkPath, sha256Hex,
} from '../../../scripts/plugin-p8/build-sdk-artifact.mjs'
import { createStoredZip, readStoredZip } from '../../../scripts/plugin-p8/zip.mjs'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const builder = join(repoRoot, 'scripts/plugin-p8/build-sdk-artifact.mjs')
const tempRoots: string[] = []

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aio-plugin-p8-sdk-test-'))
  tempRoots.push(dir)
  return dir
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

describe('P8 independent SDK artifact', () => {
  it('excludes fixture private keys and keeps a deterministic zip plus reviewable checksums', () => {
    expect(isExcludedSdkPath('sample/keys/TEST-ONLY-fixture-release-key.json')).toBe(true)
    const files = collectSdkArtifactFiles()
    expect(files.some(file => file.name.includes('sample/keys/'))).toBe(false)
    expect(files.some(file => file.name === 'plugin-sdk/bin/aio-plugin-sdk.mjs')).toBe(true)
    expect(files.some(file => file.name === 'contracts/plugins/distribution.ts')).toBe(true)
    expect(files.some(file => file.name === 'vectors/v1.json')).toBe(true)
    assertNoPrivateKeys(files)

    const first = createStoredZip(files.map(file => ({ name: file.name, bytes: file.bytes })))
    const second = createStoredZip(files.map(file => ({ name: file.name, bytes: file.bytes })))
    expect(digest(first)).toBe(digest(second))
    const extracted = readStoredZip(first)
    expect(extracted.map(file => file.name)).toEqual(files.map(file => file.name))
    for (const file of extracted) {
      const expected = files.find(entry => entry.name === file.name)
      expect(expected).toBeDefined()
      expect(digest(file.bytes)).toBe(expected?.sha256)
      expect(file.bytes.equals(expected!.bytes)).toBe(true)
    }
  })

  it('builds the named trial zip, SHA256SUMS and extracted sample validation', () => {
    const output = tempDir()
    const report = buildSdkArtifact({
      outputDirectory: output,
      channel: 'trial',
      evidenceDirectory: null,
      nodeExecutable: process.execPath,
    })
    expect(report.prefix).toBe('AIO_plugin-sdk_1.0.0_trial')
    expect(report.zipName).toBe('AIO_plugin-sdk_1.0.0_trial.zip')
    const zip = readFileSync(join(output, 'AIO_plugin-sdk_1.0.0_trial.zip'))
    expect(sha256Hex(zip)).toBe(report.zipSha256)
    const sums = readFileSync(join(output, 'AIO_plugin-sdk_1.0.0_trial.SHA256SUMS.txt'), 'utf8')
    expect(sums).toBe(`${report.zipSha256}  AIO_plugin-sdk_1.0.0_trial.zip\n`)
    expect(sums.includes('\r')).toBe(false)
    const zipFiles = readStoredZip(zip)
    expect(zipFiles.some(file => file.name.includes('sample/keys/'))).toBe(false)
    const releaseKey = JSON.parse(readFileSync(join(repoRoot, 'research/tauri-spike/plugin-sdk/sample/keys/TEST-ONLY-fixture-release-key.json'), 'utf8')) as { privateKey: string }
    const policyKey = JSON.parse(readFileSync(join(repoRoot, 'research/tauri-spike/plugin-sdk/sample/keys/TEST-ONLY-fixture-policy-key.json'), 'utf8')) as { privateKey: string }
    for (const file of zipFiles) {
      const text = file.bytes.toString('utf8')
      expect(text.includes(releaseKey.privateKey), file.name).toBe(false)
      expect(text.includes(policyKey.privateKey), file.name).toBe(false)
    }
    const fileManifest = readFileSync(join(output, 'AIO_plugin-sdk_1.0.0_trial.files.SHA256SUMS.txt'), 'utf8')
    for (const line of fileManifest.trimEnd().split('\n')) {
      const match = /^([0-9a-f]{64})  ([A-Za-z0-9._+/-]+)$/.exec(line)
      expect(match).toBeTruthy()
      const entry = zipFiles.find(file => file.name === match?.[2])
      expect(entry).toBeDefined()
      expect(digest(entry!.bytes)).toBe(match?.[1])
    }
    expect(report.selfCheck).toMatchObject({ status: 'passed', sampleValidate: true, sampleSums: true })
    expect(report.signedDescriptor).toMatchObject({ status: 'blocked' })
  })

  it('runs the builder CLI and writes only to the requested temp directory', () => {
    const output = tempDir()
    const result = spawnSync(process.execPath, [builder, '--out', output, '--channel', 'trial'], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    const parsed = JSON.parse(result.stdout) as { ok: boolean, zipSha256: string, zipPath: string }
    expect(parsed.ok).toBe(true)
    expect(digest(readFileSync(parsed.zipPath))).toBe(parsed.zipSha256)
  })

  it('extracts the zip into an empty directory and runs the sample with bin/aio-plugin-sdk.mjs', () => {
    const output = tempDir()
    const report = buildSdkArtifact({
      outputDirectory: output,
      channel: 'trial',
      evidenceDirectory: null,
      selfCheck: false,
      nodeExecutable: process.execPath,
    })
    const extractRoot = tempDir()
    expect(readdirSync(extractRoot)).toEqual([])
    const zipFiles = readStoredZip(readFileSync(join(output, report.zipName as string)))
    expect(zipFiles.some(file => file.name.includes('sample/keys/'))).toBe(false)
    for (const file of zipFiles) {
      const target = join(extractRoot, ...file.name.split('/'))
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, file.bytes)
    }
    const prefix = 'AIO_plugin_acme_reader_1.0.0_any-any-none_trial'
    const cli = join(extractRoot, 'plugin-sdk/bin/aio-plugin-sdk.mjs')
    const sample = join(extractRoot, 'plugin-sdk/sample')
    const validate = spawnSync(process.execPath, [
      cli, 'validate', 'release',
      join(sample, 'package', `${prefix}.manifest.json`),
      join(sample, 'package', `${prefix}.release.json`),
      join(sample, 'package', `${prefix}.sig.json`),
      join(sample, 'policy/distribution.json'),
      '--now', '1800000000000', '--source', 'lab', '--channel', 'trial', '--target', 'any-any-none',
    ], { encoding: 'utf8' })
    expect(validate.status, validate.stderr).toBe(0)
    expect(JSON.parse(validate.stdout)).toMatchObject({ ok: true })
    const sums = spawnSync(process.execPath, [
      cli, 'verify', 'sums',
      join(sample, 'package', `${prefix}.SHA256SUMS.txt`),
      join(sample, 'package', `${prefix}.manifest.json`),
      join(sample, 'package', `${prefix}.release.json`),
      join(sample, 'package', `${prefix}.sig.json`),
    ], { encoding: 'utf8' })
    expect(sums.status, sums.stderr).toBe(0)
    expect(JSON.parse(sums.stdout)).toMatchObject({ ok: true })
  })
})
