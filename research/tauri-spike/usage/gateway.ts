import { channel } from 'node:diagnostics_channel'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { UsageApp, UsageMeasurement } from '../../../src/types/usage'
import { recordUsage, usageLabel } from './capture'

const jsonLimit = 1024 * 1024
const eventLimit = 128 * 1024
const agents: Record<UsageApp, RegExp> = {
  claude: /^(?:claude|claude-cli|claude-code)(?:[ /]|$)/i,
  codex: /^(?:codex|codex_cli_rs|codex-cli|codex_vscode)(?:[ /]|$)/i,
  pi: /^(?:pi|pi-coding-agent)(?:[ /]|$)/i,
  omp: /^(?:omp|oh-my-pi)(?:[ /]|$)/i,
  'grok-build': /^grok-build(?:[ /]|$)/i,
}

function identify(request: IncomingMessage): UsageApp | undefined {
  const headers = request.headers
  const matches = new Set<UsageApp>()
  for (const value of [headers['x-aio-agent'], headers['x-aio-agent-id'], headers.originator, headers['user-agent']]) {
    if (typeof value !== 'string') continue
    for (const app of Object.keys(agents) as UsageApp[]) {
      if (agents[app].test(value)) matches.add(app)
    }
  }
  return matches.size === 1 ? [...matches][0] : undefined
}

const diagnostics = channel('aio.gateway.usage')
const observerLimit = 64
const writeLimit = 512

function report(reason: 'observer-limit' | 'write-limit' | 'write-failed') {
  diagnostics.publish({ reason })
}

// Keep only metadata between SSE frames. OpenAI input totals include cache,
// whereas Messages reports uncached input separately.
class ResponseUsage {
  private id?: string
  private model?: string
  private input?: number
  private output?: number
  private read = 0
  private write = 0
  private complete = false
  private pending = Buffer.alloc(4096)
  private bytes = 0
  private lineStart = 0

  constructor(private path: string, private stream: boolean) {}

  private parse(data: string) {
    if (this.stream && data === '[DONE]') {
      if (this.path === '/v1/chat/completions') this.complete = true
      return
    }
    const event = JSON.parse(data)
    if (event.error || ['error', 'response.failed', 'response.incomplete', 'response.cancelled'].includes(event.type)
      || (Array.isArray(event.choices) && event.choices.some((choice: { finish_reason?: string }) => choice.finish_reason === 'error'))) {
      throw new Error('Failed response')
    }
    if (this.path === '/v1/messages' && event.type === 'message_stop') this.complete = true
    const body = event.response ?? event.message ?? event
    if (body.error || (body.status && body.status !== 'completed' && body.status !== 'in_progress' && body.status !== 'queued')) {
      throw new Error('Failed response')
    }
    if (this.path === '/v1/responses' && event.type === 'response.completed' && body.status === 'completed') this.complete = true
    if (!this.stream) this.complete = !body.status || body.status === 'completed'
    if (this.path === '/v1/responses' && this.stream && event.type !== 'response.completed') return
    const id = usageLabel(body.id)
    if (id && this.id && id !== this.id) throw new Error('Ambiguous response')
    this.id ??= id
    this.model ??= usageLabel(body.model, true)
    const usage = body.usage
    if (!usage) return
    const details = usage.input_tokens_details ?? usage.prompt_tokens_details
    this.input = usage.input_tokens ?? usage.prompt_tokens ?? this.input
    this.output = usage.output_tokens ?? usage.completion_tokens ?? this.output
    this.read = usage.cache_read_input_tokens ?? details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens ?? this.read
    this.write = usage.cache_creation_input_tokens ?? details?.cache_write_tokens ?? this.write
    for (const count of [this.input, this.output, this.read, this.write]) {
      if (count !== undefined && (!Number.isSafeInteger(count) || count < 0)) throw new Error('Invalid token count')
    }
  }

  private frame() {
    const lines = this.pending.toString('utf8', 0, this.bytes).split(/\r?\n/)
    const data = []
    for (const line of lines) {
      if (line.startsWith('event:') && line.slice(6).trim() === 'error') throw new Error('Stream error')
      if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
    }
    if (data.length) this.parse(data.join('\n').trim())
  }

