import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { basename } from 'node:path'
import { parseTestSigningKey } from './sign'
import { strictJsonBytes, strictJsonText, isRecord, isSafeInteger } from './strict'
import {
  CHANNELS, MAX_JSON_BYTES, type Channel, type ReleaseValidationOptions, type SdkResult, type SdkTrust,
  type Target,
} from './types'
import { packRelease, packSdk } from './pack'
import { parsePolicySnapshot, validatePolicyFile, validateReleaseGroup } from './validate'
import { verifySdkDirectory } from './verify'
import { verifySha256Sums } from './checksums'

export interface CliIo {
  stdout?: (text: string) => void
  stderr?: (text: string) => void
}

function parseArgs(argv: string[]): { positionals: string[]; options: Record<string, string> } {
  const positionals: string[] = []
  const options: Record<string, string> = {}
  for (let index = 0; index < argv.length; index++) {
    const item = argv[index]
    if (item.startsWith('--')) {
      const eq = item.indexOf('=')
      if (eq > 2) {
        options[item.slice(2, eq)] = item.slice(eq + 1)
      } else {
        const value = argv[index + 1]
        if (value === undefined) throw new Error(`Missing value for ${item}`)
        options[item.slice(2)] = value
        index++
      }
    } else {
      positionals.push(item)
    }
  }
  return { positionals, options }
}

function numberOption(options: Record<string, string>, name: string): number {
  const value = Number(options[name])
  if (!isSafeInteger(value)) throw new Error(`Invalid --${name}`)
  return value
}

function readBytes(path: string | undefined, max = MAX_JSON_BYTES): Buffer {
  if (!path) throw new Error('Missing file argument')
  const link = lstatSync(path)
  if (!link.isFile() || link.isSymbolicLink()) throw new Error(`Not a regular file: ${path}`)
  let fd: number | undefined
  try {
    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
    fd = openSync(path, constants.O_RDONLY | noFollow)
    const info = fstatSync(fd)
    if (!info.isFile() || info.isSymbolicLink() || info.dev !== link.dev || info.ino !== link.ino) {
      throw new Error(`Not a regular file: ${path}`)
    }
    if (info.size > max) throw new Error(`File is too large: ${path}`)
    const bytes = Buffer.allocUnsafe(info.size)
    let offset = 0
    while (offset < bytes.byteLength) {
      const count = readSync(fd, bytes, offset, bytes.byteLength - offset, null)
      if (count <= 0) throw new Error(`Cannot read file: ${path}`)
      offset += count
    }
    const extra = Buffer.allocUnsafe(1)
    if (readSync(fd, extra, 0, 1, null) > 0) throw new Error(`File is too large: ${path}`)
    return bytes
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close failures after read completes.
      }
    }
  }
}

function parseTargetOption(raw: string | undefined): Target {
  const parts = raw?.split('-') ?? []
  if (parts.length !== 3 || parts.some(part => !part)) throw new Error('Invalid --target')
  return { os: parts[0], arch: parts[1], abi: parts[2] } as Target
}

function parseJsonOption(raw: string | undefined): unknown {
  if (!raw) throw new Error('Missing JSON option')
  const text = raw.startsWith('@') ? Buffer.from(readBytes(raw.slice(1))).toString('utf8') : raw
  const parsed = strictJsonText(text)
  if (!parsed.ok) throw new Error(parsed.message)
  return parsed.value
}

function parseChannel(raw: string | undefined): Channel {
  const value = CHANNELS.find(channel => channel === raw)
  if (!value) throw new Error('Invalid --channel')
  return value
}

function parseRange(raw: string | undefined): { min: number; max: number } {
  const [min, max, extra] = (raw ?? '').split('-')
  if (extra !== undefined || !min || !max) throw new Error('Invalid --host-api')
  return { min: Number(min), max: Number(max) }
}

function report<T>(result: SdkResult<T>, io: CliIo): number {
  if (result.ok) {
    io.stdout?.(`${JSON.stringify({ ok: true, value: result.value })}\n`)
    return 0
  }
  io.stderr?.(`${JSON.stringify({ ok: false, code: result.code, message: result.message })}\n`)
  return 1
}

