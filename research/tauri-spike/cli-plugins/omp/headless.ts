import { randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'

import type { AgentRpcManager } from '../../../../electron/main/agent-rpc/manager'
import { parseOmpOperation } from '../../../../electron/main/agent-rpc/command-schema'
import { canonicalSessionPath } from '../../../../electron/main/session-paths'
import { PRIME_THINKING_LEVELS, type PrimeEventEnvelope, type PromptImage, type RuntimeInfo } from '../../../../src/types/api'
import { fileToolDetails } from '../../../../src/lib/coding-activities'
import { isRecord } from '../../../../electron/main/validation'
import type { HeadlessOmpUpdate, OmpStartReceipt } from '../../headless/headless-service'

interface OmpSessionMetadata { projectPath: string }

export interface OmpHeadlessOptions {
  smoke: boolean
  smokePromptPrefix?: string
  agents: Pick<AgentRpcManager, 'startUnattended' | 'runPromptWithOutcome' | 'command' | 'ompOperation' | 'stop' | 'has' | 'list'>
  requireSessionPath(path: string): Promise<string>
  summaryReader?: (path: string, stat: Stats) => Promise<OmpSessionMetadata>
  publishText(runtimeId: string, update: HeadlessOmpUpdate): void
  botConfigOverlayPath?: string
}

function responseText(value: unknown): string {
  if (!isRecord(value)) return ''
  for (const key of ['text', 'message', 'content', 'result', 'data']) {
    const candidate = value[key]
    if (typeof candidate === 'string') return candidate
    const nested = responseText(candidate)
    if (nested) return nested
  }
  return ''
}

function isOmpConfigCompatibilityFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /OMP (?:RPC exited|does not support RPC protocol)/i.test(message)
}

function operationData(type: unknown, data: unknown) {
  if (type === 'get_tree') return treeSummary(data)
  // Never forward model headers, compaction summaries or extra message fields.
  if (type === 'compact') return { compacted: true }
  if (type === 'get_last_assistant_text') {
    if (!isRecord(data) || (data.text !== null && typeof data.text !== 'string')) throw new Error('Invalid OMP text')
    return { text: data.text }
  }
  if (type === 'get_available_models') {
    if (!isRecord(data) || !Array.isArray(data.models)) throw new Error('Invalid OMP models')
    return { models: data.models.flatMap((model) => {
      if (!isRecord(model) || typeof model.provider !== 'string' || typeof model.id !== 'string') return []
      return [{ provider: model.provider, id: model.id, name: typeof model.name === 'string' ? model.name : undefined }]
    }) }
  }
  if (type === 'get_available_thinking_levels') {
    if (!isRecord(data) || !Array.isArray(data.levels)) throw new Error('Invalid OMP thinking levels')
    return { levels: data.levels.filter((level) => PRIME_THINKING_LEVELS.includes(level)) }
  }
  return data
}

// Native tree entries include private thinking, tool output and message bodies.
function treeSummary(data: unknown) {
  if (!isRecord(data) || !Array.isArray(data.tree)) throw new Error('Invalid OMP tree')
  const pending: unknown[] = [...data.tree].reverse()
  const entries = []
  while (pending.length) {
    const node = pending.pop()
    if (!isRecord(node) || !isRecord(node.entry)) continue
    const { id, parentId, type, timestamp } = node.entry
    entries.push({ id, parentId, type, timestamp })
    if (Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i])
    }
  }
  return { leafId: data.leafId, entries }
}

export class OmpHeadlessExecution {
  private readonly progress = new Map<string, (update: HeadlessOmpUpdate) => void>()
  private readonly smokeCancels = new Map<string, AbortController>()

  constructor(private readonly options: OmpHeadlessOptions) {}

