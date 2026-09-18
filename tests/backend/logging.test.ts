import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openLogger, redact, type AppLogger } from '../../electron/main/logging'

const dirs: string[] = []
const loggers: AppLogger[] = []

afterEach(() => {
  for (const logger of loggers.splice(0)) logger.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ancoderwork-logging-'))
  dirs.push(dir)
  return dir
}

function makeLogger(options: Partial<Parameters<typeof openLogger>[0]> = {}): AppLogger {
  const logger = openLogger({ directory: temp(), ...options })
  loggers.push(logger)
  return logger
}

describe('redact', () => {
  it('redacts bearer tokens', () => {
    expect(redact('Authorization header: Bearer sk-ant-abc123DEF456ghi789')).not.toContain('sk-ant-abc123DEF456ghi789')
    expect(redact('sent Bearer eyJhbGciOiJIUzI1NiJ9.abc.def to the relay')).toContain('[REDACTED]')
  })

  it('redacts OpenAI/Anthropic-style provider keys', () => {
    expect(redact('key=sk-proj-abcdefghijklmnopqrstuvwxyz')).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz')
    expect(redact('key=sk-ant-api03-abcdefghijklmnop')).not.toContain('sk-ant-api03-abcdefghijklmnop')
  })

  it('redacts GitHub tokens', () => {
    expect(redact('token ghp_abcdefghijklmnopqrstuvwxyz0123456789')).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789')
    expect(redact('token github_pat_abcdefghijklmnopqrstuvwx_0123456789')).not.toContain('github_pat_abcdefghijklmnopqrstuvwx_0123456789')
  })

  it('redacts key=value and key: value secret assignments while keeping the key name', () => {
    const redacted = redact('api_key=abcdef123456 token: "my-secret-token-value" password=hunter2hunter2')
    expect(redacted).toContain('api_key=[REDACTED]')
    expect(redacted).toContain('token: [REDACTED]')
    expect(redacted).toContain('password=[REDACTED]')
    expect(redacted).not.toContain('hunter2hunter2')
  })

  it('strips URL userinfo credentials but keeps the rest of the URL', () => {
    const redacted = redact('proxy at https://user:s3cr3tpass@relay.example.com/v1/chat')
    expect(redacted).not.toContain('user:s3cr3tpass')
    expect(redacted).toContain('https://[REDACTED]@relay.example.com/v1/chat')
  })

  it('redacts long opaque hex/base64 runs but leaves short identifiers and hyphenated UUIDs alone', () => {
    const longHex = 'f'.repeat(64)
    const redacted = redact(`checksum ${longHex} for runtime d290f1ee-6c54-4b01-90e6-d701748f0851`)
    expect(redacted).not.toContain(longHex)
    expect(redacted).toContain('d290f1ee-6c54-4b01-90e6-d701748f0851')
  })

  it('keeps filesystem paths readable: they are the context that makes a log worth reading', () => {
    const path = '/var/folders/pd/0q2q4fd57nl1syv9vh92sbkr0000gn/T/ancoderwork/project/src/components'
    expect(redact(`cwd ${path}`)).toBe(`cwd ${path}`)
    expect(redact('executable /usr/local/lib/node_modules/someverylongpackagename/bin/cli')).toContain('/bin/cli')
  })

  it('replaces the user home directory with a tilde', () => {
    const home = homedir()
    if (!home) return
    expect(redact(`session file at ${home}/Library/session.jsonl`)).toBe('session file at ~/Library/session.jsonl')
  })
})

describe('openLogger', () => {
  it('writes bounded, formatted lines to disk and honors the configured level', async () => {
    const logger = makeLogger({ level: 'info' })
    logger.debug('dropped debug line')
    logger.info('hello world', { count: 3 })
    logger.warn('careful')
    logger.error('boom')
    await logger.flush()

    const files = logger.files()
    expect(files.length).toBe(1)
    const content = readFileSync(files[0].path, 'utf8')
    expect(content).not.toContain('dropped debug line')
    expect(content).toContain('INFO app: hello world {"count":3}')
    expect(content).toContain('WARN app: careful')
    expect(content).toContain('ERROR app: boom')
  })

  it('scopes child loggers and nests grandchildren', async () => {
    const logger = makeLogger()
    logger.child('agent-rpc').info('runtime spawned')
    logger.child('agent-rpc').child('stderr').debug('should be dropped at info level')
    await logger.flush()

    const content = readFileSync(logger.files()[0].path, 'utf8')
    expect(content).toContain('agent-rpc: runtime spawned')
    expect(content).not.toContain('agent-rpc:stderr')
  })

  it('redacts secrets before they are written, in both message and detail', async () => {
    const logger = makeLogger({ level: 'debug' })
    logger.error('upstream call failed', { authorization: 'Bearer sk-ant-abc123abc123abc123' })
    await logger.flush()

    const content = readFileSync(logger.files()[0].path, 'utf8')
    expect(content).not.toContain('sk-ant-abc123abc123abc123')
    expect(content).toContain('[REDACTED]')
  })

  it('truncates an oversized message and detail rather than growing without bound', async () => {
    const logger = makeLogger()
    // Space-separated words (no run of 32+ opaque characters) so the length
    // assertion below tests truncation, not the long-opaque-secret redaction.
    const words = 'lorem ipsum dolor sit amet '.repeat(400)
    logger.error(words, { blob: words })
    await logger.flush()

    const content = readFileSync(logger.files()[0].path, 'utf8')
    expect(content).toContain('…[truncated]')
    expect(Buffer.byteLength(content, 'utf8')).toBeLessThan(words.length)
  })

  it('rotates the live file once it would exceed the size budget, keeping a bounded number of generations', async () => {
    const directory = temp()
    const logger = openLogger({ directory, level: 'debug' })
    loggers.push(logger)
    // A single message is bounded to 2 KiB, so a batch of writes is queued
    // (fast, no I/O) before each flush; the batch itself is large enough to
    // push the live file over the 2 MiB rotation threshold on every round.
    // Space-separated so the long-opaque-secret redaction does not collapse it.
    const chunk = 'x '.repeat(1_000)
    for (let round = 0; round < 6; round += 1) {
      for (let i = 0; i < 1_100; i += 1) logger.info(chunk)
      await logger.flush()
    }
    const files = readdirSync(directory).filter((name) => /^ancoderwork(\.\d+)?\.log$/.test(name))
    expect(files).toContain('ancoderwork.log')
    expect(files.length).toBe(5)
    expect(files).not.toContain('ancoderwork.5.log')
  }, 20_000)

  it('flushSync writes pending records synchronously for crash and shutdown paths', () => {
    const directory = temp()
    const logger = openLogger({ directory })
    loggers.push(logger)
    logger.error('fatal during shutdown')
    logger.flushSync()

    const path = join(directory, 'ancoderwork.log')
    expect(existsSync(path)).toBe(true)
    expect(readFileSync(path, 'utf8')).toContain('fatal during shutdown')
  })

  it('keeps a bounded in-memory tail available via recentRecords even before a flush lands', () => {
    const logger = makeLogger()
    logger.info('still pending')
    const records = logger.recentRecords()
    expect(records.at(-1)?.message).toBe('still pending')
  })

  it('respects ANCODER_LOG_LEVEL when no explicit level is given', async () => {
    const original = process.env.ANCODER_LOG_LEVEL
    process.env.ANCODER_LOG_LEVEL = 'debug'
    try {
      const logger = makeLogger()
      logger.debug('now visible')
      await logger.flush()
      expect(readFileSync(logger.files()[0].path, 'utf8')).toContain('now visible')
    } finally {
      if (original === undefined) delete process.env.ANCODER_LOG_LEVEL
      else process.env.ANCODER_LOG_LEVEL = original
    }
  })
})
