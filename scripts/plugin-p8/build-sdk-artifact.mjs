#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createStoredZip, readStoredZip } from './zip.mjs'

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const sdkRoot = join(repoRoot, 'research/tauri-spike/plugin-sdk')
const contractsRoot = join(repoRoot, 'research/tauri-spike/contracts/plugins')
const vectorsPath = join(repoRoot, 'tests/backend/plugin-distribution/vectors/v1.json')
const CONTRACT_FILES = ['distribution.ts', 'packages.ts', 'static-packages.ts', 'platform-workflows.ts']
const SAMPLE_NOW = 1800000000000
const SAMPLE_PREFIX = 'AIO_plugin_acme_reader_1.0.0_any-any-none_trial'
const DEFAULT_OUT = join(tmpdir(), 'aio-plugin-p8-g', 'sdk-release')
const EVIDENCE_DIR = join(repoRoot, 'docs/record/plugin-p8/sdk-release')

/**
 * @param {Uint8Array | string} data
 * @returns {string}
 */
export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * @param {string} directory
 * @param {string} prefix
 * @param {{ name: string, path: string }[]} out
 */
function walkFiles(directory, prefix, out) {
  const names = readdirSync(directory).sort()
  for (const name of names) {
    const path = join(directory, name)
    const rel = prefix ? `${prefix}/${name}` : name
    const info = lstatSync(path)
    if (info.isSymbolicLink()) throw new Error(`Refusing symlink: ${rel}`)
    if (info.isDirectory()) walkFiles(path, rel, out)
    else if (info.isFile()) out.push({ name: rel.replaceAll('\\', '/'), path })
    else throw new Error(`Unsupported file type: ${rel}`)
  }
}

/**
 * @param {string} relativePath
 * @returns {boolean}
 */
export function isExcludedSdkPath(relativePath) {
  const normalized = relativePath.replaceAll('\\', '/')
  if (normalized === 'sample/keys' || normalized.startsWith('sample/keys/')) return true
  if (/(^|\/)TEST-ONLY-[^/]*key[^/]*$/i.test(normalized)) return true
  return false
}

/**
 * @returns {string}
 */
export function readSdkVersion() {
  const text = readFileSync(join(sdkRoot, 'types.ts'), 'utf8')
  const match = /export const SDK_VERSION = '([^']+)'/.exec(text)
  if (!match) throw new Error('SDK_VERSION is missing from plugin-sdk/types.ts')
  return match[1]
}

/**
 * @param {'trial' | 'stable'} channel
 */
export function sdkPrefix(channel) {
  return `AIO_plugin-sdk_${readSdkVersion()}_${channel}`
}

/**
 * @returns {{ name: string, bytes: Buffer, sha256: string }[]}
 */
export function collectSdkArtifactFiles() {
  /** @type {{ name: string, path: string }[]} */
  const sdkFiles = []
  walkFiles(sdkRoot, '', sdkFiles)
  /** @type {{ name: string, bytes: Buffer, sha256: string }[]} */
  const collected = []
  for (const file of sdkFiles) {
    if (isExcludedSdkPath(file.name)) continue
    const bytes = readFileSync(file.path)
    collected.push({ name: `plugin-sdk/${file.name}`, bytes, sha256: sha256Hex(bytes) })
  }
  for (const name of CONTRACT_FILES) {
    const path = join(contractsRoot, name)
    if (!existsSync(path)) throw new Error(`Missing contract file: ${name}`)
    const bytes = readFileSync(path)
    collected.push({ name: `contracts/plugins/${name}`, bytes, sha256: sha256Hex(bytes) })
  }
  if (!existsSync(vectorsPath)) throw new Error('Missing compatibility vectors v1.json')
  const vectorBytes = readFileSync(vectorsPath)
  collected.push({ name: 'vectors/v1.json', bytes: vectorBytes, sha256: sha256Hex(vectorBytes) })
  collected.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  assertNoPrivateKeys(collected)
  return collected
}

/**
 * @param {readonly { name: string, bytes: Buffer }[]} files
 */
