import { describe, expect, it } from 'vitest'
import { detectSystemProxy, parseWindowsProxyServer, systemProxyEnvironment } from '../../research/tauri-spike/platform/system-proxy'

const registry = (values: Record<string, string>) => (name: string) => values[name] ?? ''

describe('Windows system proxy bridge', () => {
  it('parses a shared host and port for both protocols', () => {
    expect(parseWindowsProxyServer('127.0.0.1:7897')).toEqual({ http: '127.0.0.1:7897', https: '127.0.0.1:7897' })
  })

  it('parses per-scheme entries', () => {
    expect(parseWindowsProxyServer('http=127.0.0.1:8080;https=127.0.0.1:8443')).toEqual({
      http: '127.0.0.1:8080',
      https: '127.0.0.1:8443',
    })
  })

  it('ignores schemes the CLIs cannot use', () => {
    expect(parseWindowsProxyServer('socks=127.0.0.1:1080')).toBeUndefined()
  })

  it('exports a normalized environment for an enabled system proxy', () => {
    expect(detectSystemProxy({
      platform: 'win32',
      env: {},
      query: registry({ ProxyEnable: '0x1', ProxyServer: '127.0.0.1:7897' }),
    })).toEqual({
      HTTP_PROXY: 'http://127.0.0.1:7897',
      HTTPS_PROXY: 'http://127.0.0.1:7897',
      NO_PROXY: 'localhost,127.0.0.1,::1',
    })
  })

  it('stays out of the way when disabled, already configured, or not Windows', () => {
    expect(detectSystemProxy({ platform: 'win32', env: {}, query: registry({ ProxyEnable: '0x0', ProxyServer: '127.0.0.1:7897' }) })).toBeUndefined()
    expect(detectSystemProxy({
      platform: 'win32',
      env: { HTTPS_PROXY: 'http://corp:8080' },
      query: registry({ ProxyEnable: '0x1', ProxyServer: '127.0.0.1:7897' }),
    })).toBeUndefined()
    expect(detectSystemProxy({ platform: 'darwin', env: {}, query: registry({ ProxyEnable: '0x1', ProxyServer: '127.0.0.1:7897' }) })).toBeUndefined()
  })

  it('only supplies a proxy environment when the process has none', () => {
    expect(systemProxyEnvironment({ platform: 'win32', env: {}, query: registry({ ProxyEnable: '0x1', ProxyServer: '127.0.0.1:7897' }) }))
      .toEqual({
        HTTP_PROXY: 'http://127.0.0.1:7897',
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        NO_PROXY: 'localhost,127.0.0.1,::1',
      })
    expect(systemProxyEnvironment({
      platform: 'win32',
      env: { HTTP_PROXY: 'http://mine:1' },
      query: registry({ ProxyEnable: '0x1', ProxyServer: '127.0.0.1:7897' }),
    })).toBeUndefined()
  })
})