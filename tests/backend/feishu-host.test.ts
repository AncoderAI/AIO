import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FeishuHost } from '../../research/tauri-spike/integrations/feishu/feishu-host'
import type { createFeishuTransport, FeishuMessage } from '../../research/tauri-spike/integrations/feishu/feishu-transport'
import type { HeadlessJob } from '../../src/types/api'

function setup() {
  const job: HeadlessJob = {
    id: 'one', projectId: 'project', pluginId: 'codex', status: 'running', text: 'private', startedAt: Date.now(),
  }
  const steer = vi.fn(async (_id: unknown, _text: unknown) => true)
  const offerBotInput = vi.fn((_id: string, _inputId: string, _text: string) => true)
  const blocked = vi.fn(() => false)
  const send = vi.fn(async (_chatId: string, _text: string) => {})
  const stop = vi.fn()
  let callbacks!: Parameters<typeof createFeishuTransport>[0]
  const host = new FeishuHost({ get: () => job, steer, offerBotInput }, options => {
    callbacks = options
    return { start: () => options.onStatus('connected'), stop, send }
  }, blocked)
  let seq = 0
  const message = (text: string, fields: Partial<FeishuMessage> = {}) => callbacks.onMessage({
    tenant: 'tenant', openId: 'open', chatId: 'chat', createdAt: Date.now(), text,
    eventId: `e${++seq}`, messageId: `m${seq}`, ...fields,
  })
  async function bind() {
    host.configure('app', 'secret')
    await message(`绑定 ${host.pair(job.id).code}`)
    host.confirm(host.status().pendingId!)
    send.mockClear()
  }
  return { host, job, steer, offerBotInput, blocked, send, stop, message, bind, connection: () => callbacks }
}

