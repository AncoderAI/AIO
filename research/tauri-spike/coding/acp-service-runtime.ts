import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { AcpAgentConfig, AcpSession } from '../../../src/types/acp'

type RecordValue = Record<string, unknown>
export function object(value: unknown): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid ACP object')
  return value as RecordValue
}

export function field(value: unknown, limit = 4096): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > limit)
    throw new Error('Invalid ACP string')
  return value
}

export interface AcpTimeouts {
  handshakeMs?: number
  permissionMs?: number
  cancelMs?: number
}

type Pending = {
  id: number
  resolve: (result: RecordValue) => void
  reject: (error: Error) => void
}
type Approval = {
  id: number | string
  optionId: string
  timer: NodeJS.Timeout
}
const maxLine = 1024 * 1024

export class AcpRuntime {
  readonly state: AcpSession
  private readonly child: ChildProcessWithoutNullStreams
  private pending?: Pending
  private sequence = 0
  private ended = false
  private timer?: NodeJS.Timeout
  private approvals = new Map<string, Approval>()

  constructor(
    readonly cwd: string,
    agent: AcpAgentConfig,
    private readonly timeouts: AcpTimeouts,
  ) {
    this.state = {
      id: randomUUID(),
      agentId: agent.id,
      status: 'starting',
      output: '',
      activities: [],
      permissions: [],
    }
    const env: NodeJS.ProcessEnv = Object.create(null)
    for (const key of agent.envAllowlist) {
      if (process.env[key] !== undefined) env[key] = process.env[key]
    }
    this.child = spawn(agent.executable, agent.args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
    })
    this.child.stderr.resume()
    this.child.on('error', this.fail)
    this.child.stdin.on('error', this.fail)
    this.child.stdout.on('error', this.fail)
    this.child.stderr.on('error', this.fail)
    this.child.on('exit', (code) => this.fail(new Error(`ACP process exited: ${code}`)))
    this.child.stdout.on('end', () => this.fail(new Error('ACP stdout closed')))
    let buffer = ''
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      try {
        buffer += chunk
        let newline = buffer.indexOf('\n')
        while (newline >= 0 && !this.ended) {
          const line = buffer.slice(0, newline)
          if (Buffer.byteLength(line) > maxLine) throw new Error('ACP message too large')
          buffer = buffer.slice(newline + 1)
          this.receive(object(JSON.parse(line)))
          newline = buffer.indexOf('\n')
        }
        if (Buffer.byteLength(buffer) > maxLine) throw new Error('ACP message too large')
      } catch (error) {
        this.fail(error)
      }
    })
  }

  private send(body: RecordValue) {
    if (!this.ended) this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...body })}\n`)
  }

  private call(method: string, params: RecordValue) {
    return new Promise<RecordValue>((resolve, reject) => {
      if (this.ended || this.pending) return reject(new Error('ACP process unavailable'))
      const id = ++this.sequence
      this.pending = { id, resolve, reject }
      this.send({ id, method, params })
    })
  }

  async initialize() {
    this.timer = setTimeout(() => this.fail(new Error('ACP handshake timed out')), this.timeouts.handshakeMs ?? 15000)
    const result = await this.call('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: 'aio', version: '1' },
    })
    if (result.protocolVersion !== 1) throw new Error('Unsupported ACP version')
    return object(result.agentCapabilities ?? {}).loadSession === true
  }

  async start(nativeId?: string) {
    try {
      const load = await this.initialize()
      if (nativeId && !load) throw new Error('Agent does not support session/load')
      this.state.nativeId = nativeId
      const params = { cwd: this.cwd, mcpServers: [] }
      const result = nativeId
        ? await this.call('session/load', { ...params, sessionId: nativeId })
        : await this.call('session/new', params)
      if (this.ended) return
      this.state.nativeId = nativeId ?? field(result.sessionId)
      clearTimeout(this.timer)
      this.state.status = 'ready'
      return load
    } catch (error) {
      this.fail(error)
    }
  }

  prompt(text: string) {
    if (this.state.status !== 'ready') throw new Error('Session is not ready')
    this.state.status = 'running'
    this.state.reason = undefined
    this.state.output = ''
    this.state.activities = []
    void this.call('session/prompt', {
      sessionId: this.state.nativeId,
      prompt: [{ type: 'text', text }],
    })
      .then((result) => {
        if (this.ended) return
        this.denyAll()
        clearTimeout(this.timer)
        this.state.reason = field(result.stopReason)
        this.state.status = 'ready'
      })
      .catch(this.fail)
  }

  cancel() {
    if (this.state.status === 'starting') return this.stop('cancelled')
    if (this.state.status !== 'running') return
    this.state.status = 'cancelling'
    this.denyAll()
    this.send({
      method: 'session/cancel',
      params: { sessionId: this.state.nativeId },
    })
    this.timer = setTimeout(() => this.stop('cancelled', 'Cancellation timed out'), this.timeouts.cancelMs ?? 2000)
  }

  private receive(msg: RecordValue) {
    if (msg.jsonrpc !== '2.0') throw new Error('Invalid ACP envelope')
    const { id, method } = msg
    if (method === undefined) {
      if (!this.pending || this.pending.id !== id) return
      const pending = this.pending
      if (msg.error) throw new Error(String(object(msg.error).message ?? 'ACP request failed'))
      const result = object(msg.result)
      this.pending = undefined
      pending.resolve(result)
      return
    }
    if (typeof method !== 'string') throw new Error('Invalid ACP method')
    if (id !== undefined) {
      if (typeof id !== 'string' && !Number.isSafeInteger(id)) throw new Error('Invalid ACP id')
      if (method === 'session/request_permission') this.permission(id as string | number, object(msg.params))
      else
        this.send({
          id,
          error: { code: -32601, message: 'Client method disabled' },
        })
      return
    }
    if (method !== 'session/update') return
    const params = object(msg.params)
    if (
      !this.state.nativeId ||
      params.sessionId !== this.state.nativeId ||
      !['starting', 'running'].includes(this.state.status)
    )
      return
    const update = object(params.update)
    const kind = update.sessionUpdate
    if (kind === 'agent_message_chunk' || kind === 'user_message_chunk') {
      const content = object(update.content)
      if (content.type === 'text' && typeof content.text === 'string') {
        this.state.output = (this.state.output + content.text).slice(-131072)
      }
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const label = String(update.title ?? update.toolCallId ?? 'Tool')
      this.state.activities.push(`${label} · ${String(update.status ?? 'pending')}`.slice(0, 512))
      if (this.state.activities.length > 64) this.state.activities.shift()
    }
  }

  private permission(id: string | number, params: RecordValue) {
    const deny = () => this.send({ id, result: { outcome: { outcome: 'cancelled' } } })
    if ([...this.approvals.values()].some((item) => item.id === id)) throw new Error('Duplicate permission id')
    if (
      this.state.status !== 'running' ||
      params.sessionId !== this.state.nativeId ||
      this.approvals.size >= 8 ||
      !Array.isArray(params.options)
    )
      return deny()
    const options = params.options.map(object)
    const option = options.find((item) => item.kind === 'allow_once')
    const tool = object(params.toolCall)
    const details = JSON.stringify(tool, null, 2)
    if (
      !option ||
      typeof option.optionId !== 'string' ||
      !option.optionId.trim() ||
      options.filter((item) => item.optionId === option.optionId).length !== 1 ||
      typeof tool.toolCallId !== 'string' ||
      !tool.toolCallId.trim() ||
      typeof tool.title !== 'string' ||
      !tool.title.trim() ||
      details.length > 16384
    )
      return deny()
    const requestId = randomUUID()
    const timer = setTimeout(() => this.decide(requestId, false), this.timeouts.permissionMs ?? 60000)
    this.approvals.set(requestId, { id, timer, optionId: option.optionId })
    this.state.permissions.push({ requestId, title: tool.title, details })
  }

  decide(requestId: string, allow: boolean) {
    const item = this.approvals.get(requestId)
    if (!item) throw new Error('Unknown or expired permission')
    clearTimeout(item.timer)
    this.approvals.delete(requestId)
    this.state.permissions = this.state.permissions.filter((entry) => entry.requestId !== requestId)
    const outcome =
      allow && this.state.status === 'running'
        ? { outcome: 'selected', optionId: item.optionId }
        : { outcome: 'cancelled' }
    this.send({ id: item.id, result: { outcome } })
  }

  private denyAll() {
    for (const key of this.approvals.keys()) this.decide(key, false)
  }

  private fail = (error: unknown) => this.stop('failed', error instanceof Error ? error.message : String(error))

  stop(status: 'failed' | 'closed' | 'cancelled' = 'closed', reason?: string) {
    if (this.ended) return
    this.denyAll()
    this.ended = true
    clearTimeout(this.timer)
    this.state.status = status
    this.state.reason = reason?.slice(0, 1024)
    this.pending?.reject(new Error(reason ?? status))
    this.pending = undefined
    this.child.stdin.destroy()
    this.child.stdout.destroy()
    this.child.stderr.destroy()
    this.child.kill('SIGKILL')
  }
}
