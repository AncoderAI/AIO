import { agentEnvironment, agentSafetyEntry } from '../../platform/agent-safety'
import { parseClaudeCommand } from './command'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import { appendDiagnosticTail } from '../diagnostic-tail'
import { safeChildEnvironment } from '../../../../electron/main/process-utils'
import { isRecord } from '../../../../electron/main/validation'
import { fileToolDetails, MAX_CODING_ACTIVITIES, MAX_CODING_ACTIVITY_CHARS } from '../../../../src/lib/coding-activities'
import { summarizeCodingTask } from '../../../../src/lib/coding-task-summary'
import type { CodingCommandActivity, CodingToolActivity } from '../../../../src/types/coding'
import type { CodingCliLaunchObserver, CodingReceipt, CodingTurn } from '../../coding/types'

const MAX_PROMPT_BYTES = 4 * 1024 * 1024
const MAX_STDOUT_BYTES = 32 * 1024 * 1024
const MAX_STDERR_BYTES = 1024 * 1024
const MAX_LINE_BYTES = 8 * 1024 * 1024
const MAX_CONNECTIONS = 4
const IDLE_TTL_MS = 2 * 60_000
const NATIVE_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/

interface ClaudeMessage {
  type?: unknown
  subtype?: unknown
  parent_tool_use_id?: unknown
  is_error?: unknown
  result?: unknown
  structured_output?: unknown
  errors?: unknown
  session_id?: unknown
  uuid?: unknown
  message?: { content?: unknown; model?: unknown }
  event?: { type?: unknown; delta?: { type?: unknown; text?: unknown } }
}

interface ActiveTurn {
  turn: CodingTurn
  output: ClaudeText
  tools: Map<string, CodingCommandActivity | CodingToolActivity>
  actualModel?: string
  resultText?: string
  resultError: string
  resultFailed: boolean
  /** Root turns whose result has not arrived yet. */
  outstandingTurns: number
  /**
   * Accepted appended inputs that have not been assigned to a turn yet.
   * Claude Code may coalesce several of them into one follow-up turn, so they
   * must not each demand a separate result.
   */
  queuedSteers: number
  /**
   * Root tool calls that have not produced a tool result yet. Claude Code's
   * stream-json reader drops user frames that arrive while one of these is
   * executing, so appended inputs must wait until the root result.
   */
  pendingTools: Set<string>
  /** Appended inputs held back while a root tool is running. */
  bufferedSteers: string[]
  resolve(receipt: CodingReceipt): void
  reject(error: Error): void
}

function abortError(): Error {
  const error = new Error('Claude Code turn was cancelled')
  error.name = 'AbortError'
  return error
}

function validateTurn(turn: CodingTurn): void {
  if (!isAbsolute(turn.executable)) throw new TypeError('Claude Code executable must be an absolute path')
  if (!isAbsolute(turn.cwd)) throw new TypeError('Claude Code cwd must be an absolute path')
  if (!turn.prompt.trim()) throw new TypeError('Claude Code prompt must not be empty')
  if (Buffer.byteLength(turn.prompt) > MAX_PROMPT_BYTES) throw new TypeError('Claude Code prompt exceeded 4 MiB')
  if (turn.nativeId !== undefined && !NATIVE_ID_PATTERN.test(turn.nativeId)) {
    throw new TypeError('Claude Code session ID is invalid')
  }
}

function claudeSettingsPath(): string | undefined {
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  return isAbsolute(configDir) ? join(configDir, 'settings.json') : undefined
}

/**
 * Bots must not run the user's hooks, but they still need the user's gateway
 * environment. Merge the two into a private settings file for this child.
 */
