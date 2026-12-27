// @vitest-environment jsdom

import { runInNewContext } from 'node:vm'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { browserScript, page } from '../../research/tauri-spike/remote-service-browser'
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

it('pairs in the browser, renders messages as text and sends to the selected Bot', async () => {
  const doc = new DOMParser().parseFromString(page, 'text/html')
  const fetch = vi.fn(async (path: string, _options: RequestInit) => ({
    ok: true, status: 200,
    json: async () => ({
      '/pair': { project: 'A', token: 'token', canSend: true },
      '/bots': [{ id: 'test', title: 'Bot' }],
      '/messages': [{ role: 'assistant', text: '<img src=x>' }],
      '/send': { ok: true },
    })[path],
  }))
  runInNewContext(browserScript, { document: doc, fetch, Option, AbortSignal, setTimeout: vi.fn(), clearTimeout: vi.fn() })
  const submit = (id: string) => {
    const form = doc.getElementById(id) as HTMLFormElement
    return form.onsubmit?.call(form, { target: form, preventDefault: vi.fn() } as unknown as SubmitEvent)
  }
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
