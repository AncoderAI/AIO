// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ComposerNotice } from '../../src/components/ComposerNotice'
import { readFileSync } from 'node:fs'
import { Composer } from '../../src/components/Composer'
import type { GitWorktree } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const worktrees: GitWorktree[] = [
  { path: '/repo', name: 'repo', branch: 'main', head: 'abc123', current: true, detached: false },
]

function props(overrides: Record<string, unknown> = {}) {
  return {
    busy: false,
    model: 'auto',
    effort: 'medium' as const,
    modelsByProvider: new Map(),
    providers: [],
    reasoningLevels: ['medium' as const],
    fast: false,
    fastSupported: false,
    fastAvailable: false,
    imageInputSupported: true,
    skills: [],
    worktrees,
    activeWorktreePath: '/repo',
    nightTasksAvailable: true,
    onCreateNightTask: vi.fn().mockResolvedValue(undefined),
    onModelChange: vi.fn(),
    onEffortChange: vi.fn(),
    onFastChange: vi.fn(),
    onSend: vi.fn(),
    onStop: vi.fn(),
    ...overrides,
  }
}

async function setDraft(container: HTMLElement, value: string) {
  const textarea = container.querySelector('textarea') as HTMLTextAreaElement
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    setter?.call(textarea, value)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
  return textarea
}

describe('composer long-run send intercept', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('keeps errors first and all notice text available in a narrow composer', async () => {
    const error = 'Failed\r\n' + 'x'.repeat(500)
    await act(async () => root.render(<div style={{ width: 120 }}>
      <style>{readFileSync('src/styles/composer.css', 'utf8')}</style>
      <ComposerNotice errorClass="composer-attachment-error" hintClass="field-help" errors={[error, error]} hints={['Hint']} />
    </div>))
    const notice = container.querySelector<HTMLElement>('[role="alert"]')!
    expect(notice.title).toBe(error + '\nHint')
    expect(notice.textContent).toBe(error.replace('\r\n', ' ') + ' · Hint')
    const style = getComputedStyle(notice)
    expect(style.whiteSpace).toBe('nowrap')
    expect(style.overflow).toBe('hidden')
    expect(style.textOverflow).toBe('ellipsis')
    expect(style.minWidth).toBe('0px')
  })

  it('opens the long-run panel instead of sending when the draft asks to start a long-run', async () => {
    const onSend = vi.fn()
    act(() => root.render(<Composer {...props({ onSend })} />))
    await setDraft(container, '我想跑长程任务, 目标是分析当前项目的所有逻辑;')
    expect(container.textContent).toContain('Sending this as a normal message will not start a long-run')

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.click()
    })

    expect(onSend).not.toHaveBeenCalled()
    expect(container.querySelector('[aria-label="Scheduled task"]')).not.toBeNull()
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toContain('我想跑长程任务')
  })

  it('turns the bedtime brief into a skill audit on the current branch, starting in two hours', async () => {
    const onCreateNightTask = vi.fn().mockResolvedValue(undefined)
    const project = 'D:\\Gitee\\ISO26262\\Ancoder_swFTA'
    act(() => root.render(<Composer {...props({
      onCreateNightTask,
      activeWorktreePath: project,
      worktrees: [{ path: project, name: 'Ancoder_swFTA', branch: 'master', head: 'abc123', current: true, detached: false }],
    })} />))
    await setDraft(container, `创建一个定时任务，两个小时后运行，任务描述：/goal 审核这个skill：${project}\\sw-fta_Task2Project，有哪些问题，将发现的问题修复，然后提交到git，然后继续审核。`)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.click()
    })

    const panel = container.querySelector('[aria-label="Scheduled task"]')!
    expect(panel).not.toBeNull()
    expect(panel.textContent).toContain('Audits sw-fta_Task2Project in this project.')
    expect(panel.textContent).toContain('on the current branch master')
    expect(panel.textContent).not.toContain('Spend cap')
    await act(async () => {
      panel.querySelector<HTMLButtonElement>('.long-run-panel__submit')?.click()
    })

    expect(onCreateNightTask).toHaveBeenCalledTimes(1)
    const options = onCreateNightTask.mock.calls[0][0]
    expect(options).toMatchObject({
      cwd: project,
      mode: 'goal',
      workflow: 'skill-audit',
      auditTargetPath: 'sw-fta_Task2Project',
      maxIterations: 20,
      autoPush: true,
      verifyCommand: null,
    })
    expect(options).not.toHaveProperty('budgetMs')
    expect(options).not.toHaveProperty('maxCostUsd')
    const delayMs = Date.parse(options.startAt) - Date.now()
    expect(delayMs).toBeGreaterThan(119 * 60_000)
    expect(delayMs).toBeLessThanOrEqual(120 * 60_000)
  })

  it('still sends ordinary prompts', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined)
    act(() => root.render(<Composer {...props({ onSend })} />))
    await setDraft(container, '分析当前项目的所有逻辑')
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.click()
    })
    expect(onSend).toHaveBeenCalled()
  })
})
