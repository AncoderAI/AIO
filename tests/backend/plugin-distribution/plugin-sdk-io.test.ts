import {
  constants, Dir, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync,
  rmSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  MAX_JSON_BYTES, MAX_JSON_CHARS, MAX_KEY_FILE_BYTES, packRelease, parseTestSigningKey,
  readSdkFiles, runCli,
  type PackReleaseOptions, type SdkResult, type TestSigningKey,
} from '../../../research/tauri-spike/plugin-sdk/index'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, openSync: vi.fn(fs.openSync), readSync: vi.fn(fs.readSync) }
})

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

function finalLink(target: string, path: string) {
  try {
    symlinkSync(target, path, 'file')
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    // Unprivileged Windows hosts still exercise a real final reparse point.
    symlinkSync(tempDir(), path, 'junction')
  }
  expect(lstatSync(path).isSymbolicLink()).toBe(true)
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
    vi.mocked(readSync).mockClear()
    const packed = failed(packRelease(packOptions(input, output)))
    expect(readSync).not.toHaveBeenCalled()
    expect(packed.code).toBe('too_large')
    expect(existsSync(output)).toBe(false)

    const sdk = join(root, 'sdk')
    mkdirSync(sdk)
    writeFileSync(join(sdk, `${PREFIX}.zip`), 'zip')
    const descriptorPath = join(sdk, `${PREFIX}.sdk.json`)
    writeFileSync(descriptorPath, '{}')
    truncateSync(descriptorPath, MAX_JSON_BYTES + 1)
    vi.mocked(readSync).mockClear()
    const files = failed(readSdkFiles(sdk, PREFIX))
    expect(readSync).toHaveBeenCalledTimes(2) // ZIP and EOF only
    expect(files.code).toBe('too_large')

    const keyPath = join(root, 'key.txt')
    writeFileSync(keyPath, 'x')
    const policyPath = join(root, 'policy.json')
    writeFileSync(policyPath, '{}')
    truncateSync(policyPath, MAX_JSON_BYTES + 1)
    const logs: string[] = []
    vi.mocked(readSync).mockClear()
    const code = runCli([
      'validate', 'policy', policyPath, policyPath, '--key', keyPath, '--now', String(NOW),
    ], { stdout: text => logs.push(text), stderr: text => logs.push(text) })
    expect(readSync).toHaveBeenCalledTimes(2) // Key and EOF only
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
    finalLink(target, join(linkInput, 'manifest.json'))
    expect(failed(packRelease(packOptions(linkInput, join(root, 'output-link')))).code).toBe('invalid')

    const realInput = join(root, 'real-input')
    mkdirSync(realInput)
    writeFileSync(join(realInput, 'manifest.json'), MANIFEST)
    const directoryLink = join(root, 'input-link')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    symlinkSync(realInput, directoryLink, linkType)
    expect(failed(packRelease(packOptions(directoryLink, join(root, 'output-dir-link')))).code).toBe('invalid')

    const sdk = join(root, 'sdk')
    mkdirSync(sdk)
    mkdirSync(join(sdk, `${PREFIX}.zip`))
    expect(failed(readSdkFiles(sdk, PREFIX)).code).toBe('invalid')

    const fileSdk = join(root, 'file-sdk')
    mkdirSync(fileSdk)
    finalLink(target, join(fileSdk, `${PREFIX}.zip`))
    expect(failed(readSdkFiles(fileSdk, PREFIX)).code).toBe('invalid')

    const sdkLink = join(root, 'sdk-link')
    symlinkSync(sdk, sdkLink, linkType)
    expect(failed(readSdkFiles(sdkLink, PREFIX)).code).toBe('invalid')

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

  it('rejects an ancestor junction at all three entry points before reading', () => {
    const root = tempDir()
    const real = join(root, 'real')
    const alias = join(root, 'alias')
    mkdirSync(join(real, 'nested'), { recursive: true })
    writeFileSync(join(real, 'nested', 'manifest.json'), MANIFEST)
    symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir')
    expect(lstatSync(alias).isSymbolicLink()).toBe(true)
    const nested = join(alias, 'nested')
    vi.mocked(readSync).mockClear()
    expect(failed(packRelease(packOptions(nested, join(root, 'out')))).code).toBe('invalid')
    expect(failed(readSdkFiles(nested, PREFIX)).code).toBe('invalid')
    expect(failed(readSdkFiles(join(real, 'nested', 'manifest.json', 'child'), PREFIX)).code).toBe('invalid')
    const logs: string[] = []
    expect(runCli(['verify', 'sums', join(nested, 'manifest.json')], {
      stderr: text => logs.push(text),
    })).toBe(1)
    expect(cliJson(logs).message).toContain('Not a regular file')
    expect(readSync).not.toHaveBeenCalled()
  })

  it('honors the Windows directory reparse flag independently of lstat', () => {
    if (process.platform !== 'win32') {
      expect(constants.O_NOFOLLOW).toBeGreaterThan(0)
      return
    }
    const root = tempDir()
    const name = `${PREFIX}.zip`
    writeFileSync(join(root, name), 'zip')
    expect(lstatSync(join(root, name)).isFile()).toBe(true)
    const next = Dir.prototype.readSync
    const enumeration = vi.spyOn(Dir.prototype, 'readSync').mockImplementation(function (this: Dir) {
      const entry = next.call(this)
      if (entry?.name === name) entry.isSymbolicLink = () => true
      return entry
    })
    try {
      vi.mocked(openSync).mockClear()
      expect(failed(readSdkFiles(root, PREFIX)).code).toBe('invalid')
      expect(openSync).not.toHaveBeenCalled()
    } finally {
      enumeration.mockRestore()
    }
  })

  it('rejects non-regular devices without opening them', () => {
    const logs: string[] = []
    vi.mocked(openSync).mockClear()
    const device = process.platform === 'win32' ? join(tempDir(), 'NUL') : '/dev/null'
    expect(runCli(['verify', 'sums', device], { stderr: text => logs.push(text) })).toBe(1)
    expect(cliJson(logs).code).toBe('invalid')
    expect(openSync).not.toHaveBeenCalled()
  })

  it('rejects a same-size replacement before reading the opened file', async () => {
    const original = await vi.importActual<typeof import('node:fs')>('node:fs')
    const root = tempDir()
    const path = join(root, `${PREFIX}.zip`)
    writeFileSync(path, 'abc')
    vi.mocked(readSync).mockClear()
    vi.mocked(openSync).mockImplementationOnce((file, flags) => {
      renameSync(path, join(root, 'old'))
      writeFileSync(path, 'def')
      return original.openSync(file, flags)
    })
    expect(failed(readSdkFiles(root, PREFIX)).code).toBe('invalid')
    expect(readSync).not.toHaveBeenCalled()
  })

  it('rejects an ancestor replaced with a junction to the same file at open', async () => {
    const original = await vi.importActual<typeof import('node:fs')>('node:fs')
    const root = tempDir()
    const input = join(root, 'input')
    const moved = join(root, 'moved')
    mkdirSync(input)
    writeFileSync(join(input, 'manifest.json'), MANIFEST)
    vi.mocked(openSync).mockImplementationOnce((file, flags) => {
      renameSync(input, moved)
      symlinkSync(moved, input, process.platform === 'win32' ? 'junction' : 'dir')
      return original.openSync(file, flags)
    })
    vi.mocked(readSync).mockClear()
    expect(failed(packRelease(packOptions(input, join(root, 'out')))).code).toBe('invalid')
    expect(lstatSync(input).isSymbolicLink()).toBe(true)
    expect(readSync).not.toHaveBeenCalled()
  })

  it('discards data if the path changes during a read', async () => {
    const original = await vi.importActual<typeof import('node:fs')>('node:fs')
    const root = tempDir()
    const path = join(root, `${PREFIX}.zip`)
    writeFileSync(path, 'abc')
    vi.mocked(readSync).mockImplementationOnce((...args: Parameters<typeof readSync>) => {
      const count = original.readSync(...args)
      renameSync(path, join(root, 'old'))
      writeFileSync(path, 'def')
      return count
    })
    expect(failed(readSdkFiles(root, PREFIX)).code).toBe('invalid')
    expect(existsSync(join(root, 'old'))).toBe(true)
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
