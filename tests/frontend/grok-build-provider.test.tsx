// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HeadlessWorkspaceTabs } from '../../src/components/HeadlessWorkspaceTabs'
import { I18nProvider } from '../../src/lib/i18n'
import { GrokBuildProviderSettings } from '../../src/pages/settings/GrokBuildProviderSettings'
import type { GrokBuildStatus } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  Reflect.deleteProperty(window, 'prime')
  window.localStorage.clear()
})

describe('Grok Build in AIO', () => {
  it('opens the provider authorization page once and enables ordinary and Bot headless chat after login', async () => {
    const url = 'https://cursor.com/sdk-login'
    let current: GrokBuildStatus = { status: 'logged-out', enabled: true }
    const status = vi.fn(async () => current)
    const login = vi.fn(async (): Promise<GrokBuildStatus> => {
      current = { status: 'waiting', enabled: true, url }
      return { status: 'waiting', enabled: true }
    })
    const openExternal = vi.fn(async () => true)
    const createAgentWorktree = vi.fn()
    const listModels = vi.fn(async () => [{ id: 'model-a', displayName: 'Fixture A' }, { id: 'model-b', displayName: 'Fixture B' }])
    const run = vi.fn(async () => ({
      id: 'job', cancel: async () => true,
      result: Promise.resolve({ id: 'job', pluginId: 'grok-build', status: 'completed', text: 'done' }),
    }))
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { grokBuild: { status, login, listModels }, headless: { run }, app: { openExternal }, projects: { createAgentWorktree } },
    })
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const click = async (selector: string) => {
      const button = container.querySelector<HTMLButtonElement>(selector)!
      expect(button).not.toBeNull()
      await act(async () => { button.click() })
    }
    const menuItem = () => [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      .find((button) => button.textContent?.includes('Grok Build'))

    try {
      await act(async () => root.render(<I18nProvider preference="en">
        <GrokBuildProviderSettings />
        <HeadlessWorkspaceTabs projectId="project" cwd="C:\repo" legacy={(_visible, controls) => controls} />
      </I18nProvider>))
      await click('[data-testid="headless-new-runtime"] button')
      expect(menuItem()?.disabled).toBe(true)
      await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })

      const signIn = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Sign in with browser')!
      await act(async () => { signIn.click() })
      expect(login).toHaveBeenCalledTimes(1)
      await vi.waitFor(() => expect(openExternal).toHaveBeenCalledExactlyOnceWith(url))
      expect(container.textContent).toContain('Open login page')

      current = { status: 'logged-in', enabled: true, email: 'fixture@example.test' }
      await act(async () => { window.dispatchEvent(new Event('focus')) })
      expect(container.textContent).toContain('fixture@example.test')
      expect(openExternal).toHaveBeenCalledTimes(1)
      await click('[data-testid="headless-new-bot"] button')
      expect(menuItem()?.disabled).toBe(false)
      await act(async () => { menuItem()!.click() })
      expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain('Grok Build Bot')
      await click('[data-testid="headless-new-runtime"] button')
      expect(menuItem()?.disabled).toBe(false)
      await act(async () => { menuItem()!.click() })
      expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain('Grok Build')
      expect(createAgentWorktree).not.toHaveBeenCalled()
      expect(listModels).not.toHaveBeenCalled()

      const activePage = '[data-headless-tab]:not([hidden])'
      const picker = `${activePage} [data-testid="headless-grok-build-model-picker"] button`
      await click(picker)
      expect(listModels).toHaveBeenCalledOnce()
      const chooseModel = async (name: string) => {
        const item = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
          .find((button) => button.textContent?.includes(name))
        expect(item).toBeDefined()
        await act(async () => item!.click())
      }
      await chooseModel('Fixture A')
      const input = container.querySelector<HTMLTextAreaElement>(`${activePage} [data-testid="headless-bot-input"]`)!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, 'model selection test')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => input.form!.requestSubmit())
      expect(run).toHaveBeenCalledWith(expect.objectContaining({ pluginId: 'grok-build', model: 'model-a' }), expect.any(Function))
      await click('[role="tab"][aria-label^="Grok Build Bot"]')
      expect(container.querySelector(picker)?.textContent).toContain('AIO default model')
      await click(picker)
      await chooseModel('Fixture B')
      expect(container.querySelector(picker)?.textContent).toContain('Fixture B')
      await click('[role="tab"][aria-label^="Grok Build 1"]')
      expect(container.querySelector(picker)?.textContent).toContain('Fixture A')
      expect(listModels).toHaveBeenCalledOnce()

      // Simulate reopening the workspace with a stale cache and a pending SDK refresh.
      const cachedAt = Date.now()
      vi.spyOn(Date, 'now').mockReturnValue(cachedAt + 6 * 60_000)
      let completeRefresh!: (models: { id: string; displayName: string }[]) => void
      listModels.mockImplementationOnce(() => new Promise((resolve) => { completeRefresh = resolve }))
      await act(async () => root.render(<I18nProvider preference="en">
        <HeadlessWorkspaceTabs key="reopened" projectId="project" cwd="C:\repo" legacy={(_visible, controls) => controls} />
      </I18nProvider>))
      expect(listModels).toHaveBeenCalledOnce()
      await click('[data-testid="headless-new-runtime"] button')
      await act(async () => { menuItem()!.click() })
      const openedAt = performance.now()
      await click(picker)
      expect(listModels).toHaveBeenCalledTimes(2)
      expect(container.querySelector('[role="menu"]')?.textContent).toContain('Fixture A')
      expect(performance.now() - openedAt).toBeLessThan(400)
      await act(async () => completeRefresh([{ id: 'new-model', displayName: 'Updated model' }]))
      expect(container.querySelector('[role="menu"]')?.textContent).toContain('Updated model')
    } finally {
      vi.restoreAllMocks()
      await act(async () => root.unmount())
      container.remove()
    }
  })
})
