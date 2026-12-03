import { createHash } from 'node:crypto'
import type { HeadlessSession, HeadlessSessionSummary, SessionRecord, TranscriptMessage } from '../../src/types/api'

const BOT_INTRO = 'You are the AIO Bot for this workspace.'
const BOT_PROMPT_BOUNDARY = '\n\nUser task:\n'
const BOT_CONVERSATION = /(?:^|\n)AIO Bot conversation ID: ([A-Za-z0-9_.:@-]{1,256})(?:\n|$)/
const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024

export function isAioBotPrompt(text: string): boolean {
  return text.startsWith(BOT_INTRO)
}

export function visibleHeadlessPrompt(text: string): string {
  if (!isAioBotPrompt(text)) return text
  const index = text.indexOf(BOT_PROMPT_BOUNDARY)
  return index < 0 ? '' : text.slice(index + BOT_PROMPT_BOUNDARY.length)
}

export function aioBotConversationId(text: string): string | undefined {
  if (!isAioBotPrompt(text)) return undefined
  const boundary = text.indexOf(BOT_PROMPT_BOUNDARY)
  return BOT_CONVERSATION.exec(boundary < 0 ? text : text.slice(0, boundary))?.[1]
}

export function ompHeadlessConversationId(messages: TranscriptMessage[]): string | undefined {
  for (const message of messages) {
    if (message.role !== 'user') continue
    const id = aioBotConversationId(message.parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n'))
    if (id) return id
  }
  return undefined
}

export function ompHeadlessSummary(projectId: string, session: SessionRecord): HeadlessSessionSummary {
  const bot = isAioBotPrompt(session.title) || isAioBotPrompt(session.preview ?? '')
  return {
    id: 'omp:' + createHash('sha256').update(session.filePath).digest('hex'),
    projectId,
    cwd: session.projectPath,
    pluginId: 'omp',
    ...(bot ? { role: 'bot' as const } : {}),
    title: visibleHeadlessPrompt(session.title) || (bot ? 'OMP Bot' : 'OMP'),
    updatedAt: session.updatedAt,
    resume: session.filePath,
  }
}

export function ompHeadlessTranscript(messages: TranscriptMessage[]): HeadlessSession['messages'] {
  const transcript: HeadlessSession['messages'] = []
  let remaining = MAX_TRANSCRIPT_BYTES
  for (let index = messages.length - 1; index >= 0 && remaining > 0; index--) {
    const message = messages[index]
    if (message.role !== 'user' && message.role !== 'assistant') continue
    const raw = message.parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n')
    const text = message.role === 'user' ? visibleHeadlessPrompt(raw) : raw
    const start = messageTime(message.startedAt)
    const end = messageTime(message.completedAt)
    const timestamp = end ?? messageTime(message.timestamp)
    const entry = {
      role: message.role, text,
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(start !== undefined && end !== undefined ? { durationMs: Math.max(0, end - start) } : {}),
    }
    const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1
    if (bytes > remaining) break
    if (text) transcript.push(entry)
    remaining -= bytes
  }
  return transcript.reverse()
}

function messageTime(value: string | number | undefined): number | undefined {
  const time = typeof value === 'string' ? Date.parse(value) : value
  return time !== undefined && Number.isFinite(time) ? time : undefined
}
