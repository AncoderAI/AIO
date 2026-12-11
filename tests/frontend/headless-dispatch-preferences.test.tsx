// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../../src/lib/data'
import { I18nProvider } from '../../src/lib/i18n'
import { HeadlessDispatchPreferences } from '../../src/pages/settings/HeadlessDispatchPreferences'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

it('defaults to adaptive admission and exposes the manual cap when automatic mode is disabled', async () => {
  const onUpdate = vi.fn()
  const render = (automatic: boolean) => act(() => root.render(
    <I18nProvider preference="en">
      <HeadlessDispatchPreferences
        settings={{ ...DEFAULT_SETTINGS, headlessAutoConcurrency: automatic }}
        onUpdate={onUpdate}
      />
    </I18nProvider>,
  ))

  render(true)
  const automatic = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    .find((input) => input.closest('label')?.textContent?.includes('Automatic headless concurrency'))!
  const fixedLimit = container.querySelector<HTMLInputElement>('#resource-limit-headlessMaxActiveJobs')!
  expect(automatic.checked).toBe(true)
  expect(fixedLimit.value).toBe('100')
  expect(fixedLimit.disabled).toBe(true)

  await act(async () => automatic.click())
  expect(onUpdate).toHaveBeenCalledWith({ headlessAutoConcurrency: false })
  render(false)
  expect(container.querySelector<HTMLInputElement>('#resource-limit-headlessMaxActiveJobs')?.disabled).toBe(false)
})