  async start(cwd: string, prompt: string, images?: readonly PromptImage[], model?: string, resume?: string, environment?: NodeJS.ProcessEnv, onReady?: (runtime: RuntimeInfo) => void, check?: () => void, onUpdate?: (update: HeadlessOmpUpdate) => void): Promise<OmpStartReceipt> {
    check?.()
    if (this.options.smoke) return this.startSmoke(cwd, prompt, resume)
    await this.validateResume(cwd, resume)
    const start = (configOverlayPath?: string) => {
      check?.()
      return this.options.agents.startUnattended(
        { cwd, sessionPath: resume, ...(model ? { model } : {}) },
        // The Tauri RPC adapter installs agent-safety.cjs on every launch.
        // The headless process has no terminal to answer native approval prompts.
        'yolo',
        { evictIdle: false, promptOnly: true, ...(environment ? { environment } : {}), ...(configOverlayPath ? { configOverlayPath } : {}) },
      )
    }
    const botConfigOverlayPath = environment ? this.options.botConfigOverlayPath : undefined
    let runtime: RuntimeInfo
    try {
      runtime = await start(botConfigOverlayPath)
    } catch (error) {
      // Older OMP releases do not accept --config. A failed pre-prompt start
      // is safe to retry without the optional overlay; the Bot remains usable
      // with that release's native wait behavior.
      if (!botConfigOverlayPath || !isOmpConfigCompatibilityFailure(error)) throw error
      runtime = await start()
    }
    try { onReady?.(runtime) }
    catch (error) {
      await this.options.agents.stop(runtime.runtimeId).catch(() => false)
      throw error
    }
    if (onUpdate) this.progress.set(runtime.runtimeId, onUpdate)
    const done = (async () => {
      try {
        check?.()
        const outcome = images?.length
          ? await this.options.agents.runPromptWithOutcome(runtime.runtimeId, { type: 'prompt', message: prompt, images: [...images] })
          : await this.options.agents.runPromptWithOutcome(runtime.runtimeId, prompt)
        const response = outcome.kind === 'success'
          ? await this.options.agents.command(runtime.runtimeId, { type: 'get_last_assistant_text' }).catch(() => ({}))
          : {}
        return { outcome, text: responseText(response) }
      } finally {
        this.progress.delete(runtime.runtimeId)
        await this.options.agents.stop(runtime.runtimeId).catch(() => false)
      }
    })()
    return { runtime, done }
  }

  async operation(cwd: string, resume: string | undefined, input: string, signal?: AbortSignal, check?: () => void): Promise<{ text: string; resume: string }> {
    signal?.throwIfAborted()
    if (!resume || this.options.smoke) throw new Error('/omp requires an existing native OMP session')
    const command = parseOmpOperation(input)
    const sessionPath = await this.validateResume(cwd, resume)
    if (!sessionPath) throw new Error('Missing OMP session path')
    signal?.throwIfAborted()
    const { agents } = this.options
    const existing = agents.list().find((entry) => entry.sessionFile === canonicalSessionPath(sessionPath))
    if (!existing && (command.type === 'steer_subagent' || command.type === 'cancel_subagent')) {
      throw new Error('Subagent control requires a live OMP session')
    }
    check?.()
    const runtime = existing ?? await agents.startUnattended(
      { cwd, sessionPath }, 'write', { evictIdle: false, promptOnly: true, noTitle: true },
    )
    const stop = () => agents.stop(runtime.runtimeId).catch(() => false)
    if (!existing) signal?.addEventListener('abort', stop, { once: true })
    try {
      signal?.throwIfAborted()
      check?.()
      const response = await agents.ompOperation(runtime.runtimeId, sessionPath, input)
      signal?.throwIfAborted()
      if (response.success !== true) throw new Error(typeof response.error === 'string' ? response.error : 'OMP operation failed')
      const data = operationData(command.type, response.data)
      return { text: JSON.stringify(data ?? null), resume: sessionPath }
    } finally {
      signal?.removeEventListener('abort', stop)
      if (!existing) await stop()
    }
  }

  async cancel(runtimeId: string): Promise<boolean> {
    const smokeController = this.smokeCancels.get(runtimeId)
    if (smokeController) { smokeController.abort(); return true }
    if (!this.options.agents.has(runtimeId)) return false
    await this.options.agents.command(runtimeId, { type: 'abort' })
    return true
  }

  async steer(runtimeId: string, prompt: string, images?: readonly PromptImage[]): Promise<boolean> {
    if (this.options.smoke) return false
    const runtime = this.options.agents.list().find((entry) => entry.runtimeId === runtimeId)
    if (!runtime?.isStreaming || runtime.isCompacting) return false
    const receipt = await this.options.agents.command(runtimeId, { type: 'steer', message: prompt, ...(images?.length ? { images: [...images] } : {}) })
    return receipt.success !== false
  }

  onEvent(envelope: PrimeEventEnvelope): void {
    const update = decodeUpdate(envelope.event)
    if (!update) return
    const listener = this.progress.get(envelope.runtimeId)
    if (listener) listener(update)
    else this.options.publishText(envelope.runtimeId, update)
  }

