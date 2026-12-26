// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../../src/lib/data'
import { I18nProvider } from '../../src/lib/i18n'
import { readInputPredictionEnabled, readPredictionEnabled, setPredictionEnabled } from '../../src/lib/prediction'
import { AgentSettings } from '../../src/pages/settings/AgentSettings'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('AgentSettings predictions', () => {
  afterEach(() => localStorage.clear())

  it.each([
    { locale: 'en', label: 'Predict next steps', inputLabel: 'Suggest completions as you type', disclosure: ['unsent draft to the current Agent', 'only with supported adapters'] },
    { locale: 'zh-CN', label: '预测下一步', inputLabel: '输入续写', disclosure: ['未发送的草稿交给当前 Agent', '仅在支持续写的适配器上可用'] },
  ] as const)('requires separate opt-in for draft completions in $locale', ({ locale, label, inputLabel, disclosure }) => {
    const container = document.createElement('div')
    const root = createRoot(container)
    const onUpdate = vi.fn()
    try {
      act(() => root.render(
        <I18nProvider preference={locale}>
          <AgentSettings settings={DEFAULT_SETTINGS} onUpdate={onUpdate} onRefreshHarnesses={vi.fn()} />
        </I18nProvider>,
      ))
      const findRow = (name: string) => [...container.querySelectorAll('label')].find((item) => item.querySelector('strong')?.textContent === name)
      const row = findRow(label)
      const toggle = row?.querySelector<HTMLInputElement>('input[type="checkbox"]')
      if (!toggle) throw new Error(`Missing prediction toggle for ${locale}`)
      expect(toggle.checked).toBe(false)
      for (const text of ['token', 'Tab', 'Esc']) expect(row?.textContent).toContain(text)
      expect(findRow(inputLabel)).toBeUndefined()

      act(() => toggle.click())
      expect(readPredictionEnabled()).toBe(true)
      expect(toggle.checked).toBe(true)
      const inputRow = findRow(inputLabel)
      const inputToggle = inputRow?.querySelector<HTMLInputElement>('input[type="checkbox"]')
      if (!inputToggle) throw new Error(`Missing input prediction toggle for ${locale}`)
      expect(inputToggle.checked).toBe(false)
      expect(readInputPredictionEnabled()).toBe(false)
      for (const text of disclosure) expect(inputRow?.textContent).toContain(text)

      act(() => inputToggle.click())
      expect(readInputPredictionEnabled()).toBe(true)
      expect(inputToggle.checked).toBe(true)
      act(() => setPredictionEnabled(false))
      expect(toggle.checked).toBe(false)
      expect(findRow(inputLabel)).toBeUndefined()
      expect(readInputPredictionEnabled()).toBe(false)
      act(() => toggle.click())
      const restored = findRow(inputLabel)?.querySelector<HTMLInputElement>('input[type="checkbox"]')
      expect(restored?.checked).toBe(true)
      act(() => restored?.click())
      expect(readInputPredictionEnabled()).toBe(false)
      expect(readPredictionEnabled()).toBe(true)
      expect(onUpdate).not.toHaveBeenCalled()
    } finally {
      act(() => root.unmount())
    }
  })
})
