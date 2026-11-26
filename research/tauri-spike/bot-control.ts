import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import type { TerminalAgent, TerminalExitEvent } from '../../src/types/api'

const MAX_BODY_BYTES = 128 * 1024

interface BotSession {
  id: string
  token: string
  cwd: string
  projectId?: string
  terminalId?: string
  workers: Set<string>
  events: Record<string, unknown>[]
  waiters: Set<() => void>
}

interface BotAuthorization { session: BotSession; workerId?: string }

export interface BotTerminalCreate {
  agent: TerminalAgent
  cwd: string
  projectId?: string
  fresh?: boolean
  environment?: Record<string, string>
  model?: string
  initialPrompt?: string
}

export interface BotControlOperations {
  create(options: BotTerminalCreate): Promise<{ terminalId: string; shell: string }>
  submit(terminalId: string, data: string): Promise<void> | void
  kill(terminalId: string): Promise<boolean>
}

export function botSystemPromptArgs(agent: TerminalAgent, prompt: string): string[] {
  if (agent === 'omp') return [`--append-system-prompt=${prompt}`]
  if (agent === 'claude') return ['--append-system-prompt', prompt]
  return ['-c', `developer_instructions=${JSON.stringify(prompt)}`]
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  response.end(body)
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const value of request) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new TypeError('Request body is too large')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('Request body must be an object')
  return parsed as Record<string, unknown>
}

function message(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127
  })
}

export class BotControlService {
  private readonly sessions = new Map<string, BotSession>()
  private readonly tokens = new Map<string, BotAuthorization>()
  private readonly workerOwners = new Map<string, BotSession>()
  private server?: Server
  private baseUrl?: string
  private startPromise?: Promise<void>

  constructor(private readonly operations: BotControlOperations) {}

  async start(): Promise<void> {
    if (this.baseUrl) return
    if (this.startPromise) return this.startPromise
    this.startPromise = this.listen()
    try { await this.startPromise }
    finally { this.startPromise = undefined }
  }

  async prepare(cwd: string, projectId?: string): Promise<{ id: string; env: Record<string, string> }> {
    await this.start()
    const baseUrl = this.baseUrl
    if (!baseUrl) throw new Error('Bot control service is not running')
    const session: BotSession = { id: randomUUID(), token: randomBytes(32).toString('hex'), cwd, projectId, workers: new Set(), events: [], waiters: new Set() }
    this.sessions.set(session.id, session)
    this.tokens.set(session.token, { session })
    return { id: session.id, env: { AIO_BOT_API_URL: baseUrl, AIO_BOT_SESSION_ID: session.id, AIO_BOT_CAPABILITY: session.token } }
  }

  attach(id: string, terminalId: string): void {
    const session = this.sessions.get(id)
    if (!session) throw new Error('Bot session was not found')
    session.terminalId = terminalId
  }

  discard(id: string): void {
    const session = this.sessions.get(id)
    if (!session) return
    this.sessions.delete(id)
    this.tokens.delete(session.token)
    for (const terminalId of session.workers) this.workerOwners.delete(terminalId)
    for (const [token, authorization] of this.tokens) if (authorization.session === session) this.tokens.delete(token)
    for (const wake of session.waiters) wake()
  }

  onTerminalExit(event: TerminalExitEvent): void {
    const session = this.workerOwners.get(event.terminalId)
    if (session) {
      session.workers.delete(event.terminalId)
      this.workerOwners.delete(event.terminalId)
      for (const [token, authorization] of this.tokens) if (authorization.workerId === event.terminalId) this.tokens.delete(token)
      this.enqueue(session, { type: 'terminal_exit', ...event })
      return
    }
    for (const bot of this.sessions.values()) {
      if (bot.terminalId === event.terminalId) {
        const workers = [...bot.workers]
        this.discard(bot.id)
        void Promise.all(workers.map((terminalId) => this.operations.kill(terminalId).catch(() => false)))
        return
      }
    }
  }

  async stop(): Promise<void> {
    await this.startPromise?.catch(() => undefined)
    if (!this.server) return
    const server = this.server
    this.server = undefined
    const closed = new Promise<void>((resolve) => server.close(() => resolve()))
    for (const session of this.sessions.values()) for (const wake of session.waiters) wake()
    await new Promise<void>((resolve) => setImmediate(resolve))
    server.closeIdleConnections()
    server.closeAllConnections()
    await closed
    this.sessions.clear()
    this.tokens.clear()
    this.workerOwners.clear()
    this.baseUrl = undefined
  }

  private async listen(): Promise<void> {
    const server = createServer((request, response) => { void this.handle(request, response) })
    try {
      await new Promise<void>((resolve, reject) => {
        const failed = (error: Error) => { server.off('listening', listening); reject(error) }
        const listening = () => { server.off('error', failed); resolve() }
        server.once('error', failed)
        server.once('listening', listening)
        server.listen(0, '127.0.0.1')
      })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Bot control address is unavailable')
      this.server = server
      this.baseUrl = `http://127.0.0.1:${address.port}`
    } catch (error) {
      if (server.listening) server.close()
      throw error
    }
  }

