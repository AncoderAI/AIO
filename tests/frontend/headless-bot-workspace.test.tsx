// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HeadlessBotWorkspace } from '../../src/components/HeadlessBotWorkspace'
import { botPendingInputStorageKey } from '../../src/lib/bot-pending-input'
import { HEADLESS_WORKTREE_BUSY_MESSAGE } from '../../src/lib/errors'
import { I18nProvider } from '../../src/lib/i18n'
import type { HeadlessJob, HeadlessStartOptions, HeadlessTask } from '../../src/types/api'
import type { BotChoice } from '../../src/components/BotSelector'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('HeadlessBotWorkspace', () => {
  let container: HTMLDivElement
  let root: Root
  let choice: BotChoice | 'pi'
  let run: ReturnType<typeof vi.fn>
  let steer: ReturnType<typeof vi.fn>
  const pending = new Map<string, { update?: (job: HeadlessJob) => void; result: ReturnType<typeof deferred<HeadlessJob>>; cancel: ReturnType<typeof vi.fn> }>()

  beforeEach(() => {
    window.localStorage.clear()
    choice = 'claude'
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    run = vi.fn(async (options: HeadlessStartOptions, update?: (job: HeadlessJob) => void): Promise<HeadlessTask> => {
      const id = `job-${options.pluginId}-${pending.size}`
      const result = deferred<HeadlessJob>()
      const cancel = vi.fn(async () => true)
      pending.set(id, { update, result, cancel })
      update?.({ id, pluginId: options.pluginId, role: 'bot', status: 'running', text: '' })
      return { id, result: result.promise, cancel }
    })
    steer = vi.fn(async () => false)
    Object.defineProperty(window, 'prime', { configurable: true, value: { headless: { run, steer } } })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    pending.clear()
    Reflect.deleteProperty(window, 'prime')
    vi.restoreAllMocks()
    vi.useRealTimers()
    window.localStorage.clear()
  })

  const render = async (projectId = 'project-a', cwd = '/repo', conversationId = 'conversation-1') => {
    await act(async () => root.render(
      <I18nProvider preference="en">
        {/* biome-ignore lint/a11y/useValidAriaRole: role is a HeadlessBotWorkspace prop, not an ARIA role */}
        <HeadlessBotWorkspace projectId={projectId} cwd={cwd} choice={choice} role="bot" botConversationId={conversationId} botPicker={<span>Picker</span>} />
      </I18nProvider>,
    ))
  }

  const typeAndSend = async (value: string) => {
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.form!.requestSubmit())
  }

  it('sends an OMP follow-up once the backend worktree is free, without duplicating the transcript', async () => {
    vi.useFakeTimers()
    choice = 'omp'
    run.mockRejectedValueOnce(HEADLESS_WORKTREE_BUSY_MESSAGE)
    run.mockRejectedValueOnce(new Error(HEADLESS_WORKTREE_BUSY_MESSAGE))
    await render()
    await typeAndSend('OMP follow-up')
    expect(run).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[role="status"]')?.textContent).toContain('when the session worktree is available')
    await act(async () => vi.advanceTimersByTimeAsync(2_000))
    expect(run).toHaveBeenCalledTimes(3)
    expect(run.mock.calls.map(([options]) => options.prompt)).toEqual(Array(3).fill('OMP follow-up'))
    expect(container.querySelectorAll('.headless-bot-message.is-user')).toHaveLength(1)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).not.toContain('when the session worktree is available')
  })

  it('restores a waiting OMP message when Stop is clicked, without another start attempt', async () => {
    vi.useFakeTimers()
    choice = 'omp'
    run.mockRejectedValueOnce(HEADLESS_WORKTREE_BUSY_MESSAGE)
    await render()
    await typeAndSend('keep this draft')
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="headless-bot-cancel"]')!.click())
    await act(async () => vi.advanceTimersByTimeAsync(2_000))
    expect(run).toHaveBeenCalledTimes(1)
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')?.value).toBe('keep this draft')
    expect(container.querySelector('.headless-bot-message.is-user')).toBeNull()
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('restores the OMP draft after the worktree wait limit', async () => {
    vi.useFakeTimers()
    choice = 'omp'
    run.mockRejectedValue(HEADLESS_WORKTREE_BUSY_MESSAGE)
    await render()
    await typeAndSend('retry later')
    await act(async () => vi.advanceTimersByTimeAsync(120_000))
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')?.value).toBe('retry later')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('still busy')
  })

  it('drains PI follow-ups in order with the same resume token and no overlap', async () => {
    choice = 'pi'
    const admitted = deferred<void>()
    const start = run.getMockImplementation() as (options: HeadlessStartOptions, update?: (job: HeadlessJob) => void) => Promise<HeadlessTask>
    run.mockImplementationOnce(async (options: HeadlessStartOptions, update?: (job: HeadlessJob) => void) => {
      const task = await start(options, update)
      update?.({ id: task.id, pluginId: 'pi', status: 'running', text: '', botConversationId: 'server-conversation' })
      await admitted.promise
      return task
    })
    await render()
    await typeAndSend('first PI message')
    await typeAndSend('second PI message')
    await typeAndSend('third PI message')
    expect([...container.querySelectorAll('.composer-queue__text')].map((element) => element.textContent))
      .toEqual(['second PI message', 'third PI message'])
    expect(run).toHaveBeenCalledTimes(1)
    await act(async () => admitted.resolve())
    for (const [index, next] of ['second PI message', 'third PI message'].entries()) {
      await act(async () => pending.get(`job-pi-${index}`)!.result.resolve({
        id: `job-pi-${index}`, pluginId: 'pi', role: 'bot', status: 'idle', text: 'reply', resume: 'pi-resume',
      }))
      expect(run).toHaveBeenCalledTimes(index + 2)
      expect(run.mock.calls[index + 1][0]).toMatchObject({ pluginId: 'pi', role: 'bot', prompt: next, resume: 'pi-resume' })
    }
    expect(steer).not.toHaveBeenCalled()
  })

  it('loads an earlier bounded history page through the desktop bridge', async () => {
    const readSession = vi.fn(async () => ({
      id: 'coding:session-1', projectId: 'project-a', cwd: '/repo', pluginId: 'claude' as const,
      title: 'History', updatedAt: new Date().toISOString(), messages: [{ role: 'user' as const, text: 'older prompt' }],
    }))
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { headless: { run, steer, readSession } },
    })
    await act(async () => root.render(
      <I18nProvider preference="en">
        {/* biome-ignore lint/a11y/useValidAriaRole: role is a HeadlessBotWorkspace prop, not an ARIA role */}
        <HeadlessBotWorkspace
          projectId="project-a"
          cwd="/repo"
          choice="claude"
          role="bot"
          initialSession={{
            id: 'coding:session-1', projectId: 'project-a', cwd: '/repo', pluginId: 'claude',
            title: 'History', updatedAt: new Date().toISOString(), olderCursor: '1',
            messages: [{ role: 'assistant', text: 'latest reply' }],
          }}
        />
      </I18nProvider>,
    ))
    const load = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Load earlier output')!
    await act(async () => load.click())
    expect(readSession).toHaveBeenCalledWith('project-a', 'coding:session-1', '1')
    expect(container.querySelector('.headless-bot-message.is-user')?.textContent).toContain('older prompt')
  })

  it('expands search details and presents empty activity rows as status only', async () => {
    await render()
    await typeAndSend('Find a symbol')
    const id = 'job-claude-0'
    await act(async () => pending.get(id)!.result.resolve({
      id, pluginId: 'claude', role: 'bot', status: 'completed', text: '**Symbol** found.',
      activities: [
        { id: 'empty-thinking', kind: 'reasoning', text: '  ', status: 'completed' },
        { id: 'empty-read', kind: 'tool', name: 'Read', status: 'completed' },
        { id: 'grep', kind: 'tool', name: 'Grep', pattern: 'Symbol', filePaths: ['src/'], status: 'completed' },
      ],
    }))
    expect(container.querySelector('.headless-bot-message.is-assistant > .prose p strong')?.textContent).toBe('Symbol')
    await act(async () => container.querySelector<HTMLButtonElement>('.coding-activities__summary')!.click())
    expect(container.querySelectorAll('.coding-activity button')).toHaveLength(1)
    expect(container.querySelector('.coding-activities__summary')?.textContent).not.toContain('Files changed')
    await act(async () => container.querySelector<HTMLButtonElement>('.coding-activity button')!.click())
    expect(container.querySelector('.coding-activity__command')?.textContent).toBe('Symbol')
    expect(container.querySelector('.coding-activity__text')?.textContent).toBe('src/')
  })

  const pasteImage = async (name = 'capture.png') => {
    const image = new File([Uint8Array.of(137, 80, 78, 71)], name, { type: 'image/png' })
    Object.defineProperty(image, 'arrayBuffer', { value: async () => Uint8Array.of(137, 80, 78, 71).buffer })
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: {
      items: [{ kind: 'file', getAsFile: () => image }],
      getData: () => '',
    } })
    await act(async () => container.querySelector('[data-testid="headless-bot-input"]')!.dispatchEvent(event))
    expect(event.defaultPrevented).toBe(true)
  }

  it('shows turn timing, copies a reply, and sends an edited prompt while preserving the composer draft', async () => {
    const writeText = vi.fn(async () => undefined)
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      await render()
      await typeAndSend('Original prompt')
      const id = 'job-claude-0'
      const startedAt = Date.now() - 61_000
      await act(async () => pending.get(id)!.result.resolve({
        id, pluginId: 'claude', role: 'bot', status: 'completed', text: 'Assistant reply', startedAt, completedAt: startedAt + 61_000,
      }))
      expect(container.querySelector('.headless-message-date')?.textContent).toContain('Today')
      expect(container.querySelector('.headless-message-duration summary')?.textContent).toMatch(/Worked for 1 min 1 sec/)
      const copy = container.querySelector<HTMLButtonElement>('[aria-label="Copy assistant message"]')!
      expect(copy.parentElement?.querySelector('button[aria-pressed]')).toBeNull()
      await act(async () => copy.click())
      expect(writeText).toHaveBeenCalledWith('Assistant reply')
      const edit = container.querySelector<HTMLButtonElement>('button[aria-label="Edit message"]')!
      await act(async () => edit.click())
      const editor = container.querySelector<HTMLTextAreaElement>('.headless-message-edit textarea')!
      expect(editor.value).toBe('Original prompt')
      const draft = container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!
      await act(async () => {
        const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
        setValue.call(draft, 'Unsent draft')
        draft.dispatchEvent(new Event('input', { bubbles: true }))
        setValue.call(editor, 'Revised prompt')
        editor.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => editor.form!.requestSubmit())
      expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: 'Revised prompt' }), expect.any(Function))
      expect(draft.value).toBe('Unsent draft')
      expect(container.textContent).toContain('Original prompt')
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it('retains the reply and resumes input silently after a Claude Code turn timeout', async () => {
    await render()
    await typeAndSend('Run a long task')
    const id = 'job-claude-0'
    await act(async () => pending.get(id)!.result.resolve({
      id, pluginId: 'claude', role: 'bot', status: 'failed', text: 'Partial reply',
      error: 'Claude Code turn timed out', resume: 'claude-session',
    }))
    expect(container.textContent).toContain('Partial reply')
    expect(container.querySelector('[role="alert"]')).toBeNull()

    await typeAndSend('Continue the task')
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ resume: 'claude-session' }), expect.any(Function))
    const nextId = 'job-claude-1'
    await act(async () => pending.get(nextId)!.result.resolve({
      id: nextId, pluginId: 'claude', role: 'bot', status: 'failed', text: '', error: 'Connection failed',
    }))
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Connection failed')
  })

  it('keeps pasted images attached to their project draft and sends an image-only message', async () => {
    await render()
    await pasteImage('first.png')
    await pasteImage('remove.png')
    const remove = container.querySelector<HTMLButtonElement>('[aria-label="Remove remove.png"]')!
    await act(async () => remove.click())
    await render('project-b', '/elsewhere')
    expect(container.querySelector('[aria-label="Remove first.png"]')).toBeNull()
    await render()
    expect(container.querySelector('[aria-label="Remove first.png"]')).not.toBeNull()
    await typeAndSend('')
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'project-a', prompt: 'Describe the attached image or images.',
      images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw==' }],
    }), expect.any(Function)))
    expect(container.querySelector('[aria-label="Remove first.png"]')).toBeNull()
  })

  it('delivers queued pictures in the next turn instead of steering with text only', async () => {
    await render()
    await typeAndSend('first turn')
    await pasteImage()
    await typeAndSend('check attached image')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Send queued message immediately: check attached image"]')!.click())
    expect(steer).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledTimes(1)
    const first = pending.get('job-claude-0')!
    await act(async () => first.result.resolve({ id: 'job-claude-0', pluginId: 'claude', status: 'completed', text: 'done' }))
    await vi.waitFor(() => expect(run).toHaveBeenLastCalledWith(expect.objectContaining({
      prompt: 'check attached image',
      images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw==' }],
    }), expect.any(Function)))
  })

  it('sends a queued picture to a running OMP turn without starting another turn', async () => {
    choice = 'omp'
    steer.mockResolvedValueOnce(true)
    await render()
    await typeAndSend('first turn')
    await pasteImage()
    await typeAndSend('look at this image')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Send queued message immediately: look at this image"]')!.click())
    expect(steer).toHaveBeenCalledExactlyOnceWith('job-omp-0', 'look at this image', [
      { type: 'image', mimeType: 'image/png', data: 'iVBORw==' },
    ])
    expect(run).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[aria-label="Send queued message immediately: look at this image"]')).toBeNull()
  })

  it('starts a headless Bot turn, streams only its scope and resumes it', async () => {
    await render()
    await typeAndSend('inspect this')
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'claude', projectId: 'project-a', cwd: '/repo', prompt: 'inspect this', role: 'bot', botConversationId: 'conversation-1',
    }), expect.any(Function))
    const first = pending.get('job-claude-0')!
    await act(async () => first.update?.({ id: 'job-claude-0', pluginId: 'claude', role: 'bot', status: 'running', text: 'partial' }))
    expect(container.textContent).toContain('partial')
    await act(async () => first.result.resolve({ id: 'job-claude-0', pluginId: 'claude', role: 'bot', status: 'completed', text: 'complete', resume: 'resume-1' }))
    await vi.waitFor(() => expect(container.textContent).toContain('complete'))

    await typeAndSend('continue')
    expect(run.mock.calls[1][0]).toEqual(expect.objectContaining({ resume: 'resume-1', role: 'bot', botConversationId: 'conversation-1' }))
  })

  it('loads Codex activity details on demand and follows output until the reader scrolls up', async () => {
    choice = 'codex'
    await render()
    await typeAndSend('inspect the failing test')
    const first = pending.get('job-codex-0')!
    const transcript = container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')!
    Object.defineProperty(transcript, 'scrollHeight', { value: 1000 })
    const lead = 'I will inspect the failing test.'
    const update = async (text: string) => act(async () => first.update?.({
      id: 'job-codex-0', pluginId: 'codex', role: 'bot', status: 'running', text: `${lead}\n\n${text}`,
      activities: [
        { id: 'reason-1', kind: 'reasoning', text: 'checking the adapter', status: 'running', textOffset: lead.length },
        { id: 'command-1', kind: 'command', command: 'npm test', output: 'PASS', status: 'completed', exitCode: 0, textOffset: lead.length },
      ],
    }))
    await update('Streaming reply')
    expect(transcript.scrollTop).toBe(1000)
    expect(transcript.textContent).toContain('Streaming reply')
    expect(transcript.textContent).not.toContain('checking the adapter')
    expect(transcript.textContent).not.toContain('npm test')
    expect(transcript.querySelector('pre')).toBeNull()

    const summary = transcript.querySelector<HTMLButtonElement>('.coding-activities__summary')!
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    expect(summary.textContent).toContain('Commands (1)')
    const rendered = transcript.textContent ?? ''
    expect(rendered.indexOf(lead)).toBeLessThan(rendered.indexOf('Commands (1)'))
    expect(rendered.indexOf('Commands (1)')).toBeLessThan(rendered.indexOf('Streaming reply'))
    expect(transcript.querySelector('.coding-activity--command')).toBeNull()
    await act(async () => summary.click())
    const command = transcript.querySelector<HTMLButtonElement>('.coding-activity--command button')!
    expect(command.getAttribute('aria-expanded')).toBe('false')
    await act(async () => command.click())
    expect(transcript.querySelector('pre')?.textContent).toBe('PASS')
    expect(transcript.textContent).toContain('npm test')
    await act(async () => command.click())
    expect(transcript.querySelector('pre')).toBeNull()
    await act(async () => transcript.querySelector<HTMLButtonElement>('.coding-activity--reasoning button')!.click())
    expect(transcript.textContent).toContain('checking the adapter')

    transcript.scrollTop = 0
    await act(async () => transcript.dispatchEvent(new Event('scroll')))
    await update('More output')
    expect(transcript.scrollTop).toBe(0)
  })

  it('keeps drafts and transcripts separate by project and provider', async () => {
    await render()
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, 'claude draft')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    choice = 'codex'
    await render()
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')?.value).toBe('')
    choice = 'claude'
    await render()
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')?.value).toBe('claude draft')
    await render('project-b', '/other')
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')?.value).toBe('')
  })

  it('sends follow-ups from the same button in order, reusing each completed turn’s resume token', async () => {
    await render()
    await typeAndSend('first')
    await typeAndSend('second')
    await typeAndSend('third')
    expect(run).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Queued messages · 2')
    expect(container.querySelectorAll('footer button')).toHaveLength(1)
    expect(container.querySelector('footer button')?.getAttribute('aria-label')).toBe('Stop')
    const complete = async (index: number) => {
      const id = `job-claude-${index}`
      await act(async () => pending.get(id)!.result.resolve({
        id, pluginId: 'claude', status: 'completed', text: 'done', resume: `resume-${index}`,
      }))
    }
    await complete(0)
    expect(run.mock.calls[1][0]).toMatchObject({ prompt: 'second', resume: 'resume-0' })
    await complete(1)
    expect(run.mock.calls[2][0]).toMatchObject({ prompt: 'third', resume: 'resume-1' })
    await complete(2)
    expect(container.textContent).not.toContain('Queued messages')
    expect(container.querySelector('footer button')?.getAttribute('aria-label')).toBe('Send')
  })

  it('restores an unsent Bot follow-up as paused queued input after the workspace reopens', async () => {
    await render()
    await typeAndSend('active turn')
    await typeAndSend('persist this follow-up')
    expect(run).toHaveBeenCalledTimes(1)
    expect([...Object.keys(window.localStorage)].some((key) => key.includes('conversation-1'))).toBe(true)

    act(() => root.unmount())
    root = createRoot(container)
    await render()
    expect(container.textContent).toContain('persist this follow-up')
    expect(run).toHaveBeenCalledTimes(1)

    await act(async () => container.querySelector<HTMLButtonElement>(
      '[aria-label="Send queued message immediately: persist this follow-up"]',
    )!.click())
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run.mock.calls[1][0]).toMatchObject({
      prompt: 'persist this follow-up', projectId: 'project-a', botConversationId: 'conversation-1',
    })
  })

  it('marks an unconfirmed Bot dispatch for verification and does not replay it on reopen', async () => {
    run.mockImplementationOnce(() => new Promise<HeadlessTask>(() => undefined))
    await render()
    await typeAndSend('dispatch with unknown outcome')
    expect(run).toHaveBeenCalledTimes(1)

    act(() => root.unmount())
    root = createRoot(container)
    await render()
    expect(container.textContent).toContain('Delivery is unconfirmed. Verify before sending again.')
    expect(run).toHaveBeenCalledTimes(1)

    await act(async () => container.querySelector<HTMLButtonElement>(
      '[aria-label="Send queued message immediately: dispatch with unknown outcome"]',
    )!.click())
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
  })

  it('offers explicit recovery when a new tab has a different temporary conversation id', async () => {
    run.mockImplementationOnce(() => new Promise<HeadlessTask>(() => undefined))
    await render('project-a', '/repo', 'temporary-tab-1')
    await typeAndSend('recover after AIO restart')
    expect(run).toHaveBeenCalledTimes(1)

    act(() => root.unmount())
    root = createRoot(container)
    await render('project-b', '/other', 'temporary-tab-2')
    expect(container.textContent).not.toContain('Pending input from this project and agent')
    choice = 'codex'
    await render('project-a', '/repo', 'temporary-tab-2')
    expect(container.textContent).not.toContain('Pending input from this project and agent')
    choice = 'claude'
    await render('project-a', '/repo', 'temporary-tab-2')
    expect(run).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Pending input from this project and agent')
    await act(async () => container.querySelector<HTMLButtonElement>(
      '[aria-label="Recover pending Bot input: recover after AIO restart"]',
    )!.click())
    expect(run).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Delivery is unconfirmed. Verify before sending again.')

    await act(async () => container.querySelector<HTMLButtonElement>(
      '[aria-label="Send queued message immediately: recover after AIO restart"]',
    )!.click())
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run.mock.calls[1][0]).toMatchObject({ botConversationId: 'temporary-tab-2' })
  })

  it('migrates pending input from a temporary id to the server conversation id', async () => {
    await render('project-a', '/repo', 'temporary-tab')
    await typeAndSend('active turn')
    await typeAndSend('queued before server identity')
    const temporaryKey = botPendingInputStorageKey('project-a', 'temporary-tab', 'claude')
    const officialKey = botPendingInputStorageKey('project-a', 'official-conversation', 'claude')
    expect(window.localStorage.getItem(temporaryKey)).not.toBeNull()

    await act(async () => pending.get('job-claude-0')!.update?.({
      id: 'job-claude-0', pluginId: 'claude', role: 'bot', status: 'running', text: '',
      botConversationId: 'official-conversation',
    }))
    await vi.waitFor(() => {
      expect(window.localStorage.getItem(temporaryKey)).toBeNull()
      expect(window.localStorage.getItem(officialKey)).not.toBeNull()
    })

    act(() => root.unmount())
    root = createRoot(container)
    await render('project-a', '/repo', 'official-conversation')
    expect(container.textContent).toContain('queued before server identity')
    expect(container.textContent).not.toContain('Pending input from this project and agent')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('keeps an unconfirmed steer message paused until the user verifies and resends it', async () => {
    const steering = deferred<boolean>()
    steer.mockImplementationOnce(() => steering.promise)
    await render()
    await typeAndSend('active turn')
    await typeAndSend('steer with unknown outcome')
    await act(async () => container.querySelector<HTMLButtonElement>(
      '[aria-label="Send queued message immediately: steer with unknown outcome"]',
    )!.click())
    expect(steer).toHaveBeenCalledOnce()

    act(() => root.unmount())
    root = createRoot(container)
    await render()
    expect(container.textContent).toContain('Delivery is unconfirmed. Verify before sending again.')
    expect(run).toHaveBeenCalledTimes(1)

    await act(async () => container.querySelector<HTMLButtonElement>(
      '[aria-label="Send queued message immediately: steer with unknown outcome"]',
    )!.click())
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
  })

  it('keeps a queued follow-up available but pauses it when the user stops', async () => {
    await render()
    await typeAndSend('first')
    await typeAndSend('queued')
    const task = pending.get('job-claude-0')!
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="headless-bot-cancel"]')!.click())
    await act(async () => task.result.resolve({ id: 'job-claude-0', pluginId: 'claude', status: 'cancelled', text: '' }))
    expect(run).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Queued messages · 1')
    await act(async () => container.querySelector<HTMLButtonElement>('footer button')!.click())
    expect(run.mock.calls[1][0]).toMatchObject({ prompt: 'queued' })
  })

  it('promotes the selected queued message without stopping or overlapping the current turn', async () => {
    await render()
    await typeAndSend('first')
    await typeAndSend('original next')
    await typeAndSend('promote me')
    const first = pending.get('job-claude-0')!
    const queue = container.querySelector('.headless-bot-workspace__queue')!
    const action = queue.querySelector<HTMLButtonElement>('[aria-label="Send queued message immediately: promote me"]')!
    await act(async () => action.click())
    expect(first.cancel).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledTimes(1)
    expect([...queue.querySelectorAll('.composer-queue__text')].map((row) => row.textContent))
      .toEqual(['promote me', 'original next'])
    await act(async () => first.result.resolve({
      id: 'job-claude-0', pluginId: 'claude', status: 'completed', text: 'first reply', resume: 'same-session',
    }))
    expect(run.mock.calls[1][0]).toMatchObject({ prompt: 'promote me', resume: 'same-session' })
    await act(async () => pending.get('job-claude-1')!.result.resolve({
      id: 'job-claude-1', pluginId: 'claude', status: 'completed', text: 'second reply', resume: 'same-session',
    }))
    expect(run.mock.calls[2][0]).toMatchObject({ prompt: 'original next', resume: 'same-session' })
  })

  it('adds accepted supplemental context to a running Codex turn without sending a second turn', async () => {
    choice = 'codex'
    steer.mockResolvedValueOnce(true)
    await render()
    await typeAndSend('original task')
    await typeAndSend('supplemental question')
    const running = pending.get('job-codex-0')!
    const sendNow = container.querySelector<HTMLButtonElement>('[aria-label="Send queued message immediately: supplemental question"]')!
    await act(async () => sendNow.click())
    expect(steer).toHaveBeenCalledExactlyOnceWith('job-codex-0', 'supplemental question')
    expect(run).toHaveBeenCalledTimes(1)
    expect(running.cancel).not.toHaveBeenCalled()
    expect(container.querySelector('.headless-bot-workspace__queue')).toBeNull()
    await act(async () => running.result.resolve({
      id: 'job-codex-0', pluginId: 'codex', status: 'completed', text: 'reply with context', resume: 'existing-session',
    }))
    expect(container.querySelector('.headless-bot-workspace__messages')?.textContent).toContain('supplemental question')
    expect(container.querySelector('.headless-bot-workspace__messages')?.textContent).toContain('reply with context')
    expect(run).toHaveBeenCalledTimes(1)

    await typeAndSend('after completion')
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[1][0]).toMatchObject({
      prompt: 'after completion', resume: 'existing-session', botConversationId: 'conversation-1',
    })
  })

  it('sends supplemental context to Claude while its current turn is running', async () => {
    steer.mockResolvedValueOnce(true)
    await render()
    await typeAndSend('original task')
    await typeAndSend('new detail')
    const sendNow = container.querySelector<HTMLButtonElement>('[aria-label="Send queued message immediately: new detail"]')!
    await act(async () => sendNow.click())
    expect(steer).toHaveBeenCalledExactlyOnceWith('job-claude-0', 'new detail')
    expect(run).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.headless-bot-workspace__queue')).toBeNull()
  })

  it('keeps OMP output and accepted supplements in conversational order through completion', async () => {
    choice = 'omp'
    steer.mockResolvedValue(true)
    await render()
    await typeAndSend('original task')
    const running = pending.get('job-omp-0')!
    const job = { id: 'job-omp-0', pluginId: 'omp', status: 'running' } as const
    const update = (text: string) => act(async () => running.update?.({ ...job, text }))
    const send = async (text: string) => {
      await typeAndSend(text)
      await act(async () => container.querySelector<HTMLButtonElement>(`[aria-label="Send queued message immediately: ${text}"]`)!.click())
    }
    await update('First output.')
    await send('first follow-up')
    await update('First output. Second output.')
    await send('second follow-up')
    await act(async () => running.result.resolve({ ...job, status: 'completed', text: 'First output. Second output. Final output.' }))

    expect([...container.querySelectorAll('.headless-bot-message p')].map(({ textContent }) => textContent)).toEqual([
      'original task', 'First output.', 'first follow-up', 'Second output.', 'second follow-up', 'Final output.',
    ])
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('queues an unaccepted supplement once and sends it after the active native turn completes', async () => {
    choice = 'codex'
    steer.mockResolvedValueOnce(false)
    await render()
    await typeAndSend('original task')
    await typeAndSend('follow-up detail')
    const sendNow = container.querySelector<HTMLButtonElement>('[aria-label="Send queued message immediately: follow-up detail"]')!
    await act(async () => sendNow.click())
    expect(steer).toHaveBeenCalledExactlyOnceWith('job-codex-0', 'follow-up detail')
    expect(run).toHaveBeenCalledTimes(1)

    await act(async () => pending.get('job-codex-0')!.result.resolve({
      id: 'job-codex-0', pluginId: 'codex', role: 'bot', status: 'completed', text: 'first reply', resume: 'native-codex-session',
    }))
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run.mock.calls[1][0]).toMatchObject({
      prompt: 'follow-up detail', resume: 'native-codex-session', botConversationId: 'conversation-1',
    })
    await act(async () => pending.get('job-codex-1')!.result.resolve({
      id: 'job-codex-1', pluginId: 'codex', role: 'bot', status: 'completed', text: 'second reply', resume: 'native-codex-session',
    }))
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('keeps late stream events inside the provider scope that started them', async () => {
    await render()
    await typeAndSend('claude task')
    choice = 'codex'
    await render()
    await act(async () => pending.get('job-claude-0')!.update?.({ id: 'job-claude-0', pluginId: 'claude', role: 'bot', status: 'running', text: 'claude-only update' }))
    expect(container.textContent).not.toContain('claude-only update')
    choice = 'claude'
    await render()
    expect(container.textContent).toContain('claude-only update')
  })

  it('keeps one pending start per scope and restores a draft if admission fails', async () => {
    let rejectStart!: (error: Error) => void
    run.mockImplementationOnce(() => new Promise<HeadlessTask>((_resolve, reject) => { rejectStart = reject }))
    await render()
    await typeAndSend('keep this draft')
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!
    expect(input.disabled).toBe(false)
    await act(async () => input.form!.requestSubmit())
    expect(run).toHaveBeenCalledTimes(1)
    await act(async () => rejectStart(new Error('admission rejected')))
    expect(input.value).toBe('keep this draft')
    expect(input.disabled).toBe(false)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('admission rejected')
  })

  it('cancels only the selected running scope', async () => {
    await render()
    await typeAndSend('wait')
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="headless-bot-cancel"]')!.click())
    expect(pending.get('job-claude-0')!.cancel).toHaveBeenCalledOnce()
  })

  it('does not create a PTY and disables input until a Bot and project exist', async () => {
    choice = 'none'
    await render(undefined, undefined)
    expect(container.querySelector('textarea')?.disabled).toBe(true)
    expect(container.textContent).toContain('Select a Bot')
    expect(run).not.toHaveBeenCalled()
  })
})
