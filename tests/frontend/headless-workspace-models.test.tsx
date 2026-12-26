// @vitest-environment jsdom

import { act, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HeadlessWorkspaceTabs, type HeadlessWorkspaceTabsHandle } from '../../src/components/HeadlessWorkspaceTabs'
import { I18nProvider } from '../../src/lib/i18n'
import { projectBotConversationId } from '../../src/lib/project-bot'
import type { CodingCliPluginStatus, HeadlessJob, HeadlessProvider, HeadlessStartOptions, SubscriptionUsage } from '../../src/types/api'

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

  const renderCodexBot = async (
    limits: SubscriptionUsage['limits'],
    disabled: HeadlessProvider[] = [],
    otherAccounts: SubscriptionUsage[] = [],
    projectBot = false,
  ) => {
    const cwd = 'C:\\repo'
    let jobNumber = 0
    const run = vi.fn(async (options: HeadlessStartOptions) => {
      const id = `handoff-job-${++jobNumber}`
      return {
        id,
        result: Promise.resolve({ id, pluginId: options.pluginId, status: 'completed', text: 'done' }),
        cancel: async () => true,
      }
    })
    const subscriptions = {
      list: vi.fn(async () => [
        { provider: 'Cursor', limits: [{ label: 'Unrelated', remainingPercent: 0, resetsAt: Date.now() + 60_000 }] },
        { provider: 'Codex', limits },
        ...otherAccounts,
      ]),
    }
    const listCodexModels = async () => [
      { model: 'codex-old', displayName: 'Codex Old', isDefault: true, defaultReasoningEffort: 'high',
        supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
    ]
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: {
        headless: { run, listCodexModels },
        subscriptions,
        grokBuild: {
          status: async () => ({ status: 'logged-in', enabled: true }),
          listModels: async () => [{ id: 'grok-next', displayName: 'Grok Next' }],
        },
      },
    })
    const cliPlugins = (['pi', 'omp', 'claude', 'codex'] as const).map((id): CodingCliPluginStatus => ({
      id, name: id, version: '1', installed: true, enabled: true, compatible: true,
      available: true, ready: !disabled.includes(id),
    }))
    const showProject = async (projectId: string) => {
      await act(async () => root.render(<I18nProvider preference="en"><HeadlessWorkspaceTabs
        ref={ref} projectId={projectId} cwd={cwd} sessionWorktreeUnavailable defaultProvider="omp"
        cliPlugins={cliPlugins}
        getModelRoute={(provider) => `${provider}-route`}
        resolveModelRoute={async (_provider, fallback) => fallback}
        renderModelPicker={(provider, role, _disabled, route) => <span data-testid={`${role}-model`}>{route ?? `${provider}-route`}</span>}
        legacy={(_visible, controls) => controls}
      /></I18nProvider>))
      await act(async () => ref.current?.restoreSession({
        id: `codex-session-${projectId}`, pluginId: 'codex', role: 'bot', projectId, cwd,
        botConversationId: projectBot ? projectBotConversationId(projectId) : 'original-conversation',
        resume: 'original-resume', title: 'Original Codex Bot',
        updatedAt: new Date().toISOString(), messages: [{ role: 'user', text: 'Earlier context' }],
      }, cwd))
    }
    await showProject('project')
    expect(subscriptions.list).toHaveBeenCalledOnce()
    return Object.assign(run, { showProject })
  }

  const botInput = () => activePage().querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!
  const sendBotInput = async (text: string) => {
    const input = botInput()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.form!.requestSubmit())
  }

  const targetCheckbox = (target: string) =>
    activePage().querySelector<HTMLInputElement>(`.headless-auto-handoff input[value="${target}"]`)!
  const toggleTarget = (target: string) => act(() => targetCheckbox(target).click())
  const lowQuota = () => [{ label: 'Active', remainingPercent: 1, resetsAt: Date.now() + 60_000 }]

  it('keeps low-quota sends on Codex by default', async () => {
    const run = await renderCodexBot(lowQuota())
    expect(activePage().textContent).toContain('conversation history and current attachments')
    expect(targetCheckbox('claude').checked).toBe(false)
    await sendBotInput('Private context')
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][0]).toMatchObject({ pluginId: 'codex', resume: 'original-resume' })
  })

  it('isolates automatic handoff permissions by project even at the same path', async () => {
    const run = await renderCodexBot(lowQuota())
    toggleTarget('claude')
    expect(targetCheckbox('claude').checked).toBe(true)
    await run.showProject('other')
    expect(targetCheckbox('claude').checked).toBe(false)
    await sendBotInput('Keep this project on Codex')
    expect(run.mock.calls[0][0].pluginId).toBe('codex')
    await run.showProject('project')
    expect(targetCheckbox('claude').checked).toBe(true)
  })

  it('honors revocation and skips ready targets without permission', async () => {
    const run = await renderCodexBot(lowQuota())
    toggleTarget('claude')
    toggleTarget('pi')
    toggleTarget('claude')
    await sendBotInput('Only PI is allowed')
    await vi.waitFor(() => expect(run.mock.lastCall?.[0].pluginId).toBe('pi'))
  })

  it('hands off a low-quota Codex tab in place and sends with the displayed target model', async () => {
    const run = await renderCodexBot([{ label: 'Active', remainingPercent: 5, resetsAt: Date.now() + 60_000 }])
    toggleTarget('claude')
    const input = botInput()
    await act(async () => activePage().querySelector<HTMLButtonElement>('[data-testid="headless-codex-model-picker"] button')!.click())
    const model = [...activePage().querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      .find((entry) => entry.textContent?.includes('Codex Old'))!
    act(() => model.click())
    expect(activePage().textContent).toContain('Codex Old')

    await sendBotInput('Continue from here')
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
    expect(botInput()).toBe(input)
    expect(activePage().querySelector('[data-testid="headless-new-bot"]')?.textContent).toContain('Claude')
    expect(activeModel('bot').textContent).toBe('claude-route')
    expect(activeModel('ordinary').textContent).toBe('omp-route')
    expect(activePage().textContent).toContain('Earlier context')
    const request = run.mock.calls[0][0]
    expect(request).toMatchObject({
      pluginId: 'claude', model: 'claude-route', botConversationId: 'original-conversation',
      prompt: expect.stringContaining('Continue from here'),
    })
    expect(request.resume).toBeUndefined()
    expect(request.codexReasoningEffort).toBeUndefined()
    const snapshot = window.localStorage.getItem('aio.headless-workspace-tabs.v1')
    expect(snapshot).toContain('"provider":"claude"')
    expect(snapshot).not.toContain('original-resume')
    expect(snapshot).not.toContain('codex-old')
  })

  it('keeps Codex for expired, unknown and above-threshold quota windows', async () => {
    const run = await renderCodexBot([
      { label: 'Expired', remainingPercent: 1, resetsAt: Date.now() - 1 },
      { label: 'Unknown reset', remainingPercent: 0 },
      { label: 'Unknown percentage', resetsAt: Date.now() + 60_000 },
      { label: 'Above threshold', remainingPercent: 5.1, resetsAt: Date.now() + 60_000 },
    ])
    toggleTarget('claude')
    await sendBotInput('Use Codex')
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
    expect(run.mock.calls[0][0]).toMatchObject({
      pluginId: 'codex', resume: 'original-resume', botConversationId: 'original-conversation',
    })
  })

  it('does not infer low quota from another Codex account when the active account is unknown', async () => {
    const resetsAt = Date.now() + 60_000
    const run = await renderCodexBot([{ label: 'Weekly', remainingPercent: 80, resetsAt }], [], [
      { provider: 'Codex', accountIndex: 2, limits: [{ label: 'Weekly', remainingPercent: 0, resetsAt }] },
    ])
    toggleTarget('claude')
    await sendBotInput('Continue here')
    expect(run.mock.calls[0][0]).toMatchObject({ pluginId: 'codex', resume: 'original-resume' })
  })

  it.each([
    { unavailable: ['claude'] as HeadlessProvider[], target: 'omp' },
    { unavailable: ['claude', 'omp'] as HeadlessProvider[], target: 'pi' },
  ])('automatically selects $target when higher priority providers are unavailable', async ({ unavailable, target }) => {
    const run = await renderCodexBot([{ label: 'Active', remainingPercent: 1, resetsAt: Date.now() + 60_000 }], unavailable)
    for (const provider of ['claude', 'omp', 'pi']) toggleTarget(provider)
    await sendBotInput('Continue with an available provider')
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
    expect(activeModel('bot').textContent).toBe(`${target}-route`)
    expect(run.mock.calls[0][0]).toMatchObject({
      pluginId: target, model: `magpie/${target}-route`, botConversationId: 'original-conversation', botHandoffFrom: 'codex',
    })
    expect(run.mock.calls[0][0].resume).toBeUndefined()
  })

  it('does not automatically hand off to Grok Build when it is the only ready target', async () => {
    const run = await renderCodexBot([{ label: 'Active', remainingPercent: 1, resetsAt: Date.now() + 60_000 }], ['claude', 'omp', 'pi'])
    for (const provider of ['claude', 'omp', 'pi']) toggleTarget(provider)
    await sendBotInput('Stay on Codex')
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
    expect(run.mock.calls[0][0]).toMatchObject({ pluginId: 'codex' })
  })

  it('accepts a manual Grok Build handoff and shows the target model picker', async () => {
    const run = await renderCodexBot([], ['claude', 'omp', 'pi'])
    const input = botInput()
    await sendBotInput('/handoff grok')
    await vi.waitFor(() => expect(activePage().querySelector('[data-testid="headless-grok-build-model-picker"]')).not.toBeNull())
    expect(botInput()).toBe(input)
    const picker = activePage().querySelector<HTMLElement>('[data-testid="headless-grok-build-model-picker"]')!
    await act(async () => picker.querySelector('button')!.click())
    const option = [...activePage().querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      .find((entry) => entry.textContent?.includes('Grok Next'))!
    act(() => option.click())
    expect(picker.textContent).toContain('Grok Next')
    await sendBotInput('Use Grok now')
    await vi.waitFor(() => expect(run.mock.lastCall?.[0]).toMatchObject({
      pluginId: 'grok-build', model: 'grok-next', botConversationId: 'original-conversation', prompt: expect.stringContaining('Use Grok now'),
    }))
    expect(run.mock.calls.filter(([options]) => options.pluginId !== 'grok-build')).toEqual([])
    expect(run.mock.calls[0][0].resume).toBeUndefined()
  })

  it('keeps a project Bot on the handoff target when its source history is reopened', async () => {
    const run = await renderCodexBot([], [], [], true)
    const input = botInput()
    await sendBotInput('/handoff claude')
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
    expect(run.mock.calls[0][0]).toMatchObject({
      pluginId: 'claude', botConversationId: projectBotConversationId('project'), botHandoffFrom: 'codex',
      prompt: expect.stringContaining('Earlier context'),
    })
    expect(run.mock.calls[0][0].resume).toBeUndefined()

    await run.showProject('project')
    expect(botInput()).toBe(input)
    expect(activeModel('bot').textContent).toBe('claude-route')
    expect(activePage().textContent).toContain('Earlier context')
    await sendBotInput('Continue on Claude')
    await vi.waitFor(() => expect(run.mock.lastCall?.[0]).toMatchObject({
      pluginId: 'claude', botConversationId: projectBotConversationId('project'),
      prompt: expect.stringContaining('Continue on Claude'),
    }))
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[1][0]).not.toHaveProperty('botHandoffFrom')
    expect(run.mock.calls[1][0].prompt).not.toContain('[AIO Bot handoff]')
    expect(run.mock.lastCall?.[0].resume).toBeUndefined()
  })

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
