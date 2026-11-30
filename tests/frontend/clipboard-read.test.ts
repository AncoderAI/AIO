// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readClipboardText } from '../../src/lib/clipboard'

afterEach(() => vi.unstubAllGlobals())

describe('clipboard text reader', () => {
  it('prefers the native desktop reader on Windows', async () => {
    const native = vi.fn().mockResolvedValue('native text')
    vi.stubGlobal('prime', { app: { readPasteText: native } })
    vi.stubGlobal('navigator', { clipboard: { readText: vi.fn().mockResolvedValue('web text') } })

    await expect(readClipboardText()).resolves.toBe('native text')
    expect(native).toHaveBeenCalledOnce()
  })

  it('does not fall back to the web clipboard when the native clipboard is empty', async () => {
    const readText = vi.fn().mockResolvedValue('web text')
    vi.stubGlobal('prime', { app: { readPasteText: vi.fn().mockRejectedValue(new Error('no text')) } })
    vi.stubGlobal('navigator', { clipboard: { readText } })

    await expect(readClipboardText()).resolves.toBe('')
    expect(readText).not.toHaveBeenCalled()
  })

  it('uses the web clipboard when no native reader exists', async () => {
    vi.stubGlobal('prime', { app: {} })
    vi.stubGlobal('navigator', { clipboard: { readText: vi.fn().mockResolvedValue('web text') } })

    await expect(readClipboardText()).resolves.toBe('web text')
  })

  it('returns an empty string when clipboard access is denied', async () => {
    vi.stubGlobal('prime', { app: {} })
    vi.stubGlobal('navigator', { clipboard: { readText: vi.fn().mockRejectedValue(new Error('denied')) } })

    await expect(readClipboardText()).resolves.toBe('')
  })
})