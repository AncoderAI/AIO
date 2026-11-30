/**
 * Reads clipboard text. Windows uses the native command because the webview
 * does not grant ClipboardRead; other platforms use the web API.
 * Returns an empty string for empty, non-text, or denied clipboards.
 */
export async function readClipboardText(): Promise<string> {
  const native = window.prime?.app?.readPasteText
  if (native) {
    try {
      return await native()
    } catch {
      return ''
    }
  }
  try {
    if (navigator.clipboard?.readText) return await navigator.clipboard.readText()
  } catch {
    // Clipboard-read permission was denied.
  }
  return ''
}

export async function writeClipboardText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      // Fall back to the document copy command when clipboard permission is unavailable.
    }
  }
  const input = document.createElement('textarea')
  input.value = text
  input.setAttribute('readonly', '')
  input.style.position = 'fixed'
  input.style.opacity = '0'
  document.body.append(input)
  input.select()
  const copied = document.execCommand('copy')
  input.remove()
  if (!copied) throw new Error('Copy is unavailable')
}
