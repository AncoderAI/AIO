// @vitest-environment jsdom

import { act, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HeadlessWorkspaceTabs, type HeadlessWorkspaceTabsHandle } from '../../src/components/HeadlessWorkspaceTabs'
import { I18nProvider } from '../../src/lib/i18n'
import type { HeadlessJob, HeadlessProvider, HeadlessStartOptions } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('HeadlessWorkspaceTabs model controls', () => {
  let container: HTMLDivElement
  let root: Root
  const ref = createRef<HeadlessWorkspaceTabsHandle>()

  beforeEach(() => {
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
    window.localStorage.clear()
    vi.restoreAllMocks()
  })

  const activePage = () => container.querySelector<HTMLElement>('[data-headless-tab]:not([hidden])')!
  const activeModel = (role: 'ordinary' | 'bot') => activePage().querySelector<HTMLButtonElement>(`[data-testid="${role}-model"]`)!

  it('orders Agent/model and Bot/model controls and restores each tab model label', async () => {
    let gatewayRoutes: Partial<Record<HeadlessProvider, string>> = { omp: 'omp-default', claude: 'claude-default' }
    const view = () => (
      <I18nProvider preference="en">
        <HeadlessWorkspaceTabs
          ref={ref}
          projectId="project"
          cwd="C:\\repo"
          sessionWorktreeUnavailable
          defaultProvider="omp"
          getModelRoute={(provider) => gatewayRoutes[provider]}
          renderModelPicker={(provider, role, disabled, route) => (
            <button
              type="button"
              data-testid={`${role}-model`}
              data-provider={provider ?? 'none'}
              disabled={disabled}
            >{route ?? gatewayRoutes[provider!] ?? 'none'}</button>
          )}
          legacy={(_visible, controls) => controls}
        />
      </I18nProvider>
    )
    await act(async () => root.render(view()))

    expect([...activePage().querySelector('.headless-workspace-tabs__menus')!.children].map((element) =>
      element.getAttribute('data-testid'),
    )).toEqual(['headless-new-runtime', 'ordinary-model', 'headless-new-bot', 'bot-model'])

    act(() => ref.current?.openTab('claude'))
    expect(activeModel('ordinary').textContent).toBe('claude-default')
    gatewayRoutes = { ...gatewayRoutes, claude: 'claude-synced' }
    await act(async () => root.render(view()))
    expect(activeModel('ordinary').textContent).toBe('claude-synced')

    act(() => ref.current?.openTab('omp'))
    expect(activeModel('ordinary').textContent).toBe('omp-default')
    await act(async () => container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Claude Code 1"]')!.click())
    expect(activeModel('ordinary').textContent).toBe('claude-synced')

    act(() => ref.current?.openTab('claude', 'bot'))
    expect(activeModel('bot').textContent).toBe('claude-synced')
    gatewayRoutes = { ...gatewayRoutes, claude: 'claude-auto-switched' }
    await act(async () => root.render(view()))
    expect(activeModel('bot').textContent).toBe('claude-auto-switched')
    await act(async () => container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="OMP 1"]')!.click())
    expect(activeModel('ordinary').textContent).toBe('omp-default')
    await act(async () => container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Claude Code Bot 1"]')!.click())
    expect(activeModel('ordinary').dataset.provider).toBe('claude')
    expect(activeModel('ordinary').textContent).toBe('claude-auto-switched')
  })

  it('keeps a running tab on its admitted model while gateway changes feed the next turn', async () => {
    let gatewayRoute = 'before-switch'
    let finish!: (job: HeadlessJob) => void
    const result = new Promise<HeadlessJob>((resolve) => { finish = resolve })
    const run = vi.fn(async (_options: HeadlessStartOptions) => ({
      id: 'job-1', result, cancel: async () => true,
    }))
    Object.defineProperty(window, 'prime', { configurable: true, value: { headless: { run } } })
    const view = () => <I18nProvider preference="en"><HeadlessWorkspaceTabs
      ref={ref} projectId="project" cwd="C:\\repo" sessionWorktreeUnavailable defaultProvider="claude"
      getModelRoute={() => gatewayRoute}
      renderModelPicker={(_provider, role, _disabled, route) => <span data-testid={`${role}-model`}>{route ?? gatewayRoute}</span>}
      legacy={(_visible, controls) => controls}
    /></I18nProvider>
    await act(async () => root.render(view()))
    act(() => ref.current?.openTab('claude'))

    const input = activePage().querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, 'run this')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.form!.requestSubmit())
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
    expect(run.mock.calls[0][0]).toMatchObject({ model: 'before-switch' })

    gatewayRoute = 'after-switch'
    await act(async () => root.render(view()))
    expect(activeModel('ordinary').textContent).toBe('before-switch')

    await act(async () => finish({ id: 'job-1', pluginId: 'claude', status: 'completed', text: 'done' }))
    await vi.waitFor(() => expect(activeModel('ordinary').textContent).toBe('after-switch'))
  })

  it('dispatches a new OMP turn with the confirmed route if the gateway write is pending', async () => {
    let confirm!: (route: string) => void
    const selection = new Promise<string>((resolve) => { confirm = resolve })
    const run = vi.fn(async (_options: HeadlessStartOptions) => ({
      id: 'job-1',
      result: Promise.resolve({ id: 'job-1', pluginId: 'omp', status: 'completed', text: 'done' }),
      cancel: async () => true,
    }))
    Object.defineProperty(window, 'prime', { configurable: true, value: { headless: { run } } })
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs
      ref={ref} projectId="project" cwd="C:\\repo" sessionWorktreeUnavailable defaultProvider="omp"
      getModelRoute={() => 'route-a'}
      resolveModelRoute={() => selection}
      legacy={(_visible, controls) => controls}
    /></I18nProvider>))
    act(() => ref.current?.openTab('omp'))
    const input = activePage().querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, 'send after switching')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.form!.requestSubmit()
    })
    expect(run).not.toHaveBeenCalled()
    await act(async () => confirm('route-b'))
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ model: 'magpie/route-b' }), expect.any(Function), expect.any(AbortSignal))
  })

  it('submits the selected Codex model and reasoning effort on the active tab only', async () => {
    const cwd = 'C:\\repo'
    const listCodexModels = vi.fn(async () => [
      { model: 'codex-a', displayName: 'Codex A', isDefault: true, defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
      { model: 'codex-b', displayName: 'Codex B', isDefault: false, defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }] },
    ])
    const run = vi.fn(async (_options: HeadlessStartOptions) => ({
      id: 'codex-job',
      result: Promise.resolve({ id: 'codex-job', pluginId: 'codex', status: 'completed', text: 'done' }),
      cancel: async () => true,
    }))
    Object.defineProperty(window, 'prime', { configurable: true, value: { headless: { listCodexModels, run } } })
    await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs
      ref={ref} projectId="project" cwd={cwd} sessionWorktreeUnavailable defaultProvider="omp"
      legacy={(_visible, controls) => controls}
    /></I18nProvider>))
    const picker = () => activePage().querySelector<HTMLButtonElement>('[data-testid="headless-codex-model-picker"] button')!
    const effortPicker = () => activePage().querySelector<HTMLButtonElement>('[data-testid="headless-codex-effort-picker"] button')!
    act(() => ref.current?.openTab('codex'))
    expect(listCodexModels).not.toHaveBeenCalled()
    await act(async () => picker().click())
    expect(listCodexModels).toHaveBeenCalledWith(cwd)
    const option = [...activePage().querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((entry) => entry.textContent?.includes('Codex B'))!
    act(() => option.click())
    expect(picker().textContent).toContain('Codex B')
    expect(effortPicker().textContent).toContain('Medium')
    act(() => effortPicker().click())
    const efforts = [...activePage().querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
    expect(efforts.map((entry) => entry.textContent)).toEqual(['Medium', 'High'])
    act(() => efforts[1].click())

    const input = activePage().querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, 'run in Codex B')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.form!.requestSubmit()
    })
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ pluginId: 'codex', model: 'codex-b', codexReasoningEffort: 'high' }), expect.any(Function), expect.any(AbortSignal))
    act(() => ref.current?.openTab('codex'))
    expect(picker().textContent).toContain('Use Codex default')
    expect(effortPicker().disabled).toBe(true)
    act(() => container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Codex 1"]')!.click())
    expect(picker().textContent).toContain('Codex B')
    expect(effortPicker().textContent).toContain('High')
    await act(async () => picker().click())
    const firstModel = [...activePage().querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((entry) => entry.textContent?.includes('Codex A'))!
    act(() => firstModel.click())
    expect(effortPicker().textContent).toContain('Low')
    expect(listCodexModels).toHaveBeenCalledOnce()

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000)
    let finishRefresh!: (models: Awaited<ReturnType<typeof listCodexModels>>) => void
    listCodexModels.mockImplementationOnce(() => new Promise((resolve) => { finishRefresh = resolve }))
    const openedAt = performance.now()
    await act(async () => picker().click())
    expect(activePage().querySelector('[role="menu"]')?.textContent).toContain('Codex B')
    expect(performance.now() - openedAt).toBeLessThan(400)
    expect(listCodexModels).toHaveBeenCalledTimes(2)
    await act(async () => finishRefresh([{ model: 'codex-c', displayName: 'Codex C', isDefault: true,
      defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }]))
    expect(activePage().querySelector('[role="menu"]')?.textContent).toContain('Codex C')
    expect(activePage().querySelector('[role="menu"]')?.textContent).not.toContain('Codex B')
  })
})
