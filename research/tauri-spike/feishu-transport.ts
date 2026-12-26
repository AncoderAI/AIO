import { AsyncLocalStorage } from 'node:async_hooks'
import { createAssembler, decodeFrame, encodeFrame } from './feishu-transport-frame'

export type FeishuMessage = {
  tenant: string
  openId: string
  chatId: string
  messageId: string
  eventId: string
  createdAt: number
  text: string
}

type Options = {
  appId: string
  appSecret: string
  onMessage: (message: FeishuMessage) => Promise<void>
  onStatus: (status: string) => void
}

const decoder = new TextDecoder('utf-8', { fatal: true })
function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/\s/.test(value)
}

function parseMessage(bytes: Uint8Array, appId: string): FeishuMessage | undefined {
  const { schema, header, event } = JSON.parse(decoder.decode(bytes))
  const sender = event?.sender
  const msg = event?.message
  if (
    schema !== '2.0' ||
    header?.app_id !== appId ||
    header.event_type !== 'im.message.receive_v1' ||
    sender?.sender_type !== 'user' ||
    msg?.chat_type !== 'p2p' ||
    msg.message_type !== 'text' ||
    !identifier(header.tenant_key) ||
    sender.tenant_key !== header.tenant_key ||
    !identifier(header.event_id) ||
    !identifier(sender.sender_id?.open_id) ||
    !identifier(msg.chat_id) ||
    !identifier(msg.message_id) ||
    typeof msg.content !== 'string' ||
    !/^\d{13}$/.test(String(msg.create_time))
  )
    return
  const text = JSON.parse(msg.content)?.text
  if (typeof text !== 'string' || !text.trim()) return
  return {
    tenant: header.tenant_key,
    openId: sender.sender_id.open_id,
    chatId: msg.chat_id,
    messageId: msg.message_id,
    eventId: header.event_id,
    createdAt: Number(msg.create_time),
    text,
  }
}

