import { createHash, randomInt, randomUUID } from 'node:crypto'
import type { FeishuState, HeadlessJob } from '../../../../src/types/api'
import type { createFeishuTransport, FeishuMessage } from './feishu-transport'
import type { HeadlessService } from '../../headless/headless-service'

type Transport = ReturnType<typeof createFeishuTransport>
type Peer = Pick<FeishuMessage, 'tenant' | 'openId' | 'chatId'>
type Grant = {
  jobId: string
  since: number
  code?: string
  expiresAt?: number
  pending?: Peer & { id: string }
  bound?: Peer
  inputs: Set<string>
  recent: Map<string, number>
}

const messageLifetime = 60_000
const futureSkew = 5_000
const repeatWindow = 30_000
const help = '发送「状态」查看进度，或「追问 内容」补充要求。新建、停止、审批和终端操作请回桌面处理。'
const describe = (peer: Peer) => `租户 ${peer.tenant} · 用户 ${peer.openId} · 会话 ${peer.chatId}`

export class FeishuHost {
  private transport?: Transport
  private appId = ''
  private connection = '已关闭'
  private grant?: Grant
  private notice?: string
  private receipts = { failed: false }
  private generation = 0
  private readonly seen = new Map<string, number>()
  private readonly writing = new Set<string>()

  constructor(
    private readonly jobs: Pick<HeadlessService, 'get' | 'steer' | 'offerBotInput'>,
    private readonly createTransport: typeof createFeishuTransport,
    private readonly blocked: (projectId: string) => boolean,
  ) {}

  private running(jobId: string) {
    try {
      const job = this.jobs.get(jobId)
      if (job.id === jobId && job.status === 'running' && job.projectId && !this.blocked(job.projectId)) return job
    } catch {
      // Finished jobs can already have been evicted.
    }
    return undefined
  }

  private current() {
    if (this.grant?.expiresAt !== undefined && Date.now() >= this.grant.expiresAt) this.grant = undefined
    return this.grant
  }

  status(): FeishuState {
    const grant = this.current()
    return {
      appId: this.appId, status: this.connection,
      jobId: grant?.jobId, code: grant?.code, expiresAt: grant?.expiresAt,
      pending: grant?.pending && describe(grant.pending),
      pendingId: grant?.pending?.id,
      notice: this.receipts.failed ? (this.notice ?? '') + '飞书回执发送失败，请在桌面核对。' : this.notice,
      bound: grant?.bound && describe(grant.bound),
    }
  }

  disable() {
    this.generation++
    this.receipts = { failed: false }
    this.notice = undefined
    const previous = this.transport
    this.transport = undefined
    this.grant = undefined
    this.appId = ''
    this.connection = '已关闭'
    try { previous?.stop() } catch { /* Callbacks are already invalidated. */ }
    return this.status()
  }

  configure(appId: unknown, appSecret: unknown) {
    if (typeof appId !== 'string' || !appId.trim() || appId.length > 256
      || typeof appSecret !== 'string' || !appSecret.trim() || appSecret.length > 1024) {
      throw new Error('请填写有效的飞书 App ID 和 App Secret')
    }
    this.disable()
    const generation = this.generation
    this.appId = appId.trim()
    this.connection = '连接中'
    try {
      this.transport = this.createTransport({
        appId: this.appId, appSecret: appSecret.trim(),
        onStatus: (status) => {
          if (generation !== this.generation) return
          this.connection = status
          if (this.grant) this.grant.since = Date.now()
        },
        onMessage: async (message) => {
          if (generation === this.generation) await this.receive(message)
        },
      })
      this.transport.start()
    } catch {
      this.disable()
      throw new Error('飞书连接启动失败，请检查配置')
    }
    return this.status()
  }

  pair(jobId: string) {
    if (!this.transport || !this.running(jobId)) throw new Error('请先配置飞书并选择运行中的任务')
    const since = Date.now()
    this.receipts = { failed: false }
    this.notice = undefined
    this.grant = {
      jobId, since, code: String(randomInt(10_000_000, 100_000_000)), expiresAt: since + 300_000,
      inputs: new Set(), recent: new Map(),
    }
    return this.status()
  }

  confirm(pendingId: string) {
    const grant = this.current()
    if (!grant?.pending || grant.pending.id !== pendingId || !this.running(grant.jobId)) {
      throw new Error('配对已失效或任务不可用，请重新配对')
    }
    this.receipts = { failed: false }
    this.notice = undefined
    this.grant = { jobId: grant.jobId, since: Date.now(), bound: grant.pending, inputs: grant.inputs, recent: grant.recent }
    void this.reply(grant.pending.chatId, `已绑定当前任务。${help}`)
    return this.status()
  }

