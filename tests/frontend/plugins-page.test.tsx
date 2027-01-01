// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../src/lib/i18n'
import { LOCAL_MCP_STATE_UNAVAILABLE_DETAIL } from '../../src/lib/mcp-policy'
import { PluginsPage } from '../../src/pages/PluginsPage'
import type { CodingCliPluginStatus, PrimeModelCatalog, PrimeWorkApi, SkillRecord } from '../../src/types/api'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/main', () => ({}))

it('exposes review cancellation only on Windows and forwards its request ID', async () => {
  const invoke = vi.fn().mockResolvedValue(true)
  vi.stubGlobal('window', { __TAURI__: { core: { invoke } } })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  try {
    await import('../../research/tauri-spike/workbench-renderer')
    expect(window.prime.plugins.cancelReview).toBeUndefined()
    expect(window.prime.plugins.review).toBeUndefined()
    vi.stubGlobal('navigator', { platform: 'Win32' })
    const input = { projectId: 'a', projectPath: '/repo', requestId: crypto.randomUUID() }
    await expect(window.prime.plugins.cancelReview?.(input)).resolves.toBe(true)
    expect(invoke).toHaveBeenCalledWith('desktop_request', { channel: 'plugins:cancel-review', args: [input] })
  } finally {
    vi.unstubAllGlobals()
  }
})

