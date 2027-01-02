import { timingSafeEqual } from 'node:crypto'
import { watch } from 'node:fs'
import { appendFile, mkdir, readFile, stat, truncate } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { basename, dirname } from 'node:path'
import { Readable } from 'node:stream'

import { upstreamRequest, type GatewayProtocolUpstream } from './gateway-protocol'

const requestLimit = 8 * 1024 * 1024
const traceLimit = 4 * 1024 * 1024
const traceEntries = 500
const deniedHeaders = new Set([
  'connection', 'content-encoding', 'content-length', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'set-cookie', 'te', 'trailer', 'transfer-encoding', 'upgrade',
])

interface Candidate { provider: string; model: string }
interface RuntimeUpstream extends GatewayProtocolUpstream {
  id: string
  apiKeyEnv?: string
  models?: string[]
}
interface Defaults { sink?: boolean; firstToken?: number; patience?: number }
interface RuntimeConfig {
  token?: string
  tokenEnv?: string
  port?: number
  strategy?: 'order' | 'rotate'
  groupDefaults?: Defaults
  upstreams: RuntimeUpstream[]
  routes: Record<string, Candidate[]>
}
interface Attempt {
  seq: number
  routeId: number
  at: string
  model: string
  dialect: string
  provider: string
  candidateModel: string
  attempt: number
  outcome: string
  error?: string
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function validateConfig(value: unknown): RuntimeConfig {
  if (!record(value) || !Array.isArray(value.upstreams) || !record(value.routes)) {
    throw new TypeError('Gateway config requires upstreams and routes')
  }
  const upstreams = value.upstreams.map((row, index): RuntimeUpstream => {
    if (!record(row) || typeof row.id !== 'string' || typeof row.baseURL !== 'string') {
      throw new TypeError(`Invalid gateway upstream at index ${index}`)
    }
    const parsed = new URL(row.baseURL)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new TypeError(`Invalid gateway upstream URL at index ${index}`)
    }
    const driver = row.driver
    if (driver !== undefined && driver !== 'openai-compatible' && driver !== 'anthropic-compatible') {
      throw new TypeError(`Invalid gateway driver at index ${index}`)
    }
    return {
      id: row.id,
      baseURL: row.baseURL,
      ...(typeof driver === 'string' ? { driver } : {}),
      ...(typeof row.openaiBaseURL === 'string' ? { openaiBaseURL: row.openaiBaseURL } : {}),
      ...(typeof row.apiKeyEnv === 'string' ? { apiKeyEnv: row.apiKeyEnv } : {}),
      ...(Array.isArray(row.models) ? { models: row.models.filter((model): model is string => typeof model === 'string') } : {}),
    }
  })
  const ids = new Set(upstreams.map(({ id }) => id))
  const routes = Object.assign(Object.create(null) as Record<string, Candidate[]>, Object.fromEntries(Object.entries(value.routes).map(([name, rows]) => {
    if (!name || !Array.isArray(rows) || !rows.length) throw new TypeError(`Invalid gateway route ${name}`)
    const candidates = rows.map((row): Candidate => {
      if (!record(row) || typeof row.provider !== 'string' || !ids.has(row.provider) || typeof row.model !== 'string') {
        throw new TypeError(`Invalid candidate in route ${name}`)
      }
      return { provider: row.provider, model: row.model }
    })
    return [name, candidates]
  })))
  const defaults = record(value.groupDefaults) ? value.groupDefaults : {}
  return {
    ...(typeof value.token === 'string' ? { token: value.token } : {}),
    ...(typeof value.tokenEnv === 'string' ? { tokenEnv: value.tokenEnv } : {}),
    ...(Number.isSafeInteger(value.port) ? { port: value.port as number } : {}),
    ...(value.strategy === 'rotate' ? { strategy: 'rotate' as const } : { strategy: 'order' as const }),
    groupDefaults: {
      ...(typeof defaults.sink === 'boolean' ? { sink: defaults.sink } : {}),
      ...(Number.isSafeInteger(defaults.firstToken) ? { firstToken: defaults.firstToken as number } : {}),
      ...(Number.isSafeInteger(defaults.patience) ? { patience: defaults.patience as number } : {}),
    },
    upstreams,
    routes,
  }
}

async function loadConfig(file: string): Promise<RuntimeConfig> {
  const info = await stat(file)
  if (info.size > 1024 * 1024) throw new Error('Gateway config is too large')
  return validateConfig(JSON.parse(await readFile(file, 'utf8')))
}

