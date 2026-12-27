// @vitest-environment jsdom

import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it.each(['light', 'dark'])('uses the agent summary color only in dark mode (%s)', (theme) => {
  const root = document.documentElement
  const previous = root.dataset.theme
  const style = document.createElement('style')
  // Give the tokens distinct colors because jsdom may leave var() unresolved.
  style.textContent = ['styles/base', 'styles/transcript', 'components/HeadlessBotWorkspace']
    .map((path) => readFileSync(`src/${path}.css`, 'utf8'))
    .join('\n')
    .replaceAll('var(--text)', 'black')
    .replaceAll('var(--text-secondary)', 'gray')
  const fixture = document.createElement('div')
  fixture.innerHTML = `
    <div class="agent-message__summary"></div>
    <div class="headless-bot-message is-assistant"><div class="prose"></div></div>
    <div class="headless-bot-message is-user"><p></p></div>`
  root.dataset.theme = theme
  document.head.append(style)
  document.body.append(fixture)
  const color = (selector: string) => {
    const element = fixture.querySelector(selector)
    if (!element) throw new Error(selector)
    return getComputedStyle(element).color
  }
  try {
    const summary = color('.agent-message__summary')
    const body = getComputedStyle(document.body).color
    expect(summary).not.toBe(body)
    const expected = theme === 'dark' ? summary : body
    expect(color('.prose')).toBe(expected)
    expect(color('p')).toBe(expected)
  } finally {
    fixture.remove()
    style.remove()
    if (previous === undefined) delete root.dataset.theme
    else root.dataset.theme = previous
  }
})
