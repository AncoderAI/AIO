import { describe, expect, it } from 'vitest'
import { isTerminalCopyShortcut, isTerminalPasteShortcut } from '../../src/lib/terminal-paste'

const key = (overrides: Partial<Parameters<typeof isTerminalPasteShortcut>[0]> = {}) => ({
  key: 'v',
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...overrides,
})

describe('terminal paste shortcut', () => {
  it('pastes with Ctrl+V on Windows and Linux', () => {
    expect(isTerminalPasteShortcut(key({ ctrlKey: true }), 'win32')).toBe(true)
    expect(isTerminalPasteShortcut(key({ ctrlKey: true }), 'linux')).toBe(true)
  })

  it('pastes with Cmd+V on macOS and keeps Ctrl+V for the TUI', () => {
    expect(isTerminalPasteShortcut(key({ metaKey: true }), 'darwin')).toBe(true)
    expect(isTerminalPasteShortcut(key({ ctrlKey: true }), 'darwin')).toBe(false)
  })

  it('leaves modified V combinations to xterm and the browser', () => {
    expect(isTerminalPasteShortcut(key({ ctrlKey: true, shiftKey: true }), 'win32')).toBe(false)
    expect(isTerminalPasteShortcut(key({ ctrlKey: true, altKey: true }), 'win32')).toBe(false)
    expect(isTerminalPasteShortcut(key({ metaKey: true }), 'win32')).toBe(false)
    expect(isTerminalPasteShortcut(key({ key: 'c', ctrlKey: true }), 'win32')).toBe(false)
  })

  it('copies the selection with the platform primary modifier', () => {
    expect(isTerminalCopyShortcut(key({ key: 'c', ctrlKey: true }), 'win32')).toBe(true)
    expect(isTerminalCopyShortcut(key({ key: 'c', metaKey: true }), 'darwin')).toBe(true)
    expect(isTerminalCopyShortcut(key({ key: 'c', ctrlKey: true }), 'darwin')).toBe(false)
    expect(isTerminalCopyShortcut(key({ key: 'c', ctrlKey: true, shiftKey: true }), 'win32')).toBe(false)
  })
})