function runValidate(positionals: string[], options: Record<string, string>, io: CliIo): number {
  const [kind, ...rest] = positionals
  if (kind === 'policy') {
    const [policyPath, sigPath] = rest
    const now = numberOption(options, 'now')
    const key = readBytes(options.key, 4096).toString('utf8').trim()
    const result = validatePolicyFile(readBytes(policyPath), readBytes(sigPath), {
      now, publicKey: key, keyId: options['key-id'], delegationDigest: options.delegation, domain: options.domain,
    })
    return report(result, io)
  }
  if (kind === 'release') {
    const [manifestPath, releasePath, sigPath, policyPath] = rest
    const now = numberOption(options, 'now')
    const policy = parsePolicySnapshot(readBytes(policyPath))
    if (!policy.ok) return report(policy, io)
    const expected: NonNullable<ReleaseValidationOptions['expected']> = {
      sourceId: options.source, publisher: options.publisher, id: options.id, version: options.version,
      channel: options.channel ? parseChannel(options.channel) : undefined,
      target: options.target ? parseTargetOption(options.target) : undefined,
      releaseDigest: options['release-digest'],
    }
    const result = validateReleaseGroup({
      manifest: readBytes(manifestPath), release: readBytes(releasePath), signature: readBytes(sigPath),
    }, { now, policy: policy.value, expected })
    return report(result, io)
  }
  throw new Error('Expected validate release|policy')
}

function runPack(positionals: string[], options: Record<string, string>, io: CliIo): number {
  const [inputDirectory, outputDirectory] = positionals
  const key = parseTestSigningKey(readBytes(options.key, 4096))
  if (!key.ok) return report(key, io)
  const result = packRelease({
    inputDirectory,
    outputDirectory,
    sourceId: options.source,
    channel: parseChannel(options.channel),
    target: parseTargetOption(options.target),
    signingKey: key.value,
    issuedAt: numberOption(options, 'issued-at'),
    expiresAt: numberOption(options, 'expires-at'),
    hostApiRange: parseRange(options['host-api']),
    interfaces: parseJsonOption(options.interfaces) as never,
    extensions: options.extensions ? parseJsonOption(options.extensions) as Record<string, unknown> : {},
    sdkVersion: options['sdk-version'],
  })
  if (!result.ok) return report(result, io)
  return report({
    ok: true,
    value: {
      prefix: result.value.prefix, files: result.value.files.map(file => file.name),
      releaseDigest: result.value.releaseDigest, checksums: result.value.checksums,
    },
  }, io)
}

function runPackSdk(positionals: string[], options: Record<string, string>, io: CliIo): number {
  const [zipPath, outputDirectory] = positionals
  const key = parseTestSigningKey(readBytes(options.key, 4096))
  if (!key.ok) return report(key, io)
  const result = packSdk({
    outputDirectory,
    zipBytes: readBytes(zipPath, 512 * 1024 * 1024),
    sdkVersion: options['sdk-version'],
    channel: parseChannel(options.channel),
    signingKey: key.value,
    delegationDigest: options.delegation,
    issuedAt: numberOption(options, 'issued-at'),
    expiresAt: numberOption(options, 'expires-at'),
  })
  if (!result.ok) return report(result, io)
  return report({
    ok: true,
    value: { prefix: result.value.prefix, filename: result.value.filename, files: result.value.files.map(file => file.name) },
  }, io)
}

function runVerify(positionals: string[], options: Record<string, string>, io: CliIo): number {
  const [kind, ...rest] = positionals
  if (kind === 'sdk') {
    const [directory, prefix] = rest
    const trustJson = strictJsonBytes(readBytes(options.trust))
    if (!trustJson.ok) return report(trustJson, io)
    if (!isRecord(trustJson.value.value)) return report({ ok: false, code: 'invalid', message: 'Invalid trust file' }, io)
    return report(verifySdkDirectory(directory, prefix, trustJson.value.value as unknown as SdkTrust), io)
  }
  if (kind === 'sums') {
    const [sumsPath, ...filePaths] = rest
    const files = filePaths.map(path => ({ name: basename(path), bytes: readBytes(path, 512 * 1024 * 1024) }))
    return report(verifySha256Sums(readBytes(sumsPath), files, { exact: true }), io)
  }
  throw new Error('Expected verify sdk|sums')
}

export function runCli(argv: string[], io: CliIo = {}): number {
  const stdout = io.stdout ?? ((text: string) => process.stdout.write(text))
  const stderr = io.stderr ?? ((text: string) => process.stderr.write(text))
  try {
    const { positionals, options } = parseArgs(argv)
    const [command, ...rest] = positionals
    if (command === 'validate') return runValidate(rest, options, { stdout, stderr })
    if (command === 'pack') return runPack(rest, options, { stdout, stderr })
    if (command === 'pack-sdk') return runPackSdk(rest, options, { stdout, stderr })
    if (command === 'verify') return runVerify(rest, options, { stdout, stderr })
    throw new Error('Unknown command; expected validate, pack, pack-sdk or verify')
  } catch (error) {
    stderr(`${JSON.stringify({ ok: false, code: 'invalid', message: error instanceof Error ? error.message : 'CLI failed' })}\n`)
    return 1
  }
}