async function botSettingsFile(): Promise<string | undefined> {
  const settingsPath = claudeSettingsPath()
  let settings: Record<string, unknown> = {}
  if (settingsPath) {
    try {
      const parsed = JSON.parse(await readFile(settingsPath, 'utf8')) as unknown
      if (isRecord(parsed)) settings = parsed
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const entry = agentSafetyEntry()
  if (!entry && !isRecord(settings.env) && Object.keys(settings).length === 0) return undefined
  const hooks = entry ? { PreToolUse: [{
    matcher: 'Bash|PowerShell|Write|Edit|MultiEdit',
    hooks: [{ type: 'command', command: '"' + process.execPath.replaceAll('\\', '/') + '" "' + entry.replaceAll('\\', '/') + '" --claude-hook' }],
  }] } : {}
  const path = join(tmpdir(), `aio-claude-bot-${randomUUID()}.json`)
  await writeFile(path, JSON.stringify({ ...settings, hooks }), { encoding: 'utf8', mode: 0o600 })
  return path
}

interface ClaudeCommand {
  args: string[]
  settingsFile?: string
}

interface ClaudeOptions {
  flags: string[]
  nativeCommand: boolean
}

async function commandArgs(turn: CodingTurn, options?: ClaudeOptions): Promise<ClaudeCommand> {
  const { nativeId, model } = turn
  const bot = turn.role === 'bot'
  if (turn.diffReview && (bot || nativeId || options)) throw new Error('Review requires a fresh isolated turn')
  const tools = turn.diffReview ? '' : bot ? 'Read,Glob,Grep,Edit,Write,Bash,Agent,Skill' : 'Read,Glob,Grep,Edit,Write,Bash'
  const args = [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--include-partial-messages', '--verbose',
    '--permission-mode', turn.diffReview ? 'dontAsk' : 'acceptEdits', '--permission-prompts', 'none',
    '--tools', tools, ...(turn.diffReview ? ['--no-session-persistence'] : ['--allowedTools', tools]),
    '--disallowedTools', 'Bash(*Stop-Process*),Bash(*taskkill*),Bash(*.Kill*),Bash(*kill *),Bash(*killall*),Bash(*pkill*),Bash(*shutdown*),Bash(*git reset --hard*),Bash(*git clean -f*)',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
  ]
  let settingsFile: string | undefined
  if (bot || (!turn.diffReview && agentSafetyEntry())) {
    if (bot) args.push('--forward-subagent-text')
    else if (!options?.nativeCommand) args.push('--disable-slash-commands')
    settingsFile = await botSettingsFile()
    if (settingsFile) args.push('--settings', settingsFile)
    else args.push('--settings', '{"hooks":{}}')
  } else {
    args.push('--safe-mode')
    if (!options?.nativeCommand) args.push('--disable-slash-commands')
    if (turn.diffReview) args.push('--setting-sources', '', '--settings', '{"hooks":{}}')
    const settings = turn.diffReview ? undefined : claudeSettingsPath()
    if (settings) {
      try {
        if ((await stat(settings)).isFile()) args.push('--settings', settings)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
  if (model) args.push('--model', model)
  if (nativeId) args.push('--resume', nativeId)
  if (options) args.push(...options.flags)
  return { args, ...(settingsFile ? { settingsFile } : {}) }
}

function boundedError(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 500)
}

function waitForClose(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolveClose) => {
    const onClose = (): void => { clearTimeout(timer); resolveClose(true) }
    const timer = setTimeout(() => {
      child.removeListener('close', onClose)
      resolveClose(false)
    }, timeoutMs)
    timer.unref()
    child.once('close', onClose)
  })
}

async function terminate(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
  if (process.platform === 'win32') {
    await new Promise<void>((resolveKill) => {
      const killer = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/pid', String(child.pid), '/T', '/F'], { shell: false, stdio: 'ignore', windowsHide: true })
      const timer = setTimeout(() => { try { killer.kill() } catch {} resolveKill() }, 5_000)
      timer.unref()
      const finish = (): void => { clearTimeout(timer); resolveKill() }
      killer.once('error', finish)
      killer.once('close', finish)
    })
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch {}
  }
  try { child.kill('SIGKILL') } catch {}
  await waitForClose(child, 2_000)
}

function textBlocks(message: ClaudeMessage): string {
  const content = message.message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type: 'text'; text: string } =>
      !!block && typeof block === 'object'
      && (block as { type?: unknown }).type === 'text'
      && typeof (block as { text?: unknown }).text === 'string')
    .map((block) => block.text)
    .join('')
}

