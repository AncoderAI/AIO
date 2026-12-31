import { randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import { isIPv4, type Socket } from 'node:net'
import { basename, isAbsolute } from 'node:path'
import type { RemoteBot, RemoteDevice, RemoteMessage, RemoteStart, RemoteStatus } from '../../../src/types/remote'
import { browserScript, browserStyle, page } from './remote-service-browser'

export interface RemoteScope {
  cwd: string
  projectId: string
}

export interface RemoteCallbacks {
  authorize(cwd: string): Promise<string>
  listBots(scope: RemoteScope): Promise<readonly RemoteBot[]>
  readMessages(scope: RemoteScope, botId: string): Promise<readonly RemoteMessage[]>
  sendMessage(scope: RemoteScope, botId: string, text: string, signal: AbortSignal): Promise<unknown>
}

interface Session {
  device: RemoteDevice
  confirmedExpiresAt?: number
  controller: AbortController
  sockets: Set<Socket>
  sending: boolean
}

class Denied extends Error {
  constructor(readonly status: number) {
    super('Request rejected')
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Denied(400)
  return value as Record<string, unknown>
}

async function body(req: IncomingMessage, fields: string[]) {
  if (req.headers['content-type'] !== 'application/json') throw new Denied(415)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 65536) throw new Denied(413)
    chunks.push(chunk)
  }
  try {
    const data = record(JSON.parse(Buffer.concat(chunks).toString()))
    if (Object.keys(data).some((key) => !fields.includes(key))) throw new Denied(400)
    return data
  } catch {
    throw new Denied(400)
  }
}

async function tlsOptions({ host, certPath, keyPath }: RemoteStart) {
  if (!host || !isIPv4(host) || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) {
    throw new Error('请指定本机局域网私有 IPv4 地址')
  }
  if (!certPath || !keyPath || !isAbsolute(certPath) || !isAbsolute(keyPath)) {
    throw new Error('请填写 PEM 证书链和私钥的绝对路径')
  }
  const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)])
  const leaf = new X509Certificate(cert)
  if (!leaf.checkIP(host) || Date.now() < Date.parse(leaf.validFrom) || Date.now() >= Date.parse(leaf.validTo)) {
    throw new Error('证书已失效或未包含指定 IP')
  }
  return { cert, key, minVersion: 'TLSv1.2' as const }
}

const routes = new Map([
  ['/pair', ['code', 'name', 'confirmOnRead']],
  ['/bots', []],
  ['/messages', ['botId']],
  ['/send', ['botId', 'text']],
])

export class RemoteService {
  private server?: ReturnType<typeof createServer> | ReturnType<typeof createSecureServer>
  private scope?: RemoteScope
  private url = ''
  private mode: RemoteStart['mode'] = 'loopback'
  private pairing?: RemoteStatus['pairing']
  private attempts = 0
  private sessions = new Map<string, Session>()
  private connections = new Set<Socket>()
  private timer?: ReturnType<typeof setInterval>
  private queue = Promise.resolve()

  constructor(private readonly callbacks: RemoteCallbacks) {}

  request(action: string, payload: unknown): Promise<unknown> {
    const result = this.queue.then(() => this.manage(action, record(payload ?? {})))
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }

  async close() {
    await this.request('stop', {})
  }

  private expire() {
    if (this.pairing && this.pairing.expiresAt <= Date.now()) this.pairing = undefined
    for (const [token, session] of this.sessions) {
      if (session.device.expiresAt <= Date.now()) this.revoke(token)
    }
  }

  private revoke(token: string) {
    const session = this.sessions.get(token)
    if (!session) return
    this.sessions.delete(token)
    session.controller.abort()
    for (const socket of session.sockets) socket.destroy()
  }

  private async manage(action: string, data: Record<string, unknown>): Promise<RemoteStatus> {
    this.expire()
    switch (action) {
      case 'start':
        if (this.server) throw new Error('请先停止当前共享')
        await this.start(data as unknown as RemoteStart)
        break
      case 'stop': {
        clearInterval(this.timer)
        this.pairing = undefined
        for (const token of this.sessions.keys()) this.revoke(token)
        const server = this.server
        this.server = undefined
        this.scope = undefined
        this.url = ''
        if (server) {
          await new Promise<void>((done) => {
            server.close(() => done())
            for (const socket of this.connections) socket.destroy()
          })
        }
        break
      }
      case 'pair':
        if (!this.scope || this.scope.cwd !== data.cwd) throw new Error('当前项目未共享')
        this.attempts = 0
        this.pairing = {
          code: randomBytes(12).toString('hex'),
          expiresAt: Date.now() + 120_000,
          canSend: data.canSend === true,
        }
        break
      case 'cancelPair':
        this.pairing = undefined
        break
      case 'revoke':
        for (const [token, session] of this.sessions) {
          if (session.device.id === data.id) this.revoke(token)
        }
        break
      case 'status':
        break
      default:
        throw new Error('未知远程管理操作')
    }
    return {
      running: !!this.server,
      cwd: this.scope?.cwd ?? '',
      mode: this.mode,
      url: this.url,
      devices: Array.from(this.sessions.values(), ({ device }) => ({ ...device })),
      ...(this.pairing && data.cwd === this.scope?.cwd ? { pairing: { ...this.pairing } } : {}),
    }
  }

