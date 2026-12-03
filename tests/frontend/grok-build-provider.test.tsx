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
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { grokBuild: { status, login }, app: { openExternal }, projects: { createAgentWorktree } },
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
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })
})
