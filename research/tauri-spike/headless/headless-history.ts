import { createHash } from 'node:crypto'
import { BOT_PROMPT_BOUNDARY, headlessTaskPrompt, isAioBotPrompt, visibleHeadlessPrompt } from '../../../src/lib/headlessPrompt'
import type { HeadlessSession, HeadlessSessionSummary, SessionRecord, TranscriptMessage } from '../../../src/types/api'

export { AIO_FOLLOW_UP_INTRO, isAioBotPrompt, visibleHeadlessPrompt } from '../../../src/lib/headlessPrompt'

const BOT_CONVERSATION = /(?:^|\n)AIO Bot conversation ID: ([A-Za-z0-9_.:@-]{1,256})(?:\n|$)/
// A stored message is bounded to 8 MiB. Leave enough room for its bounded
// activities while staying comfortably below the 32 MiB desktop frame limit.
const MAX_TRANSCRIPT_BYTES = 30 * 1024 * 1024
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

function tailWithinEntry<T extends { text: string }>(entry: T, byteLimit: number): string {
  if (byteLimit <= 0) return ''
  let low = 0
  let high = entry.text.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    const candidate = { ...entry, text: entry.text.slice(middle) }
    if (Buffer.byteLength(JSON.stringify(candidate)) + 1 <= byteLimit) high = middle
    else low = middle + 1
  }
  // Keep UTF-16 surrogate pairs together. The skipped pair remains in the
  // preceding fragment, so concatenating pages reconstructs the exact text.
  if (low < entry.text.length && /[\uDC00-\uDFFF]/.test(entry.text[low])) low++
  const text = entry.text.slice(low)
  return Buffer.byteLength(JSON.stringify({ ...entry, text })) + 1 <= byteLimit ? text : ''
}

export function paginateHeadlessMessages(
  messages: HeadlessSession['messages'],
  before?: string,
  compactLimit?: number,
): HeadlessMessagePage {
  const cursor = pageCursor(before, messages.length)
  const page: HeadlessSession['messages'] = []
  let remaining = compactLimit === undefined ? MAX_TRANSCRIPT_BYTES : 6_144
  let index = cursor.index
  let charEnd = cursor.charEnd
  let olderCursor: string | undefined
  while (page.length < (compactLimit ?? MAX_TRANSCRIPT_MESSAGES) && remaining > 0 && (index > 0 || charEnd !== undefined)) {
    const messageIndex = charEnd === undefined ? --index : index
    const source = messages[messageIndex]
    const end = Math.min(charEnd ?? source.text.length, source.text.length)
    // Activities describe the completed message and belong on its newest
    // fragment only. Repeating them on older text fragments duplicates tools.
    const candidate = compactLimit !== undefined ? {
      role: source.role, text: source.text.slice(0, end), timestamp: source.timestamp,
      ...(source.headlessJobId ? { headlessJobId: source.headlessJobId } : {}),
    }
      : charEnd === undefined || end === source.text.length
      ? { ...source, text: source.text.slice(0, end) }
      : { ...source, text: source.text.slice(0, end), activities: undefined }
    let entry = candidate
    let bytes = Buffer.byteLength(JSON.stringify(entry)) + 1
    if (bytes > remaining) {
      // Do not split an otherwise valid older message just to fill the tail of
      // this page. The next request can return that message intact.
      if (page.length) break
      const text = tailWithinEntry(entry, remaining)
      if (!text) throw new Error('Headless history message exceeds the desktop transport limit')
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

/** Translate a page-local opaque cursor into a stable conversation position. */
export function offsetHeadlessCursor(cursor: string, offset: number): string {
  const match = /^(\d+)(?::(\d+))?$/.exec(cursor)
  if (!match || !Number.isSafeInteger(offset) || offset < 0) throw new TypeError('Invalid headless history cursor')
  const index = Number(match[1]) + offset
  if (!Number.isSafeInteger(index)) throw new TypeError('Invalid headless history cursor')
  return `g${index}${match[2] === undefined ? '' : ':' + match[2]}`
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

export function ompHistoryId(filePath: string): string {
  return 'omp:' + createHash('sha256').update(filePath).digest('hex')
}

export function ompHeadlessSummary(projectId: string, session: SessionRecord): HeadlessSessionSummary {
  const lastUserInput = visibleHeadlessPrompt(session.lastUserInput ?? '').trim().slice(0, 512)
  const bot = isAioBotPrompt(session.title) || isAioBotPrompt(session.preview ?? '')
  return {
    id: ompHistoryId(session.filePath),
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

export function ompHeadlessTranscriptPage(messages: TranscriptMessage[], before?: string, compactLimit?: number): HeadlessMessagePage {
  const transcript: HeadlessSession['messages'] = []
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (message.role !== 'user' && message.role !== 'assistant') continue
    const raw = message.parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n')
    const text = message.role === 'user' ? headlessTaskPrompt(raw) : raw
    // OMP can spend a whole turn calling tools without producing assistant text.
    // Keep only tool names and outcomes, never raw commands, results or reasoning.
    const activities = message.role === 'assistant' && !text.trim() && compactLimit === undefined
      ? message.parts.flatMap((part, i) => {
        if (part.type !== 'toolCall') return []
        const result = message.parts[i + 1]
        if (result?.type !== 'toolResult' || result.streaming) return []
        return [{
          id: `omp-${index}-${i}`, kind: 'tool' as const, name: part.name.slice(0, 100),
          status: result.isError ? 'failed' as const : 'completed' as const,
        }]
      }).slice(-50) : []
    const start = messageTime(message.startedAt)
    const end = messageTime(message.completedAt)
    const timestamp = end ?? messageTime(message.timestamp)
    const entry = {
      role: message.role, text,
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(start !== undefined && end !== undefined ? { durationMs: Math.max(0, end - start) } : {}),
    }
    if (activities.length) transcript.push({ ...entry, activities })
    else if (text) transcript.push(entry)
  }
  return paginateHeadlessMessages(transcript, before, compactLimit)
}

function messageTime(value: string | number | undefined): number | undefined {
  const time = typeof value === 'string' ? Date.parse(value) : value
  return time !== undefined && Number.isFinite(time) ? time : undefined
}