export function assertNoPrivateKeys(files) {
  const releaseKey = JSON.parse(readFileSync(join(sdkRoot, 'sample/keys/TEST-ONLY-fixture-release-key.json'), 'utf8'))
  const policyKey = JSON.parse(readFileSync(join(sdkRoot, 'sample/keys/TEST-ONLY-fixture-policy-key.json'), 'utf8'))
  const secrets = [releaseKey.privateKey, policyKey.privateKey]
  for (const file of files) {
    if (isExcludedSdkPath(file.name.replace(/^plugin-sdk\//, '')) || file.name.includes('sample/keys/')) {
      throw new Error(`Private key path leaked into artifact: ${file.name}`)
    }
    const text = file.bytes.toString('utf8')
    for (const secret of secrets) {
      if (text.includes(secret)) throw new Error(`Fixture private key bytes leaked into ${file.name}`)
    }
    if (/"privateKey"\s*:/.test(text) && file.name.endsWith('.json')) {
      throw new Error(`JSON privateKey field leaked into ${file.name}`)
    }
  }
}

/**
 * @param {readonly { name: string, sha256: string }[]} files
 * @returns {string}
 */
export function buildFileManifest(files) {
  return files.map((file) => `${file.sha256}  ${file.name}\n`).join('')
}

/**
 * @param {string} prefix
 * @param {string} zipName
 * @param {string} zipDigest
 * @returns {string}
 */
export function buildSdkSha256Sums(prefix, zipName, zipDigest) {
  if (zipName !== `${prefix}.zip`) throw new Error('SHA256SUMS must cover the SDK zip file name')
  return `${zipDigest}  ${zipName}\n`
}

/**
 * @param {string} outputDirectory
 */
function assertSafeOutputDirectory(outputDirectory) {
  const resolved = resolve(outputDirectory)
  const repoRelative = relative(repoRoot, resolved)
  const insideRepo = repoRelative && !repoRelative.startsWith('..') && !isAbsolute(repoRelative)
  if (!insideRepo) return resolved
  const allowed = relative(join(repoRoot, 'docs/record'), resolved)
  if (allowed.startsWith('..') || isAbsolute(allowed)) {
    throw new Error('Refusing to write SDK artifacts inside the git worktree outside docs/record')
  }
  return resolved
}

/**
 * @param {string} extractRoot
 * @param {readonly { name: string, bytes: Buffer }[]} files
 */
function extractFiles(extractRoot, files) {
  mkdirSync(extractRoot, { recursive: true })
  if (readdirSync(extractRoot).length) throw new Error('Extract directory must be empty')
  for (const file of files) {
    const target = join(extractRoot, ...file.name.split('/'))
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, file.bytes)
  }
}

/**
 * @param {string} extractRoot
 * @param {readonly { name: string, sha256: string }[]} expected
 */
function verifyExtractedHashes(extractRoot, expected) {
  /** @type {{ name: string, path: string }[]} */
  const extracted = []
  walkFiles(extractRoot, '', extracted)
  const actual = extracted.map((file) => ({
    name: file.name.replaceAll('\\', '/'),
    sha256: sha256Hex(readFileSync(file.path)),
  })).sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  if (actual.length !== expected.length) throw new Error('Extracted file count does not match artifact manifest')
  for (let index = 0; index < expected.length; index++) {
    if (actual[index].name !== expected[index].name || actual[index].sha256 !== expected[index].sha256) {
      throw new Error(`Extracted hash mismatch: ${expected[index].name}`)
    }
  }
}

/**
 * @param {string} extractRoot
 * @param {string} nodeExecutable
 */
function validateSamplePackage(extractRoot, nodeExecutable) {
  const cli = join(extractRoot, 'plugin-sdk/bin/aio-plugin-sdk.mjs')
  const sample = join(extractRoot, 'plugin-sdk/sample')
  const manifest = join(sample, 'package', `${SAMPLE_PREFIX}.manifest.json`)
  const release = join(sample, 'package', `${SAMPLE_PREFIX}.release.json`)
  const signature = join(sample, 'package', `${SAMPLE_PREFIX}.sig.json`)
  const sums = join(sample, 'package', `${SAMPLE_PREFIX}.SHA256SUMS.txt`)
  const policy = join(sample, 'policy/distribution.json')
  const validate = spawnSync(nodeExecutable, [
    cli, 'validate', 'release', manifest, release, signature, policy,
    '--now', String(SAMPLE_NOW), '--source', 'lab', '--channel', 'trial', '--target', 'any-any-none',
  ], { encoding: 'utf8' })
  if (validate.status !== 0) {
    throw new Error(`Sample release validation failed: ${validate.stderr || validate.stdout}`)
  }
  const parsed = JSON.parse(validate.stdout)
  if (!parsed.ok) throw new Error('Sample release validation did not return ok')
  const verifySums = spawnSync(nodeExecutable, [
    cli, 'verify', 'sums', sums, manifest, release, signature,
  ], { encoding: 'utf8' })
  if (verifySums.status !== 0) {
    throw new Error(`Sample SHA256SUMS verification failed: ${verifySums.stderr || verifySums.stdout}`)
  }
  return { validate: parsed, sums: JSON.parse(verifySums.stdout) }
}

/**
 * @param {{
 *   outputDirectory?: string
 *   channel?: 'trial' | 'stable'
 *   selfCheck?: boolean
 *   nodeExecutable?: string
 *   evidenceDirectory?: string | null
 * }} [options]
 */
export function buildSdkArtifact(options = {}) {
  const channel = options.channel ?? 'trial'
  if (channel !== 'trial' && channel !== 'stable') throw new Error('channel must be trial or stable')
  const outputDirectory = assertSafeOutputDirectory(options.outputDirectory ?? DEFAULT_OUT)
  const nodeExecutable = options.nodeExecutable ?? process.execPath
  const prefix = sdkPrefix(channel)
  const zipName = `${prefix}.zip`
  const files = collectSdkArtifactFiles()
  const zip = createStoredZip(files.map((file) => ({ name: file.name, bytes: file.bytes })))
  const zipDigest = sha256Hex(zip)
  const sums = buildSdkSha256Sums(prefix, zipName, zipDigest)
  const fileManifest = buildFileManifest(files)

  mkdirSync(outputDirectory, { recursive: true })
  const zipPath = join(outputDirectory, zipName)
  const sumsPath = join(outputDirectory, `${prefix}.SHA256SUMS.txt`)
  const filesPath = join(outputDirectory, `${prefix}.files.SHA256SUMS.txt`)
  writeFileSync(zipPath, zip)
  writeFileSync(sumsPath, sums)
  writeFileSync(filesPath, fileManifest)

  /** @type {Record<string, unknown>} */
  const report = {
    schema: 'aio.plugin-p8.sdk-artifact.v1',
    prefix,
    sdkVersion: readSdkVersion(),
    channel,
    zipName,
    zipPath,
    zipBytes: zip.length,
    zipSha256: zipDigest,
    sumsPath,
    fileCount: files.length,
    excluded: ['plugin-sdk/sample/keys/**', 'TEST-ONLY fixture private keys'],
    signedDescriptor: {
      status: 'blocked',
      reason: 'No real SDK release key, root authorization, or protected management channel; fixture keys are not used as production signatures',
      missing: [`${prefix}.sdk.json`, `${prefix}.sdk.sig.json`],
    },
    files: files.map((file) => ({ name: file.name, sha256: file.sha256, bytes: file.bytes.length })),
  }

  if (options.selfCheck !== false) {
    const extractRoot = mkdtempSync(join(tmpdir(), 'aio-plugin-p8-sdk-extract-'))
    try {
      const roundTrip = readStoredZip(readFileSync(zipPath))
      if (roundTrip.length !== files.length) throw new Error('ZIP round-trip file count mismatch')
      extractFiles(extractRoot, roundTrip)
      verifyExtractedHashes(extractRoot, files)
      const zipAgain = sha256Hex(readFileSync(zipPath))
      if (zipAgain !== zipDigest) throw new Error('ZIP digest changed after write')
      const sumsText = readFileSync(sumsPath, 'utf8')
      if (sumsText !== sums) throw new Error('SHA256SUMS content mismatch')
      if (sumsText !== `${zipAgain}  ${zipName}\n`) throw new Error('SHA256SUMS does not match recomputed ZIP digest')
      const sample = validateSamplePackage(extractRoot, nodeExecutable)
      report.selfCheck = {
        status: 'passed',
        extractRoot,
        extractedFiles: files.length,
        sampleValidate: sample.validate.ok === true,
        sampleSums: sample.sums.ok === true,
        nodeExecutable,
        nodeVersion: process.version,
      }
    } finally {
      rmSync(extractRoot, { recursive: true, force: true })
    }
  }

  const evidenceDirectory = options.evidenceDirectory === undefined ? EVIDENCE_DIR : options.evidenceDirectory
  if (evidenceDirectory) {
    mkdirSync(evidenceDirectory, { recursive: true })
    copyFileSync(sumsPath, join(evidenceDirectory, `${prefix}.SHA256SUMS.txt`))
    copyFileSync(filesPath, join(evidenceDirectory, `${prefix}.files.SHA256SUMS.txt`))
    writeFileSync(join(evidenceDirectory, 'index.json'), `${JSON.stringify(report, null, 2)}\n`)
  }
  writeFileSync(join(outputDirectory, 'index.json'), `${JSON.stringify(report, null, 2)}\n`)
  return report
}

function parseArgs(argv) {
  /** @type {{ outputDirectory?: string, channel?: 'trial' | 'stable', selfCheck?: boolean }} */
  const options = {}
  for (let index = 0; index < argv.length; index++) {
    const item = argv[index]
    if (item === '--out') options.outputDirectory = argv[++index]
    else if (item === '--channel') {
      const channel = argv[++index]
      if (channel !== 'trial' && channel !== 'stable') throw new Error('Invalid --channel')
      options.channel = channel
    } else if (item === '--no-self-check') options.selfCheck = false
    else throw new Error(`Unknown argument: ${item}`)
  }
  return options
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const report = buildSdkArtifact(parseArgs(process.argv.slice(2)))
    process.stdout.write(`${JSON.stringify({
      ok: true,
      prefix: report.prefix,
      zipPath: report.zipPath,
      zipSha256: report.zipSha256,
      zipBytes: report.zipBytes,
      selfCheck: report.selfCheck ?? null,
    }, null, 2)}\n`)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
