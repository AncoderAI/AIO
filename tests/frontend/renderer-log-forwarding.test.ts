// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { rendererLog } from '../../src/lib/log'
import type { PrimeWorkApi } from '../../src/types/api'

afterEach(() => {
  // @ts-expect-error test-only cleanup of the preload bridge
  delete window.prime
  vi.restoreAllMocks()
})

describe('rendererLog', () => {
  it('does nothing and never throws when window.prime is unavailable', () => {
    expect(window.prime).toBeUndefined()
    expect(() => rendererLog.error('boom', { detail: 1 })).not.toThrow()
    expect(() => rendererLog.info('hello')).not.toThrow()
  })

  it('forwards each level to window.prime.diagnostics.log with the same arguments', () => {
    const log = vi.fn()
    window.prime = { diagnostics: { log } } as unknown as PrimeWorkApi

    rendererLog.debug('d')
    rendererLog.info('i', { a: 1 })
    rendererLog.warn('w')
    rendererLog.error('e', { stack: 'trace' })

    expect(log).toHaveBeenNthCalledWith(1, 'debug', 'd', undefined)
    expect(log).toHaveBeenNthCalledWith(2, 'info', 'i', { a: 1 })
    expect(log).toHaveBeenNthCalledWith(3, 'warn', 'w', undefined)
    expect(log).toHaveBeenNthCalledWith(4, 'error', 'e', { stack: 'trace' })
  })

  it('swallows an exception thrown by the bridge instead of propagating it', () => {
    window.prime = { diagnostics: { log: () => { throw new Error('ipc gone') } } } as unknown as PrimeWorkApi
    expect(() => rendererLog.error('boom')).not.toThrow()
  })
})