class ClaudeText {
  private readonly segments: string[] = []
  private readonly seen = new Set<string>()
  private streaming = ''
  constructor(private readonly emit: (text: string) => void) {}

  delta(text: string): void {
    if (!text) return
    if (!this.streaming && this.segments.length) this.emit('\n\n')
    this.streaming += text
    this.emit(text)
  }

  snapshot(id: string | undefined, text: string): void {
    if (!text || (id && this.seen.has(id))) return
    if (id) this.seen.add(id)
    if (this.streaming) {
      if (text.startsWith(this.streaming)) {
        this.emit(text.slice(this.streaming.length))
      } else if (text !== this.streaming) {
        this.segments.push(this.streaming)
        this.streaming = ''
        this.append(text)
        this.segments.push(text)
        return
      }
      this.segments.push(text)
      this.streaming = ''
      return
    }
    this.append(text)
    this.segments.push(text)
  }

  finish(result: string): string {
    if (this.streaming) {
      this.segments.push(this.streaming)
      this.streaming = ''
    }
    const output = this.value()
    if (!output && result) {
      this.emit(result)
      this.segments.push(result)
    } else if (result && result !== output && !output.endsWith(result)
      && this.segments[this.segments.length - 1] !== result) {
      this.append(result)
      this.segments.push(result)
    }
    return this.value()
  }

  private append(text: string): void {
    if (this.value()) this.emit('\n\n')
    this.emit(text)
  }
  private value(): string { return this.segments.join('\n\n') + this.streaming }
}

class ClaudeConnection {
  private readonly decoder = new StringDecoder('utf8')
  private pendingText = ''
  private stderrTail: Buffer = Buffer.alloc(0)
  private stdoutLimit = MAX_STDOUT_BYTES
  private stderrLimit = MAX_STDERR_BYTES
  private stdoutBytes = 0
  private current?: ActiveTurn
  private _sessionId?: string
  private closed = false
  lastUsed = Date.now()

