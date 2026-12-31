import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { get, Server } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RemoteService } from '../../research/tauri-spike/remote/remote-service'
import type { RemoteStatus } from '../../src/types/remote'

const cwd = process.cwd()
const openssl = process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/openssl.exe' : '/usr/bin/openssl'
const services: RemoteService[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(services.splice(0).map((service) => service.close()))
})

function fixture() {
  const callbacks = {
    authorize: vi.fn(async () => 'project'),
    listBots: vi.fn(async () => [{ id: 'one', title: 'Test', secret: 'hidden' }]),
    readMessages: vi.fn(async () => [{ role: 'assistant' as const, text: '<b>hello</b>', secret: 'hidden' }]),
    sendMessage: vi.fn(async () => ({ secret: 'hidden' })),
  }
  const service = new RemoteService(callbacks)
  services.push(service)
  const manage = (action: string, payload = {}) =>
    service.request(action, { cwd, ...payload }) as Promise<RemoteStatus>
  const start = (mode = 'loopback', port = 0) => manage('start', { mode, port, host: '0.0.0.0' })
  return { service, callbacks, manage, start }
}

function client(url: string) {
  return (path: string, data = {}, token = '', headers = {}) => fetch(url + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url, Authorization: `Bearer ${token}`, ...headers },
    body: JSON.stringify(data),
  })
}

async function paired(canSend = false) {
  const f = fixture()
  const { url } = await f.start()
  const post = client(url)
  const { pairing } = await f.manage('pair', { canSend })
  const result = await post('/pair', { code: pairing?.code, name: 'phone' })
  expect(result.status).toBe(200)
  const { token } = await result.json()
  return { ...f, url, token, post }
}

