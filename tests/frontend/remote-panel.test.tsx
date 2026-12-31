// @vitest-environment jsdom

import { runInNewContext } from 'node:vm'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { browserScript, page } from '../../research/tauri-spike/remote/remote-service-browser'
import { RemotePanel } from '../../src/components/RemotePanel'

it('manages the current project and hides its pairing code on project switch', async () => {
  const host = document.createElement('div')
  const root = createRoot(host)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let running = false
  const request = vi.fn(async (action: string, _payload: unknown) => {
    if (action === 'start') running = true
    return {
      running, cwd: '/a', mode: 'loopback', url: 'http://127.0.0.1:1234',
      devices: running ? [{ id: 'phone', name: 'Phone', expiresAt: Date.now() }] : [],
      pairing: action === 'pair' ? { code: 'secret-code', expiresAt: Date.now() } : undefined,
    }
  })
  const render = (cwd: string) => act(async () => { root.render(<RemotePanel cwd={cwd} request={request} />) })
  const click = (name: string) => act(async () => {
    const button = Array.from(host.querySelectorAll('button')).find((item) => item.textContent === name)
    expect(button).toBeDefined()
    button?.click()
  })
  document.body.append(host)
  try {
    await render('/a')
    expect(request.mock.calls).toEqual([['status', { cwd: '/a' }]])
    await click('开始共享')
    expect(request).toHaveBeenCalledWith('start', { cwd: '/a', mode: 'loopback', port: 0 })
    await click('生成配对码')
    expect(request).toHaveBeenCalledWith('pair', { cwd: '/a', canSend: false })
    expect(host.textContent).toContain('secret-code')
    await click('撤销')
    expect(request).toHaveBeenCalledWith('revoke', { cwd: '/a', id: 'phone' })
    await click('生成配对码')
    await render('/b')
    expect(host.textContent).not.toContain('secret-code')
    expect(host.textContent).not.toContain('Phone')
  } finally {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

function openBrowser(fetch: unknown, useTimers = false) {
  const doc = new DOMParser().parseFromString(page, 'text/html')
  const window = new EventTarget()
  const location = { reload: vi.fn() }
  let visible = true
  Object.defineProperty(doc, 'visibilityState', { get: () => visible ? 'visible' : 'hidden' })
  const visibility = (value: boolean) => {
    visible = value
    doc.dispatchEvent(new Event('visibilitychange'))
  }
  runInNewContext(browserScript, {
    document: doc, window, location, fetch, Option, AbortSignal, AbortController,
    setTimeout: useTimers ? setTimeout : vi.fn(), clearTimeout: useTimers ? clearTimeout : vi.fn(),
  })
  const submit = (id: string) => {
    const form = doc.getElementById(id) as HTMLFormElement
    return form.onsubmit?.call(form, { target: form, preventDefault: vi.fn() } as unknown as SubmitEvent)
  }
  return { doc, window, location, visibility, submit }
}

it('pairs in the browser, renders messages as text and sends to the selected Bot', async () => {
  const fetch = vi.fn(async (path: string, _options: RequestInit) => ({
    ok: true, status: 200,
    json: async () => ({
      '/pair': { project: 'A', token: 'token', canSend: true },
      '/bots': [{ id: 'test', title: 'Bot' }],
      '/messages': [{ role: 'assistant', text: '<img src=x>' }],
      '/send': { ok: true },
    })[path],
  }))
  const { doc, submit } = openBrowser(fetch)
  await submit('pair')
  await vi.waitFor(() => expect(doc.getElementById('messages')?.textContent).toContain('<img src=x>'))
  expect(doc.querySelector('img')).toBeNull()
  const input = doc.querySelector('textarea') as HTMLTextAreaElement
  input.value = 'hi'
  await submit('compose')
  expect(fetch).toHaveBeenCalledWith('/send', expect.objectContaining({
    body: JSON.stringify({ botId: 'test', text: 'hi' }),
    headers: expect.objectContaining({ Authorization: 'Bearer token' }),
  }))
  expect(input.value).toBe('')
})

it('keeps the reading position and unchanged articles when the mobile history window slides', async () => {
  vi.useFakeTimers()
  try {
    const message = (id: number) => ({ role: 'assistant', text: String(id) })
    const rows = Array.from({ length: 100 }, (_, i) => message(i))
    const { doc, submit } = openBrowser(async (path: string) => ({
      ok: true, status: 200,
      json: async () => path === '/pair' ? { token: 'token', project: 'A' }
        : path === '/bots' ? [{ id: 'one' }] : rows.slice(),
    }), true)
    await submit('pair')
    await vi.advanceTimersByTimeAsync(0)
    const log = doc.getElementById('messages') as HTMLElement
    Object.defineProperties(log, { scrollHeight: { value: 4000 }, clientHeight: { value: 400 } })
    log.scrollTop = 805
    const reading = log.children[20]
    const retained = log.children[1]
    vi.spyOn(retained, 'getBoundingClientRect').mockImplementation(() =>
      new DOMRect(0, log.firstElementChild === retained ? 0 : 40, 100, 40))
    rows.shift()
    rows.push(message(100))
    await vi.advanceTimersByTimeAsync(4000)
    expect(log.children[19] === reading).toBe(true)
    expect(log.scrollTop).toBe(765)
    expect(log.children).toHaveLength(100)
    expect(log.lastElementChild?.textContent).toBe('Bot · 100')
    log.scrollTop = 3590
    rows[99] = message(101)
    await vi.advanceTimersByTimeAsync(4000)
    expect(log.children[19] === reading).toBe(true)
    expect(log.lastElementChild?.textContent).toBe('Bot · 101')
    expect(log.scrollTop).toBe(4000)
    const tail = log.lastElementChild
    await vi.advanceTimersByTimeAsync(4000)
    expect(log.lastElementChild === tail).toBe(true)
    const bots = doc.getElementById('bots') as HTMLSelectElement
    bots.dispatchEvent(new Event('change'))
    await vi.advanceTimersByTimeAsync(0)
    expect(log.children).toHaveLength(100)
    expect(log.lastElementChild === tail).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})

it('offers a new code after pairing fails without automatically retrying', async () => {
  const fetch = vi.fn().mockRejectedValue(new Error('offline'))
  const { doc, submit, window } = openBrowser(fetch)
  await submit('pair')
  window.dispatchEvent(new Event('online'))
  expect(fetch).toHaveBeenCalledOnce()
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ confirmOnRead: true })
  expect(doc.getElementById('status')?.textContent).toContain('申请新配对码')
})

it.each([false, true])('pauses hidden polling after confirmation (hidden during pairing: %s)', async (hideEarly) => {
  vi.useFakeTimers()
  try {
    const fetch = vi.fn(async (path: string) => ({
      ok: true, status: 200,
      json: async () => path === '/pair' ? { token: 'token', project: 'A' }
        : path === '/bots' ? [{ id: 'one' }] : [{ role: 'assistant', text: 'fresh' }],
    }))
    const { doc, submit, visibility, window } = openBrowser(fetch, true)
    const pairing = submit('pair')
    if (hideEarly) visibility(false)
    await pairing
    await vi.advanceTimersByTimeAsync(0)
    if (!hideEarly) visibility(false)
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(65000)
    const paths = () => fetch.mock.calls.map(([path]) => path)
    expect(paths()).toEqual(hideEarly ? ['/pair', '/bots'] : ['/pair', '/bots', '/messages'])
    visibility(true)
    window.dispatchEvent(new Event('pageshow'))
    await vi.advanceTimersByTimeAsync(80)
    expect(paths().filter(path => path === '/bots')).toHaveLength(2)
    expect(doc.getElementById('messages')?.textContent).toContain('fresh')
    await vi.advanceTimersByTimeAsync(4000)
    expect(paths().filter(path => path === '/bots')).toHaveLength(3)
  } finally {
    vi.useRealTimers()
  }
})

it.each([200, 401])('coalesces visible recovery, ignores stale %i and leaves sends alone', async (status) => {
  vi.useFakeTimers()
  try {
    const reply = (value: unknown, code = 200) => ({ ok: code === 200, status: code, json: async () => value })
    let finishRead!: (value: ReturnType<typeof reply>) => void
    let finishSend!: (value: ReturnType<typeof reply>) => void
    const stale = new Promise<ReturnType<typeof reply>>((resolve) => { finishRead = resolve })
    const sending = new Promise<ReturnType<typeof reply>>((resolve) => { finishSend = resolve })
    let reads = 0
    const fetch = vi.fn(async (path: string, _options: RequestInit) => {
      if (path === '/pair') return reply({ token: 'token', project: 'A', canSend: true })
      if (path === '/bots') return reply([{ id: 'one' }])
      if (path === '/send') return sending
      if (++reads === 2) return stale
      return reply([{ role: 'assistant', text: 'fresh' }])
    })
    const { doc, submit, window, location, visibility } = openBrowser(fetch, true)
    await submit('pair')
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(4000)
    expect(reads).toBe(2)
    const read = fetch.mock.calls.at(-1)?.[1].signal
    const input = doc.querySelector('textarea') as HTMLTextAreaElement
    input.value = 'once'
    const pending = submit('compose')
    const write = fetch.mock.calls.at(-1)?.[1].signal
    visibility(false)
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(100)
    expect(read?.aborted).toBe(false)
    visibility(true)
    window.dispatchEvent(new Event('pageshow'))
    window.dispatchEvent(new Event('online'))
    expect(read?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(100)
    expect(reads).toBe(3)
    finishRead(reply([{ role: 'assistant', text: 'old' }], status))
    await vi.advanceTimersByTimeAsync(0)
    expect(location.reload).not.toHaveBeenCalled()
    expect(doc.getElementById('messages')?.textContent).toContain('fresh')
    expect(write?.aborted).toBe(false)
    finishSend(reply({ ok: true }))
    await pending
    await vi.advanceTimersByTimeAsync(4000)
    expect(reads).toBe(5)
    expect(fetch.mock.calls.filter(([path]) => path === '/send')).toHaveLength(1)
    expect(fetch.mock.calls.filter(([path]) => path === '/pair')).toHaveLength(1)
  } finally {
    vi.useRealTimers()
  }
})

it('waits for slow status responses and clears only recovered polling errors', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  document.body.append(host)
  const request = vi.fn(async (action: string) => {
    if (action !== 'status') throw new Error('start failed')
    await new Promise((resolve) => window.setTimeout(resolve, 4000))
    return { running: false }
  }).mockRejectedValueOnce(new Error('offline'))
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  try {
    await act(async () => root.render(<RemotePanel cwd="/a" request={request} />))
    expect(host.textContent).toContain('offline')
    await advance(7000)
    expect(request).toHaveBeenCalledTimes(2)
    expect(host.textContent).not.toContain('offline')
    expect(host.textContent).toContain('已关闭')
    await act(async () => host.querySelector<HTMLButtonElement>('button')!.click())
    await advance(7000)
    expect(host.textContent).toContain('start failed')
  } finally {
    act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
