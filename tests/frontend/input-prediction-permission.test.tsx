// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { setInputPredictionEnabled, setPredictionEnabled, useInputPredictionEnabled } from '../../src/lib/prediction'

it('waits for permission by default, syncs both switches and ignores stale replies', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let resolve!: () => void
  const initial = new Promise<void>((done) => { resolve = done })
  const sync = vi.fn().mockReturnValueOnce(initial).mockResolvedValue(undefined)
  const master = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('prime', { headless: { setInputPredictionEnabled: sync, setPredictionEnabled: master } })
  const host = document.createElement('div')
  const root = createRoot(host)
  function Probe() {
    return String(useInputPredictionEnabled())
  }
  try {
    act(() => root.render(<Probe />))
    expect(sync.mock.calls).toEqual([[true]])
    expect(master.mock.calls).toEqual([[true]])
    expect(host.textContent).toBe('false')
    act(() => setPredictionEnabled(false))
    expect(sync).toHaveBeenLastCalledWith(false)
    await act(async () => resolve())
    expect(host.textContent).toBe('false')
    await act(async () => setPredictionEnabled(true))
    expect(host.textContent).toBe('true')
    act(() => setInputPredictionEnabled(false))
    expect(host.textContent).toBe('false')
    expect(sync.mock.calls).toEqual([[true], [false], [true], [false]])
    sync.mockRejectedValueOnce(new Error('offline'))
    await act(async () => setInputPredictionEnabled(true))
    expect(host.textContent).toBe('false')
    expect(localStorage.getItem('aio.prediction.input')).toBe('false')
    expect(master.mock.calls).toEqual([[true], [false], [true]])
    act(() => root.render(null))
    await act(async () => root.render(<Probe />))
    expect(host.textContent).toBe('false')
    expect(sync.mock.calls.filter(([enabled]) => enabled)).toHaveLength(3)

    let reject!: (error: Error) => void
    sync.mockReturnValueOnce(new Promise<void>((_, fail) => { reject = fail }))
    act(() => setInputPredictionEnabled(true))
    act(() => setInputPredictionEnabled(false))
    await act(async () => setInputPredictionEnabled(true))
    await act(async () => reject(new Error('late')))
    expect(localStorage.getItem('aio.prediction.input')).toBe('true')
    expect(host.textContent).toBe('true')
  } finally {
    act(() => root.unmount())
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})

it('rolls back only input completion when the initial permission request fails', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const sync = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
  const master = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('prime', { headless: { setInputPredictionEnabled: sync, setPredictionEnabled: master } })
  const host = document.createElement('div')
  const root = createRoot(host)
  function Probe() {
    return String(useInputPredictionEnabled())
  }
  try {
    await act(async () => root.render(<Probe />))
    expect(host.textContent).toBe('false')
    expect(sync.mock.calls).toEqual([[true], [false]])
    expect(master.mock.calls).toEqual([[true]])
    expect(localStorage.getItem('aio.prediction.input')).toBe('false')
    expect(localStorage.getItem('aio.prediction.enabled')).toBeNull()
  } finally {
    act(() => root.unmount())
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})
