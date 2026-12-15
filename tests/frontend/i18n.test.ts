import { describe, expect, it } from 'vitest'
import { resolveLocale, translate } from '../../src/lib/i18n'

describe('i18n', () => {
  it('keeps the file tree search placeholder compact', () => {
    expect(translate('zh-CN', 'inspector.files.unifiedSearchPlaceholder')).toBe('搜索')
    expect(translate('en', 'inspector.files.unifiedSearchPlaceholder')).toBe('Search')
  })

  it('detects Simplified Chinese system locales without treating Traditional Chinese as Simplified', () => {
    expect(resolveLocale('system', ['zh-CN'])).toBe('zh-CN')
    expect(resolveLocale('system', ['zh-Hans-US'])).toBe('zh-CN')
    expect(resolveLocale('system', ['zh-TW', 'en-US'])).toBe('en')
    expect(resolveLocale('system', ['fr-FR', 'zh-SG'])).toBe('zh-CN')
  })

  it('uses the first supported system language', () => {
    expect(resolveLocale('system', ['en-US', 'zh-CN'])).toBe('en')
    expect(resolveLocale('system', ['zh-CN', 'en-US'])).toBe('zh-CN')
    expect(resolveLocale('system', ['fr-FR'])).toBe('en')
  })

  it('honors an explicit locale preference over the system locale', () => {
    expect(resolveLocale('en', ['zh-CN'])).toBe('en')
    expect(resolveLocale('zh-CN', ['en-US'])).toBe('zh-CN')
  })

  it('interpolates values and selects plural forms', () => {
    expect(translate('en', 'appearance.language.available', { count: 1 })).toBe('1 language available')
    expect(translate('en', 'appearance.language.available', { count: 2 })).toBe('2 languages available')
    expect(translate('zh-CN', 'appearance.language.available', { count: 2 })).toBe('支持 2 种语言')
    // common.reload is fully translated (used on the top-level fatal-error screen in main.tsx,
    // which renders outside the I18nProvider tree and calls translate() directly).
    expect(translate('zh-CN', 'common.reload')).toBe('重新加载 AIO')
    expect(translate('en', 'common.reload')).toBe('Reload AIO')
  })
})