  private constructor(
    readonly executable: string,
    readonly cwd: string,
    readonly model: string | undefined,
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly settingsFile?: string,
  ) {
    child.stdout.on('data', (chunk: Buffer) => this.read(chunk))
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = appendDiagnosticTail(this.stderrTail, chunk, this.stderrLimit)
    })
    child.stdin.on('error', (error) => this.fail(error))
    child.once('error', (error) => this.fail(error))
    child.once('close', (code, signal) => {
      this.closed = true
      if (this.settingsFile) void unlink(this.settingsFile).catch(() => undefined)
      this.fail(new Error('Claude Code exited (' + String(code ?? signal ?? 'unknown') + '): '
        + (boundedError(this.stderrTail.toString('utf8')) || 'no diagnostic output')))
    })
  }

  static async start(turn: CodingTurn, onLaunch?: CodingCliLaunchObserver, options?: ClaudeOptions): Promise<ClaudeConnection> {
    const command = await commandArgs(turn, options)
    if (turn.signal.aborted) {
      if (command.settingsFile) await unlink(command.settingsFile).catch(() => undefined)
      throw abortError()
    }
    turn.onProgress?.('connecting')
    const child = spawn(turn.executable, command.args, {
      cwd: turn.cwd, env: agentEnvironment(safeChildEnvironment(), { ...turn.environment, AIO_EXECUTION_MODEL: turn.model ?? 'claude-sonnet' }), shell: false, stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true, detached: process.platform !== 'win32',
    })
    await new Promise<void>((resolveSpawn, reject) => {
      const onSpawn = (): void => { child.removeListener('error', onError); resolveSpawn() }
      const onError = (error: Error): void => { child.removeListener('spawn', onSpawn); reject(error) }
      child.once('spawn', onSpawn)
      child.once('error', onError)
    }).catch(async (error) => {
      if (command.settingsFile) await unlink(command.settingsFile).catch(() => undefined)
      throw error
    })
    const connection = new ClaudeConnection(turn.executable, turn.cwd, turn.model, child, command.settingsFile)
    try {
      await onLaunch?.({ agent: 'claude', cwd: turn.cwd })
      return connection
    } catch (error) {
      await connection.close()
      throw error
    }
  }

  get alive(): boolean { return !this.closed && this.child.exitCode === null && this.child.signalCode === null }
  get busy(): boolean { return this.current !== undefined }
  get pid(): number | undefined { return this.child.pid }
  get taskSummary(): string | undefined {
    return this.current ? summarizeCodingTask(this.current.turn.prompt) : undefined
  }

  run(turn: CodingTurn, stdoutLimit = MAX_STDOUT_BYTES, stderrLimit = MAX_STDERR_BYTES): Promise<CodingReceipt> {
    validateTurn(turn)
    if (!this.alive) return Promise.reject(new Error('Claude Code connection is closed'))
    if (this.current) return Promise.reject(new Error('Claude Code connection already has a running turn'))
    if (turn.nativeId && this._sessionId && turn.nativeId !== this._sessionId) {
      return Promise.reject(new Error('Claude Code connection belongs to a different session'))
    }
    if (turn.signal.aborted) return Promise.reject(abortError())
    this.lastUsed = Date.now()
    this.stdoutBytes = 0
    this.stdoutLimit = stdoutLimit
    this.stderrLimit = stderrLimit
    this.stderrTail = Buffer.alloc(0)
    turn.onProgress?.('waiting')
    const completion = new Promise<CodingReceipt>((resolveReceipt, reject) => {
      this.current = {
        turn, output: new ClaudeText(turn.onDelta), tools: new Map(), resultError: '', resultFailed: false,
        outstandingTurns: 1, queuedSteers: 0, pendingTools: new Set(), bufferedSteers: [],
        resolve: resolveReceipt, reject,
      }
    })
    turn.onSteerReady?.((text) => this.steer(text))
    turn.signal.addEventListener('abort', this.cancel, { once: true })
    const frame = {
      type: 'user', uuid: randomUUID(), session_id: this._sessionId ?? turn.nativeId ?? '',
      parent_tool_use_id: null,
      message: { role: 'user', content: [
        { type: 'text', text: turn.prompt },
        ...(turn.images ?? []).map((image) => ({
          type: 'image', source: { type: 'base64', media_type: image.mimeType.toLowerCase(), data: image.data },
        })),
      ] },
    }
    this.child.stdin.write(JSON.stringify(frame) + '\n', (error) => { if (error) this.fail(error) })
    return completion
  }

  private steer(text: string): Promise<boolean> {
    const active = this.current
    const prompt = text.trim()
    if (!active || !prompt || !this.alive) return Promise.resolve(false)
    active.queuedSteers += 1
    // The CLI may already be idle between turns when an appended input lands.
    if (active.outstandingTurns <= 0) active.outstandingTurns = 1
    // While a root tool runs, the stream-json reader silently drops user
    // frames. Hold the input and write it immediately after the root result,
    // which starts the same coalesced follow-up turn the caller expects.
    if (active.pendingTools.size > 0) {
      active.bufferedSteers.push(prompt)
      return Promise.resolve(true)
    }
    return this.writeSteer(active, prompt)
  }

  private writeSteer(active: ActiveTurn, prompt: string): Promise<boolean> {
    const frame = {
      type: 'user', uuid: randomUUID(), session_id: this._sessionId ?? active.turn.nativeId ?? '',
      parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'text', text: prompt }] },
    }
    return new Promise((resolveWrite) => {
      this.child.stdin.write(`${JSON.stringify(frame)}\n`, (error) => {
        if (!error) return resolveWrite(true)
        active.queuedSteers = Math.max(0, active.queuedSteers - 1)
        this.fail(error)
        resolveWrite(false)
      })
    })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.rejectCurrent(new Error('Claude Code connection closed'))
    this.child.stdin.end()
    if (!await waitForClose(this.child, 750)) await terminate(this.child)
  }

  private readonly cancel = (): void => {
    if (!this.current) return
    this.rejectCurrent(abortError())
    void this.close()
  }

  private read(chunk: Buffer): void {
    if (this.current && this.stdoutLimit > 0) this.stdoutBytes += chunk.length
    if (this.current && this.stdoutLimit > 0 && this.stdoutBytes > this.stdoutLimit) {
      this.fail(new Error('Claude Code stdout exceeded ' + (this.stdoutLimit / (1024 * 1024)) + ' MiB'))
      return
    }
    this.pendingText += this.decoder.write(chunk)
    if (Buffer.byteLength(this.pendingText) > MAX_LINE_BYTES && !this.pendingText.includes('\n')) {
      this.fail(new Error('Claude Code emitted an oversized JSONL frame'))
      return
    }
    while (this.pendingText.includes('\n')) {
      const newline = this.pendingText.indexOf('\n')
      const line = this.pendingText.slice(0, newline).replace(/\r$/, '')
      this.pendingText = this.pendingText.slice(newline + 1)
      try { this.consume(line) } catch (error) { this.fail(error); return }
    }
  }

  private consume(line: string): void {
    if (!line.trim()) return
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) throw new Error('Claude Code emitted an oversized JSONL frame')
    const message = JSON.parse(line) as ClaudeMessage
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Claude Code emitted an invalid JSONL frame')
    if (message.parent_tool_use_id !== undefined && message.parent_tool_use_id !== null
      && typeof message.parent_tool_use_id !== 'string') {
      throw new Error('Claude Code emitted an invalid parent tool use ID')
    }
    if (typeof message.parent_tool_use_id === 'string' && message.parent_tool_use_id) return
    if (typeof message.session_id === 'string') {
      if (!NATIVE_ID_PATTERN.test(message.session_id)) throw new Error('Claude Code emitted an invalid session ID')
      if (this._sessionId && this._sessionId !== message.session_id) throw new Error('Claude Code changed session identity')
      if (!this._sessionId) {
        this._sessionId = message.session_id
        this.current?.turn.onNativeSession?.(message.session_id)
      }
    }
    const active = this.current
    if (!active) return
    if (message.type === 'system' && message.subtype === 'init') active.turn.onProgress?.('waiting')
    const delta = message.type === 'stream_event'
      && message.event?.type === 'content_block_delta'
      && message.event.delta?.type === 'text_delta' ? message.event.delta.text : undefined
    if (typeof delta === 'string') active.output.delta(delta)
    if (message.type === 'assistant') {
      if (typeof message.message?.model === 'string') active.actualModel = message.message.model
      active.output.snapshot(typeof message.uuid === 'string' ? message.uuid : undefined, textBlocks(message))
    }
    if (message.type === 'assistant' || message.type === 'user') {
      this.trackTools(active, message)
      this.publishTools(active, message)
    }
    if (message.type !== 'result') return
    active.resultFailed = message.is_error === true || message.subtype !== 'success'
    active.resultText = !active.resultFailed && message.structured_output != null
      ? JSON.stringify(message.structured_output)
      : typeof message.result === 'string' ? message.result : ''
    if (Array.isArray(message.errors)) {
      active.resultError = boundedError(message.errors.find((value): value is string => typeof value === 'string') ?? '')
    }
    active.outstandingTurns -= 1
    if (active.resultFailed) {
      this.complete(active)
      return
    }
    if (active.outstandingTurns > 0) return
    // Any appended inputs accepted before this result belong to one coalesced
    // follow-up turn, no matter how many stdin frames the caller wrote.
    if (active.queuedSteers > 0) {
      const buffered = active.bufferedSteers.splice(0)
      active.queuedSteers = 0
      active.outstandingTurns = 1
      // Writing right after the root result starts a fresh turn, which is the
      // only safe delivery point for inputs accepted during a tool call.
      for (const text of buffered) void this.writeSteer(active, text)
      return
    }
    this.complete(active)
  }

  private trackTools(active: ActiveTurn, message: ClaudeMessage): void {
    if (!Array.isArray(message.message?.content)) return
    for (const block of message.message.content) {
      if (!isRecord(block)) continue
      if (message.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string') {
        active.pendingTools.add(block.id)
      } else if (message.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        active.pendingTools.delete(block.tool_use_id)
      }
    }
  }

  private publishTools(active: ActiveTurn, message: ClaudeMessage): void {
    if (!active.turn.onActivity || !Array.isArray(message.message?.content)) return
    for (const block of message.message.content) {
      if (!isRecord(block)) continue
      if (message.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        if (active.tools.has(block.id)) continue
        const input = isRecord(block.input) ? block.input : {}
        const status = 'running' as const
        const activity: CodingCommandActivity | CodingToolActivity = /^(bash|powershell)$/i.test(block.name)
          ? { id: block.id, kind: 'command', command: typeof input.command === 'string' ? input.command.slice(0, MAX_CODING_ACTIVITY_CHARS) : block.name, output: '', status }
          : { id: block.id, kind: 'tool', name: block.name.slice(0, 100), status,
              ...fileToolDetails(block.name, input) }
        active.tools.set(activity.id, activity)
        if (active.tools.size > MAX_CODING_ACTIVITIES) active.tools.delete(active.tools.keys().next().value!)
        active.turn.onActivity({ type: 'upsert', activity })
      } else if (message.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        const activity = active.tools.get(block.tool_use_id)
        if (!activity || activity.status !== 'running') continue
        const status = block.is_error === true ? 'failed' as const : 'completed' as const
        const output = typeof block.content === 'string' ? block.content : Array.isArray(block.content)
          ? block.content.filter((part) => isRecord(part) && part.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n') : ''
        const next = activity.kind === 'command' ? { ...activity, status, output: output.slice(0, MAX_CODING_ACTIVITY_CHARS) } : { ...activity, status }
        active.tools.set(next.id, next)
        active.turn.onActivity({ type: 'upsert', activity: next })
      }
    }
  }

  private complete(active: ActiveTurn): void {
    if (this.current !== active) return
    this.current = undefined
    active.turn.signal.removeEventListener('abort', this.cancel)
    this.lastUsed = Date.now()
    const text = active.output.finish(active.resultText ?? '')
    const detail = active.resultError || boundedError(active.resultText ?? '') || boundedError(this.stderrTail.toString('utf8'))
    if (active.resultFailed) active.reject(new Error('Claude Code turn failed: ' + (detail || 'unknown error')))
    else if (!this._sessionId) active.reject(new Error('Claude Code returned no session ID'))
    else active.resolve({ nativeId: this._sessionId, text, finalText: active.resultText ?? '', ...(active.actualModel ? { actualModel: active.actualModel } : {}) })
  }

  private rejectCurrent(error: unknown): void {
    const active = this.current
    if (!active) return
    this.current = undefined
    active.turn.signal.removeEventListener('abort', this.cancel)
    active.reject(active.turn.signal.aborted ? abortError() : error instanceof Error ? error : new Error(String(error)))
  }
  private fail(error: unknown): void {
    this.rejectCurrent(error)
    if (!this.closed) void this.close()
  }
}