function authorized(authorization: string | undefined, apiKey: string | undefined, token: string): boolean {
  const expected = Buffer.from(token)
  const values = [authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined, apiKey]
  return values.some((value) => {
    if (!value) return false
    const actual = Buffer.from(value)
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  })
}

function isLoopback(address?: string): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

async function jsonBody(request: IncomingMessage) {
  const declared = Number(request.headers['content-length'])
  if (Number.isFinite(declared) && declared > requestLimit) throw new HttpError(413, 'Gateway request body is too large')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > requestLimit) throw new HttpError(413, 'Gateway request body is too large')
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown }
  catch { throw new HttpError(400, 'Gateway request body is invalid JSON') }
}

function sendJson(response: ServerResponse, status: number, value: unknown) {
  const body = JSON.stringify(value)
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  response.end(body)
}

function publicError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/[\r\n\t]+/g, ' ').slice(0, 500)
}

function dialect(path: string) {
  if (path === '/v1/messages') return 'anthropic-messages'
  if (path === '/v1/responses') return 'openai-responses'
  if (path === '/v1/chat/completions') return 'openai-chat'
  return undefined
}

function traceWriter(file?: string) {
  let sequence = 0
  let routeSequence = 0
  let writing = Promise.resolve()
  const initialize = async () => {
    if (!file) return
    await mkdir(dirname(file), { recursive: true })
    try {
      const lines = (await readFile(file, 'utf8')).split(/\r?\n/).filter(Boolean).slice(-traceEntries)
      sequence = lines.reduce((max, line) => {
        try { return Math.max(max, Number(JSON.parse(line).seq) || 0) } catch { return max }
      }, 0)
      routeSequence = lines.reduce((max, line) => {
        try { return Math.max(max, Number(JSON.parse(line).routeId) || 0) } catch { return max }
      }, 0)
    } catch { /* A missing or malformed trace starts at zero without rewriting it. */ }
  }
  const ready = initialize()
  const write = (entry: Omit<Attempt, 'seq' | 'at'>) => {
    if (!file) return Promise.resolve()
    writing = writing.then(async () => {
      await ready
      const row: Attempt = { seq: ++sequence, at: new Date().toISOString(), ...entry }
      const line = `${JSON.stringify(row).slice(0, 4096)}\n`
      const info = await stat(file).catch(() => undefined)
      if (info && info.size + Buffer.byteLength(line) > traceLimit) {
        const lines = (await readFile(file, 'utf8')).split(/\r?\n/).filter(Boolean).slice(-Math.floor(traceEntries / 2))
        await truncate(file, 0)
        if (lines.length) await appendFile(file, `${lines.join('\n')}\n`)
      }
      await appendFile(file, line)
    }).catch(() => undefined)
    return writing
  }
  return {
    write,
    nextRouteId: async () => { await ready; return ++routeSequence },
    flush: () => writing.then(() => ready),
  }
}

function candidateKey(candidate: Candidate) {
  return `${candidate.provider}\0${candidate.model}`
}

function streamWithFirst(first: Uint8Array, reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal) {
  let firstPending = first.length > 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (firstPending) {
        firstPending = false
        controller.enqueue(first)
        return
      }
      try {
        if (signal.aborted) throw signal.reason
        const next = await reader.read()
        if (next.done) controller.close()
        else controller.enqueue(next.value)
      } catch (error) { controller.error(error) }
    },
    cancel(reason) { return reader.cancel(reason) },
  })
}

async function firstChunk(response: Response, timeoutSeconds: number, signal: AbortSignal): Promise<Response> {
  if (!response.body || timeoutSeconds <= 0) return response
  const reader = response.body.getReader()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Timed out waiting for the first response token')), timeoutSeconds * 1000)
  })
  try {
    const result = await Promise.race([reader.read(), timeout])
    return new Response(result.done ? null : streamWithFirst(result.value, reader, signal), response)
  } catch (error) {
    await reader.cancel(error).catch(() => undefined)
    throw error
  } finally { clearTimeout(timer) }
}

function responseHeaders(headers: Headers) {
  return Object.fromEntries([...headers.entries()].filter(([name]) => !deniedHeaders.has(name.toLowerCase())))
}

