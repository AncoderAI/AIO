import type { MouseEvent } from 'react'

export function readRightClickPaste(event: MouseEvent<HTMLElement>): Promise<string> | undefined {
  if (event.button !== 2 || typeof navigator.clipboard?.readText !== 'function') return undefined
  event.preventDefault()
  event.stopPropagation()
  return navigator.clipboard.readText().catch(() => '')
}

export function preserveSelectionForRightClickPaste(event: MouseEvent<HTMLTextAreaElement>): void {
  if (event.button === 2 && typeof navigator.clipboard?.readText === 'function'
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
