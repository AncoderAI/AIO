import { useSyncExternalStore } from 'react'

const MATH_RENDERING_STORAGE_KEY = 'aio.math-rendering-enabled.v1'
const MATH_RENDERING_CHANGE_EVENT = 'aio:math-rendering-change'

function readMathRenderingEnabled(): boolean {
  if (typeof window === 'undefined') return true
  try {
    return window.localStorage.getItem(MATH_RENDERING_STORAGE_KEY) !== 'false'
  } catch {
    return true
  }
}

function subscribeToMathRendering(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined
  const onStorage = (event: StorageEvent) => {
    if (event.key === MATH_RENDERING_STORAGE_KEY) listener()
  }
  window.addEventListener(MATH_RENDERING_CHANGE_EVENT, listener)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(MATH_RENDERING_CHANGE_EVENT, listener)
    window.removeEventListener('storage', onStorage)
  }
}

export function setMathRenderingEnabled(enabled: boolean): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(MATH_RENDERING_STORAGE_KEY, String(enabled))
  } catch {
    return
  }
  window.dispatchEvent(new Event(MATH_RENDERING_CHANGE_EVENT))
}

/** A persistent, default-on preference shared by settings and Markdown rendering. */
export function useMathRenderingEnabled(): readonly [boolean, (enabled: boolean) => void] {
  const enabled = useSyncExternalStore(subscribeToMathRendering, readMathRenderingEnabled, () => true)
  return [enabled, setMathRenderingEnabled] as const
}