  private authorization(request: IncomingMessage): BotAuthorization | undefined {
    const authorization = request.headers.authorization
    return authorization?.startsWith('Bearer ') ? this.tokens.get(authorization.slice(7)) : undefined
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const authorization = this.authorization(request)
      if (!authorization) return json(response, 401, { error: 'Invalid Bot token' })
      const { session } = authorization
      const url = new URL(request.url ?? '/', this.baseUrl)
      if (authorization.workerId && !(request.method === 'POST' && url.pathname === '/v1/events')) {
        return json(response, 403, { error: 'Worker token can only report events' })
      }
      if (request.method === 'GET' && url.pathname === '/v1/terminals') {
        return json(response, 200, { terminals: [...session.workers] })
      }
      if (request.method === 'GET' && url.pathname === '/v1/events') {
        const waitMs = Math.min(Math.max(Number(url.searchParams.get('waitMs') ?? 0) || 0, 0), 25_000)
        if (!session.events.length && waitMs) await new Promise<void>((resolve) => {
          let timer: ReturnType<typeof setTimeout>
          const done = () => { clearTimeout(timer); session.waiters.delete(done); resolve() }
          timer = setTimeout(done, waitMs)
          session.waiters.add(done)
        })
        return json(response, 200, { events: session.events.splice(0) })
      }
      if (request.method === 'POST' && url.pathname === '/v1/terminals') {
        const data = await body(request)
        const agent = data.agent
        if (agent !== 'omp' && agent !== 'claude' && agent !== 'codex') throw new TypeError('Invalid terminal agent')
        const model = data.model
        if (model !== undefined && (typeof model !== 'string' || !model.trim() || model.length > 256 || hasControlCharacter(model))) throw new TypeError('Invalid model')
        const initialPrompt = data.initialPrompt
        if (initialPrompt !== undefined && (agent !== 'codex' || typeof initialPrompt !== 'string' || !initialPrompt.trim() || initialPrompt.includes('\0'))) {
          throw new TypeError('Initial prompt is supported only for Codex and must not be empty')
        }
        const workerToken = randomBytes(32).toString('hex')
        const receipt = await this.operations.create({
          agent, cwd: session.cwd, projectId: session.projectId, fresh: true, ...(model ? { model } : {}),
          ...(typeof initialPrompt === 'string' ? { initialPrompt } : {}),
          environment: { AIO_BOT_API_URL: this.baseUrl!, AIO_BOT_CAPABILITY: workerToken },
        })
        if (this.sessions.get(session.id) !== session) {
          await this.operations.kill(receipt.terminalId).catch(() => false)
          return json(response, 410, { error: 'Bot session closed while creating the terminal' })
        }
        session.workers.add(receipt.terminalId)
        this.workerOwners.set(receipt.terminalId, session)
        this.tokens.set(workerToken, { session, workerId: receipt.terminalId })
        this.enqueue(session, { type: 'terminal_created', terminalId: receipt.terminalId, agent, shell: receipt.shell, ...(model ? { model } : {}) })
        return json(response, 201, receipt)
      }
      const match = /^\/v1\/terminals\/([^/]+)(?:\/(input))?$/.exec(url.pathname)
      if (match && !session.workers.has(match[1])) return json(response, 404, { error: 'Terminal was not created by this Bot' })
      if (match && request.method === 'POST' && match[2] === 'input') {
        const data = await body(request)
        if (typeof data.data !== 'string' || data.data.length > 64 * 1024) throw new TypeError('Invalid terminal input')
        await this.operations.submit(match[1], data.data)
        return json(response, 200, { ok: true })
      }
      if (match && request.method === 'DELETE' && !match[2]) {
        const killed = await this.operations.kill(match[1])
        session.workers.delete(match[1])
        this.workerOwners.delete(match[1])
        for (const [token, owner] of this.tokens) if (owner.workerId === match[1]) this.tokens.delete(token)
        return json(response, 200, { killed })
      }
      if (request.method === 'POST' && url.pathname === '/v1/events') {
        const data = await body(request)
        this.enqueue(session, { type: 'agent_event', ...(authorization.workerId ? { terminalId: authorization.workerId } : {}), event: data })
        return json(response, 202, { accepted: true })
      }
      return json(response, 404, { error: 'Unknown Bot control route' })
    } catch (error) {
      return json(response, error instanceof SyntaxError || error instanceof TypeError ? 400 : 500, { error: message(error) })
    }
  }

  private enqueue(session: BotSession, event: Record<string, unknown>): void {
    session.events.push(event)
    if (session.events.length > 256) session.events.splice(0, session.events.length - 256)
    for (const wake of session.waiters) wake()
    session.waiters.clear()
  }
}
