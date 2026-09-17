import type { MessagePart } from '@/types/api'

/** Record and field coercion for raw Prime events. */

export type UnknownRecord = Record<string, unknown>

export function record(value: unknown): UnknownRecord | undefined {
  return value && typeof value === 'object' ? value as UnknownRecord : undefined
}

export function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function resultText(value: unknown): string {
  if (typeof value === 'string') return value
  const result = record(value)
  if (!result) return ''
  if (typeof result.output === 'string') return result.output
  if (typeof result.text === 'string') return result.text
  if (Array.isArray(result.content)) return result.content.map((item) => { const block = record(item); return block?.type === 'text' && typeof block.text === 'string' ? block.text : '' }).filter(Boolean).join('\n')
  try { return JSON.stringify(value, null, 2) } catch { return String(value) }
}

export function agentMessagePart(raw: Record<string, unknown>): Extract<MessagePart, { type: 'agentMessage' }> | undefined {
  if (raw.customType !== 'agent_message') return undefined
  const details = record(raw.details)
  const from = record(details?.from)
  const text = string(details?.message) ?? string(raw.content) ?? ''
  return { type: 'agentMessage', text, agentName: string(from?.sessionName) }
}

/** Best-effort error string from provider retry/notice/assistant error payloads. */
export function readableErrorText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed || undefined
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = readableErrorText(item)
      if (nested) return nested
    }
    return undefined
  }
  const rec = record(value)
  if (!rec) return undefined
  for (const key of ['error', 'message', 'errorMessage', 'finalError', 'text'] as const) {
    const candidate = string(rec[key])?.trim()
    if (candidate) return candidate
  }
  const fromContent = resultText(rec.content).trim()
  if (fromContent) return fromContent
  if (Array.isArray(rec.retryErrors)) {
    for (const item of rec.retryErrors) {
      const nested = readableErrorText(item)
      if (nested) return nested
    }
  }
  return undefined
}

/**
 * Only an assistant message may fill an assistant row. The harness emits
 * `message_end` for the `user` and `toolResult` messages of a turn as well, and
 * filling from one of those echoes the user's own prompt back at them — and,
 * because the row is then no longer empty, suppresses the provider error that
 * explains why the turn produced nothing.
 */
export function partsFromAssistantMessage(message: UnknownRecord | undefined): MessagePart[] {
  if (!message || string(message.role) !== 'assistant') return []
  const parts: MessagePart[] = []
  const content = message.content
  if (typeof content === 'string' && content.trim()) parts.push({ type: 'text', text: content })
  else if (Array.isArray(content)) {
    for (const raw of content) {
      const item = record(raw)
      if (!item || typeof item.type !== 'string') continue
      if (item.type === 'text' && typeof item.text === 'string' && item.text) parts.push({ type: 'text', text: item.text })
      else if (item.type === 'thinking') {
        const text = string(item.thinking) ?? string(item.text)
        if (text) parts.push({ type: 'thinking', text })
      } else if ((item.type === 'toolCall' || item.type === 'tool_call') && typeof item.name === 'string') {
        parts.push({
          type: 'toolCall',
          id: typeof item.id === 'string' ? item.id : undefined,
          name: item.name,
          args: item.arguments ?? item.args,
        })
      }
    }
  }
  // OMP reports a failed turn as an empty-content assistant message carrying
  // `errorMessage`/`errorStatus`; without it the turn renders as a bare
  // "completed with no response" instead of the provider's refusal.
  const error = readableErrorText(message.error) ?? readableErrorText(message.errorMessage)
  if (error && !parts.some((part) => part.type === 'text')) parts.push({ type: 'text', text: error })
  return parts
}

export function lastAssistantPartsFromMessages(messages: unknown): MessagePart[] {
  if (!Array.isArray(messages)) return []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = record(messages[index])
    if (string(message?.role) !== 'assistant') continue
    const parts = partsFromAssistantMessage(message)
    if (parts.length) return parts
  }
  return []
}
