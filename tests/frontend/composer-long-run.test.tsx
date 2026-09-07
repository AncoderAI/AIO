// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
    onCreateLongRunWorktree: vi.fn(),
    onStartLongRun: vi.fn(),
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

  it('opens the long-run panel instead of sending when the draft asks to start a long-run', async () => {
    const onSend = vi.fn()
    act(() => root.render(<Composer {...props({ onSend })} />))
    await setDraft(container, '我想跑长程任务, 目标是分析当前项目的所有逻辑;')
    expect(container.textContent).toContain('Sending this as a normal message will not start a long-run')

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.click()
    })

    expect(onSend).not.toHaveBeenCalled()
    expect(container.querySelector('[aria-label="Long-running task"]')).not.toBeNull()
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toContain('我想跑长程任务')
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
