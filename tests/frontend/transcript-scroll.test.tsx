// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useTranscriptScroll } from '../../src/components/transcript/scroll'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

function Thread({ text }: { text: string }) {
  const { scrollRef, updatePinnedState } = useTranscriptScroll([
    { id: 'reply', role: 'assistant', timestamp: 1, streaming: true, parts: [{ type: 'text', text }] },
  ])
  return <div ref={scrollRef} onScroll={updatePinnedState}>{text}</div>
}

it('respects scrolling up between a streamed update and its pending frame', () => {
  const container = document.createElement('div')
  const root = createRoot(container)
  let frame: FrameRequestCallback | undefined
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frame = callback
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', () => { frame = undefined })
  try {
    act(() => root.render(<Thread text="a" />))
    const view = container.firstElementChild as HTMLDivElement
    Object.defineProperties(view, { scrollHeight: { value: 1200 }, clientHeight: { value: 400 } })
    const scrollTo = vi.fn()
    view.scrollTo = scrollTo
    frame?.(0)
    expect(scrollTo).toHaveBeenCalledTimes(1)
    act(() => root.render(<Thread text="ab" />))
    view.scrollTop = 400
    act(() => { view.dispatchEvent(new Event('scroll')) })
    frame?.(16)
    expect(scrollTo).toHaveBeenCalledTimes(1)
    view.scrollTop = 800
    act(() => { view.dispatchEvent(new Event('scroll')) })
    act(() => root.render(<Thread text="abc" />))
    frame?.(32)
    expect(scrollTo).toHaveBeenCalledTimes(2)
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
