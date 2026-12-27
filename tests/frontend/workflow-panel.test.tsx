// @vitest-environment jsdom

import { act, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkflowPanel } from '../../src/components/WorkflowPanel'
import { I18nProvider } from '../../src/lib/i18n'
import type { WorkflowRun } from '../../src/types/workflow'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const stages: WorkflowRun['stages'] = [
  { name: 'plan', status: 'completed', attemptId: 'attempt-plan', summary: 'Plan saved' },
  { name: 'develop', status: 'pending' },
  { name: 'test', status: 'pending' },
  { name: 'review', status: 'pending' },
]

function render(runs: WorkflowRun[] = [], options: Partial<ComponentProps<typeof WorkflowPanel>> = {}) {
  const host = document.createElement('div')
  const root = createRoot(host)
  const onStart = vi.fn(async () => undefined)
  const onResume = vi.fn(async () => undefined)
  act(() =>
    root.render(
      <I18nProvider preference="zh-CN">
        <WorkflowPanel runs={runs} onStart={onStart} onResume={onResume} {...options} />
      </I18nProvider>,
    ),
  )
  return {
    host,
    onStart,
    onResume,
    rerender: (nextRuns: WorkflowRun[]) =>
      act(() =>
        root.render(
          <I18nProvider preference="zh-CN">
            <WorkflowPanel runs={nextRuns} onStart={onStart} onResume={onResume} {...options} />
          </I18nProvider>,
        ),
      ),
    unmount: () => act(() => root.unmount()),
  }
}