  private async validateResume(cwd: string, resume?: string): Promise<string | undefined> {
    if (!resume) return
    const safePath = await this.options.requireSessionPath(resume)
    const reader = this.options.summaryReader
    if (!reader) throw new Error('OMP session metadata reader is unavailable')
    const metadata = await reader(safePath, await stat(safePath))
    const sessionCwd = await realpath(resolve(metadata.projectPath)).catch(() => '')
    if (sessionCwd !== cwd) throw new Error('OMP session belongs to a different project')
    return safePath
  }

  private startSmoke(cwd: string, prompt: string, resume?: string): OmpStartReceipt {
    const prefix = this.options.smokePromptPrefix
    const marker = '\n\nUser task:\n'
    if (prefix && prompt.startsWith(prefix)) {
      prompt = prompt.slice(prefix.length)
    } else if (prefix?.endsWith(marker)) {
      const systemPrompt = prefix.slice(0, -marker.length)
      if (prompt.startsWith(systemPrompt)) {
        const boundary = prompt.indexOf(marker, systemPrompt.length)
        if (boundary >= 0) prompt = prompt.slice(boundary + marker.length)
      }
    }
    const runtimeId = randomUUID()
    if (resume && (dirname(resolve(resume)) !== cwd || !/^\.aio-smoke-omp-[0-9a-f-]{36}\.jsonl$/.test(basename(resume)))) {
      throw new Error('OMP session belongs to a different project')
    }
    const controller = new AbortController()
    this.smokeCancels.set(runtimeId, controller)
    const sessionFile = resume ?? resolve(cwd, `.aio-smoke-omp-${runtimeId}.jsonl`)
    const runtime = { runtimeId, harness: 'omp' as const, cwd, sessionFile, isStreaming: true }
    const done = prompt === 'AIO smoke wait for cancel'
      ? new Promise<Awaited<OmpStartReceipt['done']>>((complete) => {
          controller.signal.addEventListener('abort', () => complete({
            outcome: { kind: 'cancelled', message: 'AIO smoke cancelled', runtime: { ...runtime, isStreaming: false }, subagentTraces: [] },
            text: '',
          }), { once: true })
        })
      : prompt === 'AIO smoke stream'
        ? new Promise<Awaited<OmpStartReceipt['done']>>((complete) => {
            setTimeout(() => {
              this.onEvent({ runtimeId, event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'AIO smoke ' } } })
              setTimeout(() => {
                this.onEvent({ runtimeId, event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'streamed reply' } } })
                complete({
                  outcome: { kind: 'success', runtime: { ...runtime, isStreaming: false }, subagentTraces: [] },
                  text: 'AIO smoke streamed reply',
                })
              }, 20)
            }, 0)
          })
        : Promise.resolve({
            outcome: { kind: 'success' as const, runtime: { ...runtime, isStreaming: false }, subagentTraces: [] },
            text: 'AIO smoke reply: ' + prompt,
          })
    void done.finally(() => this.smokeCancels.delete(runtimeId))
    return { runtime, done }
  }
}

function decodeUpdate(event: PrimeEventEnvelope['event']): HeadlessOmpUpdate | undefined {
  if ((event.type === 'tool_execution_start' || event.type === 'tool_execution_end')
    && typeof event.toolCallId === 'string' && event.toolCallId
    && typeof event.toolName === 'string' && event.toolName) {
    return {
      kind: 'tool',
      tool: {
        id: event.toolCallId,
        name: event.toolName.slice(0, 100),
        ...fileToolDetails(event.toolName, event.args),
        status: event.type === 'tool_execution_start' ? 'running' : event.isError === true ? 'failed' : 'completed',
      },
    }
  }
  if (event.type === 'message_update') {
    const delta = isRecord(event.assistantMessageEvent) ? event.assistantMessageEvent
      : isRecord(event.delta) ? event.delta : undefined
    if (delta?.type === 'text_delta' && typeof delta.delta === 'string') return { kind: 'append', text: delta.delta }
  }
  if (event.type === 'message_end' && isRecord(event.message) && event.message.role === 'assistant') {
    const { content } = event.message
    if (typeof content === 'string' && content) return { kind: 'complete', text: content }
    if (Array.isArray(content)) {
      const text = content.flatMap((block) => isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('')
      if (text) return { kind: 'complete', text }
    }
  }
}
