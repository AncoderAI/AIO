// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TerminalWorkspaceInput } from '../../src/components/TerminalWorkspaceInput'
import { I18nProvider } from '../../src/lib/i18n'
import type { CodingCliPluginStatus, SkillRecord } from '../../src/types/api'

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

  async function render(options: Partial<Parameters<typeof TerminalWorkspaceInput>[0]> = {}, locale: 'en' | 'zh-CN' = 'en') {
    const onSend = options.onSend ?? vi.fn(async () => undefined)
    const onSelect = options.onSelect ?? vi.fn()
    await act(async () => root.render(<I18nProvider preference={locale}><TerminalWorkspaceInput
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
    expect(onSend).toHaveBeenCalledWith('inspect the repository', expect.any(Function), expect.any(AbortSignal))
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
    expect(onSend).toHaveBeenCalledWith('update a file', expect.any(Function), expect.any(AbortSignal))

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
    expect(onSend).toHaveBeenCalledWith('keep this', expect.any(Function), expect.any(AbortSignal))
    expect(input().value).toBe('keep this')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('terminal rejected')
  })

  it('keeps a late error on its originating tab, even between tabs using the same CLI', async () => {
    let rejectSubmission!: (error: Error) => void
    const request = new Promise<void>((_resolve, reject) => { rejectSubmission = reject })
    const sendFirst = vi.fn(() => request)
    const sendSecond = vi.fn(async () => undefined)
    await render({ submissionTarget: 'omp-1', onSend: sendFirst })
    write('original draft')
    await act(async () => input().form!.requestSubmit())

    await render({ submissionTarget: 'omp-2', onSend: sendSecond })
    expect(input().disabled).toBe(false)
    write('second tab draft')
    await act(async () => rejectSubmission(new Error('Editor did not become ready')))
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(input().value).toBe('second tab draft')
    expect(sendSecond).not.toHaveBeenCalled()

    await render({ submissionTarget: 'omp-1', onSend: sendFirst })
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Editor did not become ready')
    sendFirst.mockResolvedValueOnce(undefined)
    await act(async () => input().form!.requestSubmit())
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('moves a new terminal submission to the resolved tab and keeps another tab’s draft after success', async () => {
    let finishSubmission!: () => void
    const request = new Promise<void>((resolve) => { finishSubmission = resolve })
    const onSend = vi.fn((_prompt: string, bind: (target: string) => void) => {
      bind('launched-tab')
      return request
    })
    await render({ submissionTarget: 'new-omp', onSend })
    write('shared draft')
    await act(async () => input().form!.requestSubmit())

    await render({ submissionTarget: 'launched-tab', onSend })
    expect(input().disabled).toBe(true)
    await render({ submissionTarget: 'other-tab' })
    expect(input().disabled).toBe(false)
    await act(async () => finishSubmission())
    expect(input().value).toBe('shared draft')
  })

  it('shows waiting and confirmed cancellation without a red error', async () => {
    let confirmCancellation!: () => void
    let signal!: AbortSignal
    const request = new Promise<void>((_resolve, reject) => {
      confirmCancellation = () => reject(new Error('Terminal submission cancelled'))
    })
    await render({ canCancelSubmission: true, onSend: (_prompt, _bind, attempt) => {
      signal = attempt
      return request
    } })
    write('keep this draft')
    await act(async () => input().form!.requestSubmit())
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Waiting to send')
    const cancel = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Cancel')
    await act(async () => cancel!.click())
    expect(signal.aborted).toBe(true)
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Cancelling')
    await act(async () => confirmCancellation())
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Cancelled')
    expect(input().value).toBe('keep this draft')
  })

  it('offers retry after a readiness timeout and pauses after an uncertain submission', async () => {
    const onSend = vi.fn(async () => undefined)
      .mockRejectedValueOnce(new Error('Coding CLI did not become ready for terminal input: editor prompt was not detected'))
      .mockRejectedValueOnce(new Error('Terminal submission status unknown: disconnected after paste'))
    await render({ onSend })
    write('keep this draft')
    const sendButton = () => container.querySelector<HTMLButtonElement>('[type="submit"]')!
    await act(async () => sendButton().click())
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Not sent')
    expect(sendButton().getAttribute('aria-label')).toBe('Retry sending to terminal')

    await act(async () => sendButton().click())
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Send status unknown')
    await act(async () => input().form!.requestSubmit())
    expect(onSend).toHaveBeenCalledTimes(2)
    expect(input().value).toBe('keep this draft')
    const acknowledge = [...container.querySelectorAll('button')].find((button) => button.textContent === 'I checked the terminal')
    await act(async () => acknowledge!.click())
    expect(sendButton().disabled).toBe(false)
  })

  it('filters enabled skills, inserts their exact path, and sends the resulting draft', async () => {
    const skills: SkillRecord[] = [
      { id: 'review', name: 'Review', description: 'Review code', kind: 'skill', location: 'project', path: 'C:\\repo\\.codex\\skills\\review\\SKILL.md', enabled: true },
      { id: 'write', name: 'Write', description: 'Write docs', kind: 'skill', location: 'user', path: '/skills/write/SKILL.md', enabled: true },
      { id: 'off', name: 'Off', description: 'Disabled', kind: 'skill', location: 'user', path: '/skills/off/SKILL.md', enabled: false },
      { id: 'tool', name: 'Tool', description: 'An extension', kind: 'extension', location: 'user', path: '/tools/tool/SKILL.md', enabled: true },
    ]
    const { onSend } = await render({ skills })
    write('Before / after')
    await act(async () => { input().setSelectionRange(8, 8); input().dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(2)
    await act(async () => input().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })))
    await act(async () => input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    const expected = `Before  after\n\nRead and execute the skill instructions in "${skills[0].path}".`
    expect(input().value).toBe('Before  after')
    expect(container.querySelector('.slash-skill-chip')?.getAttribute('title')).toBe(skills[0].path)
    await act(async () => input().form!.requestSubmit())
    expect(onSend).toHaveBeenCalledWith(expected, expect.any(Function), expect.any(AbortSignal))
  })

  it('enables an available skill and sends the AIO copy without exposing its path in the draft', async () => {
    const onEnableSkill = vi.fn(async () => '/home/me/.aio/skills/local-review/SKILL.md')
    const { onSend } = await render({ onEnableSkill, skills: [
      { id: 'available', name: 'Review', description: 'Review code', kind: 'skill', location: 'user', path: '/.codex/skills/review/SKILL.md', enabled: false },
    ] })
    write('/rev')
    await act(async () => container.querySelector<HTMLButtonElement>('[role="option"]')?.click())
    expect(onEnableSkill).toHaveBeenCalledWith('/.codex/skills/review/SKILL.md')
    expect(input().value).toBe('')
    expect(container.querySelector('.slash-skill-chip')?.textContent).toContain('Review')
    await act(async () => input().form?.requestSubmit())
    expect(onSend).toHaveBeenCalledWith(expect.stringContaining('/home/me/.aio/skills/local-review/SKILL.md'), expect.any(Function), expect.any(AbortSignal))
  })

  it('leaves native slash commands and IME input to the terminal', async () => {
    const { onSend } = await render({ skills: [{ id: 'review', name: 'Review', description: '', kind: 'skill', location: 'user', path: '/skills/review/SKILL.md', enabled: true }] })
    write('/clear')
    expect(container.querySelector('[role="listbox"]')).toBeNull()
    await act(async () => input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(onSend).toHaveBeenCalledWith('/clear', expect.any(Function), expect.any(AbortSignal))
    write('/rev')
    expect(container.querySelector('[role="listbox"]')).not.toBeNull()
    const composing = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    Object.defineProperty(composing, 'isComposing', { value: true })
    await act(async () => input().dispatchEvent(composing))
    expect(onSend).toHaveBeenCalledTimes(1)
  })

  it('uses Chinese picker copy and inserts a Chinese instruction with the original path', async () => {
    await render({ skills: [{ id: 'review', name: '检查', description: '检查代码', kind: 'skill', location: 'user', path: '/技能/检查/SKILL.md', enabled: true }] }, 'zh-CN')
    write('/')
    expect(container.querySelector('[role="listbox"]')?.getAttribute('aria-label')).toBe('选择技能')
    await act(async () => input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })))
    expect(input().value).toBe('')
    expect(container.querySelector('.slash-skill-chip')?.textContent).toContain('检查')
    const onSend = vi.fn(async () => undefined)
    await render({ onSend, skills: [{ id: 'review', name: '检查', description: '检查代码', kind: 'skill', location: 'user', path: '/技能/检查/SKILL.md', enabled: true }] }, 'zh-CN')
    await act(async () => input().form!.requestSubmit())
    expect(onSend).toHaveBeenCalledWith('请读取并执行 "/技能/检查/SKILL.md" 中的技能说明。', expect.any(Function), expect.any(AbortSignal))
  })

  it('keeps a skill chip after failed delivery, removes it on request, and clears it after success', async () => {
    const skill: SkillRecord = { id: 'review', name: 'Review', description: '', kind: 'skill', location: 'user', path: 'C:\\skills\\review\\SKILL.md', enabled: true }
    const onSend = vi.fn(async () => { throw new Error('not ready') })
    await render({ skills: [skill], onSend })
    write('/')
    await act(async () => container.querySelector<HTMLButtonElement>('[role="option"]')!.click())
    expect(input().value).toBe('')
    await act(async () => input().form!.requestSubmit())
    expect(onSend).toHaveBeenCalledWith(`Read and execute the skill instructions in "${skill.path}".`, expect.any(Function), expect.any(AbortSignal))
    expect(container.querySelector('.slash-skill-chip')).not.toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Remove Review"]')!.click())
    expect(container.querySelector('.slash-skill-chip')).toBeNull()
    write('/')
    await act(async () => container.querySelector<HTMLButtonElement>('[role="option"]')!.click())
    await render({ skills: [skill], onSend: vi.fn(async () => undefined) })
    await act(async () => input().form!.requestSubmit())
    expect(container.querySelector('.slash-skill-chip')).toBeNull()
  })
})
