// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BotSelector, type BotChoice } from '../../src/components/BotSelector'
import { I18nProvider } from '../../src/lib/i18n'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('BotSelector', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  it('defaults to no Bot and exposes every supported coding CLI', async () => {
    const change = vi.fn<(choice: BotChoice) => void>()
    await act(async () =>
      root.render(
        <I18nProvider preference="en">
          <BotSelector value="none" onChange={change} />
        </I18nProvider>,
      ),
    )

    const select = container.querySelector<HTMLSelectElement>('[data-testid="bot-selector"]')!
    expect(select.value).toBe('none')
    expect(Array.from(select.options, (option) => option.value)).toEqual(['none', 'omp', 'claude', 'codex'])

    select.value = 'claude'
    await act(async () => select.dispatchEvent(new Event('change', { bubbles: true })))
    expect(change).toHaveBeenCalledWith('claude')
  })
})