  onJob(job: HeadlessJob) {
    const grant = this.grant
    if (!grant || grant.jobId !== job.id) return
    let handled = 0
    if (grant.inputs.size) {
      for (const id of job.handledInputIds ?? []) {
        if (grant.inputs.delete(id)) handled++
      }
    }
    if (job.status === 'running') {
      if (handled && grant.bound) {
        this.notice = `本轮已处理 ${handled} 条追问。`
        void this.reply(grant.bound.chatId, this.notice)
      }
      return
    }
    const result = { idle: 'Bot 本轮已结束', completed: '任务已完成', failed: '任务失败', cancelled: '任务已取消' }
    this.finish(grant, `${result[job.status]}，授权已解除。${handled ? `本轮已处理 ${handled} 条追问。` : ''}`)
  }

  private finish(grant: Grant, result: string) {
    this.grant = undefined
    if (!grant.bound) return
    const remaining = grant.inputs.size
      ? `本轮有 ${grant.inputs.size} 条追问未处理或转至下一轮，不会自动执行，请重新绑定后重发。`
      : '请在桌面查看详情。'
    this.notice = result + remaining
    void this.reply(grant.bound.chatId, this.notice)
  }

  private async reply(chatId: string, text: string) {
    const receipts = this.receipts
    try {
      await this.transport?.send(chatId, text)
    } catch {
      receipts.failed = true
    }
  }

  private duplicate(message: FeishuMessage, now: number) {
    for (const [key, expiry] of this.seen) {
      if (expiry > now) break
      this.seen.delete(key)
    }
    const scope = [this.appId, message.tenant]
    const event = JSON.stringify([...scope, 'event', message.eventId])
    const input = JSON.stringify([...scope, 'message', message.messageId])
    if (this.seen.has(event) || this.seen.has(input) || this.seen.size >= 8192) return true
    this.seen.set(event, now + messageLifetime + futureSkew)
    this.seen.set(input, now + messageLifetime + futureSkew)
    return false
  }

  private async receive(message: FeishuMessage) {
    const grant = this.current()
    const now = Date.now()
    const { tenant, openId, chatId, createdAt } = message
    if (![tenant, openId, chatId, message.messageId, message.eventId].every(id => typeof id === 'string' && id.trim())
      || !Number.isSafeInteger(createdAt) || createdAt > now + futureSkew || now - createdAt >= messageLifetime
      || typeof message.text !== 'string') return
    const text = message.text.trim()
    // A skewed timestamp can still look fresh after confirmation or a change of task.
    if (/^追问\s/u.test(text) && this.duplicate(message, now)) return
    if (!grant || createdAt < grant.since) return
    const peer = grant.bound
    if (!peer) {
      if (!grant.code || (text !== grant.code && text !== `绑定 ${grant.code}`)
        || !this.running(grant.jobId) || this.duplicate(message, now)) return
      grant.code = undefined
      grant.pending = { tenant, openId, chatId, id: randomUUID() }
      return this.reply(chatId, '请在 AIO 桌面核对身份和任务后确认绑定。')
    }
    if (tenant !== peer.tenant || openId !== peer.openId || chatId !== peer.chatId) return
    if (!/^追问\s/u.test(text) && this.duplicate(message, now)) return
    const job = this.running(grant.jobId)
    if (!job) {
      return this.finish(grant, '任务已结束或正在恢复，授权已解除。')
    }
    if (text === '帮助') return this.reply(chatId, help)
    if (text === '状态') {
      const seconds = job.startedAt ? Math.max(0, Math.floor((now - job.startedAt) / 1000)) : undefined
      return this.reply(chatId, `${job.pluginId} ${job.role === 'bot' ? 'Bot ' : ''}运行中${seconds === undefined ? '' : `，已运行 ${seconds} 秒`}。`)
    }
    const prompt = /^追问\s+([\s\S]+)$/u.exec(text)?.[1].trim()
    if (!prompt || prompt.length > 4096) return this.reply(chatId, `不支持该命令或追问超过 4096 字符。${help}`)
    if (this.writing.has(job.id)) return this.reply(chatId, '上一条追问仍在提交，请稍后再试。')
    for (const [key, expiry] of grant.recent) {
      if (expiry > now) break
      grant.recent.delete(key)
    }
    const digest = createHash('sha256').update(prompt).digest('hex')
    if (grant.recent.has(digest)) return this.reply(chatId, '近期已收到相同追问，未重复提交，请在桌面核对。')
    grant.recent.set(digest, now + repeatWindow)
    this.writing.add(job.id)
    let receipt: string
    try {
      const steered = job.role === 'bot' ? false : await this.jobs.steer(job.id, prompt)
      if (this.grant !== grant) return
      if (steered === true) {
        receipt = '追问已提交。'
      } else if (steered === false && this.running(job.id)) {
        const inputId = randomUUID()
        if (this.jobs.offerBotInput(job.id, inputId, prompt)) {
          grant.inputs.add(inputId)
          receipt = '追问已入箱，等待本轮处理。'
        } else {
          grant.recent.delete(digest)
          receipt = '追问提交失败，当前任务无法接收。'
        }
      } else {
        receipt = '提交结果未知，请在桌面核对。'
      }
    } catch {
      receipt = '提交结果未知，请在桌面核对。'
    } finally {
      this.writing.delete(job.id)
    }
    if (this.grant !== grant) return
    this.notice = receipt
    await this.reply(chatId, receipt)
  }
}
