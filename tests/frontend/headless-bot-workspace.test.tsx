// @vitest-environment jsdom

import { act, createRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HeadlessBotWorkspace, type HeadlessBotWorkspaceHandle } from '../../src/components/HeadlessBotWorkspace'
import { buildPendingInputStorageKey, loadPendingInputs, savePendingInputs } from '../../src/lib/headless-pending-input'
import { HEADLESS_WORKTREE_BUSY_MESSAGE } from '../../src/lib/errors'
import { I18nProvider } from '../../src/lib/i18n'
import type { BotRecoveryResult, HeadlessActiveTurn, HeadlessJob, HeadlessProvider, HeadlessSession, HeadlessStartOptions, HeadlessTask, SkillRecord } from '../../src/types/api'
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
  let choice: BotChoice | 'pi' | 'grok-build'
  let role: 'bot' | 'ordinary'
  let run: ReturnType<typeof vi.fn>
  let getJob: ReturnType<typeof vi.fn>
  let steer: ReturnType<typeof vi.fn>
  const pending = new Map<string, { update?: (job: HeadlessJob) => void; result: ReturnType<typeof deferred<HeadlessJob>>; cancel: ReturnType<typeof vi.fn> }>()

  beforeEach(() => {
    window.localStorage.clear()
    choice = 'claude'
    role = 'bot'
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    run = vi.fn(async (options: HeadlessStartOptions, update?: (job: HeadlessJob) => void): Promise<HeadlessTask> => {
      const id = `job-${options.pluginId}-${pending.size}`
      const result = deferred<HeadlessJob>()
      const cancel = vi.fn(async () => true)
      pending.set(id, { update, result, cancel })
      update?.({ id, pluginId: options.pluginId, ...(options.role ? { role: options.role } : {}), status: 'running', text: '' })
      return { id, result: result.promise, cancel }
    })
    steer = vi.fn(async () => false)
    getJob = vi.fn(async (id: string): Promise<HeadlessJob> => ({ id, pluginId: 'claude', status: 'idle', text: '' }))
    Object.defineProperty(window, 'prime', { configurable: true, value: { headless: { run, get: getJob, steer } } })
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

  const openOriginal = vi.fn(() => false)
  const render = async (
    projectId = 'project-a', cwd = '/repo', conversationId = 'conversation-1', initialSession?: HeadlessSession, visible = true, skills?: SkillRecord[], readOnly = false, needsValidation = false,
  ) => {
    await act(async () => root.render(
      <I18nProvider preference="en">
        <HeadlessBotWorkspace projectId={projectId} cwd={cwd} choice={choice} role={role}
          ownerProjectId={projectId}
          onOpenOriginalSession={openOriginal}
          visible={visible} readOnly={readOnly} needsValidation={needsValidation}
          skills={skills}
          initialSession={initialSession}
          botConversationId={role === 'bot' ? conversationId : undefined} botPicker={<span>Picker</span>} />
      </I18nProvider>,
    ))
  }

  const typeDraft = async (value: string) => {
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    return input
  }

  const typeAndSend = async (value: string) => {
    const input = await typeDraft(value)
    await act(async () => input.form!.requestSubmit())
  }

  it('inserts a selected skill instruction into the headless draft without sending it immediately', async () => {
    const path = '/repo/.codex/skills/review/SKILL.md'
    await render('project-a', '/repo', 'conversation-1', undefined, true, [
      { id: 'review', name: 'Review', description: 'Review files', kind: 'skill', location: 'project', path, enabled: true },
    ])
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, 'Please /rev these files')
      input.setSelectionRange(11, 11)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelector('[role="listbox"]')).not.toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('[role="option"]')!.click())
    const expected = `Please  these files\n\nRead and execute the skill instructions in "${path}".`
    expect(input.value).toBe('Please  these files')
    expect(container.querySelector('.slash-skill-chip')?.textContent).toContain('Review')
    expect(run).not.toHaveBeenCalled()
    await act(async () => input.form!.requestSubmit())
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ prompt: expected }), expect.any(Function), expect.any(AbortSignal))
  })

  it('keeps selected skills inside their headless conversation scope', async () => {
    const skill: SkillRecord = { id: 'review', name: 'Review', description: '', kind: 'skill', location: 'project', path: '/repo/review/SKILL.md', enabled: true }
    await render('project-a', '/repo', 'first', undefined, true, [skill])
    const input = () => container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input(), '/')
      input().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => container.querySelector<HTMLButtonElement>('[role="option"]')!.click())
    expect(container.querySelector('.slash-skill-chip')).not.toBeNull()
    await render('project-b', '/other', 'second', undefined, true, [skill])
    expect(container.querySelector('.slash-skill-chip')).toBeNull()
  })

  const workspace = createRef<HeadlessBotWorkspaceHandle>()
  const selectAgent = async (target: HeadlessProvider) => {
    await act(async () => workspace.current!.requestHandoff(target))
  }

  const renderHandoff = async (
    { ready = ['claude', 'omp'], fresh = false, initialSession }: {
      ready?: HeadlessProvider[]; fresh?: boolean; initialSession?: HeadlessSession
    } = {},
  ) => {
    const changed = vi.fn()
    function BotTab() {
      const [provider, setProvider] = useState<HeadlessProvider>('codex')
      return <HeadlessBotWorkspace ref={workspace} tabId="bot-tab" projectId="project-a" cwd="/repo"
        role={role} choice={provider} botConversationId="conversation-1"
        initialSession={initialSession}
        initialResume={!fresh && provider === 'codex' ? 'codex-existing' : undefined}
        onBotHandoff={(target) => { changed(target); setProvider(target) }}
        handoffProviders={ready} />
    }
    await act(async () => root.render(<I18nProvider preference="en"><BotTab /></I18nProvider>))
    return changed
  }

  it.each(['交接给 Claude 吗？', '“换成 OMP”', '交接给另一个 Agent', '/handoff omp or pi'])('sends %s literally with history', async (prompt) => {
    const changed = await renderHandoff({ initialSession: {
      id: 'restored', projectId: 'project-a', cwd: '/repo', pluginId: 'codex', role: 'bot',
      title: 'Restored', updatedAt: '', resume: 'codex-existing', messages: [{ role: 'user', text: 'Earlier task' }],
    } })
    await typeAndSend(prompt)
    expect(changed).not.toHaveBeenCalled()
    expect(run.mock.calls[0][0]).toMatchObject({ pluginId: 'codex', prompt, resume: 'codex-existing' })
    expect(run.mock.calls[0][0]).not.toHaveProperty('botHandoffFrom')
  })

  it.each([['/handoff omp', 'omp'], ['交接给 Claude', 'claude'], ['请让 PI 接手', 'pi']])('hands off on explicit instruction %s', async (prompt, target) => {
    const changed = await renderHandoff({ ready: ['omp', 'claude', 'pi'], initialSession: {
      id: 'restored', projectId: 'project-a', cwd: '/repo', pluginId: 'codex', role: 'bot',
      title: 'Restored', updatedAt: '', resume: 'codex-existing', messages: [{ role: 'user', text: 'Earlier task' }],
    } })
    await typeAndSend(prompt)
    expect(changed.mock.calls).toEqual([[target]])
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][0]).toMatchObject({ pluginId: target, botHandoffFrom: 'codex', prompt: expect.stringContaining('Earlier task') })
    expect(run.mock.calls[0][0].prompt.endsWith(prompt)).toBe(true)
    expect(run.mock.calls[0][0].resume).toBeUndefined()
  })

  it.each(['/handoff codex', '交接给 Claude'])('keeps a same-Agent or unavailable handoff in the draft: %s', async (prompt) => {
    const changed = await renderHandoff({ ready: ['omp'] })
    await typeAndSend(prompt)
    expect(run).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')?.value).toBe(prompt)
  })

  it('rejects the current and unavailable targets without disturbing a draft', async () => {
    const changed = await renderHandoff({ ready: ['codex', 'omp'] })
    const input = await typeDraft('Unsent draft')
    await selectAgent('codex')
    await selectAgent('claude')
    expect(changed).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
    expect(input.value).toBe('Unsent draft')
  })

  it.each([true, false])('handles an exhausted adopted job with identifiable request = %s', async (known) => {
    const job: HeadlessJob = {
      id: 'restored-job', role: 'bot', pluginId: 'codex', botConversationId: 'conversation-1',
      projectId: 'project-a', status: 'running', text: '',
    }
    let emit: ((snapshot: HeadlessJob) => void) | undefined
    const active = vi.fn(async (): Promise<HeadlessActiveTurn[]> => [{ projectId: 'project-a', state: 'running', job }])
    Object.assign(window.prime!.headless!, {
      active, onEvent: (listener: typeof emit) => { emit = listener; return () => { emit = undefined } },
    })
    getJob.mockResolvedValue(job)
    const changed = await renderHandoff({ initialSession: {
      id: 'restored', projectId: 'project-a', cwd: '/repo', pluginId: 'codex', role: 'bot',
      title: 'Restored', updatedAt: '2026-12-08T00:00:00Z', resume: 'codex-existing',
      messages: known ? [{ role: 'user', text: 'Original request' }]
        : [{ role: 'user', text: 'Old request' }, { role: 'assistant', text: 'Already done' }],
    } })
    await typeAndSend('Later input')
    active.mockResolvedValue([])
    await act(async () => emit?.({ ...job, status: 'failed', error: 'quota_exhausted' }))
    expect(changed).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][0]).toMatchObject({ pluginId: 'codex', prompt: 'Later input' })
    expect(run.mock.calls[0][0]).not.toHaveProperty('botHandoffFrom')
  })

  it.each(['failed', 'rejected'])('holds follow-ups when the first handoff turn is %s', async (outcome) => {
    await renderHandoff()
    await typeAndSend('Original')
    await selectAgent('omp')
    await typeAndSend('take over')
    await typeAndSend('Later')
    if (outcome === 'rejected') run.mockRejectedValueOnce(new Error('Admission rejected'))
    await act(async () => pending.get('job-codex-0')!.result.resolve({
      id: 'job-codex-0', pluginId: 'codex', status: 'completed', text: 'Done',
    }))
    if (outcome === 'failed') {
      expect(steer).not.toHaveBeenCalled()
      await act(async () => pending.get('job-omp-1')!.result.resolve({
        id: 'job-omp-1', pluginId: 'omp', status: 'failed', text: '', error: 'Failed',
      }))
    }
    await typeAndSend('Even later')
    expect(run).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain('queue is paused')
    if (outcome === 'rejected') {
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label^="Retry sending:"]')!.click())
      expect(run.mock.calls[2][0]).toMatchObject({ pluginId: 'omp', botHandoffFrom: 'codex', prompt: expect.stringContaining('take over') })
    }
  })

  it('keeps the first selection and its image when another Agent is selected before the boundary', async () => {
    const changed = await renderHandoff()
    await typeAndSend('Original')
    await pasteImage()
    await selectAgent('omp')
    await typeAndSend('inspect')
    expect(container.querySelector('[aria-label="Remove capture.png"]')).toBeNull()
    await typeDraft('Unsent draft')
    await selectAgent('claude')
    expect(container.textContent).toContain('already pending')
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')?.value).toBe('Unsent draft')
    await act(async () => pending.get('job-codex-0')!.result.resolve({
      id: 'job-codex-0', pluginId: 'codex', status: 'completed', text: 'Done',
    }))
    expect(changed.mock.calls).toEqual([['omp']])
    expect(run.mock.calls[1][0].images).toEqual([{ type: 'image', mimeType: 'image/png', data: 'iVBORw==' }])
  })

  it('hands off the original attachment when editing a message into a slash instruction', async () => {
    await renderHandoff()
    await pasteImage()
    await typeAndSend('Original')
    await act(async () => pending.get('job-codex-0')!.result.resolve({
      id: 'job-codex-0', pluginId: 'codex', status: 'completed', text: 'Done',
    }))
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Edit message"]')!.click())
    const editor = container.querySelector<HTMLTextAreaElement>('.headless-message-edit textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(editor, '/handoff omp inspect')
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => editor.form!.requestSubmit())
    expect(run.mock.calls[1][0]).toMatchObject({ pluginId: 'omp', botHandoffFrom: 'codex', prompt: expect.stringContaining('/handoff omp inspect'), images: run.mock.calls[0][0].images })
  })

  it('keeps the handoff envelope when switching providers before the first task', async () => {
    await renderHandoff({ fresh: true })
    await typeAndSend('/handoff omp')
    expect(run.mock.calls[0][0]).toMatchObject({
      pluginId: 'omp', botHandoffFrom: 'codex',
      prompt: expect.stringMatching(/^\[AIO Bot handoff\] 来源：codex[\s\S]*（无历史）[\s\S]*--- 当前请求 ---\n\/handoff omp$/),
    })
  })

  it('steers new input once during the admitted OMP handoff turn without replaying older input', async () => {
    await renderHandoff()
    await typeAndSend('Original goal')
    await typeAndSend('/handoff omp')
    await typeAndSend('Before admission')
    await act(async () => pending.get('job-codex-0')!.result.resolve({
      id: 'job-codex-0', pluginId: 'codex', status: 'completed', text: 'Done',
    }))
    steer.mockClear()
    steer.mockResolvedValue(true)
    await typeAndSend('Change the target')
    expect(steer).toHaveBeenCalledExactlyOnceWith('job-omp-1', 'Change the target', [], expect.any(String))
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('gives a manual handoff priority at the turn boundary and keeps the same tab, draft, queue, and authors', async () => {
    const changed = await renderHandoff()
    await typeAndSend('Original goal')
    await typeAndSend('Queued for later')
    await typeAndSend('/handoff omp continue with the fix')
    const input = await typeDraft('Unsent draft')
    expect(changed).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledTimes(1)
    expect(steer.mock.calls.flat()).not.toContain('/handoff omp continue with the fix')
    expect(container.textContent).toContain('Handoff to OMP Bot is queued')

    await act(async () => pending.get('job-codex-0')!.result.resolve({
      id: 'job-codex-0', pluginId: 'codex', status: 'completed', text: 'Codex progress', resume: 'codex-final',
    }))
    expect(changed.mock.calls).toEqual([['omp']])
    expect(run).toHaveBeenCalledTimes(2)
    const moved = run.mock.calls[1][0]
    expect(moved).toMatchObject({ pluginId: 'omp', botConversationId: 'conversation-1', botHandoffFrom: 'codex' })
    expect(moved).not.toHaveProperty('resume')
    expect(moved.prompt).toContain('Original goal')
    expect(moved.prompt).toContain('Codex progress')
    expect(moved.prompt).toContain('/handoff omp continue with the fix')
    expect(moved.prompt).not.toContain('Queued for later')
    const tool = 'bash\r\n' + 'x'.repeat(500)
    await act(async () => pending.get('job-omp-1')!.update?.({
      id: 'job-omp-1', pluginId: 'omp', status: 'running', text: '', tools: [{ id: 'tool', name: tool, status: 'running' }],
    }))
    const notices = input.form!.querySelectorAll<HTMLElement>('[role="status"], [role="alert"]')
    expect(notices).toHaveLength(1)
    expect(notices[0].classList.contains('composer-notice')).toBe(true)
    expect(notices[0].textContent).toMatch(/^OMP is running. No text response yet. Latest tool: bash x/)
    expect(notices[0].textContent).not.toMatch(/[\r\n]/)
    expect(notices[0].title).toContain(tool)
    expect(notices[0].title).toContain('Handed off to OMP')
    expect(container.querySelector('[data-testid="headless-bot-input"]')).toBe(input)
    expect(input.value).toBe('Unsent draft')
    expect(container.textContent).not.toContain('[AIO Bot handoff]')
    expect(container.textContent).toContain('Handed off to OMP')

    await act(async () => pending.get('job-omp-1')!.result.resolve({
      id: 'job-omp-1', pluginId: 'omp', status: 'completed', text: 'OMP progress', resume: 'omp-resume',
    }))
    expect(run).toHaveBeenCalledTimes(3)
    expect(run.mock.calls[2][0]).toMatchObject({ pluginId: 'omp', prompt: 'Queued for later', resume: 'omp-resume' })
    expect(run.mock.calls[2][0]).not.toHaveProperty('botHandoffFrom')
    const assistantMessages = Array.from(container.querySelectorAll('.headless-bot-message.is-assistant'))
    expect(assistantMessages.find((message) => message.textContent?.includes('Codex progress'))?.querySelector('strong')?.textContent).toBe('Codex Bot')
    expect(assistantMessages.find((message) => message.textContent?.includes('OMP progress'))?.querySelector('strong')?.textContent).toBe('OMP Bot')
    expect(container.textContent?.match(/Queued for later/g)).toHaveLength(1)
  })

  it.each(['quota_exhausted', 'usage_limit_reached', 'HTTP 429 Too Many Requests'])('never reroutes on %s', async (error) => {
    const changed = await renderHandoff({ fresh: true })
    await typeAndSend('Original goal')
    await act(async () => pending.get('job-codex-0')!.result.resolve({
      id: 'job-codex-0', pluginId: 'codex', status: 'failed', text: 'Partial progress', error,
    }))
    expect(changed).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledOnce()
    expect(container.textContent).toContain(error)
    await typeAndSend('Next question')
    expect(run.mock.calls[1][0]).toMatchObject({ pluginId: 'codex', prompt: 'Next question' })
    expect(run.mock.calls[1][0]).not.toHaveProperty('botHandoffFrom')
  })

  it('does not replay the failed task behind an explicit takeover when Codex exhausts quota', async () => {
    const changed = await renderHandoff()
    await typeAndSend('Inspect the failing build')
    await selectAgent('omp')
    await typeAndSend('finish the investigation')
    await typeAndSend('Write the report')
    await act(async () => pending.get('job-codex-0')!.result.resolve({
      id: 'job-codex-0', pluginId: 'codex', status: 'failed', text: 'Located failure', error: 'quota_exhausted',
    }))
    expect(changed.mock.calls).toEqual([['omp']])
    expect(run.mock.calls[1][0].prompt).toMatch(/Inspect the failing build[\s\S]*Located failure[\s\S]*当前请求 ---\nfinish the investigation$/)
    expect(steer).not.toHaveBeenCalledWith('job-omp-1', 'Inspect the failing build')
    await act(async () => pending.get('job-omp-1')!.result.resolve({
      id: 'job-omp-1', pluginId: 'omp', status: 'idle', text: 'Investigation done', resume: 'omp-session',
    }))
    expect(run.mock.calls[2][0]).toMatchObject({ pluginId: 'omp', resume: 'omp-session', prompt: 'Write the report' })
    await act(async () => pending.get('job-omp-2')!.result.resolve({
      id: 'job-omp-2', pluginId: 'omp', status: 'idle', text: 'Done',
    }))
    expect(run).toHaveBeenCalledTimes(3)
  })

  it('keeps a rejected request for review without an automatic retry', async () => {
    const changed = await renderHandoff()
    run.mockRejectedValueOnce(new Error('You have hit your ChatGPT usage limit'))
    await typeAndSend('Carry this request forward')
    expect(changed).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledOnce()
    expect(container.textContent).toContain('Carry this request forward')
    expect(container.textContent).toContain('You have hit your ChatGPT usage limit')
  })

  it('recovers the original goal from a restored handoff without displaying or nesting its wrapper', async () => {
    await renderHandoff({ initialSession: {
      id: 'restored', projectId: 'project-a', cwd: '/repo', pluginId: 'codex', role: 'bot',
      title: 'Restored', updatedAt: '2026-12-08T00:00:00Z', resume: 'codex-existing',
      messages: [
        { role: 'user', text: '[AIO Bot handoff] 来源：pi\n> 原始目标：Repair login\n--- 当前请求 ---\n/handoff codex' },
        { role: 'assistant', text: 'Found the stale cookie' },
      ],
    } })
    await selectAgent('omp')
    await typeAndSend('fix the cookie')
    expect(run).toHaveBeenCalledTimes(1)
    const { prompt } = run.mock.calls[0][0]
    expect(prompt).toMatch(/原始目标：Repair login[\s\S]*Found the stale cookie[\s\S]*当前请求 ---\nfix the cookie$/)
    expect(prompt.match(/\[AIO Bot handoff\]/g)).toHaveLength(1)
    expect(container.textContent).not.toContain('[AIO Bot handoff]')
  })

  it('keeps live and queued slash text on the same Bot', async () => {
    const changed = await renderHandoff()
    await typeAndSend('Initial request')
    await typeAndSend('Discuss /handoff omp')
    expect(steer.mock.calls.flat()).toContain('Discuss /handoff omp')
    await act(async () => pending.get('job-codex-0')!.result.resolve({
      id: 'job-codex-0', pluginId: 'codex', status: 'completed', text: 'Done',
    }))
    expect(changed).not.toHaveBeenCalled()
    expect(run.mock.calls[1][0]).toMatchObject({ pluginId: 'codex', prompt: 'Discuss /handoff omp' })
    expect(run.mock.calls[1][0]).not.toHaveProperty('botHandoffFrom')
  })

  it.each(['bot', 'ordinary'] as const)('keeps a busy %s queued handoff and its attachment across restart', async (kind) => {
    role = kind
    await renderHandoff()
    await typeAndSend('Original task')
    await pasteImage()
    await typeAndSend('/handoff omp inspect')
    await typeAndSend('Later input')
    act(() => root.unmount())
    root = createRoot(container)
    getJob.mockResolvedValue({
      id: 'job-codex-0', pluginId: 'codex', status: 'completed', text: 'Source progress', resume: 'codex-existing',
      ...(kind === 'bot' ? { role: 'bot', botConversationId: 'conversation-1' } : {}),
    })
    const unavailable = await renderHandoff({ ready: ['claude'] })
    expect(unavailable).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledOnce()
    expect(container.textContent).toContain('Waiting for OMP')
    act(() => root.unmount())
    root = createRoot(container)
    const changed = await renderHandoff()
    expect(run.mock.calls.slice(1).map(([request]) => request.pluginId)).toEqual(['omp'])
    expect(changed.mock.calls).toEqual([['omp']])
    expect(run.mock.calls[1][0]).toMatchObject({
      prompt: expect.stringMatching(/Original task[\s\S]*Source progress[\s\S]*\/handoff omp inspect$/),
      images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw==' }],
    })
    expect(run.mock.calls[1][0].prompt).not.toContain('Later input')
    expect(run.mock.calls[1][0].resume).toBeUndefined()
    await act(async () => pending.get('job-omp-1')!.result.resolve({
      id: 'job-omp-1', pluginId: 'omp', status: 'completed', text: 'Ready', resume: 'target',
    }))
    expect(run.mock.calls[2][0]).toMatchObject({ pluginId: 'omp', resume: 'target', prompt: 'Later input' })
    expect(run.mock.calls[2][0].images).toBeUndefined()
  })

  it('retries a rejected ordinary handoff before later inputs without turning it into a conflicting command', async () => {
    role = 'ordinary'
    await renderHandoff()
    await typeAndSend('Original')
    await typeAndSend('/handoff omp')
    await typeAndSend('Later')
    run.mockRejectedValueOnce(new Error('Admission rejected'))
    await act(async () => pending.get('job-codex-0')!.result.resolve({
      id: 'job-codex-0', pluginId: 'codex', status: 'completed', text: 'Done',
    }))
    expect(run).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain('queue is paused')
    const retry = container.querySelector<HTMLButtonElement>('[aria-label="Retry sending: /handoff omp"]')
    expect(retry).toBeTruthy()
    await act(async () => retry!.click())
    expect(run.mock.calls[2][0]).toMatchObject({
      pluginId: 'omp', projectId: 'project-a', cwd: '/repo', prompt: run.mock.calls[1][0].prompt,
    })
    expect(run.mock.calls[2][0].resume).toBeUndefined()
    expect(run.mock.calls[2][0].role).toBeUndefined()
    await act(async () => pending.get('job-omp-1')!.result.resolve({
      id: 'job-omp-1', pluginId: 'omp', status: 'completed', text: 'Ready', resume: 'new-token',
    }))
    expect(run.mock.calls[3][0]).toMatchObject({ pluginId: 'omp', resume: 'new-token', prompt: 'Later' })
  })

  it('queues an ordinary handoff and resumes only the target without Bot authority', async () => {
    role = 'ordinary'
    const changed = await renderHandoff()
    await typeAndSend('Investigate login')
    await typeAndSend('/handoff omp')
    await typeAndSend('Check tests')
    expect(changed).not.toHaveBeenCalled()
    expect(steer).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Handoff to OMP is queued')
    await act(async () => pending.get('job-codex-0')!.result.resolve({
      id: 'job-codex-0', pluginId: 'codex', status: 'completed', text: 'Found issue', resume: 'source',
    }))
    expect(changed.mock.calls).toEqual([['omp']])
    expect(run).toHaveBeenCalledTimes(2)
    const moved = run.mock.calls[1][0]
    expect(moved).toMatchObject({ pluginId: 'omp', projectId: 'project-a', cwd: '/repo' })
    expect(moved.prompt).toMatch(/^\[AIO Agent handoff\].*codex[\s\S]*Investigate login[\s\S]*Found issue[\s\S]*\/handoff omp$/)
    expect(moved.prompt).not.toContain('Check tests')
    for (const field of ['role', 'botHandoffFrom', 'botConversationId', 'worktreeMode', 'resume']) expect(moved).not.toHaveProperty(field)
    await act(async () => pending.get('job-omp-1')!.result.resolve({
      id: 'job-omp-1', pluginId: 'omp', status: 'completed', text: 'Done', resume: 'new-session',
    }))
    expect(run.mock.calls[2][0]).toMatchObject({ pluginId: 'omp', resume: 'new-session', prompt: 'Check tests' })
    expect(container.textContent).not.toContain('[AIO Agent handoff]')
    expect(container.textContent).not.toContain('OMP Bot')
  })

  it('keeps an ordinary Agent on quota failure, a quoted instruction and a same-Agent command', async () => {
    role = 'ordinary'
    const changed = await renderHandoff()
    await typeAndSend('“交接给 Claude”')
    expect(run.mock.calls[0][0]).toMatchObject({ pluginId: 'codex', prompt: '“交接给 Claude”' })
    await act(async () => pending.get('job-codex-0')!.result.resolve({
      id: 'job-codex-0', pluginId: 'codex', status: 'failed', text: '', error: 'quota_exhausted',
    }))
    await typeAndSend('/handoff codex')
    expect(changed).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledOnce()
  })

  it('sends slash text literally without an attached handoff controller', async () => {
    choice = 'codex'
    role = 'ordinary'
    await render()
    await typeAndSend('/handoff omp')
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][0]).toMatchObject({ pluginId: 'codex', prompt: '/handoff omp' })
    expect(run.mock.calls[0][0]).not.toHaveProperty('botHandoffFrom')
  })

  it('restores each child generation once and ignores old-conversation reads after switching tabs', async () => {
    const row = { id: 'child-1', task: 'inspect', generation: 1, agent: 'pi', model: 'magpie/value',
      status: 'completed', result: 'Stored findings', canContinue: true, updatedAt: '2026-12-08T00:00:00Z' } satisfies BotRecoveryResult
    const second = { ...row, id: 'child-2', generation: 2, status: 'interrupted', result: undefined } satisfies BotRecoveryResult
    const delayed = deferred<BotRecoveryResult[]>()
    const listBotResults = vi.fn(async (_project: string, _cwd: string, conversation: string): Promise<BotRecoveryResult[]> =>
      conversation === 'project-bot-project-a' ? [row, second] : [])
    let notify: (() => void) | undefined
    const unsubscribe = vi.fn()
    Object.assign(window.prime!.headless!, { listBotResults, onBotResultsChanged: (listener: () => void) => { notify = listener; return unsubscribe } })
    await render('project-a', '/repo', 'project-bot-project-a')
    expect(listBotResults).toHaveBeenCalledWith('project-a', '/repo', 'project-bot-project-a')
    expect(container.querySelectorAll('.headless-bot-result')).toHaveLength(1)
    expect(container.querySelector('.headless-bot-result summary')?.textContent).toContain('Generation 1 · Stored findings')
    expect(container.textContent).toContain('Needs attention')
    await act(async () => notify?.())
    expect(container.querySelectorAll('.headless-bot-result')).toHaveLength(1)
    listBotResults.mockImplementationOnce(() => delayed.promise)
    act(() => notify?.())
    await render('other-project', '/other', 'project-bot-other-project')
    await act(async () => delayed.resolve([row]))
    expect(container.querySelector('.headless-bot-result')).toBeNull()
    expect(unsubscribe).toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it('merges Bot and Agent results once and keeps partial failure visible', async () => {
    const completed = { id: 'shared-id', task: 'frontend check', source: 'bot', cwd: '/repo/frontend', generation: 1,
      agent: 'claude', status: 'completed', result: 'UI is ready', canContinue: true, updatedAt: '2026-12-08T00:00:01Z' } satisfies BotRecoveryResult
    const failed = { id: 'shared-id', task: 'API review', source: 'agent', cwd: '/repo/api', generation: 1,
      agent: 'codex', status: 'failed', error: 'Contract mismatch', canContinue: true, updatedAt: '2026-12-08T00:00:02Z' } satisfies BotRecoveryResult
    Object.assign(window.prime!.headless!, { listBotResults: async () => [completed, completed, failed, failed] })
    await render('project-a', '/repo', 'project-bot-project-a')
    expect(container.querySelectorAll('.headless-bot-result')).toHaveLength(2)
    expect(container.textContent).toContain('0 resolved · 1 awaiting review · 1 need attention')
    expect(container.textContent).toContain('frontend check · Bot · Completed, awaiting review')
    expect(container.textContent).toContain('API review · Agent · Needs attention')
  })

  it('opens native approval details in place and isolates decisions by request', async () => {
    const row = { id: 'task', task: 'Review', source: 'agent', sessionId: 'coding:first', generation: 1,
      agent: 'codex', status: 'running', canContinue: false, cwd: '/repo', updatedAt: '2026-12-08T00:00:02Z',
      approvalId: 'first', approval: { projectId: 'project-a', action: 'Run command', resource: 'npm test', risk: 'Runs code' },
    } satisfies BotRecoveryResult
    let notify: (() => void) | undefined
    const decideProjectApproval = vi.fn()
    Object.assign(window.prime!.headless!, { listBotResults: async () => [{ ...row }], decideProjectApproval,
      onBotResultsChanged: (listener: () => void) => { notify = listener; return () => {} } })
    await render('project-a', '/repo', 'project-bot-project-a')
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="project-bot-overview-approval"]')!.click())
    expect(openOriginal).not.toHaveBeenCalled()
    expect(decideProjectApproval).not.toHaveBeenCalled()
    expect(container.textContent).toContain('npm test')
    const approve = () => Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Approve once')!
    await act(async () => approve().click())
    expect(decideProjectApproval).toHaveBeenCalledWith('project-a', 'first', 'approve')
    expect(approve().disabled).toBe(true)
    row.approvalId = 'second'
    await act(async () => notify?.())
    expect(container.textContent).not.toContain('Submitted')
    expect(approve().disabled).toBe(false)
  })

  it('opens the original Bot session without submitting an approval or changing the draft', async () => {
    const row = { id: 'job:first', task: 'Review', source: 'bot', sessionId: 'coding:first', generation: 1,
      agent: 'codex', status: 'idle', canContinue: true, cwd: '/repo', updatedAt: '2026-12-08T00:00:02Z' } satisfies BotRecoveryResult
    Object.assign(window.prime!.headless!, { listBotResults: async () => [row] })
    await render('project-a', '/repo', 'project-bot-project-a')
    await typeDraft('Keep this draft')
    openOriginal.mockReturnValueOnce(true)
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="project-bot-overview-approval"]')!.click())
    expect(openOriginal).toHaveBeenCalledWith('coding:first', '/repo')
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!.value).toBe('Keep this draft')
    expect(run).not.toHaveBeenCalled()
  })

  it('PB23 routes one goal from the main project conversation without an executor dialog', async () => {
    await render('project-a', '/repo', 'project-bot-project-a')
    const goal = 'Check the authorized API and UI changes and summarize both results'
    await typeAndSend(goal)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][0]).toMatchObject({ prompt: goal, botConversationId: 'project-bot-project-a' })
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })

  it('checks the same pending approval after a lost response before allowing another choice', async () => {
    const row = { id: 'task', task: 'Review', source: 'agent', generation: 1, agent: 'codex',
      status: 'running', canContinue: false, cwd: '/repo', updatedAt: '2026-12-08T00:00:02Z',
      approvalId: 'first', approval: { projectId: 'project-a', action: 'Run', resource: 'npm test', risk: 'Runs code' },
    } satisfies BotRecoveryResult
    const listBotResults = vi.fn().mockResolvedValueOnce([row]).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([row]).mockResolvedValue([])
    const decideProjectApproval = vi.fn().mockRejectedValue(new Error('lost reply'))
    Object.assign(window.prime!.headless!, { listBotResults, decideProjectApproval })
    await render('project-a', '/repo', 'project-bot-project-a')
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="project-bot-overview-approval"]')!.click())
    const button = (label: string) => Array.from(container.querySelectorAll('button')).find(b => b.textContent === label)!
    await act(async () => button('Approve once').click())
    expect(button('Reject').disabled).toBe(true)
    await act(async () => button('Retry').click())
    expect(button('Reject').disabled).toBe(false)
    expect(decideProjectApproval).toHaveBeenCalledTimes(1)
    await act(async () => button('Reject').click())
    expect(decideProjectApproval).toHaveBeenLastCalledWith('project-a', 'first', 'reject')
    expect(button('Approve once')).toBeUndefined()
    expect(decideProjectApproval).toHaveBeenCalledTimes(2)
  })

  it('removes stale dependency actions on failure and restores the current graph on retry', async () => {
    let notify: (() => void) | undefined
    const node = { task: 'verify', id: 'verify', dependsOn: [] }
    const projectDependencies = vi.fn().mockResolvedValueOnce([{ ...node, status: 'pending' }])
      .mockRejectedValueOnce(new Error('Graph unavailable')).mockResolvedValue([{ ...node, status: 'running' }])
    Object.assign(window.prime!.headless!, {
      listBotResults: async () => [], projectDependencies,
      onBotResultsChanged: (listener: () => void) => { notify = listener; return () => {} },
    })
    await render('project-a', '/repo', 'project-bot-project-a')
    await typeDraft('Keep this draft')
    expect(container.querySelector('[data-task-id="verify"] button[aria-label]')).not.toBeNull()
    await act(async () => notify?.())
    expect(container.textContent).toContain('Graph unavailable')
    expect(container.querySelector('[data-task-id="verify"]')).toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('.headless-bot-workspace__error button')!.click())
    expect(container.querySelector('[data-task-id="verify"][data-state="running"]')).not.toBeNull()
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!.value).toBe('Keep this draft')
    expect(run).not.toHaveBeenCalled()
  })

  it('opens pending dependencies in the project draft without dispatching', async () => {
    Object.assign(window.prime!.headless!, {
      listBotResults: async () => [],
      projectDependencies: async () => [{ task: 'verify', id: 'verify', dependsOn: [], status: 'pending' }],
    })
    await render('project-a', '/repo', 'project-bot-project-a')
    await typeDraft('Keep this draft')
    await act(async () => container.querySelector<HTMLButtonElement>('[data-task-id="verify"] button[aria-label]')!.click())
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!.value).toMatch(/^Keep this draft\n\n.*verify/s)
    expect(run).not.toHaveBeenCalled()
  })

  it('prefills host-routed continue, approval, pause, and takeover actions from the overview', async () => {
    const failed = { id: 'failed', task: 'repair API', source: 'agent', sessionId: 'coding:repair', generation: 1,
      agent: 'codex', status: 'failed', error: 'Approval required', canContinue: true, approvalId: 'approval-1',
      updatedAt: '2026-12-08T00:00:02Z' } satisfies BotRecoveryResult
    const running = { id: 'running', task: 'inspect UI', source: 'bot', sessionId: 'coding:ui', generation: 1,
      agent: 'claude', status: 'running', canContinue: false, updatedAt: '2026-12-08T00:00:01Z' } satisfies BotRecoveryResult
    Object.assign(window.prime!.headless!, { listBotResults: async () => [failed, running] })
    await render('project-a', '/repo', 'project-bot-project-a')
    expect(container.querySelector('[data-testid="project-bot-overview"]')).not.toBeNull()
    await typeDraft('Keep my draft')
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="project-bot-overview-continue"]')!.click())
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!.value).toMatch(/^Keep my draft\n\n.*coding:repair/s)
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="project-bot-overview-approval"]')!.click())
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!.value).toContain('approval-1')
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="project-bot-overview-pause"]')!.click())
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!.value).toContain('Pause new dispatches across this project')
    await act(async () => container.querySelectorAll<HTMLButtonElement>('[data-testid="project-bot-overview-takeover"]')[1].click())
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!.value).toContain('coding:ui')
    expect(run).not.toHaveBeenCalled()
  })

  it('does not treat idle Bot work as successful and replaces cursor-reset snapshots', async () => {
    const idle = { id: 'bot-task', task: 'waiting for review', source: 'bot', generation: 1, agent: 'claude',
      status: 'idle', canContinue: true, updatedAt: '2026-12-08T00:00:01Z' } satisfies BotRecoveryResult
    const running = { id: 'agent-task', task: 'checking API', source: 'agent', generation: 1, agent: 'codex',
      status: 'running', canContinue: true, updatedAt: '2026-12-08T00:00:02Z' } satisfies BotRecoveryResult
    const reset = { ...running, status: 'failed', error: 'Disconnected', updatedAt: '2026-12-08T00:00:03Z' } satisfies BotRecoveryResult
    const snapshots = [[idle, running], [idle, reset]]
    const listBotResults = vi.fn(async () => snapshots.shift() ?? [idle, reset])
    let notify: (() => void) | undefined
    Object.assign(window.prime!.headless!, {
      listBotResults,
      onBotResultsChanged: (listener: () => void) => { notify = listener; return () => undefined },
    })
    await render('project-a', '/repo', 'project-bot-project-a')
    expect(container.textContent).toContain('0 resolved · 0 awaiting review · 0 need attention')
    expect(container.textContent).toContain('Idle, awaiting review')
    expect(container.textContent).toContain('Running')
    await act(async () => notify?.())
    expect(container.textContent).toContain('0 resolved · 0 awaiting review · 1 need attention')
    expect(container.textContent).toContain('Needs attention')
    expect(container.textContent).not.toContain('Running')
    expect(container.querySelectorAll('.headless-bot-result')).toHaveLength(2)
  })

  it('keeps the ordinary Bot child-result presentation unchanged', async () => {
    Object.assign(window.prime!.headless!, { listBotResults: async () => [{
      id: 'ordinary', task: 'ordinary child', generation: 1, agent: 'codex', status: 'completed',
      result: 'ordinary output', canContinue: true, updatedAt: '2026-12-08T00:00:00Z',
    } satisfies BotRecoveryResult] })
    await render('project-a', '/repo', 'ordinary-conversation')
    expect(container.querySelector('[data-testid="project-bot-overview"]')).toBeNull()
    expect(container.textContent).toContain('ordinary child · Agent · Codex · Turn 1 · Completed')
    expect(container.querySelector('[data-testid="project-bot-overview-continue"]')).toBeNull()
  })

  it('keeps the newest input below child results and follows late layout changes until the reader scrolls up', async () => {
    const results = deferred<BotRecoveryResult[]>()
    Object.assign(window.prime!.headless!, { listBotResults: () => results.promise })
    let notifyResize: (() => void) | undefined
    const observed = vi.fn()
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { notifyResize = callback }
      observe = observed
      disconnect() {}
    })
    try {
      await render()
      await typeAndSend('start the running task')
      await typeAndSend('latest queued input')
      const transcript = container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')!
      let scrollHeight = 1000
      Object.defineProperty(transcript, 'scrollHeight', { get: () => scrollHeight })
      expect(observed).toHaveBeenCalledWith(transcript.querySelector('.headless-bot-workspace__message-content'))
      await act(async () => results.resolve([{
        id: 'child-result', task: 'finished child task', generation: 1, agent: 'pi',
        status: 'completed', result: 'child output', canContinue: false, updatedAt: '2026-12-08T00:00:00Z',
      }]))
      const text = transcript.textContent ?? ''
      expect(text).toContain('child output')
      expect(text.indexOf('child output')).toBeLessThan(text.indexOf('latest queued input'))
      expect([...transcript.querySelectorAll('.headless-bot-message.is-user')].at(-1)?.textContent)
        .toContain('latest queued input')
      notifyResize?.()
      expect(transcript.scrollTop).toBe(1000)

      transcript.scrollTop = 100
      await act(async () => transcript.dispatchEvent(new Event('scroll')))
      scrollHeight = 1200
      notifyResize?.()
      expect(transcript.scrollTop).toBe(100)
      await typeAndSend('return to the bottom')
      expect(transcript.scrollTop).toBe(1200)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('sends an OMP follow-up once the backend worktree is free, without duplicating the transcript', async () => {
    vi.useFakeTimers()
    choice = 'omp'
    run.mockRejectedValueOnce(HEADLESS_WORKTREE_BUSY_MESSAGE)
    run.mockRejectedValueOnce(new Error(HEADLESS_WORKTREE_BUSY_MESSAGE))
    await render()
    await typeAndSend('OMP follow-up')
    expect(run).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[role="status"]')?.textContent).toContain('previous turn is still using this session worktree')
    await act(async () => vi.advanceTimersByTimeAsync(2_000))
    expect(run).toHaveBeenCalledTimes(3)
    expect(run.mock.calls.map(([options]) => options.prompt)).toEqual(Array(3).fill('OMP follow-up'))
    expect(container.querySelectorAll('.headless-bot-message.is-user')).toHaveLength(1)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).not.toContain('previous turn is still using this session worktree')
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

  it('keeps waiting without a deadline and sends when the worktree eventually frees', async () => {
    vi.useFakeTimers()
    choice = 'omp'
    const succeed = run.getMockImplementation() as (options: HeadlessStartOptions, update?: (job: HeadlessJob) => void) => Promise<HeadlessTask>
    run.mockRejectedValue(HEADLESS_WORKTREE_BUSY_MESSAGE)
    await render()
    await typeAndSend('retry later')
    await act(async () => vi.advanceTimersByTimeAsync(125_000))
    expect(container.querySelector('.headless-bot-message.is-user')?.textContent).toContain('retry later')
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).not.toContain('still busy')
    expect(container.querySelector('[role="status"]')?.textContent)
      .toContain('previous turn is still using this session worktree')
    const attempts = run.mock.calls.length
    run.mockImplementation(succeed)
    await act(async () => vi.advanceTimersByTimeAsync(1_000))
    expect(run.mock.calls.length).toBe(attempts + 1)
    expect(container.querySelector('[role="status"]')?.textContent).toBe('OMP is running. No text response yet.')
  })

  it('distinguishes a starting session worktree from a running turn', async () => {
    vi.useFakeTimers()
    choice = 'omp'
    run.mockRejectedValueOnce(HEADLESS_WORKTREE_BUSY_MESSAGE)
    Object.assign(window.prime!.headless!, { projectState: vi.fn(async () => ({ starting: true })) })
    await render()
    await typeAndSend('queued while starting')
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Preparing this session worktree')
    await act(async () => vi.advanceTimersByTimeAsync(2_000))
    expect(run).toHaveBeenCalledTimes(2)
    expect(container.querySelector('[role="status"]')?.textContent).toBe('OMP is running. No text response yet.')
  })

  it.each([false, true])('merges delayed ordinary history only for the adopted session (settled=%s)', async (settled) => {
    role = 'ordinary'
    const job: HeadlessJob = {
      id: 'active', projectId: 'project-a', cwd: '/repo', pluginId: 'claude',
      status: 'running', text: 'current answer', resume: 'native-a',
    }
    let emit!: (job: HeadlessJob) => void
    Object.assign(window.prime!.headless!, {
      onEvent: (listener: typeof emit) => { emit = listener; return () => {} },
    })
    getJob.mockResolvedValue(job)
    const session: HeadlessSession = {
      id: 'ordinary-a', projectId: 'project-a', cwd: '/repo', pluginId: 'claude',
      title: 'Saved', resume: 'native-a', updatedAt: '2027-01-02T11:52:00Z',
      messages: [
        { role: 'user', text: 'first request' },
        { role: 'assistant', text: 'previous answer', headlessJobId: 'old' },
        { role: 'user', text: 'latest request' },
        { role: 'assistant', text: 'current', headlessJobId: job.id },
      ],
    }
    const show = (changes: Partial<HeadlessSession>) => render('project-a', '/repo', undefined, { ...session, ...changes })
    await show({ messages: [] })
    await act(async () => emit(job))
    expect(container.textContent).toContain('current answer')
    if (settled) await act(async () => emit({ ...job, status: 'completed' }))
    for (const mismatch of [{ resume: 'other' }, { cwd: '/other' }, { projectId: 'other' },
      { pluginId: 'omp' as const }, { role: 'bot' as const, botConversationId: 'other' }]) {
      await show(mismatch)
      expect(container.textContent).not.toContain('previous answer')
    }
    await show({})
    expect(container.textContent).toMatch(/first request.*previous answer.*latest request.*current answer/s)
    expect(container.textContent?.match(/current/g)).toHaveLength(1)
    if (!settled) {
      await act(async () => emit({ ...job, status: 'completed', text: 'finished answer' }))
      expect(container.textContent).toMatch(/previous answer.*finished answer/s)
    }
    expect(run).not.toHaveBeenCalled()
  })

  it.each([
    { settled: false, saved: '' },
    { settled: false, saved: 'live reply' },
    { settled: true, saved: 'live reply' },
  ])('merges delayed Bot history after adoption (settled=$settled, saved=$saved)', async ({ settled, saved }) => {
    const job: HeadlessJob = {
      id: 'adopted', projectId: 'project-a', cwd: '/repo', pluginId: 'claude', role: 'bot',
      botConversationId: 'conversation-1', status: 'running', text: 'live reply', resume: 'resume-1',
    }
    let emit!: (job: HeadlessJob) => void
    Object.assign(window.prime!.headless!, {
      onEvent: (listener: typeof emit) => { emit = listener; return () => {} },
    })
    getJob.mockResolvedValue(job)
    await render()
    await act(async () => emit(job))
    expect(container.textContent).toContain('live reply')
    if (settled) await act(async () => emit({ ...job, status: 'idle' }))
    const session: HeadlessSession = {
      id: 'delayed', projectId: 'project-a', cwd: '/repo', pluginId: 'claude', title: 'Delayed',
      botConversationId: 'conversation-1', resume: 'resume-1', updatedAt: '2026-12-08T00:00:00Z',
      messages: [{ role: 'user', text: 'earlier request' }],
    }
    if (saved) session.messages.push({ role: 'assistant', text: saved, headlessJobId: job.id })
    for (const mismatch of [{ botConversationId: 'other' }, { cwd: '/other' }, { projectId: 'other' }, { pluginId: 'omp' as const }]) {
      await render('project-a', '/repo', 'conversation-1', { ...session, ...mismatch })
      expect(container.textContent).not.toContain('earlier request')
    }
    await render('project-a', '/repo', 'conversation-1', session)
    expect(container.textContent).toMatch(/earlier request.*live reply/s)
    expect(container.textContent?.match(/live reply/g)).toHaveLength(1)
    if (!settled) {
      await act(async () => emit({ ...job, status: 'idle', text: 'final reply' }))
      expect(container.textContent).toMatch(/earlier request.*final reply/s)
      expect(container.textContent).not.toContain('live reply')
    }
  })

  it.each([
    { historyFirst: true, saved: 'live reply', followUp: false },
    { historyFirst: true, saved: 'live', followUp: false },
    { historyFirst: false, saved: 'live', followUp: false },
    { historyFirst: false, saved: '', followUp: true },
    { historyFirst: false, saved: 'live', followUp: true },
  ])('reconciles a saved Bot turn with the live transcript %o', async ({ historyFirst, saved, followUp }) => {
    const job: HeadlessJob = {
      id: 'current', projectId: 'project-a', cwd: '/repo', pluginId: 'claude', role: 'bot',
      botConversationId: 'conversation-1', status: 'running', text: 'live reply', resume: 'resume-1',
    }
    const session: HeadlessSession = {
      id: 'delayed', projectId: 'project-a', cwd: '/repo', pluginId: 'claude', title: 'Delayed',
      botConversationId: 'conversation-1', resume: 'resume-1', updatedAt: '2026-12-08T00:00:00Z',
      messages: [
        { role: 'user', text: 'old request' },
        { role: 'assistant', text: 'old answer', headlessJobId: 'previous' },
        { role: 'user', text: 'current request' },
        { role: 'assistant', text: saved, headlessJobId: job.id },
      ],
    }
    let emit!: (job: HeadlessJob) => void
    Object.assign(window.prime!.headless!, {
      onEvent: (listener: typeof emit) => { emit = listener; return () => {} },
    })
    getJob.mockResolvedValue(job)
    await render('project-a', '/repo', 'conversation-1', historyFirst ? session : undefined)
    await act(async () => emit(job))
    if (followUp) {
      await typeAndSend('additional input')
      if (saved) session.messages.splice(-1, 0, {
        role: 'user', text: 'additional input', assistantOffset: saved.length, headlessJobId: job.id,
      })
    }
    if (!historyFirst) await render('project-a', '/repo', 'conversation-1', session)
    expect(container.textContent).toMatch(/old request.*old answer.*current request.*live reply/s)
    expect(container.textContent?.match(/live/g)).toHaveLength(1)
    if (followUp) expect(container.textContent?.match(/additional input/g)).toHaveLength(1)
    await act(async () => emit({ ...job, status: 'idle', text: 'live reply finished' }))
    expect(container.textContent).toContain('finished')
    expect(container.textContent?.match(/live/g)).toHaveLength(1)
  })

  it('preserves an identical answer from an earlier Bot turn', async () => {
    const job: HeadlessJob = {
      id: 'current', projectId: 'project-a', cwd: '/repo', pluginId: 'claude', role: 'bot',
      botConversationId: 'conversation-1', status: 'running', text: 'same answer', resume: 'resume-1',
    }
    let emit!: (job: HeadlessJob) => void
    Object.assign(window.prime!.headless!, {
      onEvent: (listener: typeof emit) => { emit = listener; return () => {} },
    })
    getJob.mockResolvedValue(job)
    await render()
    await act(async () => emit(job))
    await render('project-a', '/repo', 'conversation-1', {
      id: 'delayed', projectId: 'project-a', cwd: '/repo', pluginId: 'claude', title: 'Delayed',
      botConversationId: 'conversation-1', resume: 'resume-1', updatedAt: '2026-12-08T00:00:00Z',
      messages: [{ role: 'user', text: 'old request' }, { role: 'assistant', text: 'same answer', headlessJobId: 'previous' }],
    })
    expect(container.textContent?.match(/same answer/g)).toHaveLength(2)
  })

  it.each(['writable', 'archive', 'failed validation'])('settles an adopted host turn and protects queued input (%s)', async (access) => {
    role = 'ordinary'
    const initialSession: HeadlessSession = {
      id: 'session-holder', projectId: 'project-a', cwd: '/repo', pluginId: 'claude',
      title: 'Holder', updatedAt: '2026-12-08T00:00:00.000Z', resume: 'resume-holder', messages: [],
    }
    const holder: HeadlessJob = {
      id: 'job-holder', pluginId: 'claude', projectId: 'project-a', cwd: '/repo',
      status: 'running', text: 'working', resume: 'resume-holder',
    }
    let emit: ((job: HeadlessJob) => void) | undefined
    const active = vi.fn(async () => [{
      projectId: 'project-a', state: 'running' as const, jobId: holder.id, pluginId: 'claude' as const, job: holder,
    }])
    const offerBotInput = vi.fn(async (_jobId: string, _inputId: string) => true)
    Object.assign(window.prime!.headless!, {
      active,
      offerBotInput,
      onEvent: (listener: (job: HeadlessJob) => void) => { emit = listener; return () => { emit = undefined } },
    })
    await render('project-a', '/repo', 'conversation-1', initialSession)
    await act(async () => { await Promise.resolve() })
    expect(active).toHaveBeenCalledWith('project-a')
    expect(container.querySelector('[data-testid="headless-bot-cancel"]')).not.toBeNull()
    expect.soft(container.textContent).not.toContain('The previous turn is still running')
    steer.mockResolvedValueOnce(true)
    await typeAndSend('steered into this turn')
    expect(steer).toHaveBeenCalledWith(holder.id, 'steered into this turn')
    expect(container.textContent).not.toContain('The previous turn is still running')
    await typeAndSend('handled by the inbox')
    expect(container.textContent).toContain('The previous turn is still running')
    const handledInputIds = [offerBotInput.mock.calls[0][1]]
    await act(async () => emit?.({ ...holder, handledInputIds }))
    expect(container.textContent).not.toContain('The previous turn is still running')
    await typeAndSend('after the blocker')
    expect(run).not.toHaveBeenCalled()
    expect(container.textContent).toContain('after the blocker')
    expect.soft(container.textContent).toContain('The previous turn is still running')
    expect(container.querySelector('[role="alert"]')).toBeNull()
    if (access !== 'writable') await render('project-a', '/repo', 'conversation-1', initialSession, true, undefined,
      access === 'archive', access === 'failed validation')
    await act(async () => emit?.({
      ...holder, handledInputIds, status: 'idle', text: 'working finished', completedAt: Date.now(),
    }))
    if (access === 'failed validation') {
      expect(run).not.toHaveBeenCalled()
      expect(container.querySelector('textarea')?.disabled).toBe(true)
      expect(container.textContent).toContain('after the blocker')
      await render('project-a', '/repo', 'conversation-1', initialSession)
    }
    if (access === 'archive') {
      expect(container.textContent).toContain('finished')
      expect(container.querySelector('textarea')).toBeNull()
      expect(run).not.toHaveBeenCalled()
      return
    }
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][0]).toMatchObject({ prompt: 'after the blocker' })
    expect(container.textContent).not.toContain('The previous turn is still running')
  })

  it('cancels an adopted host turn through the host API', async () => {
    role = 'ordinary'
    const initialSession: HeadlessSession = {
      id: 'session-holder', projectId: 'project-a', cwd: '/repo', pluginId: 'claude',
      title: 'Holder', updatedAt: '2026-12-08T00:00:00.000Z', resume: 'resume-holder', messages: [],
    }
    const holder: HeadlessJob = {
      id: 'job-holder', pluginId: 'claude', projectId: 'project-a', cwd: '/repo',
      status: 'running', text: 'working', resume: 'resume-holder',
    }
    const cancelJob = vi.fn(async () => true)
    Object.assign(window.prime!.headless!, {
      active: vi.fn(async () => [{
        projectId: 'project-a', state: 'running' as const, jobId: holder.id, pluginId: 'claude' as const, job: holder,
      }]),
      cancel: cancelJob,
    })
    await render('project-a', '/repo', 'conversation-1', initialSession)
    await act(async () => { await Promise.resolve() })
    const stop = container.querySelector<HTMLButtonElement>('[data-testid="headless-bot-cancel"]')
    expect(stop).not.toBeNull()
    await act(async () => stop!.click())
    expect(cancelJob).toHaveBeenCalledWith('job-holder')
    expect(container.querySelector('[data-testid="headless-bot-cancel"]')).toBeNull()
  })

  it('resumes a previously paused queue once a running host turn is adopted', async () => {
    role = 'ordinary'
    choice = 'claude'
    const key = buildPendingInputStorageKey('ordinary', 'project-a', 'workspace:/repo', 'claude')
    savePendingInputs(window.localStorage, key, 'claude', [
      { id: 'paused-input', text: 'persist this paused input', status: 'pending', submittedAt: Date.now() },
    ], { cwd: '/repo', resume: 'resume-0', paused: true })
    const holder: HeadlessJob = {
      id: 'job-holder', pluginId: 'claude', projectId: 'project-a', cwd: '/repo',
      status: 'running', text: 'working', resume: 'resume-0',
    }
    let emit: ((job: HeadlessJob) => void) | undefined
    Object.assign(window.prime!.headless!, {
      active: vi.fn(async () => [{
        projectId: 'project-a', state: 'running' as const, jobId: holder.id, pluginId: 'claude' as const, job: holder,
      }]),
      onEvent: (listener: (job: HeadlessJob) => void) => { emit = listener; return () => { emit = undefined } },
    })
    await render()
    await act(async () => { await Promise.resolve() })
    expect(run).not.toHaveBeenCalled()
    expect(container.textContent).toContain('persist this paused input')
    await act(async () => emit?.({
      ...holder, status: 'completed', text: 'finished', completedAt: Date.now(),
    }))
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][0]).toMatchObject({ prompt: 'persist this paused input', resume: 'resume-0' })
  })

  it('turns a busy start into an adopted turn instead of a failed send', async () => {
    const holder: HeadlessJob = {
      id: 'job-holder', pluginId: 'claude', projectId: 'project-a', cwd: '/repo',
      role: 'bot', botConversationId: 'conversation-1', status: 'running', text: 'working',
    }
    let emit: ((job: HeadlessJob) => void) | undefined
    let activeCalls = 0
    const active = vi.fn(async () => {
      activeCalls += 1
      return activeCalls === 1 ? [] : [{
        projectId: 'project-a', state: 'running' as const, jobId: holder.id, pluginId: 'claude' as const, job: holder,
      }]
    })
    Object.assign(window.prime!.headless!, {
      active,
      onEvent: (listener: (job: HeadlessJob) => void) => { emit = listener; return () => { emit = undefined } },
    })
    run.mockRejectedValueOnce(HEADLESS_WORKTREE_BUSY_MESSAGE)
    await render()
    await act(async () => { await Promise.resolve() })
    await typeAndSend('deferred follow-up')
    await act(async () => { await Promise.resolve() })
    expect(run).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('deferred follow-up')
    expect(container.querySelector('[data-testid="headless-bot-cancel"]')).not.toBeNull()
    await act(async () => emit?.({
      ...holder, status: 'idle', text: 'finished', completedAt: Date.now(),
    }))
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[1][0]).toMatchObject({ prompt: 'deferred follow-up' })
})

  it.each(['omp', 'claude', 'codex', 'grok-build', 'pi'] as const)(
    'keeps independent %s inputs for later turns when native steering is unavailable', async (provider) => {
    choice = provider
    const admitted = deferred<void>()
    const start = run.getMockImplementation() as (options: HeadlessStartOptions, update?: (job: HeadlessJob) => void) => Promise<HeadlessTask>
    run.mockImplementationOnce(async (options: HeadlessStartOptions, update?: (job: HeadlessJob) => void) => {
      const task = await start(options, update)
      update?.({ id: task.id, pluginId: provider, status: 'running', text: '', botConversationId: 'server-conversation' })
      await admitted.promise
      return task
    })
    await render()
    await typeAndSend('first PI message')
    await typeAndSend('second PI message')
    await typeAndSend('third PI message')
    expect([...container.querySelectorAll('.headless-bot-message.is-user p')].map((element) => element.textContent))
      .toEqual(['first PI message', 'second PI message', 'third PI message'])
    expect(container.querySelector('.composer-queue')).toBeNull()
    expect(run).toHaveBeenCalledTimes(1)
    await act(async () => admitted.resolve())
    for (const [index, next] of ['second PI message', 'third PI message'].entries()) {
      await act(async () => pending.get(`job-${provider}-${index}`)!.result.resolve({
        id: `job-${provider}-${index}`, pluginId: provider, role: 'bot', status: 'idle', text: 'reply', resume: 'pi-resume',
      }))
      expect(run).toHaveBeenCalledTimes(index + 2)
      expect(run.mock.calls[index + 1][0]).toMatchObject({ pluginId: provider, role: 'bot', prompt: next, resume: 'pi-resume' })
    }
    // The provider had no steering channel, so the inputs stayed queued and
    // became the next turns. Steering is best effort, never a requirement.
    expect(steer).toHaveBeenCalledWith(expect.stringMatching(/^job-/), 'second PI message', [], expect.any(String))
  })

  it('shows ordinary queued follow-ups inline instead of a queue banner', async () => {
    role = 'ordinary'
    await render()
    await typeAndSend('first task')
    await typeAndSend('queued follow-up')
    expect(container.querySelector('.composer-queue')).toBeNull()
    expect(container.textContent).not.toContain('Queued messages')
    expect([...container.querySelectorAll('.headless-bot-message.is-user p')].map(({ textContent }) => textContent))
      .toEqual(['first task', 'queued follow-up'])
    // The pending input keeps its delete control in the transcript.
    await act(async () => container.querySelector<HTMLButtonElement>(
      '[aria-label="Delete queued message: queued follow-up"]',
    )!.click())
    expect(container.textContent).not.toContain('queued follow-up')
  })

  it('keeps a paused ordinary queue paused when one queued input is deleted', async () => {
    role = 'ordinary'
    await render()
    await typeAndSend('first task')
    await typeAndSend('queued one')
    await typeAndSend('queued two')
    await act(async () => pending.get('job-claude-0')!.result.resolve({
      id: 'job-claude-0', pluginId: 'claude', status: 'failed', text: '', error: 'provider failed',
    }))
    expect(container.textContent).toContain('The queue is paused')
    await act(async () => container.querySelector<HTMLButtonElement>(
      '[aria-label="Delete queued message: queued one"]',
    )!.click())
    expect(container.textContent).not.toContain('queued one')
    expect(container.textContent).toContain('queued two')
    // Deleting one input must not clear the failure pause and silently send
    // the remaining input.
    expect(run).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('The queue is paused')
  })

  it('renders loaded history continuously and returns to the live edge when sending', async () => {
    role = 'ordinary'
    const initialSession: HeadlessSession = {
      id: 'session-1', projectId: 'project-a', cwd: '/repo', pluginId: 'claude', title: 'History',
      updatedAt: '2026-12-08T00:00:00.000Z', resume: 'resume-history',
      messages: Array.from({ length: 20 }, (_, index) => ({
        role: index % 2 === 0 ? 'user' : 'assistant', text: `history ${index}`,
        timestamp: Date.UTC(2026, 11, 8, 0, index),
      })),
    }
    await render('project-a', '/repo', 'conversation-1', initialSession)
    expect(container.querySelectorAll('.headless-bot-message')).toHaveLength(20)
    expect(container.textContent).toContain('history 0')
    expect(container.textContent).toContain('history 19')
    const transcript = container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')!
    Object.defineProperties(transcript, {
      scrollHeight: { value: 1_000 },
      clientHeight: { value: 200 },
    })
    transcript.scrollTop = 200
    await act(async () => transcript.dispatchEvent(new Event('scroll')))
    expect(container.textContent).toContain('Latest messages')
    await typeAndSend('live follow-up')
    // Sending snaps back to the newest edge while the full loaded transcript
    // remains mounted.
    expect(container.textContent).toContain('history 19')
    expect(container.textContent).toContain('live follow-up')
  })

  it('mounts only recent Bot messages on switch and reveals cached pages before reading older output', async () => {
    const session: HeadlessSession = {
      id: 'long-bot', projectId: 'project-a', cwd: '/repo', pluginId: 'claude', title: 'History',
      updatedAt: '2026-12-08T00:00:00.000Z', olderCursor: 'before', resume: 'resume-long-bot',
      messages: Array.from({ length: 100 }, (_, index) => ({
        role: index % 2 ? 'assistant' : 'user', text: `turn ${index}`,
      })),
    }
    const readSession = vi.fn(async () => ({
      ...session, olderCursor: undefined, messages: [{ role: 'user', text: 'remote page' }],
    }))
    Object.assign(window.prime!.headless!, { readSession })
    const show = (visible: boolean) => render('project-a', '/repo', 'conversation-1', session, visible)
    await show(true)
    const rows = () => container.querySelectorAll('.headless-bot-message')
    expect(rows()).toHaveLength(40)
    expect(rows()[39].textContent).toContain('turn 99')
    const transcript = container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')!
    Object.defineProperties(transcript, {
      scrollHeight: { get: () => rows().length * 40 },
      clientHeight: { value: 400 },
    })
    transcript.scrollTop = 10
    await act(async () => transcript.dispatchEvent(new Event('scroll')))
    expect(rows()).toHaveLength(80)
    expect(transcript.scrollTop).toBe(1610)
    const earlier = async () => act(async () => transcript.querySelector('button')!.click())
    await earlier()
    expect(rows()[0].textContent).toContain('turn 0')
    expect(readSession).not.toHaveBeenCalled()
    await earlier()
    expect(readSession).toHaveBeenCalledWith('project-a', 'long-bot', 'before')
    expect(rows()[0].textContent).toContain('remote page')
    transcript.scrollTop = 4000
    await act(async () => transcript.dispatchEvent(new Event('scroll')))
    await show(false)
    await show(true)
    expect(rows()).toHaveLength(40)
    await typeAndSend('live follow-up')
    await act(async () => pending.get('job-claude-0')!.update!({
      id: 'job-claude-0', pluginId: 'claude', role: 'bot', status: 'running', text: 'streaming reply',
    }))
    expect(rows()[0].textContent).toContain('turn 60')
    expect(container.textContent).toContain('streaming reply')
  })

  it('restores local reading position across hide/show until new output arrives', async () => {
    await render()
    for (let index = 0; index < 21; index++) {
      await typeAndSend(`local prompt ${index}`)
      const id = `job-claude-${index}`
      await act(async () => pending.get(id)!.result.resolve({
        id, pluginId: 'claude', role: 'bot', status: 'completed', text: `reply ${index}`, resume: 'local',
      }))
    }
    await typeAndSend('live prompt')
    const transcript = () => container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')!
    const rows = () => container.querySelectorAll('.headless-bot-message')
    expect(rows().length).toBeGreaterThan(40)
    const count = rows().length
    Object.defineProperties(transcript(), { scrollHeight: { value: 2000 }, clientHeight: { value: 400 } })
    transcript().scrollTop = 125
    await act(async () => transcript().dispatchEvent(new Event('scroll')))
    await render('project-a', '/repo', 'conversation-1', undefined, false)
    await render()
    expect(rows()).toHaveLength(count)
    expect(rows()[0].textContent).toContain('local prompt 0')
    expect(transcript().scrollTop).toBe(125)
    Object.defineProperty(transcript(), 'scrollHeight', { value: 2100 })
    await act(async () => pending.get('job-claude-21')!.update!({
      id: 'job-claude-21', pluginId: 'claude', role: 'bot', status: 'running', text: 'still streaming',
    }))
    expect(container.textContent).toContain('still streaming')
    expect(transcript().scrollTop).toBe(2100)
    expect(Object.keys(window.localStorage).some((key) => key.startsWith('aio:headless-history-position:'))).toBe(false)
  })

  it('restores a reading position outside the recent Bot messages after switching back', async () => {
    const session: HeadlessSession = {
      id: 'reading-bot', projectId: 'project-a', cwd: '/repo', pluginId: 'claude', title: 'History',
      updatedAt: '2026-12-08T00:00:00.000Z',
      messages: Array.from({ length: 70 }, (_, index) => ({ role: 'user', text: `prompt ${index}` })),
    }
    const show = (visible: boolean) => render('project-a', '/repo', 'conversation-1', session, visible)
    await show(true)
    const transcript = () => container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')!
    await act(async () => transcript().querySelector('button')!.click())
    Object.defineProperties(transcript(), {
      scrollHeight: { value: 2800 },
      clientHeight: { value: 400 },
    })
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
      return Number(this.dataset.messageIndex ?? 0) * 40
    })
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(40)
    transcript().scrollTop = 125
    await act(async () => transcript().dispatchEvent(new Event('scroll')))
    await show(false)
    await show(true)
    expect(container.querySelector('[data-message-index="3"]')?.textContent).toContain('prompt 3')
    expect(transcript().scrollTop).toBe(125)
  })

  it('renders a persisted image after restoring historical messages', async () => {
    role = 'ordinary'
    const image = {
      type: 'image' as const,
      mimeType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    }
    await render('project-a', '/repo', 'conversation-images', {
      id: 'session-images', projectId: 'project-a', cwd: '/repo', pluginId: 'codex', title: 'Images',
      updatedAt: '2026-12-08T00:00:00.000Z',
      messages: [{ role: 'user', text: 'look', images: [image] }],
    })
    const preview = container.querySelector<HTMLImageElement>('.headless-image-preview img')
    expect(preview?.src).toBe(`data:image/png;base64,${image.data}`)
    expect(preview?.alt).toBe('image-1.png')
    // A restored image has no browser File object, so editing cannot silently
    // resend a text-only version of the historical turn.
    expect(container.querySelector('[aria-label="Edit message: look"]')).toBeNull()
  })

  it.each(['omp', 'claude', 'codex', 'grok-build', 'pi'] as const)(
    'lets an ordinary %s turn decide which follow-up belongs to the current turn', async (provider) => {
      role = 'ordinary'
      choice = provider
      const offerBotInput = vi.fn(async () => true)
      Object.assign(window.prime!.headless!, { offerBotInput })
      await render()
      await typeAndSend('original task')
      await typeAndSend('fits this turn')
      await typeAndSend('independent task')
      await vi.waitFor(() => expect(offerBotInput).toHaveBeenCalledTimes(2))
      // Each input first tried the provider's steering channel; the provider
      // declined, so both fell back to the model-mediated inbox.
      expect(steer).toHaveBeenCalledTimes(2)
      expect(steer.mock.calls.map(([, text]) => text)).toEqual(['fits this turn', 'independent task'])
      const [jobId, inputId] = offerBotInput.mock.calls[0] as unknown as [string, string, string]
      await act(async () => pending.get(jobId)!.result.resolve({
        id: jobId, pluginId: provider, status: 'completed', text: 'done', resume: 'resume-ordinary',
        handledInputIds: [inputId],
      }))
      expect(run).toHaveBeenCalledTimes(2)
      expect(run.mock.calls[1][0]).toMatchObject({ prompt: 'independent task', resume: 'resume-ordinary' })
      expect([...container.querySelectorAll('.headless-bot-message.is-user p')].map(({ textContent }) => textContent))
        .toEqual(['original task', 'fits this turn', 'independent task'])
    })

  it('delivers a queued follow-up through native steering without offering it to the inbox', async () => {
    const offerBotInput = vi.fn(async () => true)
    Object.assign(window.prime!.headless!, { offerBotInput })
    steer.mockResolvedValue(true)
    await render()
    await typeAndSend('original task')
    await typeAndSend('steer this requirement')
    await vi.waitFor(() => expect(steer).toHaveBeenCalledWith('job-claude-0', 'steer this requirement', [], expect.any(String)))
    expect(offerBotInput).not.toHaveBeenCalled()
    // The follow-up appears directly in the transcript; there is no separate
    // queue banner even while the running turn owns the input.
    expect(container.querySelector('.composer-queue')).toBeNull()
    expect([...container.querySelectorAll('.headless-bot-message.is-user p')].map(({ textContent }) => textContent))
      .toEqual(['original task', 'steer this requirement'])
    const key = buildPendingInputStorageKey('bot', 'project-a', 'conversation-1', 'claude')
    // A restart cannot prove the provider finished processing a steered input,
    // so the durable copy asks for confirmation instead of replaying silently.
    await vi.waitFor(() => expect(loadPendingInputs(window.localStorage, key, 'claude')).toEqual([
      expect.objectContaining({ text: 'steer this requirement', status: 'uncertain' }),
    ]))
    await act(async () => pending.get('job-claude-0')!.result.resolve({
      id: 'job-claude-0', pluginId: 'claude', status: 'completed', text: 'done', resume: 'resume-steer', handledInputIds: [steer.mock.calls[0][3]],
    }))
    expect(run).toHaveBeenCalledTimes(1)
    expect([...container.querySelectorAll('.headless-bot-message.is-user p')].map(({ textContent }) => textContent))
      .toEqual(['original task', 'steer this requirement'])
    expect(window.localStorage.getItem(key)).toBeNull()
  })

  it('reopens multiple follow-ups at their saved positions in the reply', async () => {
    await render('project-a', '/repo', 'conversation-1', {
      id: 'saved-order', projectId: 'project-a', cwd: '/repo', pluginId: 'codex',
      title: 'Saved order', updatedAt: '2026-12-17T00:00:00.000Z', resume: 'resume-order',
      messages: [
        { role: 'user', text: 'original request' },
        { role: 'user', text: 'first addition', assistantOffset: 6 },
        { role: 'user', text: 'second addition', assistantOffset: 12 },
        { role: 'assistant', text: 'beforemiddleafter' },
      ],
    })
    const text = document.body.textContent ?? ''
    const positions = ['original request', 'before', 'first addition', 'middle', 'second addition', 'after']
      .map(part => text.indexOf(part))
    expect(positions.every((position, index) => position >= 0 && (!index || position > positions[index - 1]))).toBe(true)
  })

  it('keeps a steered follow-up between the assistant text visible before and after submission', async () => {
    steer.mockResolvedValue(true)
    await render()
    await typeAndSend('original task')
    const active = pending.get('job-claude-0')
    if (!active) throw new Error('Missing active job')
    await act(async () => active.update?.({
      id: 'job-claude-0', pluginId: 'claude', status: 'running', text: 'before submission',
    }))
    await typeAndSend('follow-up requirement')
    await vi.waitFor(() => expect(steer).toHaveBeenCalledWith('job-claude-0', 'follow-up requirement', [], expect.any(String)))
    await act(async () => active.update?.({
      id: 'job-claude-0', pluginId: 'claude', status: 'running', text: 'before submission after submission',
    }))
    const transcript = () => [...container.querySelectorAll('.headless-bot-message')].map((row) => ({
      role: row.classList.contains('is-user') ? 'user' : 'assistant',
      text: row.querySelector('p')?.textContent ?? row.textContent ?? '',
    }))
    expect(transcript()).toEqual([
      expect.objectContaining({ role: 'user', text: 'original task' }),
      expect.objectContaining({ role: 'assistant', text: expect.stringContaining('before submission') }),
      expect.objectContaining({ role: 'user', text: 'follow-up requirement' }),
      expect.objectContaining({ role: 'assistant', text: expect.stringContaining('after submission') }),
    ])
    await act(async () => active.result.resolve({
      id: 'job-claude-0', pluginId: 'claude', status: 'completed',
      text: 'before submission after submission complete', resume: 'resume-order',
    }))
    expect(transcript().map(({ role }) => role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(transcript().filter(({ role }) => role === 'user').map(({ text }) => text))
      .toEqual(['original task', 'follow-up requirement'])
  })

  it('consumes only confirmed native inputs and retains unconfirmed siblings without replay', async () => {
    const offerBotInput = vi.fn(async () => true)
    Object.assign(window.prime!.headless!, { offerBotInput })
    steer.mockResolvedValue(true)
    await render()
    await typeAndSend('original task')
    await typeAndSend('first follow-up')
    await typeAndSend('second follow-up')
    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(2))
    expect(steer.mock.calls.map(([, text]) => text)).toEqual(['first follow-up', 'second follow-up'])
    expect(offerBotInput).not.toHaveBeenCalled()
    await act(async () => pending.get('job-claude-0')!.result.resolve({
      id: 'job-claude-0', pluginId: 'claude', status: 'completed', text: 'done', resume: 'resume-multi-steer',
      handledInputIds: [steer.mock.calls[0][3]],
    }))
    expect(run).toHaveBeenCalledTimes(1)
    expect([...container.querySelectorAll('.headless-bot-message.is-user p')].map(({ textContent }) => textContent))
      .toEqual(['original task', 'first follow-up', 'second follow-up'])
    const key = buildPendingInputStorageKey('bot', 'project-a', 'conversation-1', 'claude')
    expect(loadPendingInputs(window.localStorage, key, 'claude')).toEqual([
      expect.objectContaining({ text: 'second follow-up', status: 'uncertain' }),
    ])
    expect(container.textContent).toContain('Delivery needs confirmation')
  })

  it('resumes only the explicitly deferred input after a renderer reload', async () => {
    const key = buildPendingInputStorageKey('bot', 'project-a', 'conversation-1', 'claude')
    savePendingInputs(window.localStorage, key, 'claude', [
      { id: 'later', text: 'independent task', status: 'uncertain', submittedAt: Date.now() },
      { id: 'unknown', text: 'check this first', status: 'uncertain', submittedAt: Date.now() },
    ], { cwd: '/repo', jobId: 'restored-job' })
    const job: HeadlessJob = {
      id: 'restored-job', pluginId: 'claude', projectId: 'project-a', cwd: '/repo', role: 'bot',
      botConversationId: 'conversation-1', status: 'running', text: 'working',
    }
    let emit!: (job: HeadlessJob) => void
    Object.assign(window.prime!.headless!, {
      active: async () => [{ projectId: 'project-a', state: 'running', job }],
      onEvent: (listener: typeof emit) => { emit = listener; return () => {} },
    })
    await render()
    expect(run).not.toHaveBeenCalled()
    await act(async () => emit({ ...job, status: 'idle', deferredInputIds: ['later'] }))
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    expect(run.mock.calls[0][0].prompt).toBe('independent task')
    expect(container.textContent).toContain('Delivery needs confirmation')
  })

  it('starts an explicitly deferred native input once', async () => {
    steer.mockResolvedValue(true)
    await render()
    await typeAndSend('original task')
    await typeAndSend('different request')
    await act(async () => pending.get('job-claude-0')!.result.resolve({
      id: 'job-claude-0', pluginId: 'claude', status: 'completed', text: 'done',
      deferredInputIds: [steer.mock.calls[0][3]],
    }))
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run.mock.calls[1][0].prompt).toBe('different request')
  })

  it('does not offer an input while its native steering request is in flight', async () => {
    const verdict = deferred<boolean>()
    steer.mockReturnValue(verdict.promise)
    const offerBotInput = vi.fn(async () => true)
    Object.assign(window.prime!.headless!, { offerBotInput })
    await render()
    await typeAndSend('original task')
    await typeAndSend('first follow-up')
    await vi.waitFor(() => expect(steer).toHaveBeenCalledWith('job-claude-0', 'first follow-up', [], expect.any(String)))
    // A later queue update re-runs the delivery effect. The in-flight steer must
    // not be mistaken for a declined one.
    await typeAndSend('second follow-up')
    expect(offerBotInput).not.toHaveBeenCalled()
    await act(async () => { verdict.resolve(true); await verdict.promise })
    expect(offerBotInput).not.toHaveBeenCalled()
    expect([...container.querySelectorAll('.headless-bot-message.is-user p')].map(({ textContent }) => textContent))
      .toEqual(['original task', 'first follow-up', 'second follow-up'])
  })

  it('falls back to the inbox when native steering declines', async () => {
    steer.mockResolvedValue(false)
    const offerBotInput = vi.fn(async () => true)
    Object.assign(window.prime!.headless!, { offerBotInput })
    await render()
    await typeAndSend('original task')
    await typeAndSend('fallback input')
    await vi.waitFor(() => expect(offerBotInput).toHaveBeenCalledWith(
      'job-claude-0', expect.any(String), 'fallback input',
    ))
    expect(container.textContent).not.toContain('Queued messages')
  })

  it('keeps a steered follow-up when the running turn fails', async () => {
    steer.mockResolvedValue(true)
    await render()
    await typeAndSend('original task')
    await typeAndSend('steer then fail')
    await vi.waitFor(() => expect(steer).toHaveBeenCalledWith('job-claude-0', 'steer then fail', [], expect.any(String)))
    await act(async () => pending.get('job-claude-0')!.result.resolve({
      id: 'job-claude-0', pluginId: 'claude', status: 'failed', text: '', error: 'provider failed',
    }))
    expect(run).toHaveBeenCalledTimes(1)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Retry sending: steer then fail"]')!.click())
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run.mock.calls[1][0]).toMatchObject({ prompt: 'steer then fail' })
    expect([...container.querySelectorAll('.headless-bot-message.is-user p')].map(({ textContent }) => textContent))
      .toEqual(['original task', 'steer then fail'])
  })

  it('allows an explicit new send after unconfirmed admission', async () => {
    let rejectStart!: (error: Error) => void
    run.mockImplementationOnce(() => new Promise<HeadlessTask>((_resolve, reject) => { rejectStart = reject }))
    await render()
    await typeAndSend('unknown delivery')
    await act(async () => rejectStart(new Error('admission rejected')))
    expect(container.textContent).toContain('Delivery needs confirmation')
    await typeAndSend('later input')
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run.mock.calls[1][0]).toMatchObject({ prompt: 'later input' })
    expect(container.textContent).toContain('unknown delivery')
  })

  const resumeQueue = async () => {
    const button = [...container.querySelectorAll('button')].find((item) => item.textContent === 'Resume queue')
    expect(button).toBeDefined()
    await act(async () => button!.click())
  }

  it('holds an existing follow-up when the Bot admission response is lost', async () => {
    let rejectStart!: (error: Error) => void
    run.mockImplementationOnce(() => new Promise<HeadlessTask>((_resolve, reject) => { rejectStart = reject }))
    await render()
    await typeAndSend('unknown delivery')
    await typeAndSend('already waiting')
    await act(async () => rejectStart(new Error('connection closed')))
    expect(container.textContent).toContain('Delivery needs confirmation')
    expect(run).toHaveBeenCalledTimes(1)
    await resumeQueue()
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[1][0]).toMatchObject({ prompt: 'already waiting' })
  })

  it('holds queued Bot input through a simulated provider disconnect, reconnect and reload', async () => {
    await render()
    await typeAndSend('work in progress')
    await typeAndSend('verify the change')
    await act(async () => {
      window.dispatchEvent(new Event('offline'))
      pending.get('job-claude-0')!.result.resolve({
        id: 'job-claude-0', pluginId: 'claude', status: 'failed', text: 'partial', resume: 'native-1',
        error: 'Network request failed: ECONNRESET',
      })
    })
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(run).toHaveBeenCalledTimes(1)
    act(() => root.unmount())
    root = createRoot(container)
    await render()
    expect(run).toHaveBeenCalledTimes(1)
    await resumeQueue()
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[1][0]).toMatchObject({ prompt: 'verify the change', resume: 'native-1' })
  })

  it.each(['missing', 'network failure', 'unconfirmed admission'])('pauses restored Bot follow-ups after %s', async (reason) => {
    const key = buildPendingInputStorageKey('bot', 'project-a', 'conversation-1', 'claude')
    const uncertain = reason === 'unconfirmed admission'
    savePendingInputs(window.localStorage, key, 'claude', [
      ...(uncertain ? [{ id: 'first', text: 'unknown delivery', status: 'uncertain' as const }] : []),
      { id: 'second', text: 'follow-up', status: 'pending' },
    ], { cwd: '/repo', resume: 'native-1', jobId: uncertain ? undefined : 'old-job' })
    Object.assign(window.prime!.headless!, { active: vi.fn(async () => []) })
    if (reason === 'missing') getJob.mockRejectedValue(new Error('job not found'))
    else getJob.mockResolvedValue({
      id: 'old-job', pluginId: 'claude', role: 'bot', botConversationId: 'conversation-1',
      status: 'failed', text: '', error: 'Connection lost',
    })
    await render()
    expect(run).not.toHaveBeenCalled()
    await resumeQueue()
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][0]).toMatchObject({ prompt: 'follow-up', resume: 'native-1' })
  })

  it('honors a saved Bot pause until explicitly resumed', async () => {
    const key = buildPendingInputStorageKey('bot', 'project-a', 'conversation-1', 'claude')
    savePendingInputs(window.localStorage, key, 'claude', [
      { id: 'paused', text: 'wait for resume', status: 'pending' },
    ], { cwd: '/repo', resume: 'resume-bot', paused: true })
    await render()
    expect(run).not.toHaveBeenCalled()
    await resumeQueue()
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'wait for resume', resume: 'resume-bot' }),
      expect.any(Function),
      expect.any(AbortSignal),
    ))
  })

  it('retries offering a queued input after the Bot attaches to the running turn', async () => {
    vi.useFakeTimers()
    const offerBotInput = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
    Object.assign(window.prime!.headless!, { offerBotInput })
    await render()
    await typeAndSend('original turn')
    await typeAndSend('during turn')
    expect(offerBotInput).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(offerBotInput).toHaveBeenCalledTimes(2)
    expect(offerBotInput.mock.calls[1][2]).toBe('during turn')
    // A retry belongs to the inbox fallback; it must not steer the same input
    // into the provider twice.
    expect(steer).toHaveBeenCalledTimes(1)
  })

  it('resumes an ordinary queue paused by a failed turn', async () => {
    role = 'ordinary'
    await render()
    await typeAndSend('first task')
    await typeAndSend('queued follow-up')
    const first = pending.get('job-claude-0')!
    await act(async () => first.result.resolve({
      id: 'job-claude-0', pluginId: 'claude', status: 'failed', text: '', error: 'provider failed',
    }))
    // A failed turn pauses the queue. The paused state must be visible and
    // recoverable, otherwise the remaining input looks permanently stuck.
    expect(container.textContent).toContain('The queue is paused')
    const resume = Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent === 'Resume queue')
    expect(resume).toBeDefined()
    await act(async () => resume!.click())
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run.mock.calls[1][0]).toMatchObject({ prompt: 'queued follow-up' })
  })

  it('shows selected and changed dispatch assignments before the Bot has a text response', async () => {
    await render()
    await typeAndSend('Analyze and implement')
    const job = { id: 'job-claude-0', pluginId: 'claude', status: 'running', text: '' } as const
    const active = pending.get(job.id)!
    const original = { id: 'plan-a', assignments: [{ task: 'analysis', agent: 'codex', model: 'strong', reason: 'Analyze the risks first' }] } as const
    const initial = { ...original, assignments: [
      { ...original.assignments[0], features: ['Loop ×3'] },
      { task: 'verify', agent: 'pi' as const, features: ['Goal ≤5'] },
    ] }
    await act(async () => active.update?.({ ...job, dispatchSummaries: [initial] }))
    expect(container.textContent).toContain('Team ×2')
    expect(container.textContent).toContain('Subagent · Loop ×3')
    expect(container.textContent).toContain('Subagent · Goal ≤5')
    expect(container.querySelector('[aria-label="Dispatch plan"]')?.textContent).toContain('Codex · strong')
    expect(container.textContent).toContain('Analyze the risks first')
    await act(async () => active.update?.({ ...job, dispatchSummaries: [initial, {
      id: 'plan-b', assignments: [{ task: 'retry', agent: 'pi', model: 'magpie/value', reason: 'Use a compatible fallback',
        previous: { task: 'analysis', agent: 'codex', model: 'strong' } }],
    }] }))
    const change = container.querySelector('[aria-label="Dispatch change"]')
    expect(change?.textContent).toContain('Codex · strong →')
    expect(change?.textContent).toContain('PI · magpie/value')
    expect(change?.textContent).toContain('Use a compatible fallback')
    await act(async () => active.update?.({ ...job, dispatchSummaries: [initial, {
      id: 'continued', assignments: [{ task: 'analysis', agent: 'codex', continued: true, features: ['thread/read'] }],
    }] }))
    expect(container.textContent).toContain('Continued · thread/read')
    expect(container.textContent).not.toContain('Subagent · thread/read')
    await act(async () => active.result.resolve({ ...job, status: 'idle', text: 'Finished' }))
    expect(container.querySelectorAll('.headless-bot-dispatch')).toHaveLength(2)
    expect(container.textContent?.match(/Loop ×3/g)).toHaveLength(1)
  })

  const pagedSession: HeadlessSession = {
    id: 'history', projectId: 'project-a', cwd: '/repo', pluginId: 'claude', title: 'History',
    updatedAt: '2026-12-08T00:00:00Z', resume: 'history', olderCursor: 'same',
    messages: [{ role: 'user', text: 'old tail' }],
  }
  const refreshedSession: HeadlessSession = {
    ...pagedSession, updatedAt: '2026-12-08T00:01:00Z',
    messages: [{ role: 'user', text: 'new tail' }],
  }
  const renderHistory = (session: HeadlessSession) => render('project-a', '/repo', 'conversation-1', session)
  const earlierButton = () => container.querySelector<HTMLButtonElement>('.headless-bot-workspace__message-content > button')!

  it('bounds automatic anchor reads and continues one page per click without losing the anchor', async () => {
    role = 'ordinary'
    await renderHistory({ ...pagedSession, olderCursor: undefined })
    const transcript = container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')!
    Object.defineProperty(transcript, 'scrollHeight', { get: () => transcript.querySelectorAll('article').length * 1000 })
    transcript.scrollTop = 75
    await act(async () => transcript.dispatchEvent(new Event('scroll')))
    window.dispatchEvent(new Event('pagehide'))
    const key = 'aio:headless-history-position:v1:project-a:history'
    const anchor = window.localStorage.getItem(key)
    expect(anchor).toBeTruthy()
    let page = 0
    const readSession = vi.fn(async () => {
      page++
      return page >= 5 ? { ...pagedSession, olderCursor: undefined } : {
        ...pagedSession, olderCursor: String(page), messages: [{ role: 'user', text: `page ${page}` }],
      }
    })
    Object.assign(window.prime!.headless!, { readSession })
    await renderHistory(refreshedSession)
    expect(readSession).toHaveBeenCalledTimes(3)
    transcript.scrollTop = 10
    await act(async () => transcript.dispatchEvent(new Event('scroll')))
    window.dispatchEvent(new Event('pagehide'))
    expect(window.localStorage.getItem(key)).toBe(anchor)
    expect(readSession).toHaveBeenCalledTimes(3)
    await act(async () => earlierButton().click())
    expect(readSession).toHaveBeenCalledTimes(4)
    expect(transcript.scrollTop).toBe(1010)
    await act(async () => earlierButton().click())
    expect(readSession).toHaveBeenCalledTimes(5)
    expect(transcript.scrollTop).toBe(75)
    expect(window.localStorage.getItem(key)).toBe(anchor)
  })

  it('renews the automatic page limit on show and stops restoring when the reader chooses latest', async () => {
    role = 'ordinary'
    const key = 'aio:headless-history-position:v1:project-a:history'
    window.localStorage.setItem(key, JSON.stringify({ anchor: 'deep', offset: 25, occurrenceFromEnd: 0 }))
    let page = 0
    const readSession = vi.fn(async () => ({
      ...pagedSession, olderCursor: ++page < 10 ? String(page) : undefined,
    }))
    Object.assign(window.prime!.headless!, { readSession })
    await renderHistory(pagedSession)
    expect(readSession).toHaveBeenCalledTimes(3)
    await renderHistory(refreshedSession)
    expect(readSession).toHaveBeenCalledTimes(3)
    await render('project-a', '/repo', 'conversation-1', refreshedSession, false)
    await renderHistory(refreshedSession)
    expect(readSession).toHaveBeenCalledTimes(6)
    await act(async () => container.querySelector<HTMLButtonElement>('.headless-bot-workspace__latest')!.click())
    expect(window.localStorage.getItem(key)).toBeNull()
    await render('project-a', '/repo', 'conversation-1', refreshedSession, false)
    await renderHistory(refreshedSession)
    expect(readSession).toHaveBeenCalledTimes(6)
  })

  it('refreshes paged history and reloads the page containing the reading anchor', async () => {
    role = 'ordinary'
    const readSession = vi.fn(async () => ({
      ...pagedSession, olderCursor: undefined, messages: [{ role: 'user', text: 'reading here' }],
    }))
    Object.assign(window.prime!.headless!, { readSession })
    await renderHistory(pagedSession)
    await act(async () => earlierButton().click())
    const transcript = container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')!
    Object.defineProperty(transcript, 'scrollHeight', { value: 1000 })
    Object.defineProperty(transcript.querySelector('.headless-bot-message')!, 'offsetHeight', { value: 100 })
    transcript.scrollTop = 25
    await act(async () => transcript.dispatchEvent(new Event('scroll')))
    transcript.scrollTop = 0
    await renderHistory(refreshedSession)
    expect(container.textContent).toContain('new tail')
    expect(container.textContent).not.toContain('old tail')
    expect(container.textContent).toContain('reading here')
    expect(readSession).toHaveBeenCalledTimes(2)
    expect(transcript.scrollTop).toBe(25)
  })

  it.each(['success', 'failure'])('reuses the cursor immediately and ignores stale page %s', async (outcome) => {
    const stale = deferred<HeadlessSession>()
    const fresh = deferred<HeadlessSession>()
    const oldRequest = stale.promise.then((page) => {
      if (outcome === 'failure') throw new Error('obsolete page error')
      return page
    })
    const readSession = vi.fn().mockReturnValueOnce(oldRequest).mockReturnValueOnce(fresh.promise)
    Object.assign(window.prime!.headless!, { readSession })
    await renderHistory(pagedSession)
    await act(async () => earlierButton().click())
    await renderHistory(refreshedSession)
    expect(earlierButton().disabled).toBe(false)
    await act(async () => earlierButton().click())
    expect(readSession).toHaveBeenCalledTimes(2)
    await act(async () => stale.resolve({ ...pagedSession, olderCursor: undefined }))
    expect(earlierButton().disabled).toBe(true)
    expect(container.textContent).not.toContain('obsolete page error')
    expect(container.textContent).not.toContain('old tail')
    await act(async () => fresh.resolve({
      ...refreshedSession, olderCursor: undefined, messages: [{ role: 'user', text: 'fresh page' }],
    }))
    expect(container.textContent).toContain('fresh page')
  })

  it('keeps a local turn through paging and a later history refresh', async () => {
    Object.assign(window.prime!.headless!, { readSession: async () => ({ ...pagedSession, olderCursor: undefined }) })
    await renderHistory(pagedSession)
    await typeAndSend('local input')
    await act(async () => earlierButton().click())
    await act(async () => pending.get('job-claude-0')!.result.resolve({
      id: 'job-claude-0', pluginId: 'claude', status: 'completed', text: 'local reply',
    }))
    await renderHistory(refreshedSession)
    expect(container.textContent).toContain('local input')
    expect(container.textContent).toContain('local reply')
  })

  it('accepts authoritative history once it contains the paged local turn, keeping the draft', async () => {
    Object.assign(window.prime!.headless!, { readSession: async () => ({
      ...pagedSession, olderCursor: undefined, messages: [{ role: 'user', text: 'earlier' }],
    }) })
    await renderHistory(pagedSession)
    await typeAndSend('local input')
    await act(async () => earlierButton().click())
    const draft = await typeDraft('still composing')
    const task = pending.get('job-claude-0')!
    await act(async () => task.update?.({
      id: 'job-claude-0', pluginId: 'claude', status: 'running', text: 'live output',
    }))
    await renderHistory({
      ...pagedSession, updatedAt: '2026-12-08T00:00:30Z', messages: [{ role: 'user', text: 'local input' }],
    })
    expect(container.textContent).toContain('live output')
    await act(async () => task.result.resolve({
      id: 'job-claude-0', pluginId: 'claude', status: 'completed', text: 'local reply',
    }))
    expect(container.textContent).toContain('local reply')
    await renderHistory({
      ...refreshedSession, messages: [
        { role: 'user', text: 'local input' }, { role: 'assistant', text: 'local reply' },
        ...refreshedSession.messages,
      ],
    })
    expect(container.textContent).toContain('new tail')
    expect(container.textContent?.match(/local input/g)).toHaveLength(1)
    expect(container.textContent?.match(/local reply/g)).toHaveLength(1)
    expect(draft.value).toBe('still composing')
    expect(earlierButton().disabled).toBe(false)
  })

  it('ignores a shared hidden poll that returns running after the completion event', async () => {
    const stale = deferred<HeadlessActiveTurn[]>()
    const job: HeadlessJob = {
      id: 'late', projectId: 'project-a', pluginId: 'claude', role: 'bot', botConversationId: 'conversation-1',
      cwd: '/repo', status: 'running', text: 'stale output',
    }
    let emit: ((job: HeadlessJob) => void) | undefined
    const active = vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValue([])
    Object.assign(window.prime!.headless!, {
      active, onEvent: (listener: (job: HeadlessJob) => void) => { emit = listener; return () => { emit = undefined } },
    })
    await render('project-a', '/repo', 'conversation-1', undefined, false)
    await act(async () => emit?.(job))
    await act(async () => emit?.({ ...job, status: 'completed', text: 'final output' }))
    expect(active).toHaveBeenCalledTimes(1)
    await act(async () => stale.resolve([{
      projectId: 'project-a', state: 'running', jobId: job.id, pluginId: 'claude', job,
    }]))
    await render()
    expect(container.textContent).toContain('final output')
    expect(container.textContent).not.toContain('stale output')
    expect(container.querySelectorAll('.headless-bot-message.is-assistant')).toHaveLength(1)
    expect(container.querySelector('[data-testid="headless-bot-cancel"]')).toBeNull()
  })

  it('shares hidden project polling and immediately queries a newly visible workspace', async () => {
    vi.useFakeTimers()
    const active = vi.fn(async (): Promise<HeadlessActiveTurn[]> => { throw new Error('retry') })
    Object.assign(window.prime!.headless!, { active })
    const tabs = async (visible: boolean) => act(async () => root.render(
      <I18nProvider preference="en">
        {['a', 'b', 'c'].map((id) => <HeadlessBotWorkspace key={id} tabId={id} projectId="project-a"
          cwd="/repo" choice="claude" role={role} visible={visible && id === 'a'} botConversationId={id} />)}
      </I18nProvider>,
    ))
    await tabs(false)
    expect(active).toHaveBeenCalledTimes(1)
    await act(async () => vi.advanceTimersByTimeAsync(2000))
    expect(active).toHaveBeenCalledTimes(2)
    await tabs(true)
    expect(active).toHaveBeenCalledTimes(3)
    await act(async () => vi.advanceTimersByTimeAsync(2000))
    expect(active).toHaveBeenCalledTimes(5)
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
    const transcript = container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')!
    transcript.scrollTop = 0
    await act(async () => {
      transcript.dispatchEvent(new Event('scroll'))
      transcript.dispatchEvent(new Event('scroll'))
    })
    expect(readSession).toHaveBeenCalledTimes(1)
    expect(readSession).toHaveBeenCalledWith('project-a', 'coding:session-1', '1')
    expect(container.querySelectorAll('.headless-bot-message')).toHaveLength(2)
    expect(container.querySelector('.headless-bot-message.is-user')?.textContent).toContain('older prompt')
  })

  it('restores the reading anchor after remounting a historical session', async () => {
    role = 'ordinary'
    const initialSession: HeadlessSession = {
      id: 'session-reading-position', projectId: 'project-a', cwd: '/repo', pluginId: 'claude', title: 'History',
      updatedAt: '2026-12-08T00:00:00.000Z', resume: 'resume-history',
      messages: Array.from({ length: 4 }, () => ({ role: 'user', text: '继续' })),
    }
    const offsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop')
    Object.defineProperty(HTMLElement.prototype, 'offsetTop', { configurable: true, get() {
      if (!(this instanceof HTMLElement) || !this.classList.contains('headless-bot-message')) return 0
      return [...this.parentElement!.querySelectorAll('.headless-bot-message')].indexOf(this) * 100
    } })
    try {
      await render('project-a', '/repo', 'conversation-1', initialSession)
      let transcript = container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')!
      Object.defineProperties(transcript, {
        scrollHeight: { configurable: true, value: 1_000 },
        clientHeight: { configurable: true, value: 200 },
      })
      for (const article of transcript.querySelectorAll<HTMLElement>('.headless-bot-message')) {
        Object.defineProperty(article, 'offsetHeight', { configurable: true, value: 100 })
      }
      transcript.scrollTop = 225
      await act(async () => transcript.dispatchEvent(new Event('scroll')))
      expect(container.textContent).toContain('Latest messages')
      await vi.waitFor(() => expect(Object.keys(window.localStorage)
        .some((key) => key.startsWith('aio:headless-history-position:v1:'))).toBe(true))
      const storedEntry = Object.entries(window.localStorage)
        .find(([key]) => key.startsWith('aio:headless-history-position:v1:'))
      const storedPosition = storedEntry?.[1]
      expect(storedPosition).toBeDefined()
      expect(storedPosition).not.toContain('继续')
      expect(JSON.parse(storedPosition!)).toMatchObject({ occurrenceFromEnd: 1, offset: 25 })

      await act(async () => root.unmount())
      root = createRoot(container)
      const readSession = vi.fn(async () => ({
        ...initialSession,
        olderCursor: undefined,
        messages: initialSession.messages.slice(0, 3),
      }))
      Object.assign(window.prime!.headless!, { readSession })
      await render('project-a', '/repo', 'conversation-1', {
        ...initialSession,
        olderCursor: undefined,
        messages: [],
      })
      expect(container.querySelectorAll('.headless-bot-message')).toHaveLength(0)
      await render('project-a', '/repo', 'conversation-1', {
        ...initialSession,
        olderCursor: '3',
        messages: initialSession.messages.slice(-1),
      })
      await vi.waitFor(() => expect(readSession).toHaveBeenCalledWith('project-a', 'session-reading-position', '3'))
      transcript = container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')!
      expect(transcript.querySelectorAll('.headless-bot-message')).toHaveLength(4)
      expect(transcript.scrollTop).toBe(225)
      expect(container.textContent).toContain('Latest messages')
      expect(storedPosition).toBe(window.localStorage.getItem(storedEntry![0]))

      await render('project-a', '/repo', 'conversation-1', initialSession, false)
      expect(container.querySelector('.headless-bot-workspace__messages')).toBeNull()
      await render('project-a', '/repo', 'conversation-1', initialSession)
      transcript = container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')!
      expect(transcript.scrollTop).toBe(225)
    } finally {
      if (offsetTop) Object.defineProperty(HTMLElement.prototype, 'offsetTop', offsetTop)
    }
  })

  it('coalesces long-history position writes without scanning every message on scroll', async () => {
    role = 'ordinary'
    const session: HeadlessSession = {
      id: 'session-long-scroll', projectId: 'project-a', cwd: '/repo', pluginId: 'claude', title: 'Long history',
      updatedAt: '2026-12-08T00:00:00.000Z',
      messages: Array.from({ length: 400 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text: `message ${index}` })),
    }
    await render('project-a', '/repo', 'conversation-1', session)
    const transcript = container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')!
    const querySelectorAll = vi.spyOn(transcript, 'querySelectorAll')
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    const offsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop')
    const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
    Object.defineProperties(HTMLElement.prototype, {
      offsetTop: { configurable: true, get() { return Number((this as HTMLElement).dataset.messageIndex ?? 0) * 40 } },
      offsetHeight: { configurable: true, get() { return 40 } },
    })
    Object.defineProperties(transcript, {
      scrollHeight: { configurable: true, value: 16_000 },
      clientHeight: { configurable: true, value: 400 },
    })
    try {
      await act(async () => {
        for (const top of [4_000, 4_040, 4_080, 4_120, 4_160]) {
          transcript.scrollTop = top
          transcript.dispatchEvent(new Event('scroll'))
        }
      })
      await vi.waitFor(() => expect(setItem).toHaveBeenCalledTimes(1))
      expect(querySelectorAll).not.toHaveBeenCalled()
    } finally {
      if (offsetTop) Object.defineProperty(HTMLElement.prototype, 'offsetTop', offsetTop)
      if (offsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', offsetHeight)
    }
  })

  it('flushes a pending reading position when the window closes before the next frame', async () => {
    role = 'ordinary'
    const requestAnimationFrame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(17)
    const cancelAnimationFrame = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined)
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    await render('project-a', '/repo', 'conversation-1', {
      id: 'session-pagehide', projectId: 'project-a', cwd: '/repo', pluginId: 'claude', title: 'History',
      updatedAt: '2026-12-08T00:00:00.000Z', messages: [{ role: 'user', text: 'first' }, { role: 'assistant', text: 'second' }],
    })
    const transcript = container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')!
    const articles = [...transcript.querySelectorAll<HTMLElement>('.headless-bot-message')]
    Object.defineProperties(transcript, {
      scrollHeight: { configurable: true, value: 600 },
      clientHeight: { configurable: true, value: 200 },
    })
    for (const [index, article] of articles.entries()) {
      Object.defineProperties(article, {
        offsetTop: { configurable: true, value: index * 200 },
        offsetHeight: { configurable: true, value: 200 },
      })
    }
    transcript.scrollTop = 100
    await act(async () => transcript.dispatchEvent(new Event('scroll')))
    expect(requestAnimationFrame).toHaveBeenCalledTimes(1)
    expect(setItem).not.toHaveBeenCalled()
    window.dispatchEvent(new Event('pagehide'))
    expect(cancelAnimationFrame).toHaveBeenCalledWith(17)
    expect(setItem).toHaveBeenCalledTimes(1)
  })

  it('keeps a saved anchor retryable when loading older history fails', async () => {
    role = 'ordinary'
    const session: HeadlessSession = {
      id: 'session-retry-position', projectId: 'project-a', cwd: '/repo', pluginId: 'claude', title: 'History',
      updatedAt: '2026-12-08T00:00:00.000Z',
      messages: [{ role: 'user', text: 'older anchor' }, { role: 'assistant', text: 'latest reply' }],
    }
    const offsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop')
    Object.defineProperty(HTMLElement.prototype, 'offsetTop', { configurable: true, get() {
      if (!(this instanceof HTMLElement) || !this.classList.contains('headless-bot-message')) return 0
      return [...this.parentElement!.querySelectorAll('.headless-bot-message')].indexOf(this) * 100
    } })
    try {
      await render('project-a', '/repo', 'conversation-1', session)
      let transcript = container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')!
      Object.defineProperties(transcript, {
        scrollHeight: { configurable: true, value: 1_000 },
        clientHeight: { configurable: true, value: 200 },
      })
      for (const article of transcript.querySelectorAll<HTMLElement>('.headless-bot-message')) {
        Object.defineProperty(article, 'offsetHeight', { configurable: true, value: 100 })
      }
      transcript.scrollTop = 25
      await act(async () => transcript.dispatchEvent(new Event('scroll')))
      const storedKey = Object.keys(window.localStorage).find((key) => key.startsWith('aio:headless-history-position:v1:'))!
      const storedPosition = window.localStorage.getItem(storedKey)

      await act(async () => root.unmount())
      root = createRoot(container)
      const readSession = vi.fn()
        .mockRejectedValueOnce(new Error('temporary history failure'))
        .mockResolvedValue({ ...session, messages: session.messages.slice(0, 1) })
      Object.assign(window.prime!.headless!, { readSession })
      await render('project-a', '/repo', 'conversation-1', {
        ...session, olderCursor: '1', messages: session.messages.slice(-1),
      })
      await vi.waitFor(() => expect(readSession).toHaveBeenCalledTimes(1))
      expect(window.localStorage.getItem(storedKey)).toBe(storedPosition)
      expect(container.textContent).toContain('temporary history failure')

      await act(async () => container.querySelector<HTMLButtonElement>('.headless-bot-workspace__messages > div > button')!.click())
      await vi.waitFor(() => expect(readSession).toHaveBeenCalledTimes(2))
      transcript = container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')!
      expect(transcript.querySelectorAll('.headless-bot-message')).toHaveLength(2)
      expect(transcript.scrollTop).toBe(25)
    } finally {
      if (offsetTop) Object.defineProperty(HTMLElement.prototype, 'offsetTop', offsetTop)
    }
  })

  it('discards a stale reading anchor after a complete history loads', async () => {
    role = 'ordinary'
    const key = 'aio:headless-history-position:v1:project-a:stale-position'
    window.localStorage.setItem(key, JSON.stringify({ anchor: 'missing', offset: 25, occurrenceFromEnd: 0 }))
    await render('project-a', '/repo', 'conversation-1', {
      id: 'stale-position', projectId: 'project-a', cwd: '/repo', pluginId: 'claude', title: 'History',
      updatedAt: '2026-12-08T00:00:00.000Z', messages: [{ role: 'assistant', text: 'complete history' }],
    })
    expect(window.localStorage.getItem(key)).toBeNull()
    expect(container.textContent).not.toContain('Latest messages')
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

  const attachment = (name: string, bytes: Uint8Array<ArrayBuffer>, type = 'application/octet-stream') => {
    const file = new File([bytes], name, { type })
    Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes.buffer })
    return file
  }

  const chooseFiles = async (...files: File[]) => {
    const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!
    Object.defineProperty(picker, 'files', { configurable: true, value: files })
    await act(async () => { picker.dispatchEvent(new Event('change', { bubbles: true })) })
  }

  it('sends original PNG bytes and separate raw project files without reading paths in the prompt', async () => {
    await render('project-a', '/repo', 'project-bot-project-a')
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    await chooseFiles(attachment('pixel.png', Uint8Array.from(atob(png), c => c.charCodeAt(0)), 'image/png'),
      attachment('sample.bin', Uint8Array.of(0, 255, 128)))
    expect(container.textContent).toContain('sample.bin')
    await typeAndSend('inspect /repo/other.txt')
    expect(run.mock.calls[0][0]).toMatchObject({
      prompt: 'inspect /repo/other.txt',
      images: [{ type: 'image', mimeType: 'image/png', data: png }],
    })
    expect(run.mock.calls[0][0].projectFiles).toEqual([{ name: 'sample.bin', data: 'AP+A' }])
  })

  it('rejects missing and cumulative oversized files while preserving the 1 MB draft', async () => {
    await render('project-a', '/repo', 'project-bot-project-a')
    await chooseFiles(attachment('empty', new Uint8Array()))
    expect(container.textContent).toContain('Missing attachment')
    const missingImage = new File(['x'], 'missing.png', { type: 'image/png' })
    Object.defineProperty(missingImage, 'arrayBuffer', { value: async () => new ArrayBuffer(0) })
    await chooseFiles(missingImage)
    expect(container.textContent).toContain('Missing attachment')
    expect(container.querySelector('.headless-image-strip')).toBeNull()
    await chooseFiles(attachment('limit.bin', new Uint8Array(1024 * 1024)))
    await chooseFiles(attachment('extra', Uint8Array.of(1)))
    expect(container.textContent).toContain('1 MB')
    expect(run).not.toHaveBeenCalled()
    await typeAndSend('')
    expect(run.mock.calls[0][0].projectFiles.map((item: { name: string }) => item.name)).toEqual(['limit.bin'])
    expect(run.mock.calls[0][0].images).toBeUndefined()
  })

  it.each([true, false])('only forwards pasted files for project Bot (project=%s)', async (project) => {
    await render('project-a', '/repo', project ? 'project-bot-project-a' : 'conversation-1')
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: {
      files: [attachment('notes.txt', Uint8Array.of(65), 'text/plain')], getData: () => '',
    } })
    await act(async () => { container.querySelector('[data-testid="headless-bot-input"]')!.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(project)
    await typeAndSend('read notes.txt')
    expect(run.mock.calls[0][0].projectFiles).toEqual(project ? [{ name: 'notes.txt', data: 'QQ==' }] : undefined)
  })

  it.each(['QQ==', ''])('recovers project files or blocks missing bytes (%s)', async (data) => {
    const key = buildPendingInputStorageKey('bot', 'project-a', 'project-bot-project-a', 'claude')
    savePendingInputs(window.localStorage, key, 'claude', [{
      id: 'file', text: 'inspect', status: 'pending', attachmentNames: ['a.txt'],
      images: [{ id: 'a', type: 'file', size: 1, name: 'a.txt', data }],
    }])
    await render('project-a', '/repo', 'project-bot-project-a')
    if (data) expect(run.mock.calls[0][0].projectFiles).toEqual([{ name: 'a.txt', data }])
    else {
      expect(container.textContent).toContain('Reattach files')
      expect(run).not.toHaveBeenCalled()
    }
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

  it('saves a busy image follow-up before same-batch unmount and restores it once', async () => {
    const key = buildPendingInputStorageKey('bot', 'project-a', 'conversation-1', 'claude')
    await render()
    await typeAndSend('first')
    await pasteImage()
    const input = await typeDraft('inspect this')
    act(() => {
      input.form!.requestSubmit()
      expect(loadPendingInputs(window.localStorage, key, 'claude')).toEqual([
        expect.objectContaining({
          text: 'inspect this', status: 'pending',
          images: [expect.objectContaining({ name: 'capture.png', size: 4, data: 'iVBORw==', mimeType: 'image/png' })],
        }),
      ])
      root.unmount()
    })
    root = createRoot(container)
    await render()
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run.mock.calls[1][0]).toMatchObject({
      prompt: 'inspect this', images: [{ type: 'image', data: 'iVBORw==', mimeType: 'image/png' }],
    })
  })

  it.each([false, true])('retains text and images on storage quota failure (busy=%s)', async (busy) => {
    await render()
    if (busy) await typeAndSend('first')
    await pasteImage()
    const input = await typeDraft('keep this')
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    await act(async () => input.form!.requestSubmit())
    expect(input.value).toBe('keep this')
    expect(container.querySelector('.headless-image-strip')).not.toBeNull()
    expect(container.textContent).toContain('not saved')
    expect(run).toHaveBeenCalledTimes(busy ? 1 : 0)
    expect(steer).not.toHaveBeenCalled()
    write.mockRestore()
    await act(async () => input.form!.requestSubmit())
    expect(input.value).toBe('')
  })

  it.each(['a'.repeat(1_048_577), '亮'.repeat(700_000)])('retains oversized input before dispatch %#', async (text) => {
    await render()
    const input = await typeDraft(text)
    await act(async () => input.form!.requestSubmit())
    expect(input.value).toBe(text)
    expect(container.textContent).toContain('Input too large')
    expect(run).not.toHaveBeenCalled()
  })

  it('keeps all 50 saved inputs and the rejected draft when the queue is full', async () => {
    const key = buildPendingInputStorageKey('bot', 'project-a', 'conversation-1', 'claude')
    const entries = Array.from({ length: 50 }, (_, i) => ({ id: String(i), text: String(i), status: 'pending' as const }))
    expect(savePendingInputs(window.localStorage, key, 'claude', entries, { paused: true })).toBe(true)
    await render()
    const input = await typeDraft('one too many')
    await act(async () => input.form!.requestSubmit())
    expect(input.value).toBe('one too many')
    expect(loadPendingInputs(window.localStorage, key, 'claude').map(({ id }) => id)).toEqual(entries.map(({ id }) => id))
    expect(run).not.toHaveBeenCalled()
  })

  it('blocks a legacy image input when only its attachment name survived', async () => {
    const key = buildPendingInputStorageKey('bot', 'project-a', 'conversation-1', 'claude')
    savePendingInputs(window.localStorage, key, 'claude', [
      { id: 'legacy', text: 'inspect', status: 'pending', attachmentNames: ['missing.png'] },
    ])
    await render()
    expect(container.textContent).toContain('Reattach files')
    expect(container.textContent).not.toContain('Retry text only')
    expect(run).not.toHaveBeenCalled()
  })

  it('appends rapid submissions before React commits and preserves the snapshot after effects', async () => {
    const key = buildPendingInputStorageKey('bot', 'project-a', 'conversation-1', 'claude')
    await render()
    await typeAndSend('first')
    const input = await typeDraft('second')
    const read = () => loadPendingInputs(window.localStorage, key, 'claude')
    let ids: string[] = []
    await act(async () => {
      input.form!.requestSubmit()
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, 'third')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.form!.requestSubmit()
      expect(read().map(({ text }) => text)).toEqual(['second', 'third'])
      ids = read().map(({ id }) => id)
      expect(new Set(ids).size).toBe(2)
    })
    expect(read().map(({ id }) => id)).toEqual(ids)
  })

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
      expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: 'Revised prompt' }), expect.any(Function), expect.any(AbortSignal))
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
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ resume: 'claude-session' }), expect.any(Function), expect.any(AbortSignal))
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
    }), expect.any(Function), expect.any(AbortSignal)))
    expect(container.querySelector('[aria-label="Remove first.png"]')).toBeNull()
  })

  it('preserves an uncertain native input while dispatching an independent picture once', async () => {
    steer.mockRejectedValue(new Error('lost native reply'))
    const offerBotInput = vi.fn(async () => true)
    Object.assign(window.prime!.headless!, { offerBotInput })
    await render()
    await typeAndSend('original task')
    await typeAndSend('uncertain delivery')
    await pasteImage()
    await typeAndSend('new picture task')
    await act(async () => pending.get('job-claude-0')!.result.resolve({
      id: 'job-claude-0', pluginId: 'claude', status: 'completed', text: 'done', resume: 'resume-1',
    }))
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(steer).toHaveBeenCalledTimes(1)
    expect(offerBotInput).not.toHaveBeenCalled()
    expect(run.mock.calls[1][0]).toMatchObject({
      prompt: 'new picture task', images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw==' }],
    })
    expect(container.textContent).toContain('Delivery needs confirmation')
  })

  it('delivers queued pictures in the next turn instead of steering with text only', async () => {
    await render()
    await typeAndSend('first turn')
    await pasteImage()
    await typeAndSend('check attached image')
    expect(steer).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledTimes(1)
    const first = pending.get('job-claude-0')!
    await act(async () => first.result.resolve({ id: 'job-claude-0', pluginId: 'claude', status: 'completed', text: 'done' }))
    await vi.waitFor(() => expect(run).toHaveBeenLastCalledWith(expect.objectContaining({
      prompt: 'check attached image',
      images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw==' }],
    }), expect.any(Function), expect.any(AbortSignal)))
  })

  it('keeps an older unconfirmed input before a new send and its streamed and final replies', async () => {
    const key = buildPendingInputStorageKey('bot', 'project-a', 'conversation-1', 'claude')
    savePendingInputs(window.localStorage, key, 'claude', [
      { id: 'old', text: 'old input', status: 'uncertain', submittedAt: Date.now() - 60000 },
    ], { cwd: '/repo', resume: 'native-1' })
    await render()
    const transcript = container.querySelector<HTMLDivElement>('.headless-bot-workspace__messages')
    if (!transcript) throw new Error('Missing transcript')
    Object.defineProperty(transcript, 'scrollHeight', { value: 1000 })
    const rows = () => [...transcript.querySelectorAll('article.headless-bot-message')]
    await typeAndSend('new input')
    expect(rows()[0].querySelector('[aria-label="Retry sending: old input"]')).toBeTruthy()
    expect(rows()[1].textContent).toContain('new input')
    expect(transcript.scrollTop).toBe(1000)
    const first = pending.get('job-claude-0')
    if (!first) throw new Error('Missing job')
    const job = { id: 'job-claude-0', pluginId: 'claude', role: 'bot' } as const
    await act(async () => first.update?.({ ...job, status: 'running', text: 'streaming reply' }))
    expect(rows().at(-1)?.textContent).toContain('streaming reply')
    transcript.scrollTop = 0
    await act(async () => transcript.dispatchEvent(new Event('scroll')))
    await act(async () => first.result.resolve({ ...job, status: 'completed', text: 'final reply' }))
    await vi.waitFor(() => expect(rows().at(-1)?.textContent).toContain('final reply'))
    expect(transcript.scrollTop).toBe(1000)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('starts a headless Bot turn, streams only its scope and resumes it', async () => {
    await render()
    await typeAndSend('inspect this')
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'claude', projectId: 'project-a', cwd: '/repo', prompt: 'inspect this', role: 'bot', botConversationId: 'conversation-1',
    }), expect.any(Function), expect.any(AbortSignal))
    const first = pending.get('job-claude-0')!
    await act(async () => first.update?.({ id: 'job-claude-0', pluginId: 'claude', role: 'bot', status: 'running', text: 'partial' }))
    expect(container.textContent).toContain('partial')
    await act(async () => first.result.resolve({ id: 'job-claude-0', pluginId: 'claude', role: 'bot', status: 'completed', text: 'complete', resume: 'resume-1' }))
    await vi.waitFor(() => expect(container.textContent).toContain('complete'))

    await typeAndSend('continue')
    expect(run.mock.calls[1][0]).toEqual(expect.objectContaining({ resume: 'resume-1', role: 'bot', botConversationId: 'conversation-1' }))
  })

  it('loads Codex activity details and returns to the latest output after scrolling up', async () => {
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
    expect(transcript.scrollTop).toBe(1000)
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
    expect(container.querySelector('.composer-queue')).toBeNull()
    expect(container.querySelectorAll('.headless-bot-message.is-user')).toHaveLength(3)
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

  it.each([
    [false, 'completed', 0],
    [true, 'completed', 1],
    [true, 'idle', 1],
    [true, 'cancelled', 1],
    [true, 'failed', 0],
  ] as const)('shows the restored Bot queue hint only while a follow-up is waiting (queued=%s, status=%s)', async (queued, status, sends) => {
    const hint = '上一次任务仍在运行，队列将在它结束后继续发送。'
    const job: HeadlessJob = {
      id: 'restored-job', pluginId: 'codex', projectId: 'project-a', cwd: '/repo', role: 'bot',
      botConversationId: 'conversation-1', status: 'running', text: 'restored output',
    }
    const active = vi.fn(async (): Promise<HeadlessActiveTurn[]> => [{ projectId: 'project-a', state: 'running', job }])
    let emit!: (job: HeadlessJob) => void
    const headless = window.prime?.headless
    if (!headless) throw new Error('Missing headless test bridge')
    Object.assign(headless, {
      active,
      onEvent: (listener: typeof emit) => { emit = listener; return () => {} },
    })
    await act(async () => root.render(
      <I18nProvider preference="zh-CN">
        <HeadlessBotWorkspace projectId="project-a" cwd="/repo" choice="codex" role={job.role} botConversationId="conversation-1" />
      </I18nProvider>,
    ))
    expect(container.textContent).toContain('restored output')
    if (queued) {
      await typeAndSend('follow-up')
      const current = container.querySelector('.headless-bot-message:last-of-type')
      expect(current?.querySelector('[role="status"]:last-child')?.textContent).toBe(hint)
      expect(container.querySelector('.headless-bot-workspace__composer')?.textContent).not.toContain(hint)
    } else {
      expect(container.textContent).not.toContain(hint)
    }
    expect(run).not.toHaveBeenCalled()

    active.mockResolvedValue([])
    await act(async () => emit({
      ...job, status, text: 'restored output finished', resume: 'resume-1',
      error: status === 'failed' ? 'network disconnected' : undefined,
    }))
    expect(container.textContent).toContain('finished')
    expect(container.textContent).not.toContain(hint)
    expect(run).toHaveBeenCalledTimes(sends)
    if (sends) expect(run.mock.calls[0][0]).toMatchObject({ prompt: 'follow-up', resume: 'resume-1' })
    if (status === 'failed') expect(container.querySelector('.headless-bot-workspace__queue-paused')).not.toBeNull()
  })

  it('waits for a turn left running after reopening, then sends the queued follow-up', async () => {
    vi.useFakeTimers()
    await render()
    await typeAndSend('active turn')
    await typeAndSend('persist this follow-up')
    expect(run).toHaveBeenCalledTimes(1)
    act(() => root.unmount())
    root = createRoot(container)
    const running: HeadlessJob = {
      id: 'job-claude-0', pluginId: 'claude', role: 'bot', status: 'running', text: '',
    }
    const confirmation = deferred<HeadlessJob>()
    getJob.mockReturnValue(confirmation.promise)
    await render()
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(getJob).toHaveBeenCalledWith(running.id)
    expect(container.textContent).toContain('persist this follow-up')
    expect(run).toHaveBeenCalledTimes(1)
    expect.soft(container.textContent).not.toContain('The previous turn is still running')
    await act(async () => confirmation.resolve(running))
    // The follow-up was only queued, so it must not be marked uncertain. It
    // also must not race the restored turn, which is still running.
    expect(run).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('persist this follow-up')
    expect(container.textContent).toContain('The previous turn is still running')
    getJob.mockResolvedValue({ ...running, status: 'idle', text: 'finished' })
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[1][0]).toMatchObject({ prompt: 'persist this follow-up', botConversationId: 'conversation-1' })
    expect(container.textContent).not.toContain('The previous turn is still running')
    // The admitted turn was not persisted as a queued input, so reopening does
    // not replay or duplicate it.
    expect(container.textContent).not.toContain('active turn')
  })

  it('restores an ordinary queued follow-up with its saved session context', async () => {
    role = 'ordinary'
    const key = buildPendingInputStorageKey('ordinary', 'project-a', 'workspace:/repo', 'claude')
    savePendingInputs(window.localStorage, key, 'claude', [
      { id: 'restored-ordinary', text: 'continue ordinary work', status: 'pending', submittedAt: Date.now() },
    ], { cwd: '/repo', resume: 'restored-ordinary-resume' })
    await render()
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: 'continue ordinary work', projectId: 'project-a', cwd: '/repo', resume: 'restored-ordinary-resume',
      }),
      expect.any(Function),
      expect.any(AbortSignal),
    ))
    expect(container.textContent).toContain('continue ordinary work')
  })

  it('pauses a restored ordinary queue that has no saved session context', async () => {
    role = 'ordinary'
    const key = buildPendingInputStorageKey('ordinary', 'project-a', 'workspace:/repo', 'claude')
    savePendingInputs(window.localStorage, key, 'claude', [
      { id: 'contextless-ordinary', text: 'continue without context', status: 'pending' },
    ], { cwd: '/repo' })
    await render()
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(run).not.toHaveBeenCalled()
    expect(container.textContent).toContain('continue without context')
    expect(container.querySelector('[aria-label^="Send queued message immediately"]')).toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('.headless-bot-workspace__queue-paused button')!.click())
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'continue without context' }),
      expect.any(Function),
      expect.any(AbortSignal),
    ))
  })

  it('deletes a restored plain-text queue entry', async () => {
    role = 'ordinary'
    const key = buildPendingInputStorageKey('ordinary', 'project-a', 'workspace:/repo', 'claude')
    savePendingInputs(window.localStorage, key, 'claude', [
      { id: 'deletable-ordinary', text: 'drop this queued input', status: 'pending' },
    ], { cwd: '/repo' })
    await render()
    expect(container.textContent).toContain('drop this queued input')
    expect(container.querySelector('[aria-label^="Send queued message immediately"]')).toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>(
      '[aria-label="Delete queued message: drop this queued input"]',
    )!.click())
    expect(container.textContent).not.toContain('drop this queued input')
    expect(window.localStorage.getItem(key)).toBeNull()
  })

  it('waits for confirmation before continuing an ordinary queue interrupted by a restart', async () => {
    role = 'ordinary'
    const key = buildPendingInputStorageKey('ordinary', 'project-a', 'workspace:/repo', 'claude')
    savePendingInputs(window.localStorage, key, 'claude', [
      { id: 'interrupted-ordinary', text: 'interrupted ordinary task', status: 'uncertain' },
      { id: 'queued-ordinary', text: 'ordinary follow-up', status: 'pending' },
    ])
    await render()
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(run).not.toHaveBeenCalled()
    expect(container.textContent).toContain('interrupted ordinary task')
    expect(container.textContent).toContain('ordinary follow-up')
    expect(container.textContent).toContain('Delivery needs confirmation')
    expect(container.querySelector('[aria-label^="Send queued message immediately"]')).toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>(
      '[aria-label="Retry sending: interrupted ordinary task"]',
    )!.click())
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'interrupted ordinary task' }),
      expect.any(Function),
      expect.any(AbortSignal),
    ))
  })

  it('recovers an ordinary queue left by a previous tab with its session context', async () => {
    role = 'ordinary'
    const key = buildPendingInputStorageKey('ordinary', 'project-a', 'previous-tab', 'claude')
    savePendingInputs(window.localStorage, key, 'claude', [
      { id: 'orphan-ordinary', text: 'orphan ordinary work', status: 'pending' },
    ], { cwd: '/repo', branch: 'main', runCwd: '/repo', resume: 'orphan-resume' })
    await render()
    expect(container.textContent).toContain('Pending input from this project and agent')
    expect(container.textContent).toContain('/repo')
    await act(async () => container.querySelector<HTMLButtonElement>(
      '[aria-label="Recover pending input: orphan ordinary work"]',
    )!.click())
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'orphan ordinary work', resume: 'orphan-resume' }),
      expect.any(Function),
      expect.any(AbortSignal),
    ))
  })

  it('does not run a recovered queue from a different worktree without confirmation', async () => {
    role = 'ordinary'
    const key = buildPendingInputStorageKey('ordinary', 'project-a', 'previous-tab', 'claude')
    savePendingInputs(window.localStorage, key, 'claude', [
      { id: 'other-worktree', text: 'work from another worktree', status: 'pending' },
    ], { cwd: '/repo', branch: 'feature', runCwd: '/repo/.worktrees/old-tab', resume: 'old-resume' })
    await render()
    await act(async () => container.querySelector<HTMLButtonElement>(
      '[aria-label="Recover pending input: work from another worktree"]',
    )!.click())
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(run).not.toHaveBeenCalled()
    await act(async () => container.querySelector<HTMLButtonElement>('.headless-bot-workspace__queue-paused button')!.click())
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'work from another worktree', resume: 'old-resume' }),
      expect.any(Function),
      expect.any(AbortSignal),
    ))
  })

  it('dismisses a recoverable queue without running it', async () => {
    role = 'ordinary'
    const key = buildPendingInputStorageKey('ordinary', 'project-a', 'previous-tab', 'claude')
    savePendingInputs(window.localStorage, key, 'claude', [
      { id: 'dismissed-ordinary', text: 'never run this', status: 'pending' },
    ], { cwd: '/repo' })
    await render()
    await act(async () => container.querySelector<HTMLButtonElement>(
      '[aria-label="Dismiss pending input: never run this"]',
    )!.click())
    expect(container.textContent).not.toContain('Pending input from this project and agent')
    expect(window.localStorage.getItem(key)).toBeNull()
    expect(run).not.toHaveBeenCalled()
  })

  it('only adopts inputs the Bot handled in a successful turn', async () => {
    const offerBotInput = vi.fn(async () => true)
    Object.assign(window.prime!.headless!, { offerBotInput })
    await render()
    await typeAndSend('original task')
    await typeAndSend('add a requirement')
    await typeAndSend('independent task')
    await vi.waitFor(() => expect(offerBotInput).toHaveBeenCalledTimes(2))
    expect(steer).toHaveBeenCalledTimes(2)
    const [jobId, inputId] = offerBotInput.mock.calls[0] as unknown as [string, string, string]
    await act(async () => pending.get(jobId)!.result.resolve({
      id: jobId, pluginId: 'claude', status: 'idle', text: 'original task and requirement addressed',
      resume: 'same-session', handledInputIds: [inputId],
    }))
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[1][0]).toMatchObject({ prompt: 'independent task', resume: 'same-session' })
    expect([...container.querySelectorAll('.headless-bot-message.is-user p')].map(({ textContent }) => textContent))
      .toEqual(['original task', 'add a requirement', 'independent task'])
  })

  it('marks an unconfirmed Bot dispatch for verification and does not replay it on reopen', async () => {
    run.mockImplementationOnce(() => new Promise<HeadlessTask>(() => undefined))
    await render()
    await typeAndSend('dispatch with unknown outcome')
    expect(run).toHaveBeenCalledTimes(1)

    act(() => root.unmount())
    root = createRoot(container)
    await render()
    expect(container.textContent).toContain('Delivery needs confirmation')
    expect(run).toHaveBeenCalledTimes(1)

    await act(async () => [...container.querySelectorAll('button')].find((button) => button.textContent === 'Retry sending')!.click())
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
    expect(container.textContent).toContain('Delivery needs confirmation')

    await act(async () => [...container.querySelectorAll('button')].find((button) => button.textContent === 'Retry sending')!.click())
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run.mock.calls[1][0]).toMatchObject({ botConversationId: 'temporary-tab-2' })
  })

  it('migrates pending input from a temporary id to the server conversation id', async () => {
    await render('project-a', '/repo', 'temporary-tab')
    await typeAndSend('active turn')
    await typeAndSend('queued before server identity')
    const temporaryKey = buildPendingInputStorageKey('bot', 'project-a', 'temporary-tab', 'claude')
    const officialKey = buildPendingInputStorageKey('bot', 'project-a', 'official-conversation', 'claude')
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
    // The host reports the saved job as finished, so the queued input proceeds
    // in the official conversation without waiting for manual confirmation.
    expect(container.textContent).not.toContain('Delivery needs confirmation')
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run.mock.calls[1][0]).toMatchObject({ prompt: 'queued before server identity', botConversationId: 'official-conversation' })
  })

  it('processes the next input when only the active turn is stopped', async () => {
    await render()
    await typeAndSend('first')
    await typeAndSend('queued')
    const task = pending.get('job-claude-0')!
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="headless-bot-cancel"]')!.click())
    await act(async () => task.result.resolve({ id: 'job-claude-0', pluginId: 'claude', status: 'cancelled', text: '' }))
    expect(run).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain('queued')
    expect(run.mock.calls[1][0]).toMatchObject({ prompt: 'queued' })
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

  it('retains the submitted input if admission fails', async () => {
    let rejectStart!: (error: Error) => void
    run.mockImplementationOnce(() => new Promise<HeadlessTask>((_resolve, reject) => { rejectStart = reject }))
    await render()
    await typeAndSend('keep this draft')
    expect(container.textContent).toContain('Starting')
    const listener = run.mock.calls.at(-1)?.[1] as { onQueueChange?(queued: boolean): void }
    await act(async () => listener.onQueueChange?.(true))
    expect(container.textContent).toContain('Queued for an available slot')
    await act(async () => listener.onQueueChange?.(false))
    expect(container.textContent).not.toContain('Queued for an available slot')
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!
    expect(input.disabled).toBe(false)
    await act(async () => input.form!.requestSubmit())
    expect(run).toHaveBeenCalledTimes(1)
    await act(async () => rejectStart(new Error('admission rejected')))
    expect(input.value).toBe('')
    expect(input.disabled).toBe(false)
    expect(container.textContent).toContain('keep this draft')
    expect(container.textContent).toContain('Delivery needs confirmation')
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

  it('does not adopt a running turn from another Bot conversation', async () => {
    const holder: HeadlessJob = {
      id: 'job-other', pluginId: 'claude', projectId: 'project-a', cwd: '/repo', role: 'bot',
      botConversationId: 'conversation-2', status: 'running', text: 'other conversation work',
    }
    const active = vi.fn(async () => [{
      projectId: 'project-a', state: 'running' as const, jobId: holder.id, pluginId: 'claude' as const,
      role: 'bot' as const, cwd: '/repo', job: holder,
    }])
    Object.assign(window.prime!.headless!, { active })
    await render('project-a', '/repo', 'conversation-1')
    expect(container.querySelector('[data-testid="headless-bot-cancel"]')).toBeNull()
    expect(container.textContent).not.toContain('other conversation work')
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')?.disabled).toBe(false)
    await typeAndSend('my own work')
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][0]).toMatchObject({ prompt: 'my own work', botConversationId: 'conversation-1' })
  })

  it('does not gate an ordinary tab on a Bot turn in the same project', async () => {
    choice = 'omp'
    role = 'ordinary'
    const holder: HeadlessJob = {
      id: 'job-bot', pluginId: 'claude', projectId: 'project-a', cwd: '/repo', role: 'bot',
      botConversationId: 'conversation-1', status: 'running', text: 'bot work',
    }
    const active = vi.fn(async () => [{
      projectId: 'project-a', state: 'running' as const, jobId: holder.id, pluginId: 'claude' as const,
      role: 'bot' as const, cwd: '/repo', job: holder,
    }])
    Object.assign(window.prime!.headless!, { active })
    await render()
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')?.disabled).toBe(false)
    await typeAndSend('OMP work')
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][0]).toMatchObject({ prompt: 'OMP work', pluginId: 'omp' })
  })

  it('does not mark every root tab running from an unbound ordinary host turn', async () => {
    role = 'ordinary'
    const holder: HeadlessJob = {
      id: 'job-other-tab', pluginId: 'claude', projectId: 'project-a', cwd: '/repo',
      status: 'running', text: 'another root tab',
    }
    Object.assign(window.prime!.headless!, {
      active: vi.fn(async () => [{
        projectId: 'project-a', state: 'running' as const, jobId: holder.id,
        pluginId: 'claude' as const, cwd: '/repo', job: holder,
      }]),
    })
    await render()
    expect(container.querySelector('[data-testid="headless-bot-cancel"]')).toBeNull()
    expect(container.textContent).not.toContain('another root tab')
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')?.disabled).toBe(false)
  })

  it('does not adopt an ordinary turn from another resume identity', async () => {
    role = 'ordinary'
    const initialSession: HeadlessSession = {
      id: 'session-mine', projectId: 'project-a', cwd: '/repo', pluginId: 'claude',
      title: 'Mine', updatedAt: '2026-12-08T00:00:00.000Z', resume: 'resume-mine', messages: [],
    }
    const holder: HeadlessJob = {
      id: 'job-other-session', pluginId: 'claude', projectId: 'project-a', cwd: '/repo',
      status: 'running', text: 'other session', resume: 'resume-other',
    }
    Object.assign(window.prime!.headless!, {
      active: vi.fn(async () => [{
        projectId: 'project-a', state: 'running' as const, jobId: holder.id,
        pluginId: 'claude' as const, cwd: '/repo', job: holder,
      }]),
    })
    await render('project-a', '/repo', 'conversation-1', initialSession)
    expect(container.querySelector('[data-testid="headless-bot-cancel"]')).toBeNull()
    expect(container.textContent).not.toContain('other session')
  })

  it('does not let a Bot adopt an ordinary host turn in the same worktree', async () => {
    const holder: HeadlessJob = {
      id: 'job-ordinary', pluginId: 'claude', projectId: 'project-a', cwd: '/repo',
      status: 'running', text: 'ordinary work',
    }
    Object.assign(window.prime!.headless!, {
      active: vi.fn(async () => [{
        projectId: 'project-a', state: 'running' as const, jobId: holder.id,
        pluginId: 'claude' as const, cwd: '/repo', job: holder,
      }]),
    })
    await render()
    expect(container.querySelector('[data-testid="headless-bot-cancel"]')).toBeNull()
    expect(container.textContent).not.toContain('ordinary work')
  })

  it('keeps composing while the provider is unavailable and sends once it returns', async () => {
    const renderWithAvailability = async (available: boolean) => {
      await act(async () => root.render(
        <I18nProvider preference="en">
          <HeadlessBotWorkspace projectId="project-a" cwd="/repo" choice={choice} role={role}
            available={available} botConversationId="conversation-1" botPicker={<span>Picker</span>} />
        </I18nProvider>,
      ))
    }
    await renderWithAvailability(false)
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="headless-bot-input"]')!
    expect(input.disabled).toBe(false)
    expect(container.querySelector('.headless-bot-workspace__hint')?.textContent).toContain('is unavailable.')
    await typeAndSend('queue until ready')
    expect(run).not.toHaveBeenCalled()
    expect(container.textContent).toContain('queue until ready')
    await renderWithAvailability(true)
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    expect(run.mock.calls[0][0]).toMatchObject({ prompt: 'queue until ready' })
  })

  it('releases a restored job gate that belongs to another conversation', async () => {
    const key = buildPendingInputStorageKey('bot', 'project-a', 'conversation-1', 'claude')
    savePendingInputs(window.localStorage, key, 'claude', [
      { id: 'persisted-1', text: 'after the stale gate', status: 'pending' },
    ], { cwd: '/repo', resume: 'resume-0', jobId: 'job-other' })
    getJob.mockResolvedValue({
      id: 'job-other', pluginId: 'claude', projectId: 'project-a', cwd: '/repo', role: 'bot',
      botConversationId: 'conversation-2', status: 'running', text: 'other conversation work',
    })
    await render()
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    expect(run.mock.calls[0][0]).toMatchObject({ prompt: 'after the stale gate' })
    expect(container.textContent).not.toContain('The previous turn is still running')
  })

  it('preserves the saved continuation when a foreign restored job has already completed', async () => {
    const key = buildPendingInputStorageKey('bot', 'project-a', 'conversation-1', 'claude')
    savePendingInputs(window.localStorage, key, 'claude', [
      { id: 'persisted-1', text: 'my follow-up', status: 'pending' },
    ], { cwd: '/repo', resume: 'resume-mine', jobId: 'job-other' })
    getJob.mockResolvedValue({
      id: 'job-other', pluginId: 'claude', projectId: 'project-a', cwd: '/repo', role: 'bot',
      botConversationId: 'conversation-2', status: 'completed', text: 'other work', resume: 'resume-other',
    })
    await render()
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    expect(run.mock.calls[0][0]).toMatchObject({ resume: 'resume-mine', botConversationId: 'conversation-1' })
  })

  it.each(['starting', 'settling'] as const)('queues while the host reports a project-only %s turn', async (state) => {
    vi.useFakeTimers()
    const active = vi.fn<() => Promise<HeadlessActiveTurn[]>>(async () => [{ projectId: 'project-a', state }])
    Object.assign(window.prime!.headless!, { active })
    await render()
    await typeAndSend('wait for the worktree')
    expect(run).not.toHaveBeenCalled()

    active.mockResolvedValue([])
    await act(async () => vi.advanceTimersByTimeAsync(2_000))
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][0]).toMatchObject({ prompt: 'wait for the worktree' })
  })

  it('identifies the delegate blocking worktree delivery and sends the queued follow-up once', async () => {
    vi.useFakeTimers()
    const active = vi.fn<() => Promise<HeadlessActiveTurn[]>>(async () => [
      { projectId: 'project-a', state: 'settling', waitingForTask: 'refresh-latency' },
    ])
    Object.assign(window.prime!.headless!, { active })
    await render()
    await pasteImage()
    await typeAndSend('follow up')
    expect(container.textContent).toContain('refresh-latency')
    active.mockResolvedValue([{ projectId: 'project-a', state: 'settling', waitingForTask: 'next-delegate' }])
    await act(async () => vi.advanceTimersByTimeAsync(4_000))
    expect(container.textContent).toContain('next-delegate')
    expect(container.textContent).not.toContain('refresh-latency')
    expect(run).not.toHaveBeenCalled()
    active.mockResolvedValue([])
    await act(async () => vi.advanceTimersByTimeAsync(4_000))
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][0].prompt).toBe('follow up')
    expect(run.mock.calls[0][0].images).toEqual([{ type: 'image', mimeType: 'image/png', data: 'iVBORw==' }])
    expect(container.textContent).not.toContain('refresh-latency')
  })

  it('retries a failed initial host query before dispatching queued input', async () => {
    vi.useFakeTimers()
    const active = vi.fn<() => Promise<HeadlessActiveTurn[]>>()
      .mockRejectedValueOnce(new Error('temporary IPC error'))
      .mockResolvedValue([])
    Object.assign(window.prime!.headless!, { active })
    await render()
    await typeAndSend('wait for a host response')
    expect(run).not.toHaveBeenCalled()

    await act(async () => vi.advanceTimersByTimeAsync(2_000))
    expect(active).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('adopts a first turn by its original request identity after renderer reload', async () => {
    const job: HeadlessJob = {
      id: 'job-first', pluginId: 'claude', projectId: 'project-a', cwd: '/repo', role: 'bot',
      botConversationId: 'conversation-host', requestedBotConversationId: 'conversation-1',
      resume: 'resume-first', status: 'running', text: 'first turn output',
    }
    const onBotConversationIdChange = vi.fn()
    Object.assign(window.prime!.headless!, {
      active: vi.fn(async () => [{ projectId: 'project-a', state: 'running' as const, job }]),
    })
    await act(async () => root.render(
      <I18nProvider preference="en">
        <HeadlessBotWorkspace projectId="project-a" cwd="/repo" choice="claude" role={role}
          botConversationId="conversation-1" onBotConversationIdChange={onBotConversationIdChange} />
      </I18nProvider>,
    ))
    expect(container.textContent).toContain('first turn output')
    expect(onBotConversationIdChange).toHaveBeenCalledWith('conversation-host')
    expect(run).not.toHaveBeenCalled()
  })
})