  push(chunk: Uint8Array) {
    const limit = this.stream ? eventLimit : jsonLimit
    for (let start = 0; start < chunk.length;) {
      const newline = this.stream ? chunk.indexOf(10, start) : -1
      const end = newline < 0 ? chunk.length : newline + 1
      const size = this.bytes + end - start
      if (size > limit) throw new Error('Oversized usage frame')
      if (size > this.pending.length) {
        const next = Buffer.alloc(Math.min(limit, Math.max(size, this.pending.length * 2)))
        this.pending.copy(next, 0, 0, this.bytes)
        this.pending = next
      }
      this.pending.set(chunk.subarray(start, end), this.bytes)
      this.bytes = size
      if (newline < 0) return
      const length = size - this.lineStart
      if (length === 1 || (length === 2 && this.pending[this.lineStart] === 13)) {
        this.frame()
        this.pending.fill(0, 0, size)
        this.bytes = 0
      }
      this.lineStart = this.bytes
      start = end
    }
  }

  finish(app: UsageApp): UsageMeasurement | undefined {
    if (!this.stream) this.parse(this.pending.toString('utf8', 0, this.bytes))
    else if (this.bytes) return
    if (!this.complete || !this.id || !this.model || this.input == null || this.output == null) return
    return {
      source: 'gateway', app, provider: 'magpie', id: this.id, model: this.model, timestamp: Date.now(),
      inputTokens: this.path === '/v1/messages' ? this.input : this.input - this.read - this.write,
      outputTokens: this.output, cacheReadTokens: this.read, cacheWriteTokens: this.write,
    }
  }
}

export function observeGateway(profile: string) {
  const requests = channel('http.server.request.start')
  const recent = new Set<string>()
  let active = 0
  // Keep only measurements in the backlog. A single writer preserves JSONL order.
  const pending = new Map<string, UsageMeasurement>()
  async function drain() {
    for (const [key, row] of pending) {
      try {
        await recordUsage(profile, row)
        if (recent.size >= 2048) recent.delete(recent.values().next().value!)
        recent.add(key)
      } catch {
        report('write-failed')
      } finally {
        pending.delete(key)
      }
    }
  }

  function observe(value: unknown) {
    try {
      const { request, response } = value as { request: IncomingMessage; response: ServerResponse }
      const path = request.url?.split('?', 1)[0]
      if (request.method !== 'POST' || !path || !['/v1/messages', '/v1/chat/completions', '/v1/responses'].includes(path)) return
      const app = identify(request)
      if (!app) return
      if (active >= observerLimit) return report('observer-limit')
      let parser: ResponseUsage | undefined
      let disabled = false
      response.once('close', () => {
        active--
        parser = undefined
      })
      active++
      // writeHead(headers) bypasses Node's getHeader cache. Do not change
      // headers, consume the request, add flushes or intercept drain.
      const head = response.writeHead
      response.writeHead = function (this: ServerResponse, ...args: unknown[]) {
        const result = Reflect.apply(head, this, args)
        try {
          const headers = args[typeof args[1] === 'string' ? 2 : 1] as Record<string, string> | undefined
          const type = String(headers?.['content-type'] ?? headers?.['Content-Type'] ?? this.getHeader('content-type')).split(';')[0].trim().toLowerCase()
          if (!disabled && this.statusCode >= 200 && this.statusCode < 300 && (type === 'application/json' || type === 'text/event-stream')) {
            parser = new ResponseUsage(path, type === 'text/event-stream')
          }
        } catch { disabled = true }
        return result
      } as typeof head
      for (const method of ['write', 'end'] as const) {
        const original = response[method]
        Object.defineProperty(response, method, { configurable: true, writable: true, value(this: ServerResponse, ...args: unknown[]) {
          const result = Reflect.apply(original, this, args)
          try {
            const [chunk, encoding] = args
            if (parser && typeof chunk === 'string') {
              if (chunk.length > jsonLimit) throw new Error('Oversized chunk')
              parser.push(Buffer.from(chunk, typeof encoding === 'string' ? encoding as BufferEncoding : undefined))
            } else if (parser && chunk instanceof Uint8Array) parser.push(chunk)
          } catch {
            disabled = true
            parser = undefined
          }
          return result
        } })
      }
      response.once('finish', () => {
        try {
          if (disabled || request.aborted) return
          const row = parser?.finish(app)
          if (!row) return
          const key = `${app}:${row.id}`
          if (recent.has(key) || pending.has(key)) return
          if (pending.size >= writeLimit) return report('write-limit')
          pending.set(key, row)
          if (pending.size === 1) void drain()
        } catch { /* Metering is optional. */ }
      })
    } catch { /* Exceptions in diagnostics subscribers can terminate Node. */ }
  }
  requests.subscribe(observe)
  return () => requests.unsubscribe(observe)
}
