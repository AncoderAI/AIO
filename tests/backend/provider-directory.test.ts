import { describe, expect, it } from 'vitest'
import { HEADLESS_PROVIDERS, TERMINAL_AGENTS, isHeadlessProvider } from '../../src/types/api'
import { PROVIDER_NAMES } from '../../src/lib/headless-provider-names'
import { createProviderDirectory, officialProviders, parseWorktreeName } from '../../research/tauri-spike/contracts/plugins/providers'

describe('Provider directory', () => {
  it('preserves terminal order, headless-only SDK and menu order', () => {
    expect(TERMINAL_AGENTS).toEqual(['omp', 'claude', 'codex', 'pi'])
    expect(HEADLESS_PROVIDERS).toEqual([...TERMINAL_AGENTS, 'grok-build'])
    expect(officialProviders.menu).toEqual(['omp', 'claude', 'codex', 'grok-build', 'pi'])
    expect(officialProviders.handoff).toEqual(['claude', 'omp', 'pi', 'codex', 'grok-build'])
    expect(PROVIDER_NAMES['grok-build']).toBe('Grok Build')
    expect(isHeadlessProvider('unknown')).toBe(false)
    expect(parseWorktreeName('grok-build-bot-0123abcd')).toEqual({ agent: 'grok-build', bot: true })
    expect(parseWorktreeName('unknown-0123abcd')).toBeUndefined()
  })

  const future = { id: 'future', name: 'Future', transport: 'sdk', minHostApi: 1, maxHostApi: 3, menu: 6, handoff: 6 } as const

  it('negotiates the highest common version independently of historical identity', () => {
    const directory = createProviderDirectory([future], 2)
    expect(directory.version('future')).toBe(2)
    expect(directory.menu).toEqual(['future'])
    expect(directory.terminal).toEqual([])
    const offline = createProviderDirectory([{ ...future, minHostApi: 2 }], 1)
    expect(offline.version('future')).toBeUndefined()
    expect(offline.menu).toEqual([])
    expect(offline.handoff).toEqual([])
    expect(offline.has('future')).toBe(true)
    expect(offline.names.future).toBe('Future')
  })

  it('rejects malformed or ambiguous descriptions before exposing any capabilities', () => {
    expect(() => createProviderDirectory([future, future])).toThrow()
    for (const override of [{ id: '../x' }, { name: ' ' }, { transport: 'other' }, { minHostApi: 4 }, { maxHostApi: 1.5 }]) {
      expect(() => createProviderDirectory([{ ...future, ...override } as typeof future])).toThrow()
    }
  })
})
