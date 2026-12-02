// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DesktopIdeMenu } from '../../src/components/DesktopIdeMenu'
import { I18nProvider } from '../../src/lib/i18n'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

async function flush() {
  await Promise.resolve()
  await Promise.resolve()
}

describe('DesktopIdeMenu', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    window.localStorage.clear()
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'prime')
    vi.restoreAllMocks()
  })

  function installApi(openDesktopIde = vi.fn(async () => undefined)) {
    const listDesktopIdes = vi.fn(async () => [
      { id: 'vscode' as const, name: 'Visual Studio Code' },
      { id: 'cursor' as const, name: 'Cursor' },
      { id: 'trae' as const, name: 'TRAE' },
    ])
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { app: { listDesktopIdes, openDesktopIde } },
    })
    return { listDesktopIdes, openDesktopIde }
  }

  async function renderMenu() {
    await act(async () => root.render(<I18nProvider preference="en"><DesktopIdeMenu projectRoot={'C:\\repo'} /></I18nProvider>))
  }

  async function openMenu() {
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="desktop-ide-menu-trigger"]')?.click()
      await flush()
    })
  }

  it('rescans installed IDEs whenever the menu opens and launches the current project', async () => {
    const api = installApi()
    await renderMenu()
    const trigger = container.querySelector('[data-testid="desktop-ide-menu-trigger"]')!
    expect(trigger.querySelector('[data-ide-icon="vscode"] img')?.getAttribute('src')).toBeTruthy()
    await openMenu()

    expect(api.listDesktopIdes).toHaveBeenCalledTimes(2)
    expect([...container.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((button) => button.textContent)).toEqual([
      'Visual Studio Code', 'Cursor', 'TTRAE',
    ])
    for (const ide of ['vscode', 'cursor']) {
      expect(container.querySelector(`[role="menuitem"] [data-ide-icon="${ide}"] img`)?.getAttribute('src')).toBeTruthy()
    }

    await act(async () => {
      container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[1]?.click()
      await flush()
    })
    expect(api.openDesktopIde).toHaveBeenCalledWith('cursor', 'C:\\repo')
    expect(container.querySelector('[role="menu"]')).toBeNull()
    expect(trigger.querySelector('[data-ide-icon="cursor"] img')).not.toBeNull()

    await openMenu()
    expect(api.listDesktopIdes).toHaveBeenCalledTimes(3)
    expect(container.querySelector<HTMLElement>('[role="menuitem"]')?.textContent).toBe('Cursor')
  })

  it('shows the most-used installed IDE on the closed trigger after startup', async () => {
    window.localStorage.setItem('aio.desktop-ide-usage.v1', JSON.stringify({ vscode: 2, cursor: 8 }))
    installApi()
    await renderMenu()

    const trigger = container.querySelector('[data-testid="desktop-ide-menu-trigger"]')!
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.querySelector('[data-ide-icon="cursor"] img')).not.toBeNull()
  })

  it('counts only IDE item clicks and restores the winner after reopening the workspace', async () => {
    installApi()
    await renderMenu()
    const key = 'aio.desktop-ide-usage.v1'
    const trigger = () => container.querySelector('[data-testid="desktop-ide-menu-trigger"]')!
    await openMenu()
    expect(window.localStorage.getItem(key)).toBeNull()

    const pick = async (ide: string, clicks = 1) => {
      await act(async () => {
        const item = container.querySelector<HTMLButtonElement>(`[role="menuitem"]:has([data-ide-icon="${ide}"])`)!
        for (let click = 0; click < clicks; click += 1) item.click()
        await flush()
      })
    }
    await pick('vscode')
    await openMenu()
    await pick('cursor', 2)
    await openMenu()
    await pick('trae')

    expect(JSON.parse(window.localStorage.getItem(key)!)).toEqual({ vscode: 1, cursor: 2, trae: 1 })
    expect(trigger().querySelector('[data-ide-icon="cursor"]')).not.toBeNull()
    await act(async () => root.unmount())
    root = createRoot(container)
    await renderMenu()
    expect(trigger().querySelector('[data-ide-icon="cursor"]')).not.toBeNull()
  })

  it('counts an enabled IDE click even when launch fails and leaves the error visible', async () => {
    installApi(vi.fn(async () => { throw new Error('blocked') }))
    await renderMenu()
    await openMenu()

    await act(async () => {
      container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[2]?.click()
      await flush()
    })

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('blocked')
    expect(container.querySelector<HTMLElement>('[role="menuitem"]')?.textContent).toBe('TTRAE')
    expect(JSON.parse(window.localStorage.getItem('aio.desktop-ide-usage.v1') ?? '{}')).toEqual({ trae: 1 })
  })

  it('supports arrow keys, Escape, and outside-click dismissal', async () => {
    installApi()
    await renderMenu()
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="desktop-ide-menu-trigger"]')!
    trigger.focus()
    await act(async () => {
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      await flush()
      await new Promise((resolve) => requestAnimationFrame(resolve))
    })
    expect(document.activeElement).toBe(container.querySelectorAll('[role="menuitem"]')[0])

    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(container.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    await openMenu()
    await act(async () => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })))
    expect(container.querySelector('[role="menu"]')).toBeNull()
  })
})
