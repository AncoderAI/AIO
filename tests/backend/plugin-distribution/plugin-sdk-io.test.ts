import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import {
  MAX_JSON_BYTES, MAX_JSON_CHARS, MAX_KEY_FILE_BYTES, packRelease, parseTestSigningKey,
  readSdkFiles, runCli,
  type PackReleaseOptions, type SdkResult, type TestSigningKey,
} from '../../../research/tauri-spike/plugin-sdk/index'

const sdkDir = fileURLToPath(new URL('../../../research/tauri-spike/plugin-sdk/', import.meta.url))
const NOW = 1800000000000
const ISSUED = 1799999995000
const EXPIRES = 1800172800000
const PREFIX = 'AIO_plugin-sdk_1.0.0_trial'
const MANIFEST = '{"publisher":"acme","id":"reader","version":"1.0.0","hostApi":1,"contributions":[{"id":"panel","kind":"panel","entry":"Example","activation":"manual","permissions":[],"provides":[],"requires":[],"optional":[{"name":"theme","version":1}]}]}'
const INTERFACES = { panel: { methods: { openPanel: [1] }, events: { changed: [1] } } }
const tempRoots: string[] = []

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aio-plugin-sdk-io-'))
  tempRoots.push(dir)
  return dir
}

function value<T>(result: SdkResult<T>): T {
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`)
  return result.value
}

function failed<T>(result: SdkResult<T>) {
  if (result.ok) throw new Error('Expected failure')
  return result
}

function isUnsupportedLink(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'ENOSYS' || error.code === 'EINVAL')
}

function trySymlink(target: string, path: string, type: 'file' | 'dir' | 'junction'): boolean {
  try {
    symlinkSync(target, path, type)
    return true
  } catch (error) {
    if (isUnsupportedLink(error)) return false
    throw error
  }
}

const releaseKey: TestSigningKey = value(parseTestSigningKey(
  readFileSync(join(sdkDir, 'sample/keys/TEST-ONLY-fixture-release-key.json')),
))

function packOptions(inputDirectory: string, outputDirectory: string): PackReleaseOptions {
  return {
    inputDirectory,
    outputDirectory,
    sourceId: 'lab',
    channel: 'trial',
    target: { os: 'any', arch: 'any', abi: 'none' },
    signingKey: releaseKey,
    issuedAt: ISSUED,
    expiresAt: EXPIRES,
    hostApiRange: { min: 1, max: 2 },
    interfaces: INTERFACES,
    extensions: {},
    critical: [],
    sdkVersion: '1.0.0',
  }
}

function cliJson(logs: string[]): Record<string, unknown> {
  const line = logs[logs.length - 1]
  if (!line) throw new Error('Expected CLI output')
  return JSON.parse(line) as Record<string, unknown>
}

describe('plugin SDK bounded file IO', () => {
  it('rejects over-limit files by size before reading their contents', () => {
    const root = tempDir()
    const input = join(root, 'input')
    const output = join(root, 'output')
    mkdirSync(input)
    const manifestPath = join(input, 'manifest.json')
    writeFileSync(manifestPath, MANIFEST)
    truncateSync(manifestPath, MAX_JSON_BYTES + 1)
    const packed = failed(packRelease(packOptions(input, output)))
    expect(packed.code).toBe('too_large')
    expect(existsSync(output)).toBe(false)

    const sdk = join(root, 'sdk')
    mkdirSync(sdk)
    writeFileSync(join(sdk, `${PREFIX}.zip`), 'zip')
    const descriptorPath = join(sdk, `${PREFIX}.sdk.json`)
    writeFileSync(descriptorPath, '{}')
    truncateSync(descriptorPath, MAX_JSON_BYTES + 1)
    const files = failed(readSdkFiles(sdk, PREFIX))
    expect(files.code).toBe('too_large')

    const keyPath = join(root, 'key.txt')
    writeFileSync(keyPath, 'x')
    const policyPath = join(root, 'policy.json')
    writeFileSync(policyPath, '{}')
    truncateSync(policyPath, MAX_JSON_BYTES + 1)
    const logs: string[] = []
    const code = runCli([
      'validate', 'policy', policyPath, policyPath, '--key', keyPath, '--now', String(NOW),
    ], { stdout: text => logs.push(text), stderr: text => logs.push(text) })
    expect(code).toBe(1)
    const reply = cliJson(logs)
    expect(reply.code).toBe('invalid')
    expect(String(reply.message)).toContain(`File is too large: ${policyPath}`)
  })

  it('rejects symbolic links, junctions, directories and non-regular files', () => {
    const root = tempDir()
    const input = join(root, 'input')
    mkdirSync(input)
    mkdirSync(join(input, 'manifest.json'))
    expect(failed(packRelease(packOptions(input, join(root, 'output-dir')))).code).toBe('invalid')

    const target = join(root, 'target.json')
    writeFileSync(target, MANIFEST)
    const linkInput = join(root, 'link-input')
    mkdirSync(linkInput)
    if (trySymlink(target, join(linkInput, 'manifest.json'), 'file')) {
      expect(failed(packRelease(packOptions(linkInput, join(root, 'output-link')))).code).toBe('invalid')
    }

    const realInput = join(root, 'real-input')
    mkdirSync(realInput)
    writeFileSync(join(realInput, 'manifest.json'), MANIFEST)
    const directoryLink = join(root, 'input-link')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    if (trySymlink(realInput, directoryLink, linkType)) {
      expect(failed(packRelease(packOptions(directoryLink, join(root, 'output-dir-link')))).code).toBe('invalid')
    }

    const sdk = join(root, 'sdk')
    mkdirSync(sdk)
    mkdirSync(join(sdk, `${PREFIX}.zip`))
    expect(failed(readSdkFiles(sdk, PREFIX)).code).toBe('invalid')

    const fileSdk = join(root, 'file-sdk')
    mkdirSync(fileSdk)
    if (trySymlink(target, join(fileSdk, `${PREFIX}.zip`), 'file')) {
      expect(failed(readSdkFiles(fileSdk, PREFIX)).code).toBe('invalid')
    }

    const sdkLink = join(root, 'sdk-link')
    if (trySymlink(sdk, sdkLink, linkType)) {
      expect(failed(readSdkFiles(sdkLink, PREFIX)).code).toBe('invalid')
    }

    const keyPath = join(root, 'key.txt')
    writeFileSync(keyPath, 'x')
    const logs: string[] = []
    const code = runCli([
      'validate', 'policy', sdk, sdk, '--key', keyPath, '--now', String(NOW),
    ], { stdout: text => logs.push(text), stderr: text => logs.push(text) })
    expect(code).toBe(1)
    const reply = cliJson(logs)
    expect(reply.code).toBe('invalid')
    expect(String(reply.message)).toContain('Not a regular file')
  })

  it('walks the same handle for type, size and bounded reads and accepts exact legal boundaries', () => {
    const root = tempDir()
    const input = join(root, 'input')
    const output = join(root, 'output')
    mkdirSync(input)
    const padding = MAX_JSON_CHARS - Buffer.byteLength(MANIFEST, 'utf8')
    const paddedManifest = Buffer.concat([Buffer.from(MANIFEST, 'utf8'), Buffer.alloc(padding, 0x20)])
    expect(paddedManifest.byteLength).toBe(MAX_JSON_CHARS)
    writeFileSync(join(input, 'manifest.json'), paddedManifest)
    const packed = value(packRelease(packOptions(input, output)))
    expect(packed.manifest.id).toBe('reader')
    const manifestFile = packed.files.find(file => file.name === `${packed.prefix}.manifest.json`)
    expect(manifestFile && Buffer.from(manifestFile.bytes)).toEqual(paddedManifest)

    const sampleKey = readFileSync(join(sdkDir, 'sample/keys/TEST-ONLY-fixture-release-key.json'), 'utf8').trimEnd()
    const paddedKey = Buffer.concat([
      Buffer.from(sampleKey, 'utf8'),
      Buffer.alloc(MAX_KEY_FILE_BYTES - Buffer.byteLength(sampleKey, 'utf8'), 0x20),
    ])
    expect(paddedKey.byteLength).toBe(MAX_KEY_FILE_BYTES)
    const keyPath = join(root, 'padded-key.json')
    writeFileSync(keyPath, paddedKey)
    const cliOutput = join(root, 'cli-output')
    const logs: string[] = []
    const code = runCli([
      'pack', join(sdkDir, 'sample/input'), cliOutput, '--source', 'lab', '--channel', 'trial',
      '--target', 'any-any-none', '--key', keyPath, '--issued-at', String(ISSUED), '--expires-at', String(EXPIRES),
      '--host-api', '1-2', '--interfaces', JSON.stringify(INTERFACES),
    ], { stdout: text => logs.push(text), stderr: text => logs.push(text) })
    expect(code).toBe(0)
    expect(cliJson(logs).ok).toBe(true)
    expect(existsSync(join(cliOutput, `${packed.prefix}.manifest.json`))).toBe(true)

    const sdk = join(root, 'sdk')
    mkdirSync(sdk)
    const files = [
      [`${PREFIX}.zip`, Buffer.from('zip-bytes')],
      [`${PREFIX}.sdk.json`, Buffer.from('{}')],
      [`${PREFIX}.sdk.sig.json`, Buffer.from('{}')],
      [`${PREFIX}.SHA256SUMS.txt`, Buffer.from('sums')],
    ] as const
    for (const [name, bytes] of files) writeFileSync(join(sdk, name), bytes)
    const read = value(readSdkFiles(sdk, PREFIX))
    expect(Buffer.from(read.zip)).toEqual(files[0][1])
    expect(Buffer.from(read.descriptor)).toEqual(files[1][1])
    expect(Buffer.from(read.signature)).toEqual(files[2][1])
    expect(Buffer.from(read.sums)).toEqual(files[3][1])
  })
})
