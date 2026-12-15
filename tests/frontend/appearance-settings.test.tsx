// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../../src/lib/data'
import { I18nProvider } from '../../src/lib/i18n'
import { AppearanceSettings } from '../../src/pages/settings/AppearanceSettings'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('AppearanceSettings', () => {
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
    vi.restoreAllMocks()
  })

  it('follows system language changes and retains explicit language selections', () => {
    const languages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US', 'zh-CN'])
    const update = vi.fn()
    const render = (locale = DEFAULT_SETTINGS.locale) => {
      act(() => root.render(
        <I18nProvider preference={locale}>
          <AppearanceSettings settings={{ ...DEFAULT_SETTINGS, locale }} onUpdate={update} />
        </I18nProvider>,
      ))
    }
    const changeSystemLanguage = (systemLanguage: string) => {
      languages.mockReturnValue([systemLanguage])
      act(() => window.dispatchEvent(new Event('languagechange')))
    }

    render()
    expect(container.querySelector<HTMLSelectElement>('select')?.value).toBe('system')
    expect(container.querySelector('h1')?.textContent).toBe('Appearance')

    changeSystemLanguage('zh-CN')
    expect(container.querySelector('h1')?.textContent).toBe('外观')
    expect(document.documentElement.lang).toBe('zh-CN')

    render('en')
    changeSystemLanguage('zh-CN')
    expect(container.querySelector('h1')?.textContent).toBe('Appearance')
    expect(document.documentElement.lang).toBe('en')
    expect(update).not.toHaveBeenCalled()
  })

  it('selects Dark by default and lets the user switch to Light', () => {
    const update = vi.fn()
    act(() => root.render(<AppearanceSettings settings={DEFAULT_SETTINGS} onUpdate={update} />))

    const choices = container.querySelectorAll<HTMLButtonElement>('.theme-options button')
    expect(container.querySelector('.theme-options .is-active')?.textContent).toBe('Dark')
    act(() => [...choices].find((choice) => choice.textContent === 'Light')!.click())
    expect(update).toHaveBeenCalledWith({ theme: 'light' })
  })

  it('offers only the bounded interface text sizes and persists the selected choice', () => {
    const update = vi.fn()
    act(() => root.render(<AppearanceSettings settings={DEFAULT_SETTINGS} onUpdate={update} />))

    const options = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    expect(options.map((option) => option.textContent)).toEqual(['Smaller', 'Default', 'Larger'])
    expect(options.map((option) => option.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false'])

    act(() => options[2].click())
    expect(update).toHaveBeenCalledWith({ interfaceFontScale: 115 })
  })

  it('enables tiled cards by default and lets the user switch back to tabs', () => {
    const update = vi.fn()
    act(() => root.render(<AppearanceSettings settings={DEFAULT_SETTINGS} onUpdate={update} />))

    const toggle = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      .find((input) => input.closest('label')?.textContent?.includes('Tiled card layout'))!
    expect(DEFAULT_SETTINGS.headlessWorkspaceCards).toBe(true)
    expect(toggle.checked).toBe(true)
    act(() => toggle.click())
    expect(update).toHaveBeenCalledWith({ headlessWorkspaceCards: false })
  })

  it('enables math rendering by default and persists the preference locally', () => {
    const update = vi.fn()
    act(() => root.render(<AppearanceSettings settings={DEFAULT_SETTINGS} onUpdate={update} />))

    const toggle = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      .find((input) => input.closest('label')?.textContent?.includes('Render mathematical formulas'))!
    expect(toggle.checked).toBe(true)
    act(() => toggle.click())
    expect(toggle.checked).toBe(false)
    expect(window.localStorage.getItem('aio.math-rendering-enabled.v1')).toBe('false')
    expect(update).not.toHaveBeenCalled()
  })

  it('renders Simplified Chinese, translates accessibility text, and persists a locale override', () => {
    const update = vi.fn()
    act(() => root.render(
      <I18nProvider preference="zh-CN">
        <AppearanceSettings settings={{ ...DEFAULT_SETTINGS, locale: 'zh-CN' }} onUpdate={update} />
      </I18nProvider>,
    ))

    expect(container.querySelector('h1')?.textContent).toBe('外观')
    expect(container.querySelector('[role="radiogroup"]')?.getAttribute('aria-label')).toBe('界面文本大小')
    expect(container.textContent).toContain('支持 2 种语言')
    expect(container.textContent).toContain('显示数学公式')
    const locale = container.querySelector<HTMLSelectElement>('select')!
    expect([...locale.options].map((option) => option.textContent)).toEqual(['跟随系统', '英语', '简体中文'])
    act(() => {
      locale.value = 'en'
      locale.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(update).toHaveBeenCalledWith({ locale: 'en' })
  })

  it('exposes one tab stop and selects the interface size with arrow, Home, and End keys', () => {
    const update = vi.fn()
    act(() => root.render(<AppearanceSettings settings={DEFAULT_SETTINGS} onUpdate={update} />))

    const group = container.querySelector<HTMLDivElement>('[role="radiogroup"]')!
    const options = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    expect(options.map((option) => option.tabIndex)).toEqual([-1, 0, -1])

    const press = (key: string) => {
      act(() => { group.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })) })
    }

    press('ArrowRight')
    expect(update).toHaveBeenLastCalledWith({ interfaceFontScale: 115 })
    expect(document.activeElement).toBe(options[2])

    press('ArrowLeft')
    expect(update).toHaveBeenLastCalledWith({ interfaceFontScale: 105 })
    expect(document.activeElement).toBe(options[0])

    press('Home')
    expect(update).toHaveBeenLastCalledWith({ interfaceFontScale: 105 })

    press('End')
    expect(update).toHaveBeenLastCalledWith({ interfaceFontScale: 115 })
    expect(update).toHaveBeenCalledTimes(4)
  })
})
