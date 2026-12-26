// @vitest-environment jsdom

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyCodingDelta, CodingCliPanel, type CodingChoice } from '../../src/components/CodingCliPanel'
import { CodingCliPluginsSettings } from '../../src/components/CodingCliPluginsSettings'
import { I18nProvider } from '../../src/lib/i18n'
import type { CodingCliPluginStatus, SkillRecord } from '../../src/types/api'
import type { CodingSession } from '../../src/types/coding'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('CodingCliPanel', () => {
  let container: HTMLDivElement
  let root: Root
  let eventHandler: ((event: { payload: unknown }) => void) | undefined

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    delete (window as typeof window & { __TAURI__?: unknown }).__TAURI__
    vi.restoreAllMocks()
  })

  it('names the active Bot when terminal delivery overrides the selected CLI', async () => {
    ;(window as typeof window & { __TAURI__?: unknown }).__TAURI__ = {
      core: { invoke: vi.fn() },
      event: { listen: vi.fn(async () => () => undefined) },
    }
    const plugins: CodingCliPluginStatus[] = [{
      id: 'claude', name: 'Claude Code', version: '1', installed: true, enabled: true, compatible: true, available: true, ready: true,
    }]
    await act(async () => root.render(
      <I18nProvider preference="en">
        <CodingCliPanel
          cwd="C:/project"
          selected="claude"
          cliPlugins={plugins}
          onSelect={vi.fn()}
          onSendToTerminal={vi.fn(async () => undefined)}
          terminalTarget="Codex Bot"
          renderOmp={() => null}
          onError={vi.fn()}
        />
      </I18nProvider>,
    ))
    expect(container.querySelector<HTMLTextAreaElement>('.coding-cli-composer textarea')?.placeholder)
      .toBe('Send text to the Codex Bot terminal')
  })

  it('enables and sends a selected skill only in terminal delivery mode', async () => {
    ;(window as typeof window & { __TAURI__?: unknown }).__TAURI__ = {
      core: { invoke: vi.fn(async () => ({ claude: { available: true }, codex: { available: true } })) },
      event: { listen: vi.fn(async () => () => undefined) },
    }
    const skill: SkillRecord = { id: 'review', name: 'Review', description: 'Review code', kind: 'skill', location: 'user', path: '/skills/review/SKILL.md', enabled: false }
    const enable = vi.fn(async () => '/aio/review/SKILL.md')
    const send = vi.fn().mockRejectedValueOnce(new Error('Disconnected')).mockResolvedValueOnce(undefined)
    await act(async () => root.render(<I18nProvider preference="en"><CodingCliPanel
      cwd="C:/project" selected="claude" skills={[skill]} onEnableSkill={enable}
      onSelect={vi.fn()} onSendToTerminal={send} renderOmp={() => null} onError={vi.fn()}
    /></I18nProvider>))
    const input = container.querySelector<HTMLTextAreaElement>('.coding-cli-composer textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, '/rev')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => container.querySelector<HTMLButtonElement>('[role="option"]')!.click())
    expect(enable).toHaveBeenCalledWith(skill.path)
    expect(input.value).toBe('')
    const sendButton = container.querySelector<HTMLButtonElement>('.coding-cli-composer button[type="submit"]')!
    expect(sendButton.disabled).toBe(false)
    await act(async () => sendButton.click())
    expect(send).toHaveBeenCalledWith('Read and execute the skill instructions in "/aio/review/SKILL.md".')
    expect(container.querySelector('.slash-skill-chip')).not.toBeNull()
    await act(async () => sendButton.click())
    expect(container.querySelector('.slash-skill-chip')).toBeNull()
  })

  it('selects an installed CLI and keeps a newer streaming revision', async () => {
    let resolveSend!: (session: CodingSession) => void
    let sendCount = 0
    const sendResult = new Promise<CodingSession>((resolve) => { resolveSend = resolve })
    const launch = vi.fn()
    const invoke = vi.fn(async (_command: string, input?: Record<string, unknown>) => {
      const channel = input?.channel
      if (channel === 'coding:status') return { claude: { available: true }, codex: { available: false } }
      if (channel === 'coding:send') {
        if (++sendCount > 1) throw new Error('Project authorization failed')
        return sendResult
      }
      throw new Error('Unexpected channel ' + channel)
    })
    ;(window as typeof window & { __TAURI__?: unknown }).__TAURI__ = {
      core: { invoke },
      event: { listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
        expect(name).toBe('coding-event')
        eventHandler = handler
        return () => undefined
      }) },
    }

    function Harness() {
      const [choice, setChoice] = useState<CodingChoice>('omp')
      return <I18nProvider preference="en"><CodingCliPanel cwd="C:/project" selected={choice} onSelect={setChoice} onLaunch={launch} renderOmp={(picker, visible) => <div hidden={!visible}><p>OMP view</p><button type="button">+</button>{picker}</div>} onError={vi.fn()} /></I18nProvider>
    }

    await act(async () => root.render(<Harness />))
    await act(async () => undefined)
    const runtime = document.querySelector('[data-testid="coding-runtime-select"]')!
    expect(runtime.previousElementSibling?.textContent).toBe('+')
    const trigger = runtime.querySelector<HTMLButtonElement>('button')!
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    await act(async () => trigger.click())
    const options = [...runtime.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
    expect(options).toHaveLength(3)
    expect(options[0].textContent).toContain('OMP')
    expect(options[1].textContent).toContain('Claude Code')
    expect(options[2].textContent).toContain('Codex')
    expect(options.map((option) => option.disabled)).toEqual([false, false, true])
    await act(async () => options[1].click())
    expect(launch).toHaveBeenLastCalledWith('claude')
    expect(document.querySelector('.coding-cli-composer [data-testid="coding-runtime-select"]')?.previousElementSibling?.getAttribute('aria-label')).toBe('New conversation')
    expect(container.querySelector('.coding-cli-panel__header select')).toBeNull()
    expect(container.textContent).not.toContain('Start a new conversation')
    expect(container.textContent).not.toContain('previous result')
    expect(invoke.mock.calls.some((call) => call[1]?.channel === 'coding:list-summaries')).toBe(false)
    expect(document.querySelector('.coding-cli-panel__header select')).toBeNull()
    expect(invoke.mock.calls.filter((call) => call[1]?.channel === 'coding:list-summaries')).toHaveLength(0)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="New conversation"]')!.click())
    expect(launch).toHaveBeenLastCalledWith('claude', true)
    expect(container.textContent).not.toContain('previous result')
    const textarea = document.querySelector<HTMLTextAreaElement>('.coding-cli-composer textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, 'Review this')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const sendCalls = () => invoke.mock.calls.filter((call) => call[1]?.channel === 'coding:send')
    const enter = (options: KeyboardEventInit = {}) => new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options })
    const newline = enter({ shiftKey: true })
    const composing = enter({ isComposing: true })
    await act(async () => { textarea.dispatchEvent(newline); textarea.dispatchEvent(composing) })
    expect(newline.defaultPrevented).toBe(false)
    expect(composing.defaultPrevented).toBe(false)
    expect(sendCalls()).toHaveLength(0)
    await act(async () => { textarea.dispatchEvent(enter()); textarea.dispatchEvent(enter()) })
    expect(sendCalls()).toHaveLength(1)
    expect(container.textContent).toContain('Sending…')
    expect(sendCalls()[0][1]?.args).toEqual([{ cwd: 'C:/project', provider: 'claude', sessionId: undefined, prompt: 'Review this' }])
    expect(container.textContent).toContain('Review this')
    expect(container.querySelector('.coding-cli-message.is-assistant.is-streaming p')?.textContent).toBe('')

    const unrelatedProvider: CodingSession = { id: 'codex-other', provider: 'codex', cwd: 'C:\\Project', status: 'running', revision: 2, messages: [{ role: 'user', text: 'Review this' }, { role: 'assistant', text: 'wrong provider' }] }
    const unrelatedProject: CodingSession = { id: 'claude-other', provider: 'claude', cwd: 'D:\\Elsewhere', status: 'running', revision: 2, messages: [{ role: 'user', text: 'Review this' }, { role: 'assistant', text: 'wrong project' }] }
    await act(async () => {
      eventHandler?.({ payload: { event: 'coding:changed', payload: unrelatedProvider } })
      eventHandler?.({ payload: { event: 'coding:changed', payload: unrelatedProject } })
    })
    expect(container.textContent).not.toContain('wrong provider')
    expect(container.textContent).not.toContain('wrong project')

    const connecting: CodingSession = { id: 'claude-1', provider: 'claude', cwd: 'C:\\Project', status: 'running', progress: 'connecting', revision: 2, messages: [{ role: 'user', text: 'Review this' }, { role: 'assistant', text: '' }] }
    const admittedListener = eventHandler
    await act(async () => admittedListener?.({ payload: { event: 'coding:changed', payload: connecting } }))
    expect(container.textContent).toContain('Connecting to Claude Code')
    expect(textarea.disabled).toBe(false)
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, 'Follow-up draft')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      textarea.dispatchEvent(enter())
    })
    expect(sendCalls()).toHaveLength(1)
    const newer: CodingSession = { ...connecting, progress: undefined, revision: 3, messages: [{ role: 'user', text: 'Review this' }, { role: 'assistant', text: 'first ' }] }
    const firstDelta = { id: newer.id, provider: newer.provider, cwd: newer.cwd, revision: 3, messageIndex: 1, offset: 0, chunk: 'first ' }
    await act(async () => admittedListener?.({ payload: { event: 'coding:delta', payload: firstDelta } }))
    // Markdown trims trailing whitespace in the DOM. The next delta at offset 6
    // verifies that the underlying message retained the space.
    expect(container.textContent).toContain('first')
    expect(container.textContent).toContain('Claude Code is responding')
    expect(container.querySelector('.coding-cli-message.is-assistant.is-streaming p')?.textContent?.trimEnd()).toBe('first')
    const secondDelta: CodingSession = { ...newer, revision: 4, messages: [{ role: 'user', text: 'Review this' }, { role: 'assistant', text: 'first second' }] }
    await act(async () => {
      eventHandler?.({ payload: { event: 'coding:delta', payload: firstDelta } })
      eventHandler?.({ payload: { event: 'coding:delta', payload: { ...firstDelta, revision: 4, offset: 6, chunk: 'second' } } })
    })
    await vi.waitFor(() => expect(container.textContent).toContain('first second'))
    expect(invoke.mock.calls.some((call) => (call[1] as { channel?: string })?.channel === 'coding:send')).toBe(true)
    await act(async () => resolveSend({ ...newer, revision: 1, messages: [{ role: 'assistant', text: 'stale result' }] }))
    expect(container.textContent).toContain('first second')
    expect(container.textContent).not.toContain('stale result')
    const completed: CodingSession = { ...secondDelta, status: 'idle', revision: 5, messages: [{ role: 'user', text: 'Review this' }, { role: 'assistant', text: 'first second done' }] }
    await act(async () => eventHandler?.({ payload: { event: 'coding:changed', payload: completed } }))
    expect(container.textContent).toContain('first second done')
    expect(textarea.value).toBe('Follow-up draft')
    expect(container.querySelector('.coding-cli-message.is-streaming')).toBeNull()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, 'Retry')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => document.querySelector<HTMLButtonElement>('.coding-cli-composer button[type="submit"]')!.click())
    expect(sendCalls()).toHaveLength(2)
    expect(container.querySelector('.coding-cli-composer [role="alert"]')?.textContent).toBe('Project authorization failed')
    expect(textarea.value).toBe('Retry')
  })

  it('loads older ordinary CLI history without shifting live delta indexes', async () => {
    const reads: unknown[][] = []
    const tail: CodingSession & { olderCursor?: string } = {
      id: 'claude-history', provider: 'claude', cwd: 'C:/project', status: 'idle', revision: 2,
      olderCursor: 'older-1',
      messages: [{ role: 'user', text: 'latest prompt' }, { role: 'assistant', text: 'latest answer' }],
    }
    const invoke = vi.fn(async (_command: string, input?: Record<string, unknown>) => {
      if (input?.channel === 'coding:status') return { claude: { available: true }, codex: { available: false } }
      if (input?.channel === 'coding:send') return { ...tail, revision: 1, olderCursor: undefined }
      if (input?.channel === 'coding:read') {
        const args = input.args as unknown[]
        reads.push(args)
        if (args[2] === 'older-1') return {
          ...tail, olderCursor: undefined,
          messages: [{ role: 'user', text: 'old prompt', images: [{ type: 'image', mimeType: 'image/png', data: 'YWJj' }] },
            { role: 'assistant', text: 'old answer' }],
        }
        return tail
      }
      throw new Error('Unexpected channel ' + input?.channel)
    })
    ;(window as typeof window & { __TAURI__?: unknown }).__TAURI__ = {
      core: { invoke },
      event: { listen: vi.fn(async (_name: string, handler: (event: { payload: unknown }) => void) => {
        eventHandler = handler
        return () => undefined
      }) },
    }
    await act(async () => root.render(<I18nProvider preference="en"><CodingCliPanel cwd="C:/project" selected="claude"
      onSelect={vi.fn()} renderOmp={(picker, visible) => <div hidden={!visible}>{picker}</div>} onError={vi.fn()} /></I18nProvider>))
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, 'latest prompt')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => textarea.form!.requestSubmit())
    await act(async () => eventHandler?.({ payload: { event: 'coding:delta', payload: {
      id: tail.id, provider: tail.provider, cwd: tail.cwd, revision: 2, messageIndex: 1, offset: 99, chunk: 'gap',
    } } }))
    const loadEarlier = () => [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.includes('Load earlier output'))
    await vi.waitFor(() => expect(loadEarlier()).toBeDefined())
    expect(reads).toEqual([['C:/project', tail.id]])
    await act(async () => loadEarlier()!.click())
    await vi.waitFor(() => expect(container.textContent).toContain('old answer'))
    expect(container.querySelector('.coding-cli-message img')?.getAttribute('src')).toBe('data:image/png;base64,YWJj')
    expect(reads).toEqual([['C:/project', tail.id], ['C:/project', tail.id, 'older-1']])
    expect(container.textContent).toContain('latest answer')
    expect(container.textContent).not.toContain('Load earlier output')

    await act(async () => eventHandler?.({ payload: { event: 'coding:delta', payload: {
      id: tail.id, provider: tail.provider, cwd: tail.cwd, revision: 3, messageIndex: 1, offset: 13, chunk: ' updated',
    } } }))
    expect(container.textContent).not.toContain('old answer')
    expect(container.textContent).toContain('latest answer updated')

    const base = { id: tail.id, provider: tail.provider, cwd: tail.cwd, messageIndex: 1 }
    await act(async () => eventHandler?.({ payload: { event: 'coding:batch', payload: [
      { event: 'coding:delta', payload: { ...base, revision: 4, offset: 21, chunk: ' twice' } },
      { event: 'coding:activity', payload: { ...base, revision: 5, updates: [
        { type: 'upsert', activity: { id: 'tool', kind: 'command', command: 'git status', output: '', status: 'running' } },
      ] } },
      { event: 'coding:delta', payload: { ...base, revision: 5, offset: 27, chunk: ' stale' } },
      { event: 'coding:delta', payload: { ...base, revision: 6, offset: 27, chunk: ' more' } },
    ] } }))
    expect(container.textContent).toContain('latest answer updated twice more')
    expect(container.textContent).not.toContain('stale')
  })

  it('shows enabled plugins, marks unavailable executables, and supports an empty registry', async () => {
    const manage = vi.fn()
    const refreshPlugins = vi.fn()
    const select = vi.fn()
    const launch = vi.fn()
    const statuses: CodingCliPluginStatus[] = [
      { id: 'omp', name: 'OMP Custom', version: '1', installed: true, enabled: true, compatible: true, available: false, ready: false },
      { id: 'claude', name: 'Claude Custom', version: '1', installed: true, enabled: false, compatible: true, available: true, ready: false },
      { id: 'codex', name: 'Codex Custom', version: '1', installed: true, enabled: true, compatible: true, available: true, ready: true },
    ]
    const render = (plugins: CodingCliPluginStatus[]) => root.render(
      <I18nProvider preference="en"><CodingCliPanel cwd="C:/project" selected="claude" cliPlugins={plugins}
        onSelect={select} onLaunch={launch} onManageCliPlugins={manage} onRefreshCliPlugins={refreshPlugins}
        renderOmp={(picker, visible) => <div hidden={!visible}><p>OMP registry view</p>{picker}</div>} onError={vi.fn()} /></I18nProvider>,
    )

    await act(async () => render(statuses))
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="coding-runtime-select"] button')!
    expect(trigger.textContent).toContain('Select coding agent')
    expect(container.textContent).not.toContain('OMP registry view')
    await act(async () => trigger.click())
    expect(refreshPlugins).toHaveBeenCalledOnce()
    const options = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
    expect(options.map((option) => option.textContent)).toEqual(expect.arrayContaining([expect.stringContaining('OMP Custom'), expect.stringContaining('Codex Custom')]))
    expect(options).toHaveLength(2)
    expect(options.find((option) => option.textContent?.includes('OMP Custom'))?.disabled).toBe(true)
    expect(select).not.toHaveBeenCalled()
    expect(launch).not.toHaveBeenCalled()
    await act(async () => options.find((option) => option.textContent?.includes('Codex Custom'))?.click())
    expect(select).toHaveBeenCalledWith('codex')
    expect(launch).toHaveBeenCalledWith('codex')

    await act(async () => render([]))
    expect(container.textContent).toContain('Install or enable a coding agent')
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="manage-coding-plugins"]')?.click())
    expect(manage).toHaveBeenCalledOnce()
  })

  it('does not request previous conversation history', async () => {
    const invoke = vi.fn(async (_command: string, input?: Record<string, unknown>) => {
      if (input?.channel === 'coding:status') return { claude: { available: true }, codex: { available: true } }
      throw new Error(`Unexpected channel ${String(input?.channel)}`)
    })
    ;(window as typeof window & { __TAURI__?: unknown }).__TAURI__ = {
      core: { invoke }, event: { listen: vi.fn(async () => () => undefined) },
    }
    await act(async () => root.render(<I18nProvider preference="en"><CodingCliPanel cwd="C:/project" selected="claude"
      onSelect={vi.fn()} renderOmp={(picker, visible) => <div hidden={!visible}>{picker}</div>} onError={vi.fn()} /></I18nProvider>))
    expect(container.querySelector('.coding-cli-panel__header select')).toBeNull()
    expect(invoke.mock.calls.some((call) => call[1]?.channel === 'coding:list-summaries')).toBe(false)
  })

  it('manages installation and enablement without hiding missing CLI guidance', async () => {
    const change = vi.fn(async () => undefined)
    const refresh = vi.fn(async () => undefined)
    const plugins: CodingCliPluginStatus[] = [
      { id: 'omp', name: 'OMP', version: '1', installed: false, enabled: false, compatible: true, available: true, ready: false },
      { id: 'claude', name: 'Claude Code', version: '1', installed: true, enabled: false, compatible: true, available: true, ready: false },
      { id: 'codex', name: 'Codex', version: '1', installed: true, enabled: true, compatible: true, available: false, ready: false },
    ]
    await act(async () => root.render(<I18nProvider preference="en"><CodingCliPluginsSettings plugins={plugins} onChange={change} onRefresh={refresh} /></I18nProvider>))
    expect(container.textContent).toContain('CLI was not detected')
    const click = async (label: string) => act(async () => container.querySelector<HTMLButtonElement>(`button:not([disabled])`)?.textContent === label
      ? container.querySelector<HTMLButtonElement>('button:not([disabled])')?.click()
      : [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === label)?.click())
    await click('Install')
    expect(change).toHaveBeenCalledWith('omp', 'install')
    await click('Enable')
    expect(change).toHaveBeenCalledWith('claude', 'enable')
    await click('Detect again')
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('offers one-click CLI installation only for compatible missing agents', async () => {
    const installCli = vi.fn(async (id: CodingCliPluginStatus['id']) => ({
      id, name: 'Codex', version: '1', installed: true, enabled: true, compatible: true, available: true, ready: true,
    } satisfies CodingCliPluginStatus))
    const plugins: CodingCliPluginStatus[] = [
      { id: 'codex', name: 'Codex', version: '1', installed: true, enabled: true, compatible: true, available: false, ready: false },
      { id: 'claude', name: 'Claude Code', version: '1', installed: true, enabled: true, compatible: false, available: false, ready: false },
    ]
    await act(async () => root.render(<I18nProvider preference="en"><CodingCliPluginsSettings plugins={plugins}
      onChange={vi.fn(async () => undefined)} onInstallCli={installCli} /></I18nProvider>))
    const install = [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('Install agent'))
    expect(install).toBeDefined()
    expect([...container.querySelectorAll('button')].filter((button) => button.textContent?.includes('Install agent'))).toHaveLength(1)
    await act(async () => install?.click())
    expect(installCli).toHaveBeenCalledWith('codex')
    expect(container.textContent).toContain('Installation finished and detection was refreshed.')
  })

  it('explains when a one-click installer finishes without detecting the CLI', async () => {
    const plugin: CodingCliPluginStatus = {
      id: 'pi', name: 'PI', version: '1', installed: true, enabled: true, compatible: true, available: false, ready: false,
    }
    await act(async () => root.render(<I18nProvider preference="en"><CodingCliPluginsSettings plugins={[plugin]}
      onChange={vi.fn(async () => undefined)} onInstallCli={vi.fn(async () => plugin)} /></I18nProvider>))
    await act(async () => container.querySelector<HTMLButtonElement>('button')?.click())
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Reopen AIO')
  })
})

describe('applyCodingDelta', () => {
  const session: CodingSession = { id: 'id', provider: 'claude', cwd: 'C:\\project', status: 'running', revision: 1,
    messages: [{ role: 'user', text: 'prompt' }, { role: 'assistant', text: 'hello' }] }

  it('ignores duplicate deltas and requests catch-up for a gap', () => {
    const duplicate = applyCodingDelta([session], { id: 'id', provider: 'claude', cwd: 'c:/PROJECT', revision: 2,
      messageIndex: 1, offset: 0, chunk: 'hello' })
    expect(duplicate.needsRefresh).toBe(false)
    expect(duplicate.sessions[0].messages[1].text).toBe('hello')
    const gap = applyCodingDelta(duplicate.sessions, { id: 'id', provider: 'claude', cwd: 'C:/project', revision: 3,
      messageIndex: 1, offset: 9, chunk: 'later' })
    expect(gap.needsRefresh).toBe(true)
    expect(gap.sessions).toBe(duplicate.sessions)
  })
})
