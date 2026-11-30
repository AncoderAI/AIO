// @vitest-environment jsdom

import { act, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { HeadlessWorkspaceTabs, type HeadlessWorkspaceTabsHandle } from '../../src/components/HeadlessWorkspaceTabs'
import { I18nProvider } from '../../src/lib/i18n'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

it('binds concurrent ordinary and Bot sessions to separate worktrees owned by the source project', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const ref = createRef<HeadlessWorkspaceTabsHandle>()
  const onError = vi.fn()
  const worktrees = [
    { projectId: 'worktree-1', cwd: '/trees/1', branch: 'aio/session/one' },
    { projectId: 'worktree-2', cwd: '/trees/2', branch: 'aio/session/two' },
  ]
  const create = vi.fn().mockResolvedValueOnce(worktrees[0]).mockResolvedValueOnce(worktrees[1]).mockRejectedValueOnce(new Error('Git failed'))
  const run = vi.fn().mockImplementation(async () => ({ id: 'job', result: new Promise(() => {}), cancel: async () => true }))
  Object.defineProperty(window, 'prime', { configurable: true, value: { projects: { createAgentWorktree: create }, headless: { run } } })
  const render = async (projectId: string, cwd: string) => {
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs ref={ref} projectId={projectId} cwd={cwd} onError={onError} legacy={() => null} /></I18nProvider>))
  }
  const send = async (text: string) => {
    const input = container.querySelector<HTMLTextAreaElement>('[data-headless-tab]:not([hidden]) textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.form!.requestSubmit())
  }
  try {
    await render('source', '/source')
    await act(async () => {
      ref.current!.openTab('omp')
      ref.current!.openTab('omp', 'bot')
    })
    expect(create.mock.calls).toEqual([
      ['/source', { kind: 'headless', agent: 'omp', role: undefined }],
      ['/source', { kind: 'headless', agent: 'omp', role: 'bot' }],
    ])
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(2)
    await send('bot prompt')
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: 'worktree-2', cwd: '/trees/2', role: 'bot' }), expect.any(Function))
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="OMP 1"]')!.click())
    await send('ordinary prompt')
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: 'worktree-1', cwd: '/trees/1' }), expect.any(Function))
    await act(async () => ref.current!.openTab('omp'))
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Git failed' }))
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(2)
    await render('another', '/another')
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(0)
    await render('source', '/source')
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(2)
  } finally {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
  }
})