async function post(path: string, body: object, signal: AbortSignal, token?: string) {
  const response = await fetch(`https://open.feishu.cn${path}`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    headers: {
      'Content-Type': 'application/json',
      locale: 'zh',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error('Feishu HTTP error')
  const result = await response.json()
  if (result.code !== 0) throw new Error('Feishu API error')
  return result
}

export function createFeishuTransport({ appId, appSecret, onMessage, onStatus }: Options) {
  let session: AbortController | undefined
  let socket: WebSocket | undefined
  let timer: NodeJS.Timeout | undefined
  let token: { value: string; expires: number } | undefined
  let pingMs = 120000
  let retryMs = 5000
  let jitterMs = 1000
  let attempts = 0
  let reconnectCount = -1
  let connection: AbortController | undefined
  const origin = new AsyncLocalStorage<AbortSignal>()
  let assemble = createAssembler()
  const seen = new Map<string, number>()
  const pending = new Map<string, Promise<void>>()

  function configure(config: Record<string, number>) {
    if (Number.isSafeInteger(config.ReconnectCount) && config.ReconnectCount >= -1) reconnectCount = config.ReconnectCount
    if (config.PingInterval > 0) pingMs = Math.min(600000, Math.max(1000, config.PingInterval * 1000))
    if (config.ReconnectInterval > 0) retryMs = Math.min(300000, Math.max(1000, config.ReconnectInterval * 1000))
    if (config.ReconnectNonce >= 0) jitterMs = Math.min(60000, config.ReconnectNonce * 1000)
  }

  async function deliver(message: FeishuMessage, signal: AbortSignal) {
    const keys = [JSON.stringify([message.tenant, 'event', message.eventId]), JSON.stringify([message.tenant, 'message', message.messageId])]
    const now = Date.now()
    for (const [key, expires] of seen) {
      if (expires > now) break
      seen.delete(key)
    }
    for (const key of keys) {
      if (seen.has(key)) return
      const active = pending.get(key)
      if (active) return active
    }
    if (pending.size >= 256) throw new Error('Feishu busy')
    // Share admission only. Keep both IDs reserved until the actual work settles.
    let task: Promise<void>
    try {
      task = origin.run(signal, onMessage, message)
    } catch (error) {
      task = Promise.reject(error)
    }
    const admission = Promise.race([task, Promise.resolve()])
    for (const key of keys) pending.set(key, admission)
    void task.then(
      () => {
        for (const key of keys) {
          pending.delete(key)
          seen.set(key, Date.now() + 3600000)
        }
        while (seen.size > 8192) seen.delete(seen.keys().next().value as string)
      },
      () => {
        for (const key of keys) pending.delete(key)
        if (!signal.aborted) onStatus('飞书消息处理失败')
      },
    )
    return admission
  }

  function disconnect() {
    clearTimeout(timer)
    const old = socket
    socket = undefined
    connection?.abort()
    connection = undefined
    old?.close()
  }

  function retry(signal: AbortSignal) {
    if (signal.aborted) return
    disconnect()
    if (reconnectCount >= 0 && attempts >= reconnectCount) {
      onStatus('重连失败')
      return
    }
    const delay = Math.min(300000, retryMs * 2 ** Math.min(attempts++, 6)) + Math.random() * jitterMs
    timer = setTimeout(() => void connect(signal), delay).unref()
    onStatus('重连中')
  }

  async function connect(signal: AbortSignal) {
    if (signal.aborted) return
    try {
      const { data } = await post('/callback/ws/endpoint', { AppID: appId, AppSecret: appSecret }, signal)
      if (signal.aborted) return
      const url = new URL(data.URL)
      const serviceId = url.searchParams.get('service_id')
      if (url.protocol !== 'wss:' || !serviceId || !/^\d+$/.test(serviceId) || Number(serviceId) > 2147483647) throw new Error('Invalid endpoint')
      configure(data.ClientConfig ?? {})
      const ws = new WebSocket(url.href)
      socket = ws
      ws.binaryType = 'arraybuffer'
      const current = new AbortController()
      connection = current
      const fail = () => {
        if (socket === ws) retry(signal)
      }
      const write = (data: Parameters<typeof encodeFrame>[0]) => {
        if (socket !== ws) return
        try {
          ws.send(Uint8Array.from(encodeFrame(data)))
        } catch {
          fail()
        }
      }
      let waiting = false
      function ping() {
        if (socket !== ws) return
        if (waiting) return fail()
        waiting = true
        timer = setTimeout(ping, pingMs).unref()
        write({
          seq: 0,
          log: 0,
          service: Number(serviceId),
          method: 0,
          headers: [{ key: 'type', value: 'ping' }],
        })
      }
      timer = setTimeout(fail, 15000).unref()
      ws.onclose = ws.onerror = fail
      ws.onopen = () => {
        if (socket !== ws) return
        clearTimeout(timer)
        ping()
        if (socket === ws) onStatus('已连接')
      }
      ws.onmessage = async ({ data }) => {
        if (socket !== ws || !(data instanceof ArrayBuffer) || data.byteLength > 2 * 1024 * 1024) return
        try {
          const frame = decodeFrame(data)
          const headers = Object.fromEntries(frame.headers.map(({ key, value }) => [key, value]))
          if (Object.keys(headers).length !== frame.headers.length) return
          if (frame.method === 0 && headers.type === 'pong') {
            if (frame.payload?.length) configure(JSON.parse(decoder.decode(frame.payload)))
            waiting = false
            attempts = 0
            clearTimeout(timer)
            timer = setTimeout(ping, pingMs).unref()
            return
          }
          if (frame.method !== 1 || headers.type !== 'event' || !frame.payload) return
          const payload = assemble(headers, frame.payload, current.signal)
          if (!payload) return
          const start = Date.now()
          const message = parseMessage(payload, appId)
          waiting = false
          attempts = 0
          let code = 200
          if (message) {
            try {
              await deliver(message, current.signal)
            } catch {
              code = 500
            }
          }
          write({
            ...frame,
            headers: [...frame.headers, { key: 'biz_rt', value: String(Math.max(0, Date.now() - start)) }],
            payload: Buffer.from(JSON.stringify({ code })),
          })
        } catch {
          // Discard malformed frames without exposing payloads to the sidecar protocol.
        }
      }
    } catch {
      retry(signal)
    }
  }

  return {
    start() {
      if (session) return
      session = new AbortController()
      attempts = 0
      reconnectCount = -1
      void connect(session.signal)
      onStatus('连接中')
    },
    stop() {
      if (!session) return
      session.abort()
      session = undefined
      token = undefined
      assemble = createAssembler()
      disconnect()
      onStatus('已停止')
    },
    async send(chatId: string, text: string): Promise<void> {
      const signal = origin.getStore() ?? session?.signal
      if (!signal || signal.aborted || !identifier(chatId) || !text.trim()) throw new Error('飞书不可发送')
      try {
        if (!token || token.expires <= Date.now()) {
          const result = await post('/open-apis/auth/v3/tenant_access_token/internal', { app_id: appId, app_secret: appSecret }, signal)
          signal.throwIfAborted()
          if (!identifier(result.tenant_access_token)) throw new Error('Invalid token')
          token = {
            value: result.tenant_access_token,
            expires: Date.now() + Math.max(0, (Number(result.expire) || 0) - 60) * 1000,
          }
        }
        await post(
          '/open-apis/im/v1/messages?receive_id_type=chat_id',
          {
            receive_id: chatId,
            msg_type: 'text',
            content: JSON.stringify({ text }),
          },
          signal,
          token.value,
        )
      } catch {
        if (!signal.aborted) token = undefined
        throw new Error('飞书消息发送失败')
      }
    },
  }
}