describe('Feishu desktop authorization', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('starts disabled, consumes the code once and requires desktop confirmation', async () => {
    const { host, message, steer } = setup()
    expect(host.status().appId).toBe('')
    expect(() => host.pair('one')).toThrow()
    expect(JSON.stringify(host.configure('app', 'secret'))).not.toContain('secret')
    expect(() => host.pair('other')).toThrow()
    const { code } = host.pair('one')
    await message('wrong')
    expect(() => host.confirm('missing')).toThrow()
    await message(String(code))
    await message(String(code), { openId: 'other' })
    await message('追问 test')
    expect(steer).not.toHaveBeenCalled()
    expect(host.status().code).toBeUndefined()
    const id = host.status().pendingId!
    expect(id).toBeTruthy()
    expect(host.confirm(id).bound).toBe('租户 tenant · 用户 open · 会话 chat')
    expect(() => host.confirm(id)).toThrow()
  })

  it('requires the exact current claim even for the same job and peer', async () => {
    const { host, message } = setup()
    host.configure('app', 'secret')
    await message(String(host.pair('one').code))
    const old = host.status().pendingId!
    await message(String(host.pair('one').code))
    const fresh = host.status().pendingId!
    expect(fresh).not.toBe(old)
    expect(() => host.confirm(old)).toThrow()
    expect(host.confirm(fresh).pendingId).toBeUndefined()
  })

  it('expires both unclaimed and pending codes', async () => {
    const { host, message } = setup()
    host.configure('app', 'secret')
    const first = host.pair('one')
    vi.advanceTimersByTime(300_000)
    await message(String(first.code))
    expect(host.status().pending).toBeUndefined()
    await message(String(host.pair('one').code))
    const id = host.status().pendingId!
    vi.advanceTimersByTime(300_000)
    expect(() => host.confirm(id)).toThrow()
  })

  it('rejects mismatched peers, stale and offline writes, and unsupported commands', async () => {
    const { bind, message, connection, steer, send } = setup()
    await bind()
    const createdAt = Date.now()
    vi.advanceTimersByTime(61_000)
    await message('追问 stale', { createdAt })
    for (const field of ['tenant', 'openId', 'chatId']) await message('追问 x', { [field]: 'other' })
    const offline = Date.now()
    vi.advanceTimersByTime(1)
    connection().onStatus('connected')
    await message('追问 offline', { createdAt: offline })
    expect(send).not.toHaveBeenCalled()
    for (const text of ['停止', '批准', '新建', '追问', `追问 ${'x'.repeat(4097)}`, '状态', '帮助']) await message(text)
    expect(send).toHaveBeenCalledTimes(7)
    expect(JSON.stringify(send.mock.calls)).not.toContain('private')
    expect(steer).not.toHaveBeenCalled()
  })

  it('deduplicates events and messages across fallback to the inbox', async () => {
    const { bind, message, steer, offerBotInput } = setup()
    await bind()
    steer.mockResolvedValue(false)
    await message('追问 first', { eventId: 'event', messageId: 'input' })
    await message('追问 retry', { eventId: 'event' })
    await message('追问 retry', { messageId: 'input' })
    expect(steer.mock.calls).toEqual([['one', 'first']])
    expect(offerBotInput).toHaveBeenCalledExactlyOnceWith('one', expect.any(String), 'first')
  })

  it('allows small future skew without widening the authorization boundary', async () => {
    const { bind, message, steer } = setup()
    await bind()
    await message('追问 early', { createdAt: Date.now() - 1 })
    await message('追问 future', { createdAt: Date.now() + 60_000 })
    await message('追问 ok', { createdAt: Date.now() + 2_000 })
    expect(steer.mock.calls).toEqual([['one', 'ok']])
  })

  it('does not accept a future-dated pre-confirmation message on redelivery', async () => {
    const { host, message, steer } = setup()
    host.configure('app', 'secret')
    await message(String(host.pair('one').code))
    const fields = { messageId: 'before', createdAt: Date.now() + 2_000 }
    await message('追问 delayed', fields)
    vi.advanceTimersByTime(100)
    host.confirm(host.status().pendingId!)
    await message('追问 delayed', fields)
    expect(steer).not.toHaveBeenCalled()
  })

  it('suppresses manual duplicates after uncertainty without replay or fallback', async () => {
    const { bind, message, steer, offerBotInput, host, send } = setup()
    await bind()
    steer.mockRejectedValueOnce(new Error('private'))
    await message('追问 private')
    await message('追问  private ')
    expect(host.status().notice).toContain('未知')
    expect(JSON.stringify([host.status(), send.mock.calls])).not.toContain('private')
    vi.advanceTimersByTime(61_000)
    expect(steer).toHaveBeenCalledTimes(1)
    expect(offerBotInput).not.toHaveBeenCalled()
    await message('追问 private')
    await message('追问 private')
    expect(steer).toHaveBeenCalledTimes(2)
  })

  it('allows a fresh retry after explicit rejection but never replays either ID', async () => {
    const { bind, message, steer, offerBotInput, host } = setup()
    await bind()
    steer.mockResolvedValue(false)
    offerBotInput.mockReturnValueOnce(false)
    await message('追问 retry', { eventId: 'event', messageId: 'input' })
    await message('追问 retry', { eventId: 'event' })
    await message('追问 retry', { messageId: 'input' })
    expect(steer).toHaveBeenCalledTimes(1)
    await message('追问 retry')
    expect(host.status().notice).toContain('入箱')
    await message('追问 retry')
    expect(steer).toHaveBeenCalledTimes(2)
    expect(offerBotInput).toHaveBeenCalledTimes(2)
  })

  it('keeps duplicate protection when inbox acceptance is uncertain', async () => {
    const { bind, message, steer, offerBotInput, host } = setup()
    await bind()
    steer.mockResolvedValue(false)
    offerBotInput.mockImplementationOnce(() => { throw new Error('private') })
    await message('追问 retry')
    await message('追问 retry')
    expect(host.status().notice).toContain('未知')
    expect(offerBotInput).toHaveBeenCalledTimes(1)
    expect(steer).toHaveBeenCalledTimes(1)
  })

  it('keeps late receipt failures alongside current notices without sending the warning', async () => {
    const { bind, message, host, job, send, offerBotInput } = setup()
    job.role = 'bot'
    await bind()
    let reject!: (reason: Error) => void
    send.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail }))
    const pending = message('追问 first')
    await message('追问 second')
    reject(new Error('private'))
    await pending
    expect(host.status().notice).toContain('入箱')
    expect(host.status().notice).toContain('回执发送失败')
    await message('追问 third')
    expect(host.status().notice).toContain('回执发送失败')
    host.onJob({ ...job, handledInputIds: [offerBotInput.mock.calls[0][1]] })
    expect(host.status().notice).toContain('已处理')
    expect(host.status().notice).toContain('回执发送失败')
    host.onJob({ ...job, status: 'idle' })
    expect(host.status().notice).toContain('重发')
    expect(host.status().notice).toContain('回执发送失败')
    expect(host.status().notice).not.toContain('private')
    expect(JSON.stringify(send.mock.calls)).not.toContain('回执发送失败')
    expect(host.pair(job.id).notice).toBeUndefined()
  })

  it.each(['disable', 'configure'] as const)('ignores pending send failures after %s', async action => {
    const { bind, host, message, send } = setup()
    await bind()
    let reject!: (reason: Error) => void
    send.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail }))
    const pending = message('状态')
    const current = action === 'disable' ? host.disable() : host.configure('new', 'secret')
    reject(new Error('private'))
    await pending
    expect(host.status()).toEqual(current)
  })

  it('reports inbox rejection and tracks fallback until the matching handled id', async () => {
    const { bind, host, steer, offerBotInput, message, job, send } = setup()
    await bind()
    steer.mockResolvedValue(false)
    offerBotInput.mockReturnValueOnce(false)
    await message('追问 unavailable')
    expect(host.status().notice).toContain('失败')
    await message('追问 fallback')
    const handledInputIds = [offerBotInput.mock.calls[1][1]]
    expect(host.status().notice).toContain('入箱')
    host.onJob({ ...job, handledInputIds: ['other'] })
    expect(send).toHaveBeenCalledTimes(2)
    host.onJob({ ...job, handledInputIds })
    host.onJob({ ...job, handledInputIds })
    expect(send).toHaveBeenCalledTimes(3)
    expect(host.status().notice).toContain('已处理')
    host.onJob({ ...job, handledInputIds, status: 'completed' })
    expect(send.mock.calls.at(-1)?.[1]).not.toContain('重发')
  })

  it('keeps a redacted receipt failure and ignores late failures after re-pairing', async () => {
    const { bind, host, message, send } = setup()
    await bind()
    send.mockRejectedValueOnce(new Error('private'))
    await message('追问 first')
    expect(host.status().notice).toContain('回执')
    expect(host.status().notice).not.toContain('private')
    let reject!: (reason: Error) => void
    send.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail }))
    const pending = message('状态')
    await message(String(host.pair('one').code))
    host.confirm(host.status().pendingId!)
    const current = host.status()
    reject(new Error('private'))
    await pending
    expect(host.status()).toEqual(current)
  })

  it('routes Bot input exclusively to its inbox and revokes on idle', async () => {
    const { job, bind, message, send, steer, offerBotInput, host } = setup()
    job.role = 'bot'
    await bind()
    await message('追问 more')
    expect(offerBotInput).toHaveBeenCalledWith('one', expect.any(String), 'more')
    expect(steer).not.toHaveBeenCalled()
    host.onJob({ ...job, id: 'other', status: 'completed' })
    expect(host.status().bound).toBeTruthy()
    host.onJob({ ...job, status: 'idle' })
    expect(send).toHaveBeenLastCalledWith('chat', expect.stringContaining('本轮'))
    expect(send.mock.calls.at(-1)?.[1]).toContain('重发')
    expect(host.status().notice).toContain('重发')
    expect(host.status().bound).toBeUndefined()
    await message('追问 more')
    expect(offerBotInput).toHaveBeenCalledTimes(1)
  })

  it('reconciles final handled IDs and preserves resend instructions when the last receipt fails', async () => {
    const { job, bind, message, send, offerBotInput, host } = setup()
    job.role = 'bot'
    await bind()
    await message('追问 private')
    await message('追问 second')
    send.mockRejectedValueOnce(new Error('private'))
    host.onJob({ ...job, status: 'idle', handledInputIds: [offerBotInput.mock.calls[0][1]] })
    await Promise.resolve()
    expect(host.status().notice).toContain('已处理 1 条')
    expect(host.status().notice).toContain('1 条追问未处理')
    expect(host.status().notice).toContain('重发')
    expect(host.status().notice).toContain('回执')
    expect(host.status().notice).not.toContain('private')
    job.id = 'two'
    await bind()
    host.onJob({ ...job, id: 'one', status: 'completed' })
    expect(offerBotInput).toHaveBeenCalledTimes(2)
    expect(send).not.toHaveBeenCalled()
  })

  it('blocks recovery and revokes on completion without leaking job content', async () => {
    const { job, bind, blocked, message, host, send, steer } = setup()
    await bind()
    blocked.mockReturnValue(true)
    await message('追问 recovery')
    expect(steer).not.toHaveBeenCalled()
    expect(() => host.pair('one')).toThrow()
    blocked.mockReturnValue(false)
    await bind()
    host.onJob({ ...job, status: 'completed' })
    host.onJob({ ...job, status: 'completed' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(send.mock.calls)).not.toContain('private')
    expect(host.status().jobId).toBeUndefined()
  })

  it('does not forward a delayed message to a newly authorized job in the same chat', async () => {
    const { job, bind, message, host, steer } = setup()
    await bind()
    const createdAt = Date.now()
    vi.advanceTimersByTime(10)
    job.id = 'two'
    await message(String(host.pair(job.id).code))
    await message('追问 before-confirmation')
    vi.advanceTimersByTime(10)
    host.confirm(host.status().pendingId!)
    await message('追问 delayed', { createdAt })
    await message('追问 current')
    expect(steer.mock.calls).toEqual([['two', 'current']])
  })

  it('drops old callbacks and late receipts across disable and reconfiguration', async () => {
    const { bind, message, connection, host, steer, stop, send, offerBotInput } = setup()
    await bind()
    const old = connection()
    let finish!: (ok: boolean) => void
    steer.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const pending = message('追问 first')
    await message('追问 busy')
    host.disable()
    expect(stop).toHaveBeenCalledTimes(1)
    await bind()
    old.onStatus('stale')
    await old.onMessage({ tenant: 'tenant', openId: 'open', chatId: 'chat', eventId: 'late', messageId: 'late', createdAt: Date.now(), text: '追问 late' })
    finish(false)
    await pending
    expect(steer).toHaveBeenCalledTimes(1)
    expect(offerBotInput).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(host.status().status).toBe('connected')
  })
})