async function enter(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function submit(host: HTMLElement) {
  await act(async () => {
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
}

afterEach(() => vi.restoreAllMocks())

describe('WorkflowPanel', () => {
  it.each(['loading', 'failed'] as const)('blocks starts and avoids a false empty state while the first query is %s', async (initialQuery) => {
    const view = render([], { initialQuery })
    try {
      expect(view.host.querySelector('.workflow-panel__empty')).toBeNull()
      expect(view.host.querySelector('[role="status"]')?.textContent).toContain(initialQuery === 'failed' ? '重试' : '加载')
      const goal = view.host.querySelector('textarea')
      if (!goal) throw new Error('Missing workflow goal')
      await enter(goal, 'ship feature')
      expect(view.host.querySelector<HTMLButtonElement>('[data-testid="workflow-start"]')?.disabled).toBe(true)
      await submit(view.host)
      expect(view.onStart).not.toHaveBeenCalled()
    } finally {
      view.unmount()
    }
  })

  it('starts a four-stage workflow with the selected agent', async () => {
    const view = render()
    const input = view.host.querySelector<HTMLTextAreaElement>('[data-testid="workflow-goal"]')!
    const select = view.host.querySelector('select')!
    await enter(input, '  ship feature  ')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, 'omp')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await submit(view.host)
    expect(view.onStart).toHaveBeenCalledWith({ prompt: 'ship feature', agent: 'omp' })
    expect(input.value).toBe('')
    view.unmount()
  })

  it('keeps a new draft when an earlier start succeeds', async () => {
    const view = render()
    const goal = view.host.querySelector<HTMLTextAreaElement>('[data-testid="workflow-goal"]')!
    const start = view.host.querySelector<HTMLButtonElement>('[data-testid="workflow-start"]')!
    let finish!: () => void
    view.onStart.mockImplementationOnce(() => new Promise<undefined>((resolve) => {
      finish = () => resolve(undefined)
    }))
    await enter(goal, 'First goal')
    await submit(view.host)
    expect(view.onStart).toHaveBeenCalledWith({ prompt: 'First goal', agent: 'codex' })
    expect(start.disabled).toBe(true)
    await enter(goal, 'Next goal')
    await act(async () => finish())
    expect(goal.value).toBe('Next goal')
    expect(start.disabled).toBe(false)
    view.unmount()
  })

  it('preserves internal line breaks, blank lines and indentation when starting', async () => {
    const view = render()
    const goal = view.host.querySelector<HTMLTextAreaElement>('[data-testid="workflow-goal"]')!
    const prompt = 'Plan\n\n  Develop\nTest'
    await enter(goal, prompt)
    await submit(view.host)
    expect(view.onStart).toHaveBeenCalledWith({ prompt, agent: 'codex' })
    expect(goal.value).toBe('')
    view.unmount()
  })

  it('continues with the completed stage attempt id', async () => {
    const run: WorkflowRun = { id: 'run-1', projectId: 'project', cwd: 'C:/repo', workspace: 'C:/repo/.worktrees/run-1', prompt: 'Ship', agent: 'codex', status: 'ready', updatedAt: 2, stages }
    const view = render([run])
    expect(view.host.querySelector('[data-stage-name="plan"]')?.getAttribute('data-stage-status')).toBe('completed')
    await act(async () => view.host.querySelector<HTMLButtonElement>('[data-testid="workflow-continue"]')!.click())
    expect(view.onResume).toHaveBeenCalledWith('run-1', { action: 'continue', attemptId: 'attempt-plan' })
    view.unmount()
  })

  it('requires a summary before confirming a blocked attempt and supports a checked retry', async () => {
    const run: WorkflowRun = {
      id: 'run-blocked',
      projectId: 'project',
      cwd: 'C:/repo',
      workspace: 'C:/repo/.worktrees/run-blocked',
      prompt: 'Ship',
      agent: 'codex',
      status: 'blocked',
      reason: 'Result is uncertain',
      updatedAt: 1,
      stages: [
        { name: 'plan', status: 'completed', attemptId: 'attempt-plan' },
        { name: 'develop', status: 'blocked', attemptId: 'attempt-dev' },
        { name: 'test', status: 'pending' },
        { name: 'review', status: 'pending' },
      ],
    }
    const view = render([run])
    const summary = view.host.querySelector<HTMLInputElement>('[aria-label="人工核实摘要"]')!
    const buttons = Array.from(view.host.querySelectorAll('button'))
    const confirm = buttons.find((button) => button.textContent?.includes('确认已完成'))!
    const retry = buttons.find((button) => button.textContent?.includes('核实后重试'))!
    expect(confirm.disabled).toBe(true)
    await enter(summary, '人工检查日志，改动已完整写入')
    expect(confirm.disabled).toBe(true)
    expect(retry.disabled).toBe(true)
    await act(async () => view.host.querySelector<HTMLInputElement>('[type="checkbox"]')!.click())
    expect(confirm.disabled).toBe(false)
    expect(retry.disabled).toBe(false)
    await act(async () => confirm.click())
    expect(view.onResume).toHaveBeenCalledWith('run-blocked', { action: 'confirm', attemptId: 'attempt-dev', summary: '人工检查日志，改动已完整写入', verified: true })
    await act(async () => view.host.querySelector<HTMLInputElement>('[type="checkbox"]')!.click())
    await enter(summary, '确认没有外部副作用')
    await act(async () => retry.click())
    expect(view.onResume).toHaveBeenLastCalledWith('run-blocked', { action: 'retry', attemptId: 'attempt-dev', summary: '确认没有外部副作用', verified: true })
    view.unmount()
  })

  it('shows completed stage results and attempt verification history', () => {
    const run: WorkflowRun = {
      id: 'run-completed',
      projectId: 'project',
      cwd: 'C:/repo',
      workspace: 'C:/repo/.worktrees/run-completed',
      prompt: 'Ship',
      agent: 'codex',
      status: 'completed',
      updatedAt: 3,
      stages: [
        { name: 'plan', status: 'completed', summary: 'Plan saved', attempts: [{ id: 'attempt-plan', status: 'completed', startedAt: 1, finishedAt: 2, summary: 'Plan saved' }] },
        { name: 'develop', status: 'completed', summary: 'Code written' },
        { name: 'test', status: 'completed', summary: 'Tests passed' },
        {
          name: 'review',
          status: 'completed',
          summary: 'Approved',
          attempts: [{ id: 'attempt-review', status: 'completed', startedAt: 2, finishedAt: 3, summary: 'Approved', verification: 'Reviewed changes' }],
        },
      ],
    }
    const view = render([run])
    expect(view.host.textContent).toContain('Approved')
    expect(view.host.textContent).toContain('Reviewed changes')
    view.unmount()
  })

  it('does not reuse manual verification for a later blocked attempt', async () => {
    const blockedRun = (attemptId: string): WorkflowRun => ({
      id: 'run-blocked',
      projectId: 'project',
      cwd: 'C:/repo',
      workspace: 'C:/repo/.worktrees/run-blocked',
      prompt: 'Ship',
      agent: 'codex',
      status: 'blocked',
      reason: 'Result is uncertain',
      updatedAt: 1,
      stages: [
        { name: 'plan', status: 'completed', attemptId: 'attempt-plan' },
        { name: 'develop', status: 'blocked', attemptId },
        { name: 'test', status: 'pending' },
        { name: 'review', status: 'pending' },
      ],
    })
    const view = render([blockedRun('attempt-dev-1')])
    const summary = view.host.querySelector<HTMLInputElement>('[aria-label="人工核实摘要"]')!
    await enter(summary, '已检查第一次执行')
    await act(async () => view.host.querySelector<HTMLInputElement>('[type="checkbox"]')!.click())
    const retry = Array.from(view.host.querySelectorAll('button')).find((button) => button.textContent?.includes('核实后重试'))!
    await act(async () => retry.click())

    view.rerender([blockedRun('attempt-dev-2')])
    expect(view.host.querySelector<HTMLInputElement>('[aria-label="人工核实摘要"]')!.value).toBe('')
    expect(view.host.querySelector<HTMLInputElement>('[type="checkbox"]')!.checked).toBe(false)
    expect(Array.from(view.host.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent?.includes('确认已完成'))!.disabled).toBe(true)
    view.unmount()
  })
})

it('requires confirmation before keeping an exceptional worktree and offers safe retry', async () => {
  const issue = { id: 'orphan', workspace: 'C:/repo/orphan', reason: 'Cleanup pending' }
  const onResolveIssue = vi.fn()
  const view = render([], { issues: [issue], onResolveIssue })
  const button = (label: string) => Array.from(view.host.querySelectorAll('button')).find((item) => item.textContent === label)!
  expect(view.host.textContent).toContain(issue.reason)
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
  await act(async () => button('确认保留').click())
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining(issue.workspace))
  expect(onResolveIssue).not.toHaveBeenCalled()
  await act(async () => button('确认保留').click())
  expect(onResolveIssue).toHaveBeenCalledWith(issue.id, 'acknowledge')
  await act(async () => button('安全重试').click())
  expect(onResolveIssue).toHaveBeenLastCalledWith(issue.id, 'retry')
  view.unmount()
})
