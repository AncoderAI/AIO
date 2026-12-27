// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ProjectTools } from '../../src/components/ProjectTools'
import { I18nProvider } from '../../src/lib/i18n'
import { FeishuSettings } from '../../src/pages/settings/FeishuSettings'
import type { FeishuState } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const off = { appId: '', status: 'disabled' }
const connected = { appId: 'cli_test', status: '已连接' }
const job = { id: 'job-one', projectId: 'project', pluginId: 'codex', status: 'running' }

async function mount(
  initial: FeishuState,
  preference: 'zh-CN' | 'en',
  failure?: 'status' | 'jobs',
  view: 'settings' | 'tools' | 'tools-without-feishu' = 'settings',
) {
  vi.useFakeTimers()
  let state = initial
  const api = {
    status: vi.fn(async () => state),
    configure: vi.fn(async () => state = connected),
    pair: vi.fn(async () => state = { ...connected, jobId: job.id, code: '12345678', expiresAt: Date.now() + 60000 }),
    confirm: vi.fn(async () => state = { ...connected, jobId: job.id, bound: 'tenant / user' }),
    disable: vi.fn(async () => state = off),
  }
  const listRunningJobs = vi.fn(async () => [job, { ...job, id: 'old', status: 'completed' }])
  if (failure === 'status') api.status.mockRejectedValueOnce(new Error('private-error'))
  if (failure === 'jobs') listRunningJobs.mockRejectedValueOnce(new Error('private-error'))
  vi.stubGlobal('prime', { feishu: view === 'tools-without-feishu' ? undefined : api, headless: { listRunningJobs } })
  const request = vi.fn()
  const host = document.createElement('div')
  const root = createRoot(host)
  await act(async () => root.render(
    <I18nProvider preference={preference}>
      {view === 'settings' ? <FeishuSettings /> : <ProjectTools api={{ request }} projectId={job.projectId} cwd="/project" />}
    </I18nProvider>,
  ))
  const click = async (name: string) => {
    const button = Array.from(host.querySelectorAll('button')).find(item => item.textContent === name)
    expect(button?.disabled).toBe(false)
    await act(async () => button?.click())
  }
  const enter = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const poll = async () => {
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
  }
  return { api, listRunningJobs, request, host, click, enter, poll, update: (next: FeishuState) => { state = next }, unmount: () => act(() => root.unmount()) }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('omits the Feishu project tool when the desktop bridge lacks Feishu', async () => {
  const { host, unmount } = await mount(off, 'en', undefined, 'tools-without-feishu')
  expect(host.textContent).toContain('远程工作台')
  expect(host.textContent).not.toContain('Feishu direct messages')
  await unmount()
})

function stubDialog(host: HTMLElement) {
  const dialog = host.querySelector('dialog')
  if (!dialog) throw new Error('Missing project tools dialog')
  // jsdom lacks native dialog methods. Dispatch close so React runs the real onClose handler.
  dialog.showModal = vi.fn(() => { dialog.open = true })
  dialog.close = vi.fn(() => {
    dialog.open = false
    dialog.dispatchEvent(new Event('close'))
  })
  return dialog
}

it('opens Feishu after Remote on demand and discards the secret and both polls on dialog close', async () => {
  const { host, api, listRunningJobs, request, click, enter, poll, unmount } = await mount(off, 'en', undefined, 'tools')
  const label = 'Feishu direct messages'
  const remote = Array.from(host.querySelectorAll('button')).find(button => button.textContent === '远程工作台')
  expect(remote?.nextElementSibling?.matches('button')).toBe(true)
  expect(remote?.nextElementSibling?.textContent).toBe(label)
  const dialog = stubDialog(host)
  const password = () => dialog.querySelector<HTMLInputElement>('input[type=password]')
  expect(dialog.open).toBe(false)
  expect(host.querySelector('input[type=password]')).toBeNull()
  await poll()
  expect(api.status).not.toHaveBeenCalled()
  expect(listRunningJobs).not.toHaveBeenCalled()

  await click(label)
  expect(dialog.showModal).toHaveBeenCalledOnce()
  expect(dialog.getAttribute('aria-label')).toBe(label)
  const secret = password()
  if (!secret) throw new Error('Missing Feishu secret field')
  await enter(secret, 'fake-secret')
  await poll()
  expect(secret.value).toBe('fake-secret')
  expect(api.status).toHaveBeenCalledTimes(2)
  expect(listRunningJobs).toHaveBeenCalledTimes(2)

  await click('Close')
  expect(dialog.open).toBe(false)
  expect(password()).toBeNull()
  await poll()
  expect(api.status).toHaveBeenCalledTimes(2)
  expect(listRunningJobs).toHaveBeenCalledTimes(2)
  await click(label)
  expect(password()?.value).toBe('')
  expect(request).not.toHaveBeenCalled()
  await unmount()
})

it.each(['settings', 'tools'] as const)('pairs a selected running task with desktop confirmation and unlinks via %s', async view => {
  const { api, host, request, click, enter, poll, update, unmount } = await mount(off, 'zh-CN', undefined, view)
  const dialog = view === 'tools' ? stubDialog(host) : null
  if (dialog) {
    await click('飞书私聊')
    expect(dialog.open).toBe(true)
  }
  const panel = dialog ?? host
  const inputs = panel.querySelectorAll('input')
  await enter(inputs[0], 'cli_test')
  await enter(inputs[1], 'fake-secret')
  await click('本次连接')
  expect(api.configure).toHaveBeenCalledWith('cli_test', 'fake-secret')
  const select = panel.querySelector('select')
  if (!select) throw new Error('Missing task selector')
  expect(Array.from(select.options, option => option.value)).toEqual(['', job.id])
  expect(select.value).toBe('')
  expect(api.pair).not.toHaveBeenCalled()
  await act(async () => {
    select.value = job.id
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await click('生成配对码')
  expect(api.pair).toHaveBeenCalledWith(job.id)
  expect(panel.textContent).toContain('12345678')
  update({ ...connected, jobId: job.id, pending: 'tenant / user', pendingId: 'request-1' })
  await poll()
  expect(panel.textContent).toContain('tenant / user')
  expect(panel.textContent).toContain(job.id)
  expect(api.confirm).not.toHaveBeenCalled()
  await click('确认绑定')
  expect(api.confirm.mock.calls).toEqual([['request-1']])
  expect(panel.textContent).toContain('已绑定账号')
  await click('停用并解绑')
  expect(api.disable).toHaveBeenCalledOnce()
  expect(panel.textContent).not.toContain('tenant / user')
  expect(panel.querySelector<HTMLInputElement>('input[type=password]')?.value).toBe('')
  expect(request).not.toHaveBeenCalled()
  await unmount()
  api.status.mockClear()
  await poll()
  expect(api.status).not.toHaveBeenCalled()
})

it('clears the password and hides raw errors after a failed connection', async () => {
  const { api, host, click, enter, unmount } = await mount(off, 'en')
  api.configure.mockRejectedValueOnce(new Error('fake-secret'))
  const inputs = host.querySelectorAll('input')
  await enter(inputs[0], 'app')
  await enter(inputs[1], 'fake-secret')
  await click('Connect for this session')
  expect(inputs[1].value).toBe('')
  expect(host.textContent).not.toContain('fake-secret')
  expect(host.textContent).toContain('Request failed')
  await unmount()
})

it('hides expired codes and ignores a late status response after disabling', async () => {
  const { api, host, click, poll, unmount } = await mount({ ...connected, code: '87654321', expiresAt: Date.now() - 1 }, 'en')
  expect(host.textContent).toContain('Connected')
  expect(host.textContent).toContain('Pairing code expired')
  expect(host.textContent).not.toContain('87654321')
  let resolve!: (value: FeishuState) => void
  api.status.mockReturnValueOnce(new Promise(done => { resolve = done }))
  await poll()
  await click('Disable and unlink')
  await act(async () => resolve(connected))
  expect(host.textContent).not.toContain('cli_test')
  await unmount()
})

it('blocks confirmation during refresh failure and recovers on the next poll', async () => {
  const { api, host, poll, unmount } = await mount({ ...connected, pending: 'peer', pendingId: 'req', jobId: job.id }, 'en')
  api.status.mockRejectedValueOnce(new Error('offline'))
  await poll()
  expect(host.textContent).toContain('Retrying')
  expect(host.querySelector<HTMLButtonElement>('.button--primary')?.disabled).toBe(true)
  await poll()
  expect(host.querySelector<HTMLButtonElement>('.button--primary')?.disabled).toBe(false)
  await unmount()
})

it('allows revocation when the first task lookup fails', async () => {
  const { api, host, click, unmount } = await mount({ ...connected, bound: 'peer' }, 'en', 'jobs')
  expect(host.textContent).toContain('peer')
  expect(host.textContent).not.toContain('private-error')
  await click('Disable and unlink')
  expect(api.disable).toHaveBeenCalledOnce()
  await unmount()
})

it('offers emergency disable when initial status is unknown', async () => {
  const { api, host, click, unmount } = await mount(connected, 'zh-CN', 'status')
  expect(host.textContent).not.toContain('private-error')
  await click('紧急停用并解绑')
  expect(api.disable).toHaveBeenCalledOnce()
  await unmount()
})

it('keeps polling after immediate actions and never confirms without a request ID', async () => {
  const { host, api, poll, update, unmount } = await mount(connected, 'en')
  await act(async () => {
    host.querySelector<HTMLButtonElement>('.button--danger')?.click()
    await Promise.resolve()
  })
  expect(api.disable).toHaveBeenCalledOnce()
  update({ ...connected, jobId: job.id, pending: 'peer', notice: '消息发送失败' })
  await poll()
  expect(host.textContent).toContain('消息发送失败')
  expect(host.querySelector<HTMLButtonElement>('.button--primary')?.disabled).toBe(true)
  await unmount()
})

it('polls status independently of slow tasks and stops both loops on unmount', async () => {
  const { api, listRunningJobs, host, poll, update, unmount } = await mount(connected, 'en')
  let finish!: () => void
  listRunningJobs.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve([]) }))
  await poll()
  update({ ...connected, bound: 'new peer' })
  await poll()
  expect(host.textContent).toContain('new peer')
  expect(listRunningJobs).toHaveBeenCalledTimes(2)
  await unmount()
  await act(async () => finish())
  await poll()
  expect(api.status).toHaveBeenCalledTimes(3)
  expect(listRunningJobs).toHaveBeenCalledTimes(2)
})

it('offers emergency disable during a stalled status read while tasks keep refreshing', async () => {
  const { api, listRunningJobs, host, poll, click, unmount } = await mount(off, 'en')
  let finish!: (value: FeishuState) => void
  api.status.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await act(async () => { await vi.advanceTimersByTimeAsync(8000) })
  expect(api.status).toHaveBeenCalledTimes(2)
  expect(listRunningJobs).toHaveBeenCalledTimes(5)
  await click('Emergency disable and unlink')
  await act(async () => finish(connected))
  expect(host.textContent).not.toContain('cli_test')
  await unmount()
  api.status.mockClear()
  await poll()
  expect(api.status).not.toHaveBeenCalled()
})