describe('RemoteService', () => {
  it('starts disabled, binds only loopback for SSH, handles port conflicts and frees the port', async () => {
    const f = fixture()
    expect((await f.manage('status')).running).toBe(false)
    await expect(f.manage('pair')).rejects.toThrow()
    await expect(f.manage('dispatch')).rejects.toThrow()
    const { url } = await f.start('ssh')
    expect(new URL(url).hostname).toBe('127.0.0.1')
    const port = Number(new URL(url).port)
    const second = fixture()
    await expect(second.start('ssh', port)).rejects.toMatchObject({ code: 'EADDRINUSE' })
    expect((await second.manage('status')).running).toBe(false)
    const page = await fetch(url)
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(await page.text()).toContain('/app.js')
    await f.service.close()
    expect((await second.start('ssh', port)).url).toBe(url)
  })

  it('rejects insecure LAN configurations before listening', async () => {
    const { manage } = fixture()
    for (const host of ['0.0.0.0', '8.8.8.8', 'localhost', '192.168.1.20']) {
      await expect(manage('start', { mode: 'lan', host, port: 0 })).rejects.toThrow()
    }
    expect((await manage('status')).running).toBe(false)
  })

  it.skipIf(!existsSync(openssl))('validates IP SAN and serves trusted HTTPS with the listener forced to loopback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-remote-test-'))
    const certPath = join(dir, 'cert.pem')
    const keyPath = join(dir, 'key.pem')
    try {
      execFileSync(openssl, [
        'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
        '-subj', '/CN=remote-test', '-days', '1', '-addext', 'subjectAltName=IP:192.168.1.20,IP:127.0.0.1',
        '-out', certPath, '-keyout', keyPath,
      ], { windowsHide: true, stdio: 'pipe' })
      const listen = Server.prototype.listen
      const binding = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
        const ready = args[1] as () => void
        return Reflect.apply(listen, this, [{ host: '127.0.0.1', port: 0 }, ready])
      })
      const { manage } = fixture()
      const options = { mode: 'lan', port: 0, certPath, keyPath }
      await expect(manage('start', { ...options, host: '192.168.1.21' })).rejects.toThrow(/IP/)
      expect(binding).not.toHaveBeenCalled()
      const { url } = await manage('start', { ...options, host: '192.168.1.20' })
      expect(url).toMatch(/^https:\/\/192\.168\.1\.20:/)
      const address = new URL(url)
      const status = await new Promise((resolve, reject) => {
        get({
          hostname: '127.0.0.1', port: address.port, agent: false, ca: readFileSync(certPath), headers: { Host: address.host },
        }, (response) => {
          response.once('error', reject)
          response.once('end', () => resolve(response.statusCode))
          response.resume()
        }).on('error', reject)
      })
      expect(status).toBe(200)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('consumes only once even with concurrent clients, expires and invalidates grants', async () => {
    const { manage, start } = fixture()
    const post = client((await start()).url)
    const issue = async () => ({ code: (await manage('pair')).pairing?.code, name: 'device' })
    const first = await issue()
    await manage('cancelPair')
    expect((await post('/pair', first)).status).toBe(401)
    const expired = await issue()
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 121000)
    expect((await post('/pair', expired)).status).toBe(401)
    clock.mockRestore()
    const grant = await issue()
    const replies = await Promise.all([post('/pair', grant), post('/pair', grant)])
    expect(replies.map((r) => r.status).sort()).toEqual([200, 401])
    expect((await manage('status')).devices).toHaveLength(1)
    expect((await manage('status')).pairing).toBeUndefined()
  })

  it('blocks arbitrary RPC, foreign origins, host spoofing, missing auth and overlarge bodies', async () => {
    const { post, url, token } = await paired()
    expect((await post('/rpc', { channel: 'headless:start' }, token)).status).toBe(404)
    expect((await post('/bots')).status).toBe(401)
    expect((await post('/bots', {}, token, { Origin: 'https://evil.invalid' })).status).toBe(403)
    expect((await post('/bots', {}, token, { Origin: '' })).status).toBe(403)
    expect((await post('/bots', {}, token, { 'Content-Type': 'text/plain' })).status).toBe(415)
    expect((await post('/send', { text: 'a'.repeat(70000) }, token)).status).toBe(413)
    const status = await new Promise((resolve, reject) => {
      request(url, { headers: { Host: 'evil.invalid' } }, (res) => {
        res.resume()
        resolve(res.statusCode)
      }).on('error', reject).end()
    })
    expect(status).toBe(403)
  })

  it('projects safe fields, defaults to read-only and checks membership and grant identity', async () => {
    const { post, token, callbacks, manage } = await paired()
    await expect(manage('pair', { cwd: `${cwd}/other` })).rejects.toThrow()
    expect(await (await post('/bots', {}, token)).json()).toEqual([{ id: 'one', title: 'Test' }])
    expect(await (await post('/messages', { botId: 'one' }, token)).json()).toEqual([{ role: 'assistant', text: '<b>hello</b>' }])
    expect((await post('/send', { botId: 'one', text: 'hi' }, token)).status).toBe(403)
    expect((await post('/messages', { botId: 'other' }, token)).status).toBe(403)
    expect((await post('/messages', { cwd: '/other', botId: 'one' }, token)).status).toBe(400)
    callbacks.authorize.mockResolvedValue('replaced')
    expect((await post('/messages', { botId: 'one' }, token)).status).toBe(403)
    expect(callbacks.readMessages).toHaveBeenCalledTimes(1)
    expect(callbacks.sendMessage).not.toHaveBeenCalled()
  })

  it('sends only to an authorized Bot and revokes immediately', async () => {
    const { post, token, callbacks, manage } = await paired(true)
    const send = (botId: string) => post('/send', { botId, text: 'hello' }, token)
    expect((await send('other')).status).toBe(403)
    expect(await (await send('one')).json()).toEqual({ ok: true })
    expect(callbacks.sendMessage).toHaveBeenCalledWith({ cwd, projectId: 'project' }, 'one', 'hello', expect.any(AbortSignal))
    const status = await manage('status')
    expect(JSON.stringify(status)).not.toContain(token)
    await manage('revoke', { id: status.devices[0].id })
    expect((await send('one')).status).toBe(401)
    expect(callbacks.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('cancels pending authorization on revocation and rejects stale tokens after restart', async () => {
    const { post, token, callbacks, manage, start } = await paired(true)
    let release!: (value: string) => void
    const gate = new Promise<string>((resolve) => { release = resolve })
    callbacks.authorize.mockImplementationOnce(() => gate)
    const result = post('/send', { botId: 'one', text: 'hello' }, token).catch(() => null)
    await vi.waitFor(() => expect(callbacks.authorize).toHaveBeenCalledTimes(2))
    await manage('revoke', { id: (await manage('status')).devices[0].id })
    release('project')
    expect(await result).toBeNull()
    expect(callbacks.sendMessage).not.toHaveBeenCalled()
    await manage('stop')
    expect((await client((await start()).url)('/bots', {}, token)).status).toBe(401)
  })

  it('reclaims unconfirmed browser sessions without consuming another code or expiring legacy clients', async () => {
    const { post, token: legacy, manage, callbacks } = await paired(true)
    const code = (await manage('pair', { canSend: true })).pairing?.code
    const grant = { code, name: 'phone', confirmOnRead: true }
    expect((await post('/pair', { ...grant, confirmOnRead: 'true' })).status).toBe(400)
    const { token } = await (await post('/pair', grant)).json()
    expect((await post('/pair', grant)).status).toBe(401)
    expect((await post('/send', { botId: 'one', text: 'hi' }, token)).status).toBe(403)
    expect(callbacks.sendMessage).not.toHaveBeenCalled()
    expect((await post('/messages', { botId: 'other' }, token)).status).toBe(403)
    callbacks.listBots.mockRejectedValueOnce(new Error('offline'))
    expect((await post('/bots', {}, token)).status).toBe(503)
    expect((await manage('status')).devices).toHaveLength(2)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
    expect((await manage('status')).devices).toHaveLength(1)
    expect((await post('/bots', {}, token)).status).toBe(401)
    expect((await post('/send', { botId: 'one', text: 'hi' }, legacy)).status).toBe(200)
  })

  it.each(['/bots', '/messages'])('confirms on %s without extending the original grant', async (path) => {
    const { manage, start } = fixture()
    const post = client((await start()).url)
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const code = (await manage('pair', { canSend: true })).pairing?.code
    const { token } = await (await post('/pair', { name: 'phone', code, confirmOnRead: true })).json()
    clock.mockReturnValue(now + 30_000)
    expect((await post(path, path === '/bots' ? {} : { botId: 'one' }, token)).status).toBe(200)
    clock.mockReturnValue(now + 61_000)
    expect((await post('/send', { botId: 'one', text: 'hi' }, token)).status).toBe(200)
    clock.mockReturnValue(now + 8 * 3600000)
    expect((await post('/bots', {}, token)).status).toBe(401)
  })

  it('does not revive a revoked browser session on a late read', async () => {
    const { manage, start, callbacks } = fixture()
    const post = client((await start()).url)
    const code = (await manage('pair')).pairing?.code
    const { token } = await (await post('/pair', { name: 'phone', code, confirmOnRead: true })).json()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    callbacks.listBots.mockImplementationOnce(async () => { await gate; return [] })
    const pending = post('/bots', {}, token).catch(() => null)
    await vi.waitFor(() => expect(callbacks.listBots).toHaveBeenCalledOnce())
    await manage('revoke', { id: (await manage('status')).devices[0].id })
    release()
    expect(await pending).toBeNull()
    expect((await post('/bots', {}, token)).status).toBe(401)
  })

  it('expires device sessions', async () => {
    const { post, token } = await paired()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 9 * 3600000)
    expect((await post('/bots', {}, token)).status).toBe(401)
  })
})
