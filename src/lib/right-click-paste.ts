import type { MouseEvent } from 'react'
import { readClipboardText } from './clipboard'

function hasPasteReader(): boolean {
  if (window.prime?.app?.readPasteText) return true
  return typeof navigator.clipboard?.readText === 'function'
}

export function readRightClickPaste(event: MouseEvent<HTMLElement>): Promise<string> | undefined {
  if (event.button !== 2 || !hasPasteReader()) return undefined
  event.preventDefault()
  event.stopPropagation()
  return readClipboardText()
}

export function preserveSelectionForRightClickPaste(event: MouseEvent<HTMLTextAreaElement>): void {
  if (event.button === 2 && hasPasteReader()
    && !event.currentTarget.disabled && !event.currentTarget.readOnly) event.preventDefault()
}

export async function pasteIntoTextarea(event: MouseEvent<HTMLTextAreaElement>): Promise<void> {
  const textarea = event.currentTarget
  if (textarea.disabled || textarea.readOnly) return
  const pendingText = readRightClickPaste(event)
  if (!pendingText) return
  textarea.focus()
  const text = await pendingText
  if (!text || textarea.disabled || textarea.readOnly || document.activeElement !== textarea
    || textarea.closest('[hidden], [inert]')) return
  textarea.setRangeText(text, textarea.selectionStart, textarea.selectionEnd, 'end')
  textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: text }))
}
