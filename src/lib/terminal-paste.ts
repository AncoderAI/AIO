export interface PasteShortcutEvent {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}

/**
 * Ctrl+V pastes on Windows and Linux. macOS pastes with Cmd+V and leaves Ctrl+V
 * alone so coding TUIs keep their image-paste and quoted-insert bindings.
 */
export function isTerminalPasteShortcut(event: PasteShortcutEvent, platform: NodeJS.Platform): boolean {
  if (event.altKey || event.shiftKey || event.key.toLowerCase() !== 'v') return false
  return platform === 'darwin' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
}

/**
 * Primary-modifier C copies the terminal selection. Without a selection the key
 * stays as ^C so it still interrupts the running process.
 */
export function isTerminalCopyShortcut(event: PasteShortcutEvent, platform: NodeJS.Platform): boolean {
  if (event.altKey || event.shiftKey || event.key.toLowerCase() !== 'c') return false
  return platform === 'darwin' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
}