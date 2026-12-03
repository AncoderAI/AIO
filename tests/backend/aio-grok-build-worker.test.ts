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
    expect(sdkExecutionFailure('reading SDK events', new Error('secret'))).toBe(
      'Grok Build SDK failed while reading SDK events: unknown SDK error.',
    )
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
