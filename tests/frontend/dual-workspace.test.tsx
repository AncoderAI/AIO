// @vitest-environment jsdom

import { act, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DualWorkspace } from '../../src/components/DualWorkspace'
import { I18nProvider } from '../../src/lib/i18n'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('DualWorkspace', () => {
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

  it('keeps both pane contents mounted while collapsing them independently', async () => {
    let terminalMounts = 0
    let headlessMounts = 0
    function Content({ side }: { side: 'terminal' | 'headless' }) {
      const [draft, setDraft] = useState('')
      useEffect(() => { if (side === 'terminal') terminalMounts += 1; else headlessMounts += 1 }, [side])
      return <input data-testid={`${side}-draft`} value={draft} onChange={(event) => setDraft(event.target.value)} />
    }
    function Harness() {
      const [terminalCollapsed, setTerminalCollapsed] = useState(false)
      const [headlessCollapsed, setHeadlessCollapsed] = useState(false)
      return <DualWorkspace
        terminal={<Content side="terminal" />}
        headless={<Content side="headless" />}
        terminalCollapsed={terminalCollapsed}
        headlessCollapsed={headlessCollapsed}
        onToggleTerminal={() => setTerminalCollapsed((value) => !value)}
        onToggleHeadless={() => setHeadlessCollapsed((value) => !value)}
      />
    }
    await act(async () => root.render(<I18nProvider preference="en"><Harness /></I18nProvider>))
    expect(container.querySelector('[data-workspace-pane="headless"] header strong')?.textContent).toBe('Bot workspace')
    const botToggle = container.querySelector<HTMLButtonElement>('[data-testid="toggle-headless-workspace"]')!
    expect(botToggle.getAttribute('aria-label')).toBe('Collapse Bot workspace')
    const terminalDraft = container.querySelector<HTMLInputElement>('[data-testid="terminal-draft"]')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(terminalDraft, 'terminal text')
      terminalDraft.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="toggle-terminal-workspace"]')!.click())
    expect(container.querySelector('[data-workspace-pane="terminal"] [hidden]')).not.toBeNull()
    expect(container.querySelector('[data-workspace-pane="headless"] [hidden]')).toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="toggle-terminal-workspace"]')!.click())
    expect(container.querySelector<HTMLInputElement>('[data-testid="terminal-draft"]')?.value).toBe('terminal text')

    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="toggle-headless-workspace"]')!.click())
    expect(botToggle.getAttribute('aria-label')).toBe('Expand Bot workspace')
    expect(container.querySelector('[data-workspace-pane="headless"] [hidden]')).not.toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="toggle-terminal-workspace"]')!.click())
    expect(container.querySelector('[data-testid="dual-workspace"]')?.getAttribute('data-terminal-collapsed')).toBe('true')
    expect(container.querySelector('[data-testid="dual-workspace"]')?.getAttribute('data-headless-collapsed')).toBe('true')
    expect(terminalMounts).toBe(1)
    expect(headlessMounts).toBe(1)
  })
})