export interface ClaudeRunner {
  run(turn: CodingTurn): Promise<CodingReceipt>
  close(): Promise<void>
  closeProject(roots: readonly string[]): Promise<void>
  taskSummaries(): Map<number, { agent: 'claude'; summary: string }>
}

export function createClaudeRunner(options: {
  onLaunch?: CodingCliLaunchObserver
  maxStdoutBytes?: number | (() => number)
  maxStderrBytes?: number | (() => number)
  maxConnections?: number | (() => number)
} = {}): ClaudeRunner {
  const sessions = new Map<string, { connection: ClaudeConnection; timer: ReturnType<typeof setTimeout> }>()
  const active = new Set<ClaudeConnection>()
  let starting = 0
  const retire = async (key: string): Promise<void> => {
    const entry = sessions.get(key)
    if (!entry) return
    sessions.delete(key)
    clearTimeout(entry.timer)
    await entry.connection.close()
  }
  const keep = (connection: ClaudeConnection, id: string): void => {
    const key = connection.cwd + '\0' + id
    const previous = sessions.get(key)
    if (previous && previous.connection !== connection) void previous.connection.close()
    if (previous) clearTimeout(previous.timer)
    const timer = setTimeout(() => { void retire(key) }, IDLE_TTL_MS)
    timer.unref()
    sessions.set(key, { connection, timer })
  }
  return {
    run: async (turn) => {
      validateTurn(turn)
      const key = turn.nativeId ? turn.cwd + '\0' + turn.nativeId : undefined
      let connection = key ? sessions.get(key)?.connection : undefined
      if (key && connection) {
        clearTimeout(sessions.get(key)!.timer)
        sessions.delete(key)
        if (!connection.alive || connection.model !== turn.model) {
          await connection.close()
          connection = undefined
        }
      }
      if (!connection) {
        const configured = options.maxConnections
        const maxConnections = (typeof configured === 'function' ? configured() : configured) ?? MAX_CONNECTIONS
        const idle = [...sessions.entries()]
          .filter(([, entry]) => !entry.connection.busy)
          .sort((left, right) => left[1].connection.lastUsed - right[1].connection.lastUsed)
        while (sessions.size + active.size + starting >= maxConnections && idle.length) await retire(idle.shift()![0])
        if (sessions.size + active.size + starting >= maxConnections) {
          throw new Error('All warm Claude Code connection slots are busy')
        }
        starting++
        try { connection = await ClaudeConnection.start(turn, options.onLaunch) }
        finally { starting-- }
      }
      active.add(connection)
      try {
        const stdout = options.maxStdoutBytes
        const stderr = options.maxStderrBytes
        const receipt = await connection.run(
          turn,
          (typeof stdout === 'function' ? stdout() : stdout) ?? MAX_STDOUT_BYTES,
          (typeof stderr === 'function' ? stderr() : stderr) ?? MAX_STDERR_BYTES,
        )
        keep(connection, receipt.nativeId)
        return receipt
      } catch (error) {
        await connection.close()
        throw error
      } finally {
        active.delete(connection)
      }
    },
    close: async () => {
      await Promise.all([...sessions.keys()].map(retire))
      await Promise.all([...active].map((connection) => connection.close()))
    },
    closeProject: async (roots) => {
      const normalized = roots.map((root) => resolve(root))
      const keys = [...sessions.entries()].filter(([, entry]) => {
        const cwd = resolve(entry.connection.cwd)
        return normalized.some((root) => {
          const path = relative(root, cwd)
          return !path || (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path))
        })
      }).map(([key]) => key)
      await Promise.all(keys.map(retire))
      await Promise.all([...active]
        .filter((connection) => normalized.some((root) => {
          const path = relative(root, resolve(connection.cwd))
          return !path || (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path))
        }))
        .map((connection) => connection.close()))
    },
    taskSummaries: () => {
      const summaries = new Map<number, { agent: 'claude'; summary: string }>()
      for (const connection of active) {
        const pid = connection.pid
        const summary = connection.taskSummary
        if (pid !== undefined && summary) summaries.set(pid, { agent: 'claude', summary })
      }
      return summaries
    },
  }
}

async function runOnce(turn: CodingTurn, options?: ClaudeOptions): Promise<CodingReceipt> {
  validateTurn(turn)
  const connection = await ClaudeConnection.start(turn, undefined, options)
  try { return await connection.run(turn) } finally { await connection.close() }
}

export async function runClaude(turn: CodingTurn): Promise<CodingReceipt> {
  return runOnce(turn)
}

// Consume one inline object, ignoring braces inside JSON strings.
export async function runClaudeCommand(turn: CodingTurn, command: string, decorate?: (prompt: string) => string): Promise<CodingReceipt> {
  const { flags, prompt, nativeCommand } = parseClaudeCommand(command)
  // A native command temporarily enables slash parsing for this process only.
  const input = nativeCommand ? { ...turn, prompt: prompt.trim(), onSteerReady: undefined } : { ...turn, prompt: decorate?.(prompt) ?? prompt }
  const receipt = await runOnce(input, { flags, nativeCommand })
  if (flags.includes('--json-schema')) {
    if (!receipt.finalText) throw new Error('Claude Code returned no structured output')
    JSON.parse(receipt.finalText)
    return { ...receipt, text: receipt.finalText }
  }
  return receipt
}
