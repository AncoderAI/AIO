import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createFeishuTransport, type FeishuMessage } from '../../research/tauri-spike/integrations/feishu/feishu-transport'
import { decodeFrame, encodeFrame } from '../../research/tauri-spike/integrations/feishu/feishu-transport-frame'

class Socket {
  static instances: Socket[] = []
  constructor(readonly url: string) {
    Socket.instances.push(this)
  }
  send = vi.fn<(bytes: Uint8Array) => void>()
  close = vi.fn()
  onopen!: () => void
  onclose!: () => void
  onmessage!: (event: { data: ArrayBuffer }) => Promise<void>
  receive(bytes: Uint8Array) {
    return this.onmessage({ data: Uint8Array.from(bytes).buffer })
  }
  sent(index: number) {
    return decodeFrame(Uint8Array.from(this.send.mock.calls[index][0]).buffer)
  }
}

const endpoint = { code: 0, data: { URL: 'wss://example.invalid/ws?service_id=7', ClientConfig: { PingInterval: 2, ReconnectInterval: 1, ReconnectNonce: 0 } } }
const response = (value: unknown) => ({ ok: true, json: async () => value })
const fetchMock = vi.fn()
const onMessage = vi.fn<(message: FeishuMessage) => Promise<void>>()
const onStatus = vi.fn()
let transport: ReturnType<typeof createFeishuTransport>
let ws: Socket

beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  Socket.instances = []
  vi.stubGlobal('WebSocket', Socket)
  vi.stubGlobal('fetch', fetchMock.mockResolvedValue(response(endpoint)))
  onMessage.mockResolvedValue(undefined)
  transport = createFeishuTransport({ appId: 'app', appSecret: 'secret', onMessage, onStatus })
  transport.start()
  await vi.advanceTimersByTimeAsync(0)
  ws = Socket.instances[0]
  ws.onopen()
})
afterEach(() => {
  transport.stop()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function event() {
  return {
    schema: '2.0',
    header: { app_id: 'app', event_type: 'im.message.receive_v1', tenant_key: 'tenant', event_id: 'evt' },
    event: {
      sender: { sender_type: 'user', tenant_key: 'tenant', sender_id: { open_id: 'user' } },
      message: { message_type: 'text', chat_type: 'p2p', chat_id: 'chat', message_id: 'msg', create_time: '1760000000123', content: JSON.stringify({ text: '你好' }) },
    },
  }
}
function packet(payload: Uint8Array = Buffer.from(JSON.stringify(event())), seq = 0, sum = 1, trace?: string) {
  return encodeFrame({
    seq: 13,
    log: 99,
    service: 7,
    method: 1,
    headers: Object.entries({ type: 'event', message_id: 'wire', ...(trace ? { trace_id: trace } : {}), sum: String(sum), seq: String(seq) }).map(([key, value]) => ({ key, value })),
    payload,
  })
}
function ack(index: number) {
  const frame = ws.sent(index)
  expect(String(frame.log)).toBe('99')
  expect(String(frame.seq)).toBe('13')
  expect(frame.headers.at(-1)?.key).toBe('biz_rt')
  return JSON.parse(new TextDecoder().decode(frame.payload)).code
}

it('discovers the endpoint, sends the SDK ping and reconnects only once on silence', async () => {
  expect(fetchMock.mock.calls[0][0]).toBe('https://open.feishu.cn/callback/ws/endpoint')
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ AppID: 'app', AppSecret: 'secret' })
  expect(Buffer.from(ws.send.mock.calls[0][0]).toString('hex')).toBe('08001000180720002a0c0a0474797065120470696e67')
  await ws.receive(encodeFrame({ seq: 0, log: 0, method: 0, service: 7, headers: [{ key: 'type', value: 'pong' }], payload: Buffer.from('{"PingInterval":1}') }))
  await vi.advanceTimersByTimeAsync(1000)
  expect(ws.send).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(2000)
  ws.onclose()
  expect(Socket.instances).toHaveLength(2)
  expect(ws.close).toHaveBeenCalledOnce()
  transport.stop()
  await ws.receive(packet())
  await vi.advanceTimersByTimeAsync(60000)
  expect(onMessage).not.toHaveBeenCalled()
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it('assembles out-of-order duplicate fragments across a UTF-8 boundary before ACK', async () => {
  const bytes = Buffer.from(JSON.stringify(event()))
  const cut = bytes.indexOf('你') + 1
  await ws.receive(packet(bytes, 3, 2))
  await ws.receive(packet(bytes.subarray(cut), 1, 2))
  await ws.receive(packet(bytes.subarray(cut), 1, 2))
  expect(ws.send).toHaveBeenCalledTimes(1)
  await ws.receive(packet(bytes.subarray(0, cut), 0, 2))
  expect(onMessage).toHaveBeenCalledWith({ tenant: 'tenant', openId: 'user', chatId: 'chat', messageId: 'msg', eventId: 'evt', createdAt: 1760000000123, text: '你好' })
  expect(ack(1)).toBe(200)
})

it('filters unrelated, malformed and untrusted events', async () => {
  await ws.receive(Uint8Array.of(255))
  await ws.receive(packet(Buffer.from('{')))
  for (const change of [
    (e: ReturnType<typeof event>) => {
      e.header.app_id = 'other'
    },
    (e: ReturnType<typeof event>) => {
      e.header.event_type = 'unknown'
    },
    (e: ReturnType<typeof event>) => {
      e.event.sender.sender_type = 'app'
    },
    (e: ReturnType<typeof event>) => {
      e.event.sender.tenant_key = 'other'
    },
    (e: ReturnType<typeof event>) => {
      e.event.sender.sender_id.open_id = ''
    },
    (e: ReturnType<typeof event>) => {
      e.event.message.chat_type = 'group'
    },
    (e: ReturnType<typeof event>) => {
      e.event.message.message_type = 'image'
    },
    (e: ReturnType<typeof event>) => {
      e.event.message.create_time = '123'
    },
  ]) {
    const e = event()
    change(e)
    await ws.receive(packet(Buffer.from(JSON.stringify(e))))
  }
  expect(onMessage).not.toHaveBeenCalled()
  expect(ws.send).toHaveBeenCalledTimes(9)
})

it('shares in-flight failures, permits retry and deduplicates by either ID across reconnects', async () => {
  onMessage.mockRejectedValueOnce(new Error('secret'))
  const both = Promise.all([ws.receive(packet()), ws.receive(packet())])
  await both
  expect([ack(1), ack(2)]).toEqual([500, 500])
  await ws.receive(packet())
  expect(ack(3)).toBe(200)
  ws.onclose()
  await vi.advanceTimersByTimeAsync(1000)
  ws = Socket.instances[1]
  ws.onopen()
  const a = event()
  a.header.event_id = 'new'
  const b = event()
  b.event.message.message_id = 'new'
  for (const e of [a, b]) await ws.receive(packet(Buffer.from(JSON.stringify(e))))
  expect(onMessage).toHaveBeenCalledTimes(2)
  expect([ack(1), ack(2)]).toEqual([200, 200])
})

it('uses the cached token for chat text, suppresses API details and never retries a send', async () => {
  fetchMock
    .mockResolvedValueOnce(response({ code: 0, tenant_access_token: 'token', expire: 7200 }))
    .mockResolvedValueOnce(response({ code: 0 }))
    .mockResolvedValueOnce(response({ code: 1, msg: 'secret' }))
  await transport.send('chat', '你好')
  const [url, options] = fetchMock.mock.calls[2]
  expect(url).toBe('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id')
  expect(options.headers.Authorization).toBe('Bearer token')
  expect(JSON.parse(options.body)).toEqual({ receive_id: 'chat', msg_type: 'text', content: '{"text":"你好"}' })
  await expect(transport.send('chat', 'again')).rejects.toThrow('飞书消息发送失败')
  expect(fetchMock).toHaveBeenCalledTimes(4)
  expect(JSON.stringify(onStatus.mock.calls)).not.toContain('secret')
})

it('cancels pending token retrieval on stop', async () => {
  fetchMock.mockResolvedValueOnce(response({ code: 0, tenant_access_token: 'token', expire: 7200 }))
  const send = transport.send('chat', 'hello')
  transport.stop()
  await expect(send).rejects.toThrow()
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it('does not write diagnostics or late ACKs when stopped during delivery', async () => {
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  try {
    const delivery = ws.receive(packet())
    transport.stop()
    await delivery
    expect(ws.send).toHaveBeenCalledTimes(1)
    expect(stdout).not.toHaveBeenCalled()
  } finally {
    stdout.mockRestore()
  }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept
    reject = fail
  })
  return { promise, resolve, reject }
}

async function reconnect() {
  ws.onclose()
  await vi.advanceTimersByTimeAsync(1000)
  ws = Socket.instances[Socket.instances.length - 1]
  ws.onopen()
}

it('ACKs duplicate deliveries before a slow reply HTTP receipt and surfaces a late failure once', async () => {
  const receipt = deferred<ReturnType<typeof response>>()
  fetchMock.mockResolvedValueOnce(response({ code: 0, tenant_access_token: 'token', expire: 7200 })).mockReturnValueOnce(receipt.promise)
  onMessage.mockImplementationOnce(() => transport.send('chat', 'hello'))
  void ws.receive(packet())
  void ws.receive(packet())
  await vi.advanceTimersByTimeAsync(0)
  expect(fetchMock).toHaveBeenCalledTimes(3)
  expect(onMessage).toHaveBeenCalledOnce()
  expect(ws.send).toHaveBeenCalledTimes(3)
  expect([ack(1), ack(2)]).toEqual([200, 200])
  receipt.reject(new Error('secret'))
  await vi.advanceTimersByTimeAsync(0)
  expect(onStatus.mock.calls.filter(([status]) => status.includes('失败'))).toHaveLength(1)
  expect(JSON.stringify(onStatus.mock.calls)).not.toContain('secret')
  expect(ws.send).toHaveBeenCalledTimes(3)
  await ws.receive(packet())
  expect(onMessage).toHaveBeenCalledTimes(2)
})

it('keeps slow work deduplicated across reconnects and prevents stale replies', async () => {
  const gate = deferred<void>()
  onMessage.mockImplementationOnce(async () => {
    await gate.promise
    await transport.send('chat', 'stale')
  })
  const old = ws
  void ws.receive(packet())
  await reconnect()
  void ws.receive(packet())
  await vi.advanceTimersByTimeAsync(0)
  expect(onMessage).toHaveBeenCalledOnce()
  expect(ws.send).toHaveBeenCalledTimes(2)
  expect(ack(1)).toBe(200)
  gate.resolve()
  await vi.advanceTimersByTimeAsync(0)
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(old.send).toHaveBeenCalledOnce()
  expect(ws.send).toHaveBeenCalledTimes(2)
})

it('resumes matching traced fragments after reconnect without mixing traces', async () => {
  const bytes = Buffer.from(JSON.stringify(event()))
  await ws.receive(packet(bytes.subarray(0, 10), 0, 2, 'a'))
  await reconnect()
  await ws.receive(packet(bytes.subarray(10), 1, 2, 'b'))
  expect(onMessage).not.toHaveBeenCalled()
  await ws.receive(packet(bytes.subarray(10), 1, 2, 'a'))
  expect(onMessage).toHaveBeenCalledOnce()
  expect(ack(1)).toBe(200)
})

it('accepts complete retransmission with the same wire ID and a new trace', async () => {
  await ws.receive(packet(Buffer.from('bad'), 0, 2, 'old'))
  await ws.receive(packet(undefined, 0, 1, 'new'))
  expect(onMessage).toHaveBeenCalledOnce()
})

it('rejects conflicting, expired, oversized and cross-socket anonymous fragments', async () => {
  const bytes = Buffer.from(JSON.stringify(event()))
  const first = bytes.subarray(0, 10)
  const last = bytes.subarray(10)
  await ws.receive(packet(first, 0, 2))
  await reconnect()
  await ws.receive(packet(last, 1, 2))
  await ws.receive(packet(first, 0, 2, 'conflict'))
  await ws.receive(packet(Buffer.from('bad'), 0, 2, 'conflict'))
  await ws.receive(packet(last, 1, 2, 'conflict'))
  await ws.receive(packet(Buffer.alloc(1024 * 1024, 32), 0, 2, 'big'))
  await ws.receive(packet(bytes, 1, 2, 'big'))
  await ws.receive(packet(first, 0, 2, 'expired'))
  vi.setSystemTime(Date.now() + 30000)
  await ws.receive(packet(last, 1, 2, 'expired'))
  expect(onMessage).not.toHaveBeenCalled()
})

it('honors a finite pong reconnect budget across unsuccessful opens', async () => {
  await ws.receive(encodeFrame({ seq: 0, log: 0, method: 0, service: 7, headers: [{ key: 'type', value: 'pong' }], payload: Buffer.from('{"ReconnectCount":1}') }))
  await reconnect()
  ws.onclose()
  await vi.advanceTimersByTimeAsync(60000)
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(onStatus).toHaveBeenLastCalledWith(expect.stringContaining('失败'))
})

it('does not reconnect when endpoint disables retries', async () => {
  fetchMock.mockResolvedValueOnce(response({ code: 0, data: { ...endpoint.data, ClientConfig: { ReconnectCount: 0 } } }))
  await reconnect()
  ws.onclose()
  await vi.advanceTimersByTimeAsync(60000)
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(onStatus).toHaveBeenLastCalledWith('重连失败')
})

it('aborts token retrieval for a disconnected delivery even if HTTP resolves later', async () => {
  const token = deferred<ReturnType<typeof response>>()
  fetchMock.mockReturnValueOnce(token.promise)
  onMessage.mockImplementationOnce(() => transport.send('chat', 'old'))
  void ws.receive(packet())
  await vi.advanceTimersByTimeAsync(0)
  expect(ack(1)).toBe(200)
  await reconnect()
  expect(fetchMock.mock.calls[1][1].signal.aborted).toBe(true)
  token.resolve(response({ code: 0, tenant_access_token: 'late', expire: 7200 }))
  await vi.advanceTimersByTimeAsync(0)
  expect(fetchMock).toHaveBeenCalledTimes(3)
  expect(onStatus).toHaveBeenLastCalledWith('已连接')
})
