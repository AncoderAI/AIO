// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TerminalWorkspaceInput } from '../../src/components/TerminalWorkspaceInput'
import { I18nProvider } from '../../src/lib/i18n'
import type { CodingCliPluginStatus } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const plugin = (id: 'omp' | 'claude' | 'codex', ready = true): CodingCliPluginStatus => ({
  id,
  name: id === 'claude' ? 'Claude Code' : id === 'codex' ? 'Codex' : 'OMP',
  version: '1',
  installed: true,
  enabled: true,
  compatible: true,
  available: ready,
  ready,
})

describe('TerminalWorkspaceInput', () => {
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

  async function render(options: Partial<Parameters<typeof TerminalWorkspaceInput>[0]> = {}) {
    const onSend = options.onSend ?? vi.fn(async () => undefined)
    const onSelect = options.onSelect ?? vi.fn()
    await act(async () => root.render(<I18nProvider preference="en"><TerminalWorkspaceInput
      cwd="C:\\repo"
      agent="omp"
      cliPlugins={[plugin('omp'), plugin('claude'), plugin('codex', false)]}
      onSelect={onSelect}
      botPicker={<button type="button" data-testid="bot-choice">Bot</button>}
      onSend={onSend}
      {...options}
    /></I18nProvider>))
    return { onSend, onSelect }
  }

  const input = () => container.querySelector<HTMLTextAreaElement>('[data-testid="terminal-workspace-draft"]')!
  const write = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input(), value)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })

  it('keeps a local draft, selects ready plugins, and sends only through the provided callback', async () => {
    const { onSend, onSelect } = await render()
    expect(container.querySelector('[data-testid="bot-choice"]')).not.toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('.menu-select__trigger')!.click())
    const options = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
    expect(options.map((option) => option.disabled)).toEqual([false, false, true])
    await act(async () => options[1].click())
    expect(onSelect).toHaveBeenCalledWith('claude')

    write('  inspect the repository  ')
    await act(async () => container.querySelector<HTMLButtonElement>('[type="submit"]')!.click())
    expect(onSend).toHaveBeenCalledWith('inspect the repository')
    expect(input().value).toBe('')
  })

  it('shows independent Agent and Bot model controls immediately after their target menus', async () => {
    await render({
      agentModelPicker: <button type="button" data-testid="agent-model">Agent model</button>,
      botPicker: <button type="button" data-testid="bot-choice">Bot</button>,
      botModelPicker: <button type="button" data-testid="bot-model">Bot model</button>,
    })

    const controls = container.querySelector('.terminal-workspace-input__controls')!
    expect([...controls.children].slice(0, 4).map((element) =>
      element.getAttribute('data-testid') ?? element.querySelector('button')?.textContent,
    )).toEqual(['OMP', 'agent-model', 'bot-choice', 'bot-model'])
  })

  it('sends with Worktree unchecked and lets the user opt in or out', async () => {
    const onUseWorktreeChange = vi.fn()
    const { onSend } = await render({ worktreeAvailable: true, onUseWorktreeChange })
    const checkbox = () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(checkbox().checked).toBe(false)
    write('update a file')
    await act(async () => input().form!.requestSubmit())
    expect(onSend).toHaveBeenCalledWith('update a file')

    await act(async () => checkbox().click())
    expect(onUseWorktreeChange).toHaveBeenLastCalledWith(true)
    await render({ worktreeAvailable: true, useWorktree: true, onUseWorktreeChange })
    expect(checkbox().checked).toBe(true)
    await act(async () => checkbox().click())
    expect(onUseWorktreeChange).toHaveBeenLastCalledWith(false)
  })

  it('turns a pasted image into a temporary file path in the draft', async () => {
    const attachImage = vi.fn(async () => 'C:\\Temp\\aio-paste\\paste-1.png')
    ;(window as unknown as { prime?: unknown }).prime = { terminal: { attachImage } }
    try {
      await render()
      const image = new File([Uint8Array.of(137, 80, 78, 71)], 'shot.png', { type: 'image/png' })
      Object.defineProperty(image, 'arrayBuffer', { value: async () => Uint8Array.of(137, 80, 78, 71).buffer })
      const event = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: {
        items: [{ kind: 'file', getAsFile: () => image }],
        getData: () => '',
      } })
      await act(async () => { input().dispatchEvent(event) })
      await vi.waitFor(() => expect(input().value).toBe('C:\\Temp\\aio-paste\\paste-1.png '))
      expect(attachImage).toHaveBeenCalledWith({ type: 'image', mimeType: 'image/png', data: 'iVBORw==' })
      expect(event.defaultPrevented).toBe(true)
    } finally {
      delete (window as unknown as { prime?: unknown }).prime
    }
  })

  it('uses Enter or modified Enter according to the pane setting and restores a failed draft', async () => {
    const onSend = vi.fn(async () => { throw new Error('terminal rejected') })
    await render({ onSend, messageEnterAction: 'newline' })
    write('keep this')
    await act(async () => input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(onSend).not.toHaveBeenCalled()
    await act(async () => {
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    expect(onSend).toHaveBeenCalledWith('keep this')
    expect(input().value).toBe('keep this')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('terminal rejected')
  })
})
