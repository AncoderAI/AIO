// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../../src/lib/data'
import { I18nProvider } from '../../src/lib/i18n'
import { readInputPredictionEnabled, readPredictionEnabled } from '../../src/lib/prediction'
import { SettingsPage } from '../../src/pages/SettingsPage'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe.each([false, true])('Runtime predictions with showOmpSettings=%s', (showOmpSettings) => {
  afterEach(() => localStorage.clear())

  it.each([
    { locale: 'en', approval: 'OMP approval mode', label: 'Predict my next message', inputLabel: 'Suggest completions as you type', disclosure: ['unsent draft to the current Agent', 'only with supported adapters'] },
    { locale: 'zh-CN', approval: 'OMP 审批模式', label: '预测下一句', inputLabel: '输入续写', disclosure: ['未发送的草稿交给当前 Agent', '仅在支持续写的适配器上可用'] },
  ] as const)('allows disabling both predictions in $locale', ({ locale, label, inputLabel, disclosure, approval }) => {
    const container = document.createElement('div')
    const root = createRoot(container)
    const onUpdate = vi.fn()
    try {
      act(() => root.render(
        <I18nProvider preference={locale}>
          <SettingsPage
            initialSection="agent"
            showOmpSettings={showOmpSettings}
            settings={DEFAULT_SETTINGS}
            providerCatalog={null}
            onUpdate={onUpdate}
            onResetBrowser={vi.fn()}
            onOpenDocs={vi.fn()}
            onDiagnosticsSummary={vi.fn()}
            onExportDiagnostics={vi.fn()}
            onRevealDiagnostics={vi.fn()}
            onRefreshProviders={vi.fn()}
            onRefreshHarnesses={vi.fn()}
            onSetProviderEnabled={vi.fn()}
            onSetAllProvidersEnabled={vi.fn()}
            onSetAllProvidersDisabled={vi.fn()}
            onSetModelEnabled={vi.fn()}
          />
        </I18nProvider>,
      ))
      const findRow = (name: string) => [...container.querySelectorAll('label')].find((item) => item.querySelector('strong')?.textContent === name)
      expect(Boolean(findRow(approval))).toBe(showOmpSettings)
      const row = findRow(label)
      const toggle = row?.querySelector<HTMLInputElement>('input[type="checkbox"]')
      if (!toggle) throw new Error(`Missing prediction toggle for ${locale}`)
      expect(toggle.checked).toBe(true)
      for (const text of ['token', 'Esc', locale === 'en' ? 'editable' : '可直接编辑']) expect(row?.textContent).toContain(text)
      const inputRow = findRow(inputLabel)
      const inputToggle = inputRow?.querySelector<HTMLInputElement>('input[type="checkbox"]')
      if (!inputToggle) throw new Error(`Missing input prediction toggle for ${locale}`)
      expect(inputToggle.checked).toBe(true)
      for (const text of disclosure) expect(inputRow?.textContent).toContain(text)

      act(() => inputToggle.click())
      expect(inputToggle.checked).toBe(false)
      expect(readInputPredictionEnabled()).toBe(false)
      expect(readPredictionEnabled()).toBe(true)
      act(() => inputToggle.click())
      expect(readInputPredictionEnabled()).toBe(true)
      act(() => toggle.click())
      expect(readPredictionEnabled()).toBe(false)
      expect(toggle.checked).toBe(false)
      expect(findRow(inputLabel)).toBeUndefined()
      expect(readInputPredictionEnabled()).toBe(false)
      act(() => toggle.click())
      const restored = findRow(inputLabel)?.querySelector<HTMLInputElement>('input[type="checkbox"]')
      expect(restored?.checked).toBe(true)
      expect(readPredictionEnabled()).toBe(true)
      expect(onUpdate).not.toHaveBeenCalled()
    } finally {
      act(() => root.unmount())
    }
  })
})
