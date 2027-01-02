// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ProjectTools } from '../../src/components/ProjectTools'
import { I18nProvider } from '../../src/lib/i18n'
import type { ScheduledTaskRecord } from '../../src/types/scheduled-tasks'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const tasks: ScheduledTaskRecord[] = [
  {
    taskName: 'AIO-old-worktree',
    taskPath: '\\',
    state: 'Ready',
    execute: 'C:\\Users\\test\\AppData\\Local\\AIO\\hidden-launcher\\aio-hidden-launch.exe',
    arguments: '-File run.ps1',
    workingDirectory: 'D:\\repo\\AIO.worktrees\\gone',
    hidden: true,
    lastRunTime: '2026-12-31T01:00:00.000Z',
    nextRunTime: '2026-12-31T02:00:00.000Z',
    lastTaskResult: 267009,
    actions: [{
      execute: 'C:\\Users\\test\\AppData\\Local\\AIO\\hidden-launcher\\aio-hidden-launch.exe',
      arguments: '-File run.ps1',
      workingDirectory: 'D:\\repo\\AIO.worktrees\\gone',
    }],
    triggers: [{ kind: 'Time', enabled: true, startBoundary: '2026-12-31T00:00:00', interval: 'PT1H', daysInterval: 0, weeksInterval: 0 }],
    managed: true,
    hiddenLauncher: true,
    missingWorktree: true,
  },
  {
    taskName: 'System-visible-task',
    taskPath: '\\Microsoft\\Windows\\',
    state: 'Disabled',
    execute: 'C:\\Windows\\System32\\cmd.exe',
    arguments: '/c echo hidden',
    workingDirectory: 'C:\\Windows',
    hidden: true,
    lastRunTime: '',
    nextRunTime: '',
    lastTaskResult: 0,
    actions: [{ execute: 'C:\\Windows\\System32\\cmd.exe', arguments: '/c echo hidden', workingDirectory: 'C:\\Windows' }],
    triggers: [],
    managed: false,
    hiddenLauncher: false,
    missingWorktree: false,
  },
]

async function mount(list: () => Promise<ScheduledTaskRecord[]>) {
  const host = document.createElement('div')
  const root = createRoot(host)
  await act(async () => root.render(
    <I18nProvider preference="en">
      <ProjectTools api={{ request: vi.fn() }} scheduledTasks={{ list }} projectId="project" cwd="D:/repo/AIO" />
    </I18nProvider>,
  ))
  const toggle = () => host.querySelector<HTMLButtonElement>('button[aria-expanded]')!
  return { host, root, toggle, unmount: () => act(() => root.unmount()) }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

it('expands on demand, lists every registered task, and refreshes in place', async () => {
  const list = vi.fn(async () => tasks)
  const { host, toggle, unmount } = await mount(list)

  expect(toggle().getAttribute('aria-expanded')).toBe('false')
  expect(toggle().querySelectorAll('svg')).toHaveLength(1)
  expect(toggle().querySelector('svg:first-child.lucide-clock-3')).toBeTruthy()
  expect(list).not.toHaveBeenCalled()
  expect(host.textContent).not.toContain('AIO-old-worktree')

  await act(async () => toggle().click())
  expect(toggle().getAttribute('aria-expanded')).toBe('true')
  expect(toggle().querySelectorAll('svg')).toHaveLength(1)
  expect(toggle().querySelector('svg:first-child.lucide-clock-3')).toBeTruthy()
  expect(list).toHaveBeenCalledTimes(1)
  expect(host.textContent).toContain('2 registered')
  expect(host.textContent).toContain('AIO-old-worktree')
  expect(host.textContent).toContain('System-visible-task')
  expect(host.textContent).toContain('Missing worktree')
  expect(host.textContent).toContain('Hidden launcher')
  expect(host.textContent).toContain('Task Scheduler hidden')
  expect(host.textContent).toContain('Working dir: D:\\repo\\AIO.worktrees\\gone')
  expect(host.textContent).toContain('Time · enabled · every PT1H · from 2026-12-31T00:00:00')
  expect(host.textContent).toContain('No triggers')

  await act(async () => toggle().click())
  await act(async () => toggle().click())
  expect(list).toHaveBeenCalledTimes(1)

  const refreshed = [{ ...tasks[1] }]
  list.mockImplementationOnce(async () => refreshed)
  const refresh = Array.from(host.querySelectorAll('button')).find(button => button.textContent?.includes('Refresh'))
  await act(async () => refresh?.click())
  expect(list).toHaveBeenCalledTimes(2)
  expect(host.textContent).toContain('1 registered')
  expect(host.textContent).not.toContain('AIO-old-worktree')
  await unmount()
})

it('shows a load failure and recovers on refresh', async () => {
  const list = vi.fn()
    .mockRejectedValueOnce(new Error('Task Scheduler unavailable'))
    .mockImplementationOnce(async () => tasks)
  const { host, toggle, unmount } = await mount(list)

  await act(async () => toggle().click())
  expect(host.textContent).toContain('Could not list scheduled tasks: Task Scheduler unavailable')
  expect(host.querySelector('[role="alert"]')).not.toBeNull()

  const refresh = Array.from(host.querySelectorAll('button')).find(button => button.textContent?.includes('Refresh'))
  await act(async () => refresh?.click())
  expect(host.textContent).not.toContain('Could not list scheduled tasks')
  expect(host.textContent).toContain('AIO-old-worktree')
  await unmount()
})