const askUser: SkillRecord = {
  id: 'gooeypi-ask-user', name: 'Ask user', description: 'Ask focused questions.',
  kind: 'extension', location: 'system', enabled: true,
}
function changeInput(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('PluginsPage bundled capability controls', () => {
  let container: HTMLDivElement
  let root: Root
  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })
  afterEach(() => { act(() => root.unmount()); container.remove() })

  const guide = { id: 'guide', title: 'Guide', version: '1.0.0', bound: false, text: '<button>Run</button>' }
  type Resources = NonNullable<PrimeWorkApi['plugins']['resources']>
  type ResourceExtras = {
    cliPlugins?: readonly CodingCliPluginStatus[]
    providerCatalog?: PrimeModelCatalog | null
  }
  const renderResources = async (resources: Resources, projectId = 'a', path = '/repo', zh = false, probe?: PrimeWorkApi['plugins']['probe'], review?: PrimeWorkApi['plugins']['review'], cancelReview?: PrimeWorkApi['plugins']['cancelReview'], extras: ResourceExtras = {}) => act(async () => {
    root.render(<I18nProvider preference={zh ? 'zh-CN' : 'en'}>
      <PluginsPage review={review} cancelReview={cancelReview} probe={probe} resources={resources} projectId={projectId} activeProjectPath={path}
        harness="omp" cliPlugins={extras.cliPlugins} providerCatalog={extras.providerCatalog}
        skills={[]} warnings={[]} loading={false}
        askUserEnabled browserEnabled onSetAskUserEnabled={vi.fn()} onSetBrowserEnabled={vi.fn()}
        onOpenExternal={vi.fn()} onRefresh={vi.fn()} onInstall={vi.fn()} onInstallExtension={vi.fn()}
        onConnectMcp={vi.fn()} onSetMcpEnabled={vi.fn()}
      />
    </I18nProvider>)
  })
  function button(label: string) {
    const match = [...container.querySelectorAll('button')].find(item => item.textContent === label)
    if (!match) throw new Error(`Missing button: ${label}`)
    return match
  }

  const onboarding = {
    id: 'onboarding-guide', title: 'Onboarding guide · 新手引导', version: '1.0.0',
    bound: false, text: 'Guide summary',
  }
  const readyPlugin: CodingCliPluginStatus = {
    id: 'omp', name: 'OMP', version: '1.0.0', installed: true, enabled: true,
    compatible: true, available: true, ready: true, executableVersion: '1.2.3',
  }
  const missingPlugin: CodingCliPluginStatus = {
    ...readyPlugin, available: false, ready: false, installed: false, executableVersion: undefined, executableIssue: 'not-found',
  }
  const providerCatalog = (configured: boolean, overrides: Partial<PrimeModelCatalog['providers'][number]> = {}): PrimeModelCatalog => ({
    primeVersion: '0.7.0', refreshedAt: '2026-08-06T00:00:00.000Z', models: [],
    providers: [{
      id: 'openai-codex', name: 'OpenAI Codex', authMethod: 'external', configured,
      authLabel: 'Credentials managed by the omp CLI', modelCount: 1, availableModelCount: configured ? 1 : 0, enabled: true,
      ...overrides,
    }],
  })

  it('shows the onboarding checklist only after binding and refreshes it from current CLI state', async () => {
    const resources: Resources = vi.fn(async ({ action }) => [{ ...onboarding, bound: action === 'bind' }])
    await renderResources(resources, 'a', '/repo', false, undefined, undefined, undefined,
      { cliPlugins: [readyPlugin], providerCatalog: providerCatalog(true) })
    expect(container.querySelector('.onboarding-guide')).toBeNull()
    expect(container.textContent).not.toContain('Onboarding checklist')
    expect(container.textContent).not.toContain('Guide summary')

    await act(async () => button('Bind to project').click())
    expect(container.textContent).toContain('Guide summary')
    expect(container.textContent).toContain('Onboarding checklist')
    expect(container.textContent).toContain('OMP is detected and enabled (1.2.3)')
    expect(container.textContent).toContain('Provider configuration is ready: OpenAI Codex (1 available models)')
    expect(container.textContent).toContain('A configuration check does not verify live connectivity')
    expect(container.textContent).not.toContain('Credentials managed by the omp CLI')
    expect(container.textContent).toContain('Current project: /repo')
    expect(container.textContent).toContain('All checks are ready')
    expect(container.querySelector('.onboarding-guide')?.getAttribute('data-complete')).toBe('true')

    await renderResources(resources, 'a', '/repo', false, undefined, undefined, undefined,
      { cliPlugins: [readyPlugin], providerCatalog: providerCatalog(true, { enabled: false }) })
    expect(container.textContent).toContain('All configured providers are disabled')
    expect(container.textContent).toContain('Enable at least one configured provider')
    expect(container.querySelector('.onboarding-guide')?.getAttribute('data-complete')).toBe('false')

    await renderResources(resources, 'a', '/repo', false, undefined, undefined, undefined,
      { cliPlugins: [readyPlugin], providerCatalog: providerCatalog(true, { availableModelCount: 0 }) })
    expect(container.textContent).toContain('Configured and enabled providers have no available models')
    expect(container.textContent).toContain('Enable or configure at least one available model')
    expect(container.querySelector('.onboarding-guide')?.getAttribute('data-complete')).toBe('false')

    await renderResources(resources, 'a', '/repo', false, undefined, undefined, undefined,
      { cliPlugins: [missingPlugin], providerCatalog: providerCatalog(false) })
    expect(container.textContent).toContain('OMP was not detected')
    expect(container.textContent).toContain('Install the CLI, add it to PATH')
    expect(container.textContent).toContain('No configured provider was found in the provider catalog')
    expect(container.textContent).toContain('Open Settings > Providers to configure a provider')
    expect(container.querySelectorAll('.onboarding-guide li[data-status="missing"]')).toHaveLength(2)
    expect(container.querySelector('.onboarding-guide')?.getAttribute('data-complete')).toBe('false')

    await renderResources(resources, 'a', '/repo', false, undefined, undefined, undefined,
      { cliPlugins: [readyPlugin], providerCatalog: null })
    expect(container.textContent).toContain('Unknown')
    expect(container.textContent).toContain('The provider catalog is not available from the current App state')
    expect(container.textContent).toContain('Next step:')
    expect(container.textContent).toContain('Open Settings > Providers to refresh the catalog')

    await renderResources(resources, 'a', '/repo', true, undefined, undefined, undefined,
      { cliPlugins: [missingPlugin], providerCatalog: null })
    expect(container.textContent).toContain('新手引导检查清单')
    expect(container.textContent).toContain('未知')
    expect(container.textContent).toContain('待完成')
    expect(container.textContent).toContain('下一步：')
    expect(container.textContent).toContain('请打开“设置 > 提供方”刷新目录')

    await act(async () => button('解绑').click())
    expect(container.querySelector('.onboarding-guide')).toBeNull()
    expect(container.textContent).not.toContain('Guide summary')
  })

  it('reloads the bound onboarding checklist when switching projects and prompts without a project', async () => {
    const boundProjects = new Set<string>()
    const resources: Resources = vi.fn(async ({ projectId, action }) => {
      if (action === 'bind') boundProjects.add(projectId)
      if (action === 'unbind') boundProjects.delete(projectId)
      return [{ ...onboarding, bound: boundProjects.has(projectId) }]
    })
    const extras = { cliPlugins: [readyPlugin], providerCatalog: providerCatalog(true) }
    await renderResources(resources, 'a', '/repo-a', false, undefined, undefined, undefined, extras)
    await act(async () => button('Bind to project').click())
    expect(container.textContent).toContain('Current project: /repo-a')
    await renderResources(resources, 'b', '/repo-b', false, undefined, undefined, undefined, extras)
    expect(container.querySelector('.onboarding-guide')).toBeNull()
    await renderResources(resources, 'a', '/repo-a', false, undefined, undefined, undefined, extras)
    expect(container.textContent).toContain('Onboarding checklist')
    expect(container.textContent).toContain('Current project: /repo-a')

    const emptyResources: Resources = vi.fn(async () => [])
    await renderResources(emptyResources, '', '/repo', false)
    expect(emptyResources).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Choose or add a project in the sidebar')
    expect(container.querySelector<HTMLButtonElement>('.directory-heading button')?.disabled).toBe(true)
    await renderResources(emptyResources, '', '/repo', true)
    expect(container.textContent).toContain('请先在侧边栏选择或添加项目')
  })

  it('checks the restricted process only for a bound project and clears status on unbind', async () => {
    const probe = vi.fn().mockResolvedValue({ ok: true })
    await renderResources(async ({ action }) => [{ ...guide, bound: action === 'bind' }], 'a', '/repo', false, probe)
    expect(container.textContent).not.toContain('Check plugin process')
    await act(async () => button('Bind to project').click())
    expect(probe).not.toHaveBeenCalled()
    await act(async () => button('Check plugin process').click())
    expect(probe).toHaveBeenCalledWith({ projectId: 'a', projectPath: '/repo' })
    expect(container.textContent).toContain('Restricted process started and stopped')
    await act(async () => button('Unbind').click())
    expect(container.textContent).not.toContain('Restricted process started and stopped')
  })

  it('keeps refresh disabled during a check and discards a late result after unbinding', async () => {
    let finish!: (result: { ok: true }) => void
    const probe = () => new Promise<{ ok: true }>(resolve => { finish = resolve })
    await renderResources(async ({ action }) => [{ ...guide, bound: action !== 'unbind' }], 'a', '/repo', false, probe)
    await act(async () => button('Check plugin process').click())
    const section = button('Check plugin process').closest('section')
    expect(section?.querySelector('button')?.disabled).toBe(true)
    expect(button('Check plugin process').disabled).toBe(true)
    await act(async () => button('Unbind').click())
    await act(async () => finish({ ok: true }))
    expect(container.textContent).not.toContain('Restricted process started and stopped')
  })

  it('runs review only for the bound checklist and clears results on unbind', async () => {
    const review = vi.fn().mockResolvedValue({
      truncated: true, files: [{ path: '中文.spec.ts', additions: 500, deletions: 0, flags: 12 }],
    })
    await renderResources(async ({ action }) => [{ ...guide, id: 'review-checklist', bound: action === 'bind' }],
      'a', '/repo', false, undefined, review)
    expect(container.textContent).not.toContain('Review Git changes')
    await act(async () => button('Bind to project').click())
    expect(review).not.toHaveBeenCalled()
    await act(async () => button('Review Git changes').click())
    expect(review).toHaveBeenCalledWith({ projectId: 'a', projectPath: '/repo', requestId: expect.stringMatching(/^[\da-f-]{36}$/i) })
    for (const label of ['中文.spec.ts', 'Large change', 'Test file', 'Only part']) {
      expect(container.textContent).toContain(label)
    }
    await act(async () => button('Unbind').click())
    expect(container.textContent).not.toContain('中文.spec.ts')
  })

  const checklist = { ...guide, id: 'review-checklist', bound: true }

  it('keeps checks and unbind available and ignores stale reviews after rebinding', async () => {
    const resources: Resources = async ({ action }) => [{ ...checklist, bound: action !== 'unbind' }, guide]
    let finish!: (value: unknown) => void
    const review = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValue({ truncated: false, files: [{ path: 'new.png', additions: 0, deletions: 0, flags: 0 }] })
    const cancel = vi.fn().mockRejectedValue(new Error('already stopped'))
    await renderResources(resources, 'a', '/repo', false, async () => ({ ok: true }), review, cancel)
    await act(async () => button('Review Git changes').click())
    expect(button('Review Git changes').disabled).toBe(true)
    expect(button('Review Git changes').closest('section')?.querySelector('button')?.disabled).toBe(true)
    expect(container.querySelector<HTMLButtonElement>('.plugin-header button')?.disabled).toBe(true)
    expect(button('Bind to project').disabled).toBe(true)
    await act(async () => button('Check plugin process').click())
    expect(container.textContent).toContain('Restricted process started and stopped')
    await act(async () => button('Unbind').click())
    expect(cancel).toHaveBeenCalledWith(review.mock.calls[0][0])
    await act(async () => button('Bind to project').click())
    await act(async () => button('Review Git changes').click())
    expect(review.mock.calls[1][0].requestId).not.toBe(review.mock.calls[0][0].requestId)
    await act(async () => finish({ truncated: false, files: [] }))
    expect(container.querySelector('li code')?.parentElement?.textContent).toContain('new.png 0/0')
    expect(container.textContent).toContain('unavailable counts')
    await act(async () => root.render(null))
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('cancels only the pending request on path change and unmount', async () => {
    const review = vi.fn().mockImplementation(() => new Promise(() => {}))
    const cancel = vi.fn().mockResolvedValue(true)
    const resources = async () => [checklist]
    for (const path of ['/repo', '/next']) {
      await renderResources(resources, 'a', path, false, undefined, review, cancel)
      await act(async () => button('Review Git changes').click())
    }
    expect(cancel.mock.calls).toEqual([review.mock.calls[0]])
    await act(async () => root.render(null))
    expect(cancel.mock.calls).toEqual(review.mock.calls)
  })

  it.each([false, true])('shows localized review failures and count limits (zh=%s)', async zh => {
    const review = vi.fn().mockRejectedValue(new Error('busy'))
    await renderResources(async () => [checklist], 'a', '/repo', zh, undefined, review)
    await act(async () => button(zh ? '审查 Git 变更' : 'Review Git changes').click())
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(zh ? '插件进程' : 'plugin process')
    expect(container.textContent).toContain(zh ? '行数不可用' : 'unavailable counts')
    expect(container.querySelector<HTMLButtonElement>('.plugin-header button')?.disabled).toBe(false)
  })

  it('only shows bound project resources as literal text and hides them on unbind', async () => {
    const resources = vi.fn<Resources>(async ({ action }) => [{ ...guide, bound: action === 'bind' }])
    await renderResources(resources, '')
    await renderResources(resources, 'a', '')
    expect(resources).not.toHaveBeenCalled()
    await renderResources(resources)
    expect(container.textContent).toContain('Guide')
    expect(container.textContent).toContain('1.0.0')
    expect(container.textContent).not.toContain(guide.text)
    await act(async () => button('Bind to project').click())
    expect(container.textContent).toContain(guide.text)
    expect(container.querySelector('pre button')).toBeNull()
    await act(async () => button('Unbind').click())
    expect(container.textContent).not.toContain(guide.text)
    const scope = { projectId: 'a', projectPath: '/repo' }
    expect(resources.mock.calls).toEqual([
      [{ ...scope, action: 'list' }],
      [{ ...scope, action: 'bind', id: guide.id }],
      [{ ...scope, action: 'unbind', id: guide.id }],
    ])
  })

  it('isolates pending resource updates across project and path changes', async () => {
    let finish!: (items: typeof guide[]) => void
    const pending = new Promise<typeof guide[]>(resolve => { finish = resolve })
    const resources = vi.fn<Resources>(async ({ action, projectId }) =>
      action === 'unbind' ? pending : [{ ...guide, bound: projectId === 'a' }])
    await renderResources(resources)
    expect(container.textContent).toContain(guide.text)
    await act(async () => button('Unbind').click())
    expect(button('Unbind').disabled).toBe(true)
    await renderResources(resources, 'b')
    expect(container.textContent).not.toContain(guide.text)
    await act(async () => finish([{ ...guide, title: 'Stale' }]))
    expect(container.textContent).not.toContain('Stale')
    await renderResources(resources, 'b', '/other')
    expect(resources).toHaveBeenLastCalledWith({ projectId: 'b', projectPath: '/other', action: 'list' })
  })

  it('recovers from list and binding failures by reloading the project in Chinese', async () => {
    const resources = vi.fn<Resources>().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([guide]).mockRejectedValueOnce(new Error('denied')).mockResolvedValue([guide])
    await renderResources(resources, 'a', '/repo', true)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('加载失败')
    await act(async () => button('重试').click())
    await act(async () => button('绑定到项目').click())
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('绑定失败')
    expect(container.textContent).not.toContain(guide.text)
    await act(async () => button('重试').click())
    expect(resources).toHaveBeenLastCalledWith({ projectId: 'a', projectPath: '/repo', action: 'list' })
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('confirms before disabling the universal ask_user capability', async () => {
    const setEnabled = vi.fn(async () => undefined)
    const refresh = vi.fn(async () => undefined)
    await act(async () => {
      root.render(<PluginsPage
        harness="omp" skills={[askUser]} warnings={[]} loading={false}
        askUserEnabled={true} onSetAskUserEnabled={setEnabled}
        browserEnabled={true} onSetBrowserEnabled={async () => undefined}
        onOpenExternal={() => undefined}
        onRefresh={refresh} onInstall={async () => ({ ok: true, output: '' })}
        onInstallExtension={async () => ({ ok: true, output: '' })}
        onConnectMcp={async () => ({ ok: true, output: '' })}
        onSetMcpEnabled={async () => ({ ok: true, output: '' })}
      />)
    })

    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Disable Ask user"]')
    expect(toggle?.getAttribute('aria-pressed')).toBe('true')
    expect(toggle?.querySelector('.plugin-toggle__check')).not.toBeNull()
    expect(toggle?.querySelector('.plugin-toggle__disable')).not.toBeNull()
    await act(async () => { toggle!.click(); await Promise.resolve(); await Promise.resolve() })

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.textContent).toContain('Disable Ask user?')
    expect(dialog.textContent).toContain('Are you sure?')
    expect(setEnabled).not.toHaveBeenCalled()
    await act(async () => { [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Yes, disable')!.click(); await Promise.resolve(); await Promise.resolve() })

    expect(setEnabled).toHaveBeenCalledWith(false)
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('enables Browser directly and confirms before disabling it', async () => {
    const setBrowserEnabled = vi.fn(async () => undefined)
    const browser: SkillRecord = { id: 'omp-work-browser', name: 'Browser', description: 'In-app browser.', kind: 'extension', location: 'system', enabled: false }
    const render = async (enabled: boolean) => act(async () => {
      root.render(<PluginsPage
        harness="omp" skills={[browser]} warnings={[]} loading={false}
        askUserEnabled={true} onSetAskUserEnabled={async () => undefined}
        browserEnabled={enabled} onSetBrowserEnabled={setBrowserEnabled}
        onOpenExternal={() => undefined}
        onRefresh={async () => undefined} onInstall={async () => ({ ok: true, output: '' })}
        onInstallExtension={async () => ({ ok: true, output: '' })}
        onConnectMcp={async () => ({ ok: true, output: '' })} onSetMcpEnabled={async () => ({ ok: true, output: '' })}
      />)
    })
    await render(false)
    const enableBrowser = container.querySelector<HTMLButtonElement>('button[aria-label="Enable Browser"]')!
    expect(enableBrowser.querySelector('.plugin-toggle__plus')).not.toBeNull()
    expect(enableBrowser.querySelector('.plugin-toggle__disable')).toBeNull()
    await act(async () => { enableBrowser.click(); await Promise.resolve() })
    expect(setBrowserEnabled).toHaveBeenCalledWith(true)

    await render(true)
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Disable Browser"]')!.click() })
    expect(setBrowserEnabled).not.toHaveBeenCalledWith(false)
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    await act(async () => { [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Yes, disable')!.click(); await Promise.resolve() })
    expect(setBrowserEnabled).toHaveBeenCalledWith(false)
  })

  it('keeps bundled network MCPs non-actionable without inspecting or cleaning up authorization', async () => {
    const mutateCapability = vi.fn(async () => ({ ok: true, output: '' }))
    const refresh = vi.fn(async () => undefined)
    const notion: SkillRecord = {
      id: 'mcp-notion', name: 'Notion', description: 'Official MCP.', kind: 'mcp', location: 'bundled', enabled: false,
      availability: { available: false, detail: 'Network MCP servers are managed outside AIO.' },
    }
    const render = async (enabled: boolean) => act(async () => {
      root.render(<PluginsPage
        harness="omp" skills={[{ ...notion, enabled }]} warnings={[]} loading={false}
        askUserEnabled={true} onSetAskUserEnabled={async () => undefined}
        browserEnabled={true} onSetBrowserEnabled={async () => undefined}
        onOpenExternal={() => undefined}
        onRefresh={refresh} onInstall={async () => ({ ok: true, output: '' })}
        onInstallExtension={async () => ({ ok: true, output: '' })}
        onConnectMcp={async () => ({ ok: true, output: '' })} onSetMcpEnabled={async () => ({ ok: true, output: '' })}
        onMutateCapability={mutateCapability}
      />)
    })
    await render(false)
    const notionStatus = container.querySelector('[role="img"][aria-label="Externally managed Notion"]')
    expect(container.querySelector(`#${notionStatus?.getAttribute('aria-describedby')}`)?.textContent).toContain('Network MCP servers are managed outside AIO.')
    expect(container.querySelector('button[aria-label="Enable Notion"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Forget authorization for Notion"]')).toBeNull()
    expect(mutateCapability).not.toHaveBeenCalled()

    await render(true)
    expect(container.querySelector('button[aria-label="Disable Notion"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Forget authorization for Notion"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Remove Notion"]')).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
    expect(mutateCapability).not.toHaveBeenCalled()
  })

  it('renders externally configured network MCPs read-only at either saved state', async () => {
    const setMcpEnabled = vi.fn(async () => ({ ok: true, output: '' }))
    const docs: SkillRecord = {
      id: 'mcp:user:docs', name: 'docs', description: 'HTTP MCP.', kind: 'mcp', location: 'user', enabled: true,
      availability: { available: false, detail: 'Network MCP servers are managed outside AIO.' },
    }
    const render = async (enabled: boolean) => act(async () => {
      root.render(<PluginsPage
        harness="omp" skills={[{ ...docs, enabled }]} warnings={[]} loading={false}
        askUserEnabled={true} onSetAskUserEnabled={async () => undefined}
        browserEnabled={true} onSetBrowserEnabled={async () => undefined}
        onOpenExternal={() => undefined}
        onRefresh={async () => undefined} onInstall={async () => ({ ok: true, output: '' })}
        onInstallExtension={async () => ({ ok: true, output: '' })}
        onConnectMcp={async () => ({ ok: true, output: '' })} onSetMcpEnabled={setMcpEnabled}
      />)
    })
    await render(true)
    const enabledStatus = container.querySelector('[role="img"][aria-label="Externally managed docs"]')
    expect(container.querySelector(`#${enabledStatus?.getAttribute('aria-describedby')}`)?.textContent).toContain('managed outside AIO')
    expect(container.querySelector('button[aria-label="Disable docs"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Remove docs"]')).not.toBeNull()
    expect(setMcpEnabled).not.toHaveBeenCalled()

    await render(false)
    const disabledStatus = container.querySelector('[role="img"][aria-label="Externally managed docs"]')
    expect(container.querySelector(`#${disabledStatus?.getAttribute('aria-describedby')}`)?.textContent).toContain('managed outside AIO')
    expect(container.querySelector('button[aria-label="Enable docs"]')).toBeNull()
    expect(setMcpEnabled).not.toHaveBeenCalled()
  })

  it('offers definition-only removal for user MCPs without forwarding an associated package', async () => {
    const mutateCapability = vi.fn(async () => ({ ok: true, output: '' }))
    const docs: SkillRecord = {
      id: 'mcp:user:docs', name: 'team docs', description: 'HTTP MCP.', kind: 'mcp', location: 'user', enabled: true,
      associatedPackageSource: 'npm:omp-docs', availability: { available: false, detail: 'Network MCP servers are managed outside AIO.' },
      definitionKey: 'team/docs',
    } as SkillRecord & { definitionKey: string }
    await act(async () => {
      root.render(<PluginsPage
        harness="omp" skills={[docs]} warnings={[]} loading={false}
        askUserEnabled={true} onSetAskUserEnabled={async () => undefined}
        browserEnabled={true} onSetBrowserEnabled={async () => undefined}
        onOpenExternal={() => undefined}
        onRefresh={async () => undefined} onInstall={async () => ({ ok: true, output: '' })}
        onInstallExtension={async () => ({ ok: true, output: '' })}
        onConnectMcp={async () => ({ ok: true, output: '' })} onSetMcpEnabled={async () => ({ ok: true, output: '' })}
        onMutateCapability={mutateCapability}
      />)
    })

    const remove = container.querySelector<HTMLButtonElement>('button[aria-label="Remove team docs"]')!
    const actions = remove.closest('.capability-actions')!
    expect(actions.lastElementChild?.getAttribute('role')).toBe('img')
    expect(actions.lastElementChild?.getAttribute('aria-label')).toBe('Externally managed team docs')
    expect(container.querySelector(`#${actions.lastElementChild?.getAttribute('aria-describedby')}`)?.textContent).toContain('Network MCP servers are managed outside AIO.')
    await act(async () => { remove.click() })
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.textContent).toContain('only the server definition; harness-owned authorization is not changed.')
    expect(dialog.textContent).toContain('Other packages and MCP entries will be kept')
    await act(async () => { [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Yes, remove completely')!.click(); await Promise.resolve() })
    expect(mutateCapability).toHaveBeenCalledWith({ kind: 'mcp', action: 'remove', name: 'team docs', definitionKey: 'team/docs', scope: 'user', projectPath: undefined })
  })

  it('does not offer a broken removal action for an unaddressable external definition', async () => {
    const record: SkillRecord = {
      id: 'mcp:user:oversized', name: 'oversized definition', description: 'Externally managed format.',
      kind: 'mcp', location: 'user', enabled: true, definitionRemovalAvailable: false,
      availability: { available: false, detail: 'MCP servers are managed outside AIO.' },
    }
    await act(async () => {
      root.render(<PluginsPage
        harness="omp" skills={[record]} warnings={[]} loading={false}
        askUserEnabled={true} onSetAskUserEnabled={async () => undefined}
        browserEnabled={true} onSetBrowserEnabled={async () => undefined}
        onOpenExternal={() => undefined}
        onRefresh={async () => undefined} onInstall={async () => ({ ok: true, output: '' })}
        onInstallExtension={async () => ({ ok: true, output: '' })}
        onConnectMcp={async () => ({ ok: true, output: '' })} onSetMcpEnabled={async () => ({ ok: true, output: '' })}
      />)
    })

    expect(container.querySelector('button[aria-label="Remove oversized definition"]')).toBeNull()
    expect(container.querySelector('[role="img"][aria-label="Externally managed oversized definition"]')).not.toBeNull()
  })

  it('passes distributionV1 to the project plugin view without falling back to static packages', async () => {
    const grants = vi.fn(async (input: { action: string }) => input.action === 'request'
      ? { ok: true, value: { grantId: 'grant-1', expiresAt: Date.now() + 60_000 } }
      : { ok: true, value: { revoked: true } }) as unknown as NonNullable<PrimeWorkApi['plugins']['projectGrants']>
    const staticPackages = vi.fn() as unknown as NonNullable<PrimeWorkApi['plugins']['staticPackages']>
    const distributionV1 = vi.fn() as unknown as NonNullable<PrimeWorkApi['plugins']['distributionV1']>
    const render = async (distribution?: typeof distributionV1) => act(async () => {
      root.render(<I18nProvider preference="en">
        <PluginsPage harness="omp" skills={[]} warnings={[]} loading={false} projectId="a" activeProjectPath="/repo"
          projectGrants={grants} staticPackages={staticPackages} distributionV1={distribution}
          askUserEnabled browserEnabled onSetAskUserEnabled={vi.fn()} onSetBrowserEnabled={vi.fn()}
          onOpenExternal={vi.fn()} onRefresh={vi.fn()} onInstall={vi.fn()} onInstallExtension={vi.fn()}
          onConnectMcp={vi.fn()} onSetMcpEnabled={vi.fn()}/>
      </I18nProvider>)
    })
    const distributionSection = () => [...container.querySelectorAll('section')]
      .find(item => item.querySelector('h3')?.textContent?.trim() === 'Distribution')
    const manageLabel = () => [...container.querySelectorAll('label')]
      .find(label => label.textContent?.includes('manage'))

    await render()
    expect(distributionSection()?.textContent).toContain('Unavailable or unsupported by this desktop version')
    expect(distributionSection()?.querySelector('button,input')).toBeNull()

    await render(distributionV1)
    expect(distributionSection()?.textContent).toContain('Request distribution access first.')
    expect(manageLabel()?.textContent).toContain('Manage packages and distribution')
    expect(staticPackages).not.toHaveBeenCalled()
    expect(distributionV1).not.toHaveBeenCalled()
  })

  it('only submits local stdio servers for OMP', async () => {
    const connect = vi.fn(async () => ({ ok: true, output: 'saved server' }))
    await act(async () => {
      root.render(<PluginsPage
        harness="omp" skills={[]} warnings={[]} loading={false} activeProjectPath="/repo"
        askUserEnabled={true} onSetAskUserEnabled={async () => undefined}
        browserEnabled={true} onSetBrowserEnabled={async () => undefined}
        onOpenExternal={() => undefined}
        onRefresh={async () => undefined} onInstall={async () => ({ ok: true, output: '' })}
        onInstallExtension={async () => ({ ok: true, output: '' })}
        onConnectMcp={connect} onSetMcpEnabled={async () => ({ ok: true, output: '' })}
      />)
    })
    await act(async () => { container.querySelector<HTMLButtonElement>('.button--primary')!.click() })
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    await act(async () => { [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('Add MCP'))!.click() })
    expect(dialog.textContent).toContain('local stdio server')
    expect(dialog.textContent).not.toContain('Server URL')
    expect(dialog.textContent).not.toContain('Authentication')
    const inputs = dialog.querySelectorAll<HTMLInputElement>('input')
    await act(async () => { changeInput(inputs[0], 'files'); changeInput(inputs[1], 'npx') })
    const args = dialog.querySelector<HTMLTextAreaElement>('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(args, '-y\nserver-files')
      args.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const save = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Save local server')!
    await act(async () => { save.click(); await Promise.resolve(); await Promise.resolve() })
    expect(connect).toHaveBeenCalledWith({ name: 'files', scope: 'user', projectPath: undefined, type: 'stdio', command: 'npx', args: ['-y', 'server-files'] })
  })

  it('keeps unaddressable local MCP keys externally managed', async () => {
    const setMcpEnabled = vi.fn(async () => ({ ok: true, output: '' }))
    const mutateCapability = vi.fn(async () => ({ ok: true, output: '' }))
    const unusual: SkillRecord = {
      id: 'mcp:user:team-docs', name: 'team/docs', description: 'Local stdio MCP server.',
      kind: 'mcp', location: 'user', enabled: true, definitionKey: 'team/docs',
      availability: {
        available: false,
        detail: LOCAL_MCP_STATE_UNAVAILABLE_DETAIL,
      },
    }
    const oversized: SkillRecord = {
      id: 'mcp:user:oversized-local', name: 'oversized local MCP', description: 'Local stdio MCP server.',
      kind: 'mcp', location: 'user', enabled: false, definitionRemovalAvailable: false,
      availability: {
        available: false,
        detail: LOCAL_MCP_STATE_UNAVAILABLE_DETAIL,
      },
    }

    await act(async () => {
      root.render(<PluginsPage
        harness="omp" skills={[unusual, oversized]}
        warnings={[]} loading={false}
        askUserEnabled={true} onSetAskUserEnabled={async () => undefined}
        browserEnabled={true} onSetBrowserEnabled={async () => undefined}
        onOpenExternal={() => undefined}
        onRefresh={async () => undefined} onInstall={async () => ({ ok: true, output: '' })}
        onInstallExtension={async () => ({ ok: true, output: '' })}
        onConnectMcp={async () => ({ ok: true, output: '' })}
        onSetMcpEnabled={setMcpEnabled}
        onMutateCapability={mutateCapability}
      />)
    })

    const unusualStatus = container.querySelector('[role="img"][aria-label="Externally managed team/docs"]')
    expect(container.querySelector(`#${unusualStatus?.getAttribute('aria-describedby')}`)?.textContent).toContain('cannot safely enable or disable')
    expect(container.querySelector(`#${unusualStatus?.getAttribute('aria-describedby')}`)?.textContent).toContain('managed outside AIO')
    expect(container.querySelector('button[aria-label="Disable team/docs"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Remove team/docs"]')).not.toBeNull()
    expect(container.querySelector('button[aria-label="Enable oversized local MCP"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Remove oversized local MCP"]')).toBeNull()
    expect(setMcpEnabled).not.toHaveBeenCalled()
    expect(mutateCapability).not.toHaveBeenCalled()
  })
})
