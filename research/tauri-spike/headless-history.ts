import { createHash } from 'node:crypto'
import type { HeadlessSession, HeadlessSessionSummary, SessionRecord, TranscriptMessage } from '../../src/types/api'

const BOT_INTRO = 'You are the AIO Bot for this workspace.'
const BOT_PROMPT_BOUNDARY = '\n\nUser task:\n'
const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024

export function isAioBotPrompt(text: string): boolean {
  return text.startsWith(BOT_INTRO)
}

export function visibleHeadlessPrompt(text: string): string {
  if (!isAioBotPrompt(text)) return text
  const index = text.indexOf(BOT_PROMPT_BOUNDARY)
  return index < 0 ? '' : text.slice(index + BOT_PROMPT_BOUNDARY.length)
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
    const bytes = Buffer.byteLength(JSON.stringify({ role: message.role, text })) + 1
    if (bytes > remaining) break
    if (text) transcript.push({ role: message.role, text })
    remaining -= bytes
  }
  return transcript.reverse()
}