  private async start(options: RemoteStart) {
    const { cwd, mode, port } = options
    if (typeof cwd !== 'string' || !isAbsolute(cwd) || !['loopback', 'ssh', 'lan'].includes(mode)
      || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('无效的共享参数')
    const projectId = await this.callbacks.authorize(cwd)
    if (!projectId) throw new Error('项目未授权')
    const scope = { cwd, projectId }
    const host = mode === 'lan' ? options.host : '127.0.0.1'
    const server = mode === 'lan' ? createSecureServer(await tlsOptions(options)) : createServer()
    server.maxConnections = 64
    server.requestTimeout = 15000
    server.headersTimeout = 10000
    server.setTimeout(30000)
    server.on('connection', (socket: Socket) => {
      this.connections.add(socket)
      socket.once('close', () => this.connections.delete(socket))
    })
    server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'")
      res.setHeader('Referrer-Policy', 'same-origin')
      res.setHeader('Connection', 'close')
      res.setHeader('Content-Type', 'application/json')
      this.handle(scope, req, res).catch((error) => {
        res.statusCode = error instanceof Denied ? error.status : 503
        res.end('{}')
      })
    })
    await new Promise<void>((done, reject) => {
      server.once('error', reject)
      server.listen({ host, port, exclusive: true }, () => {
        server.off('error', reject)
        done()
      })
    })
    server.on('error', () => {
      if (this.server === server) void this.close()
    })
    const address = server.address()
    if (!address || typeof address === 'string') {
      server.close()
      throw new Error('未能获取监听地址')
    }
    this.url = new URL(`${mode === 'lan' ? 'https' : 'http'}://${host}:${address.port}`).origin
    this.mode = mode
    this.scope = scope
    this.server = server
    this.timer = setInterval(() => this.expire(), 1000)
    this.timer.unref()
  }

  private async handle(scope: RemoteScope, req: IncomingMessage, res: ServerResponse) {
    const path = req.url ?? ''
    const origin = new URL(this.url)
    if (scope !== this.scope || req.headers.host !== origin.host
      || (req.headers.origin !== undefined && req.headers.origin !== origin.origin)
      || req.headers['sec-fetch-site'] === 'cross-site') throw new Denied(403)
    if (req.method === 'GET') {
      if (path === '/') res.setHeader('Content-Type', 'text/html; charset=utf-8').end(page)
      else if (path === '/app.js') res.setHeader('Content-Type', 'text/javascript; charset=utf-8').end(browserScript)
      else if (path === '/app.css') res.setHeader('Content-Type', 'text/css; charset=utf-8').end(browserStyle)
      else throw new Denied(404)
      return
    }
    const fields = routes.get(path)
    if (req.method !== 'POST' || !fields) throw new Denied(404)
    if (req.headers.origin !== origin.origin) throw new Denied(403)
    const data = await body(req, fields)
    this.expire()
    if (scope !== this.scope) throw new Denied(403)
    if (path === '/pair') {
      const grant = this.pairing
      if (!grant || data.code !== grant.code) {
        if (++this.attempts >= 8) this.pairing = undefined
        throw new Denied(401)
      }
      if (typeof data.name !== 'string' || !data.name.trim() || data.name.length > 64) throw new Denied(400)
      if (data.confirmOnRead !== undefined && typeof data.confirmOnRead !== 'boolean') throw new Denied(400)
      if (this.sessions.size >= 16) throw new Denied(429)
      this.pairing = undefined
      const token = randomBytes(32).toString('base64url')
      const now = Date.now()
      const expiresAt = now + 8 * 3600000
      const device = {
        id: randomUUID(), name: data.name.trim(), canSend: grant.canSend,
        expiresAt: data.confirmOnRead ? now + 60_000 : expiresAt,
      }
      this.sessions.set(token, {
        device, controller: new AbortController(), sockets: new Set(), sending: false,
        ...(data.confirmOnRead ? { confirmedExpiresAt: expiresAt } : {}),
      })
      res.end(JSON.stringify({ token, project: basename(scope.cwd), canSend: device.canSend }))
      return
    }
    const auth = req.headers.authorization
    const session = auth?.startsWith('Bearer ') && this.sessions.get(auth.slice(7))
    if (!session) throw new Denied(401)
    session.sockets.add(req.socket)
    req.socket.once('close', () => session.sockets.delete(req.socket))
    const check = () => {
      this.expire()
      if (session.controller.signal.aborted || scope !== this.scope || res.destroyed) throw new Denied(401)
    }
    const replyToRead = (payload: unknown) => {
      const json = JSON.stringify(payload)
      check()
      if (session.confirmedExpiresAt !== undefined) {
        session.device.expiresAt = session.confirmedExpiresAt
        delete session.confirmedExpiresAt
      }
      res.end(json)
    }
    if (path === '/send' && (!session.device.canSend || session.confirmedExpiresAt !== undefined)) throw new Denied(403)
    if (await this.callbacks.authorize(scope.cwd) !== scope.projectId) throw new Denied(403)
    check()
    const bots = await this.callbacks.listBots(scope)
    check()
    if (path === '/bots') {
      replyToRead(bots.map(({ id, title }) => ({ id, title })))
      return
    }
    const { botId, text } = data
    if (typeof botId !== 'string' || !bots.some((bot) => bot.id === botId)) throw new Denied(403)
    if (path === '/messages') {
      const rows = await this.callbacks.readMessages(scope, botId)
      replyToRead(rows.slice(-100)
        .filter(({ role, text }) => (role === 'user' || role === 'assistant') && typeof text === 'string')
        .map(({ role, text }) => ({ role, text: text.slice(0, 32768) })))
      return
    }
    if (path !== '/send' || typeof text !== 'string' || !text.trim() || text.length > 16000) throw new Denied(400)
    if (session.sending) throw new Denied(409)
    session.sending = true
    try {
      await this.callbacks.sendMessage(scope, botId, text, session.controller.signal)
      check()
      res.end('{"ok":true}')
    } finally {
      session.sending = false
    }
  }
}