export async function runGateway(options: { config: string; trace?: string; watch?: boolean; env?: NodeJS.ProcessEnv } ) {
  const env = options.env ?? process.env
  let config = await loadConfig(options.config)
  const token = env[config.tokenEnv ?? 'AIO_GATEWAY_TOKEN'] ?? config.token
  if (!token || token.length < 16) throw new Error('Gateway caller token is unavailable')
  const trace = traceWriter(options.trace)
  const rotations = new Map<string, number>()
  let stopped = false
  let reloadTimer: ReturnType<typeof setTimeout> | undefined
  const configName = basename(options.config)
  const watcher = options.watch ? watch(dirname(options.config), (_event, filename) => {
    if (filename !== null && String(filename) !== configName) return
    clearTimeout(reloadTimer)
    reloadTimer = setTimeout(() => { void loadConfig(options.config).then((next) => { config = next }, () => undefined) }, 50)
  }) : undefined

  const server = createServer(async (request, response) => {
    const controller = new AbortController()
    const abort = () => controller.abort(new Error('Gateway client disconnected'))
    let selectedCleanup: (() => void) | undefined
    request.once('aborted', abort)
    response.once('close', () => { if (!response.writableEnded) abort() })
    try {
      if (!isLoopback(request.socket.remoteAddress)) throw new HttpError(403, 'Loopback client required')
      if (!authorized(request.headers.authorization, typeof request.headers['x-api-key'] === 'string' ? request.headers['x-api-key'] : undefined, token)) {
        throw new HttpError(401, 'Gateway token required')
      }
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/v1/models' && !url.search) {
        if (request.method !== 'GET') throw new HttpError(405, 'Model catalog requires GET')
        const ids = new Set([...Object.keys(config.routes), ...config.upstreams.flatMap(({ models = [] }) => models)])
        sendJson(response, 200, { object: 'list', data: [...ids].sort().map((id) => ({ id, object: 'model', created: 0, owned_by: 'aio' })) })
        return
      }
      const requestDialect = dialect(url.pathname)
      if (!requestDialect || (url.search && url.search !== '?beta=true')) throw new HttpError(404, 'Gateway endpoint not found')
      if (request.method !== 'POST') throw new HttpError(405, 'Gateway endpoint requires POST')
      if (!String(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) throw new HttpError(415, 'Gateway request must be JSON')
      const body = await jsonBody(request)
      if (!record(body) || typeof body.model !== 'string' || !body.model) throw new HttpError(400, 'Gateway request requires a model')
      const requestedModel = body.model
      // A catalog model is also callable without a named group. Explicit routes win.
      const candidates = Object.hasOwn(config.routes, requestedModel) ? config.routes[requestedModel]
        : config.upstreams.filter((entry) => entry.models?.includes(requestedModel))
          .map((entry) => ({ provider: entry.id, model: requestedModel }))
      if (!candidates?.length) throw new HttpError(404, 'Gateway model is not configured for this endpoint')
      const currentRoute = await trace.nextRouteId()
      const start = config.strategy === 'rotate' ? rotations.get(requestedModel) ?? 0 : 0
      if (config.strategy === 'rotate') rotations.set(requestedModel, (start + 1) % candidates.length)
      const ordered = candidates.map((_candidate, index) => candidates[(start + index) % candidates.length])
      const patience = config.groupDefaults?.patience ?? 0
      const deadline = Date.now() + Math.max(0, patience) * 1000
      const attempts = new Map<string, number>()
      const sunk = new Set<string>()
      let lastError: unknown = new Error('All gateway candidates failed')
      let selected: Response | undefined
      while (!selected && !controller.signal.aborted) {
        const currentOrder = [
          ...ordered.filter((candidate) => !sunk.has(candidateKey(candidate))),
          ...ordered.filter((candidate) => sunk.has(candidateKey(candidate))),
        ]
        for (const candidate of currentOrder) {
          for (let retry = 0; retry < 2; retry++) {
            const upstream = config.upstreams.find(({ id }) => id === candidate.provider)
            const attempt = attempts.get(candidateKey(candidate)) ?? 0
            attempts.set(candidateKey(candidate), attempt + 1)
            if (!upstream) continue
            const apiKey = upstream.apiKeyEnv ? env[upstream.apiKeyEnv] ?? '' : ''
            const candidateController = new AbortController()
            const abortCandidate = () => candidateController.abort(controller.signal.reason)
            controller.signal.addEventListener('abort', abortCandidate, { once: true })
            const firstTokenSeconds = config.groupDefaults?.firstToken ?? 0
            const firstTokenTimer = firstTokenSeconds > 0
              ? setTimeout(() => candidateController.abort(new Error('Timed out waiting for the first response token')), firstTokenSeconds * 1000)
              : undefined
            let rateLimited = false
            try {
              if (upstream.apiKeyEnv && !apiKey) throw new Error(`Credential is unavailable for ${upstream.id}`)
              const target = upstreamRequest(url.pathname, body, upstream, candidate.model, apiKey)
              const fetched = await fetch(target.url, {
                method: 'POST', headers: target.headers, body: JSON.stringify(target.body), signal: candidateController.signal,
                redirect: 'error',
              })
              if (!fetched.ok) {
                rateLimited = fetched.status === 429 && config.groupDefaults?.sink === true
                if (rateLimited) sunk.add(candidateKey(candidate))
                await fetched.body?.cancel().catch(() => undefined)
                throw new Error(`${upstream.id} answered HTTP ${fetched.status}`)
              }
              selected = await firstChunk(await target.adapt(fetched), firstTokenSeconds, candidateController.signal)
              clearTimeout(firstTokenTimer)
              selectedCleanup = () => {
                controller.signal.removeEventListener('abort', abortCandidate)
                candidateController.abort(new Error('Gateway response completed'))
              }
              await trace.write({ routeId: currentRoute, model: requestedModel, dialect: requestDialect, provider: candidate.provider, candidateModel: candidate.model, attempt, outcome: 'success' })
              break
            } catch (error) {
              clearTimeout(firstTokenTimer)
              controller.signal.removeEventListener('abort', abortCandidate)
              lastError = error
              await trace.write({ routeId: currentRoute, model: requestedModel, dialect: requestDialect, provider: candidate.provider, candidateModel: candidate.model, attempt, outcome: rateLimited || retry === 1 ? 'next' : 'retry', error: publicError(error) })
              if (controller.signal.aborted) break
              if (rateLimited) break
            }
          }
          if (selected || controller.signal.aborted) break
        }
        if (selected || controller.signal.aborted || patience <= 0 || Date.now() >= deadline) break
        await new Promise((resolve) => setTimeout(resolve, Math.min(250, Math.max(0, deadline - Date.now()))))
      }
      if (!selected) {
        await trace.write({ routeId: currentRoute, model: requestedModel, dialect: requestDialect, provider: '', candidateModel: '', attempt: 0, outcome: controller.signal.aborted ? 'cancelled' : 'exhausted', error: publicError(lastError) })
        throw lastError
      }
      response.writeHead(selected.status, responseHeaders(selected.headers))
      if (selected.body) await new Promise<void>((resolve, reject) => {
        const stream = Readable.fromWeb(selected.body as never)
        stream.once('error', reject)
        response.once('error', reject)
        response.once('finish', resolve)
        stream.pipe(response)
      })
      else response.end()
    } catch (error) {
      if (!response.headersSent) sendJson(response, error instanceof HttpError ? error.status : 502, { error: { message: publicError(error), type: error instanceof HttpError ? 'request_error' : 'upstream_error' } })
      else response.destroy(error instanceof Error ? error : undefined)
    } finally {
      selectedCleanup?.()
      request.removeListener('aborted', abort)
    }
  })
  const port = config.port ?? 3425
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Gateway listener did not return a TCP address')
  const close = async () => {
    if (stopped) return
    stopped = true
    clearTimeout(reloadTimer)
    watcher?.close()
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await trace.flush()
  }
  return { address: { host: '127.0.0.1', port: address.port, url: `http://127.0.0.1:${address.port}` }, close }
}

async function main() {
  const args = process.argv.slice(2)
  if (args[0] === 'gateway') args.shift()
  const value = (name: string) => {
    const index = args.indexOf(name)
    return index >= 0 ? args[index + 1] : undefined
  }
  const config = value('--config')
  if (!config) throw new Error('gateway requires --config <path>')
  const gateway = await runGateway({ config, trace: value('--routing-trace'), watch: args.includes('--watch-config') })
  process.stdout.write(`${JSON.stringify(gateway.address)}\n`)
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    void gateway.close().finally(() => process.exit(0))
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const parentPid = Number(process.env.AIO_GATEWAY_PARENT_PID)
  if (Number.isInteger(parentPid) && parentPid > 0 && parentPid <= 0x7fffffff) {
    setInterval(() => {
      try {
        process.kill(parentPid, 0)
      } catch (error) {
        // Permission errors do not mean the workbench has exited.
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') stop()
      }
    }, 2_000).unref()
  }
}

if (process.argv[1] && /gateway-runtime\.(?:[cm]?js|ts)$/.test(process.argv[1])) {
  void main().catch((error) => {
    process.stderr.write(`${publicError(error)}\n`)
    process.exitCode = 1
  })
}
