// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setMathRenderingEnabled, useMathRenderingEnabled } from '../../src/hooks/useMathRenderingEnabled'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function Probe() {
  const [enabled] = useMathRenderingEnabled()
  return <output>{String(enabled)}</output>
}

describe('useMathRenderingEnabled', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    window.localStorage.clear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('defaults to enabled and synchronizes local changes', () => {
    act(() => root.render(<Probe />))
    expect(container.textContent).toBe('true')

    act(() => setMathRenderingEnabled(false))
    expect(container.textContent).toBe('false')

    act(() => setMathRenderingEnabled(true))
    expect(container.textContent).toBe('true')
  })

  it('responds to preference changes from another window', () => {
    act(() => root.render(<Probe />))
    window.localStorage.setItem('aio.math-rendering-enabled.v1', 'false')
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'aio.math-rendering-enabled.v1', newValue: 'false' })))
    expect(container.textContent).toBe('false')
  })
})
