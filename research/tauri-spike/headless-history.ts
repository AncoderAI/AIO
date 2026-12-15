import { createHash } from 'node:crypto'
import type { HeadlessSession, HeadlessSessionSummary, SessionRecord, TranscriptMessage } from '../../src/types/api'

const BOT_INTRO = 'You are the AIO Bot for this workspace.'
export const AIO_FOLLOW_UP_INTRO = 'You are running as an AIO headless coding agent.'
const HEADLESS_PROMPT_INTROS = [BOT_INTRO, AIO_FOLLOW_UP_INTRO]
const BOT_PROMPT_BOUNDARY = '\n\nUser task:\n'
const BOT_CONVERSATION = /(?:^|\n)AIO Bot conversation ID: ([A-Za-z0-9_.:@-]{1,256})(?:\n|$)/
const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024
const MAX_TRANSCRIPT_MESSAGES = 200

interface HeadlessMessagePage {
  messages: HeadlessSession['messages']
  olderCursor?: string
}

function pageCursor(value: string | undefined, length: number): { index: number; charEnd?: number } {
  if (!value) return { index: length }
  const match = /^(\d+)(?::(\d+))?$/.exec(value)
  if (!match) throw new TypeError('Invalid headless history cursor')
  const index = Number(match[1])
  const charEnd = match[2] === undefined ? undefined : Number(match[2])
  if (!Number.isSafeInteger(index) || index < 0 || index > length
    || (charEnd !== undefined && (!Number.isSafeInteger(charEnd) || charEnd < 1 || index >= length))) {
    throw new TypeError('Invalid headless history cursor')
  }
  return { index, ...(charEnd === undefined ? {} : { charEnd }) }
}

function tailWithinBytes(text: string, byteLimit: number): string {
  if (byteLimit <= 0) return ''
  const encoded = Buffer.from(text)
  if (encoded.byteLength <= byteLimit) return text
  let start = encoded.byteLength - byteLimit
  while (start < encoded.byteLength && (encoded[start] & 0xc0) === 0x80) start++
  return encoded.subarray(start).toString('utf8')
}

export function paginateHeadlessMessages(
  messages: HeadlessSession['messages'],
  before?: string,
): HeadlessMessagePage {
  const cursor = pageCursor(before, messages.length)
  const page: HeadlessSession['messages'] = []
  let remaining = MAX_TRANSCRIPT_BYTES
  let index = cursor.index
  let charEnd = cursor.charEnd
  let olderCursor: string | undefined
  while (page.length < MAX_TRANSCRIPT_MESSAGES && remaining > 0 && (index > 0 || charEnd !== undefined)) {
    const messageIndex = charEnd === undefined ? --index : index
    const source = messages[messageIndex]
    const end = Math.min(charEnd ?? source.text.length, source.text.length)
    const candidate = { ...source, text: source.text.slice(0, end) }
    let entry = candidate
    let bytes = Buffer.byteLength(JSON.stringify(entry)) + 1
    if (bytes > remaining && candidate.activities?.length) {
      const { activities: _activities, ...withoutActivities } = candidate
      entry = withoutActivities
      bytes = Buffer.byteLength(JSON.stringify(entry)) + 1
    }
    if (bytes > remaining) {
      const base = { ...entry, text: '' }
      const text = tailWithinBytes(entry.text, remaining - Buffer.byteLength(JSON.stringify(base)) - 1)
      if (!text) break
      entry = { ...entry, text }
      bytes = Buffer.byteLength(JSON.stringify(entry)) + 1
    }
    page.unshift(entry)
    remaining -= bytes
    const consumedStart = end - entry.text.length
    if (consumedStart > 0) {
      olderCursor = `${messageIndex}:${consumedStart}`
      break
    }
    charEnd = undefined
    olderCursor = messageIndex > 0 ? String(messageIndex) : undefined
  }
  return { messages: page, ...(olderCursor ? { olderCursor } : {}) }
}

export function isAioBotPrompt(text: string): boolean {
  return text.startsWith(BOT_INTRO)
}

export function visibleHeadlessPrompt(text: string): string {
  if (!HEADLESS_PROMPT_INTROS.some((intro) => text.startsWith(intro))) return text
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
  const lastUserInput = visibleHeadlessPrompt(session.lastUserInput ?? '').trim().slice(0, 512)
  const bot = isAioBotPrompt(session.title) || isAioBotPrompt(session.preview ?? '')
  return {
    id: 'omp:' + createHash('sha256').update(session.filePath).digest('hex'),
    projectId,
    cwd: session.projectPath,
    pluginId: 'omp',
    ...(bot ? { role: 'bot' as const } : {}),
    title: visibleHeadlessPrompt(session.title) || (bot ? 'OMP Bot' : 'OMP'),
    ...(lastUserInput ? { lastUserInput } : {}),
    updatedAt: session.updatedAt,
    resume: session.filePath,
  }
}

export function ompHeadlessTranscript(messages: TranscriptMessage[]): HeadlessSession['messages'] {
  return ompHeadlessTranscriptPage(messages).messages
}

export function ompHeadlessTranscriptPage(messages: TranscriptMessage[], before?: string): HeadlessMessagePage {
  const transcript: HeadlessSession['messages'] = []
  for (let index = 0; index < messages.length; index++) {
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
    if (text) transcript.push(entry)
  }
  return paginateHeadlessMessages(transcript, before)
}

function messageTime(value: string | number | undefined): number | undefined {
  const time = typeof value === 'string' ? Date.parse(value) : value
  return time !== undefined && Number.isFinite(time) ? time : undefined
}
