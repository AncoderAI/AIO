import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'

const css = ['base', 'workbench', 'settings'].map((sheet) =>
  readFileSync(new URL(`../../src/styles/${sheet}.css`, import.meta.url), 'utf8'),
).join('\n')

function switchMarkup(name: string, rowClass: string, withText = true) {
  return `<label class="${rowClass}">${withText ? `<span><strong>${name}</strong></span>` : ''}<input type="checkbox" aria-label="${name}"><i aria-hidden="true"><span></span></i></label>`
}

async function openScrolledSettings(page: Page, controls: string) {
  await page.setViewportSize({ width: 1680, height: 1000 })
  await page.setContent(`<style>${css}</style><div id="root"><div class="app-shell"><main class="workbench">
    <header class="title-toolbar">Settings</header><div class="workbench__content"><div class="session-workspace"><div class="conversation-column">
    <div class="workbench-page"><div class="settings-page"><nav class="settings-nav">Sections</nav><div class="settings-content">
    <div class="settings-content__inner"><div style="height: 3200px"></div>${controls}<div style="height: 500px"></div></div>
    </div></div></div></div></div></div></main></div></div>`)
  await page.locator('.settings-content').evaluate((pane) => { pane.scrollTop = 2900 })
}

async function layoutPosition(page: Page) {
  return page.evaluate(() => ({
    rootScroll: document.getElementById('root')?.scrollTop,
    paneScroll: document.querySelector('.settings-content')?.scrollTop,
    providerScroll: document.querySelector('.provider-list')?.scrollTop,
    shellTop: document.querySelector('.app-shell')?.getBoundingClientRect().top,
  }))
}

test('mouse and keyboard switch settings on a scrolled page without moving the workbench', async ({ page }) => {
  const names = ['Show reasoning summaries', 'Show tool calls', 'Automatic headless concurrency']
  await openScrolledSettings(page, names.map((name) => switchMarkup(name, 'settings-toggle')).join(''))
  const before = await layoutPosition(page)

  for (const name of names) {
    const checkbox = page.getByRole('checkbox', { name })
    const track = checkbox.locator('xpath=following-sibling::i')
    const bounds = await track.boundingBox()
    expect(bounds).not.toBeNull()
    if (!bounds) throw new Error(`Missing visible track for ${name}`)
    for (const checked of [true, false]) {
      await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
      await expect(checkbox).toBeChecked({ checked })
      expect(await layoutPosition(page)).toEqual(before)
    }
  }

  await page.keyboard.press('Shift+Tab')
  const previous = page.getByRole('checkbox', { name: 'Show tool calls' })
  await expect(previous).toBeFocused()
  await expect(previous.locator('xpath=following-sibling::i')).toHaveCSS('outline-style', 'solid')
  await page.keyboard.press('Space')
  await expect(previous).toBeChecked()
  expect(await layoutPosition(page)).toEqual(before)
})

test('compact provider and model checkboxes have the same bounds as their visible tracks', async ({ page }) => {
  await openScrolledSettings(page, `<div class="provider-list"><div style="height: 600px"></div>
    <div class="provider-row">${switchMarkup('Provider', 'provider-row__toggle', false)}</div>
    <div class="provider-row">${switchMarkup('Model', 'provider-row__toggle provider-model-row__toggle', false)}</div>
    <div style="height: 420px"></div></div>`)
  await page.locator('.provider-list').evaluate((list) => { list.scrollTop = 600 })
  const before = await layoutPosition(page)
  for (const name of ['Provider', 'Model']) {
    const checkbox = page.getByRole('checkbox', { name })
    const track = checkbox.locator('xpath=following-sibling::i')
    expect(await checkbox.boundingBox()).toEqual(await track.boundingBox())
    await track.click()
    await expect(checkbox).toBeChecked()
    expect(await layoutPosition(page)).toEqual(before)
  }

  await page.keyboard.press('Shift+Tab')
  const provider = page.getByRole('checkbox', { name: 'Provider' })
  await expect(provider).toBeFocused()
  await page.keyboard.press('Space')
  await expect(provider).not.toBeChecked()
  expect(await layoutPosition(page)).toEqual(before)
})
