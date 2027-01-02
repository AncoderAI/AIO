import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GrokBuildCredentialStore } from '../../research/tauri-spike/cli-plugins/grok-build/credential-store'
import { isGrokBuildLoginUrl, sdkExecutionFailure } from '../../research/tauri-spike/cli-plugins/grok-build/protocol'

describe('Grok Build worker boundaries', () => {
  it('reports the SDK stage and recognized failure category without raw exception data', () => {
    const error = Object.assign(new Error('Grok Build secret in response'), {
      name: 'AuthenticationError', status: 401, code: 'credential-secret',
    })
    expect(sdkExecutionFailure('submitting the request', error)).toBe(
      'Grok Build SDK failed while submitting the request: authentication failed (HTTP 401).',
    )
    expect(sdkExecutionFailure('reading SDK events', 'secret')).toBe(
      'Grok Build SDK failed while reading SDK events: unknown SDK error.',
    )
  })

  it('keeps plain SDK errors useful without forwarding credentials, headers or stacks', () => {
    const error = Object.assign(new Error(
      '  Agent agent-123 already has active run Bearer top-secret sk-test-key headers: x-test=value\n    at sdk(secret)',
    ), { status: 409 })
    expect(sdkExecutionFailure('submitting the request', error)).toBe(
      'Grok Build SDK failed while submitting the request: Agent agent-123 already has active run [redacted] [redacted] (HTTP 409).',
    )
    expect(sdkExecutionFailure('sending', new Error('failed apiKey=private'))).toBe('Grok Build SDK failed while sending: failed.')
    expect(sdkExecutionFailure('sending', new Error('word '.repeat(500))).length).toBeLessThan(550)
  })

  it('preserves plain RunError messages and sanitizes persisted and status fallbacks', () => {
    const stage = 'waiting for the result'
    const message = 'Model not available This model provider is not supported in your region.'
    expect(sdkExecutionFailure(stage, { message: message + ' Authorization: secret', code: 'private' })).toBe(
      'Grok Build SDK failed while waiting for the result: ' + message,
    )
    expect(sdkExecutionFailure(stage, undefined, 'credential', 'Composer 2 is retired credential')).toBe(
      'Grok Build SDK failed while waiting for the result: Composer 2 is retired [redacted].',
    )
    expect(sdkExecutionFailure(stage, 'Model unavailable\nheaders: private', undefined, 'error')).toContain('Model unavailable.')
  })

  it('accepts only official HTTPS login URLs', () => {
    expect(isGrokBuildLoginUrl('https://cursor.com/loginDeepControl?challenge=example')).toBe(true)
    expect(isGrokBuildLoginUrl('https://build.grok.com/login')).toBe(true)
    for (const candidate of [
      'https://cursor.com.example.test/login',
      'https://cursor.com@example.test/login',
      'https://user@cursor.com/login',
      'https://cursor.com:444/login',
      'http://cursor.com/login',
      'javascript:alert(1)',
    ]) expect(isGrokBuildLoginUrl(candidate)).toBe(false)
  })

  it.skipIf(process.platform !== 'win32')('stores only DPAPI ciphertext at rest and clears it on logout', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'aio-grok-credentials-'))
    try {
      const store = new GrokBuildCredentialStore(fixture)
      const credential = { apiKey: 'fixture-key-never-used-for-network', email: 'fixture@example.test', userId: 17 }
      expect(await store.load()).toBeUndefined()
      await store.save(credential)
      const ciphertext = await readFile(store.file, 'utf8')
      expect(ciphertext).not.toContain(credential.apiKey)
      expect(Buffer.from(ciphertext, 'base64').includes(credential.apiKey)).toBe(false)
      expect(await new GrokBuildCredentialStore(fixture).load()).toMatchObject(credential)
      await store.clear()
      expect(await store.load()).toBeUndefined()
    } finally {
      await rm(fixture, { recursive: true, force: true })
    }
  }, 25_000)
})
