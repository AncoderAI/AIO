import { createReadStream } from 'node:fs'
import { stat, readdir } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, win32 } from 'node:path'

const NATIVE_ID = /^[A-Za-z0-9_.:@-]{1,128}$/
const MAX_TRANSCRIPT_RECORDS = 1_000_000
const MAX_LINE_BYTES = 8 * 1024 * 1024
const MAX_RECOVERED_MESSAGE_BYTES = 8 * 1024 * 1024

interface RecoverableMessage {
  role: 'user' | 'assistant'
  text: string
  timestamp?: number
}

export interface RecoverableNativeSession {
  provider: string
  cwd: string
  nativeId?: string
  messages: RecoverableMessage[]
}

export interface NativeRecoveryOptions {
  codexRoot?: string
  claudeRoot?: string
}

interface NativeTurn {
  text: string
  prompts: string[]
  startedAt?: number
  completedAt?: number
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function samePath(left: string, right: string): boolean {
  if (!isAbsolute(left) || !isAbsolute(right)) return false
  if (/^[A-Za-z]:[\\/]/.test(left) || /^[A-Za-z]:[\\/]/.test(right)) {
    return win32.resolve(left).toLowerCase() === win32.resolve(right).toLowerCase()
  }
  return resolve(left) === resolve(right)
}

async function findTranscripts(root: string, fileName: string, prefixed = false): Promise<string[]> {
  const pending = [root]
  const matches: string[] = []
  for (let pendingIndex = 0; pendingIndex < pending.length; pendingIndex++) {
    const current = pending[pendingIndex]
    let entries: Dirent[]
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isFile() && (entry.name === fileName || prefixed && entry.name.endsWith(`-${fileName}`))) {
        matches.push(join(current, entry.name))
      }
      if (entry.isDirectory()) pending.push(join(current, entry.name))
    }
  }
  return matches
}

async function readJsonLines(path: string): Promise<unknown[] | undefined> {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size <= 0) return undefined
    const values: unknown[] = []
    let pending = Buffer.alloc(0)
    for await (const chunk of createReadStream(path, { highWaterMark: 256 * 1024 })) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
      let newline = pending.indexOf(0x0a)
      while (newline >= 0) {
        const line = pending.subarray(0, newline)
        pending = pending.subarray(newline + 1)
        if (line.length > MAX_LINE_BYTES || values.length >= MAX_TRANSCRIPT_RECORDS) return undefined
        const text = line.toString('utf8')
        if (text.trim()) {
          const value: unknown = JSON.parse(text)
          if (recoveryRecord(value)) values.push(value)
        }
        newline = pending.indexOf(0x0a)
      }
      if (pending.length > MAX_LINE_BYTES) return undefined
    }
    // A hard kill can leave the last JSONL record partially written. Preserve a
    // complete final record, but ignore only a malformed unterminated fragment.
    if (pending.length) {
      try {
        const value: unknown = JSON.parse(pending.toString('utf8'))
        if (recoveryRecord(value)) values.push(value)
      } catch { /* crash fragment */ }
    }
    return values
  } catch {
    return undefined
  }
}

function recoveryRecord(value: unknown): boolean {
  const item = record(value)
  if (!item) return false
  if (item.type === 'session_meta' || item.type === 'user' || item.type === 'assistant') return true
  const payload = record(item.payload)
  return item.type === 'response_item' && payload?.type === 'message'
    || item.type === 'event_msg' && ['task_started', 'task_complete', 'turn_aborted'].includes(String(payload?.type))
}

function contentText(payload: Record<string, unknown>, type: 'input_text' | 'output_text'): string {
  const content = payload.content
  if (!Array.isArray(content)) return ''
  return content.flatMap((part) => {
    const item = record(part)
    return item?.type === type && typeof item.text === 'string' ? [item.text] : []
  }).join('')
}

function time(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function codexTurns(values: unknown[], nativeId: string, cwd: string): NativeTurn[] | undefined {
  const metadata = values.map(record).find((value) => value?.type === 'session_meta')
  const payload = record(metadata?.payload)
  const metadataId = typeof payload?.id === 'string' ? payload.id : payload?.session_id
  if (metadataId !== nativeId || typeof payload?.cwd !== 'string' || !samePath(payload.cwd, cwd)) return undefined

  const turns: NativeTurn[] = []
  let pendingPrompt: string | undefined
  let current: { output: string[]; prompts: string[]; startedAt?: number; completedAt?: number } | undefined
  for (const raw of values) {
    const entry = record(raw)
    const item = record(entry?.payload)
    if (entry?.type === 'response_item' && item?.type === 'message' && item.role === 'user') {
      const prompt = contentText(item, 'input_text')
      if (prompt) {
        if (current) current.prompts.push(prompt)
        else pendingPrompt = prompt
      }
    }
    if (entry?.type === 'event_msg' && item?.type === 'task_started') {
      if (current) turns.push({
        text: current.output.join('\n\n'), prompts: current.prompts,
        startedAt: current.startedAt, completedAt: time(entry.timestamp),
      })
      current = { output: [], prompts: pendingPrompt ? [pendingPrompt] : [], startedAt: time(entry.timestamp) }
      pendingPrompt = undefined
      continue
    }
    if (entry?.type === 'event_msg' && (item?.type === 'task_complete' || item?.type === 'turn_aborted')) {
      if (current) turns.push({
        text: current.output.join('\n\n'), prompts: current.prompts,
        startedAt: current.startedAt, completedAt: time(entry.timestamp),
      })
      current = undefined
      continue
    }
    if (!current || entry?.type !== 'response_item' || item?.type !== 'message' || item.role !== 'assistant') continue
    const text = contentText(item, 'output_text')
    if (text) current.output.push(text)
  }
  if (current) turns.push({ text: current.output.join('\n\n'), prompts: current.prompts, startedAt: current.startedAt })
  return turns
}

function claudeText(message: Record<string, unknown>): string {
  const payload = record(message.message)
  const content = payload?.content
  if (!Array.isArray(content)) return ''
  return content.flatMap((part) => {
    const item = record(part)
    return item?.type === 'text' && typeof item.text === 'string' ? [item.text] : []
  }).join('')
}

function isClaudeRootUser(message: Record<string, unknown>): boolean {
  if (message.type !== 'user' || message.isSidechain === true) return false
  const payload = record(message.message)
  if (payload?.role !== 'user') return false
  if (typeof payload.content === 'string') return true
  return Array.isArray(payload.content) && payload.content.some((part) => record(part)?.type === 'text')
}

function claudePrompt(message: Record<string, unknown>): string | undefined {
  const payload = record(message.message)
  if (typeof payload?.content === 'string') return payload.content
  if (!Array.isArray(payload?.content)) return undefined
  const text = payload.content.flatMap((part) => {
    const item = record(part)
    return item?.type === 'text' && typeof item.text === 'string' ? [item.text] : []
  }).join('')
  return text || undefined
}

function claudeTurns(values: unknown[], nativeId: string, cwd: string): NativeTurn[] | undefined {
  const messages = values.map(record).filter((value): value is Record<string, unknown> => !!value)
  const identified = messages.filter((value) => value.isSidechain !== true
    && (value.sessionId !== undefined || value.cwd !== undefined))
  const matchingIdentity = identified.some((value) => value.sessionId === nativeId
    && typeof value.cwd === 'string' && samePath(value.cwd, cwd))
  if (!matchingIdentity || identified.some((value) => value.sessionId !== undefined && value.sessionId !== nativeId
    || value.cwd !== undefined && (typeof value.cwd !== 'string' || !samePath(value.cwd, cwd)))) return undefined

  const turns: NativeTurn[] = []
  let current: { output: string[]; prompts: string[]; startedAt?: number; completedAt?: number } | undefined
  for (const message of messages) {
    if (message.sessionId !== nativeId || message.isSidechain === true) continue
    if (isClaudeRootUser(message)) {
      if (current) turns.push({
        text: current.output.join('\n\n'), prompts: current.prompts,
        startedAt: current.startedAt, completedAt: current.completedAt ?? time(message.timestamp),
      })
      const prompt = claudePrompt(message)
      current = { output: [], prompts: prompt ? [prompt] : [], startedAt: time(message.timestamp) }
      continue
    }
    if (!current || message.type !== 'assistant') continue
    const text = claudeText(message)
    if (text) {
      current.output.push(text)
      current.completedAt = time(message.timestamp) ?? current.completedAt
    }
  }
  if (current) turns.push({
    text: current.output.join('\n\n'), prompts: current.prompts,
    startedAt: current.startedAt, completedAt: current.completedAt,
  })
  return turns
}

interface StoredTurn {
  message: RecoverableMessage
  prompts: string[]
  sentAt?: number
}

function storedTurns(messages: RecoverableMessage[]): StoredTurn[] {
  const turns: StoredTurn[] = []
  let prompts: string[] = []
  let sentAt: number | undefined
  for (const message of messages) {
    if (message.role === 'user') {
      sentAt ??= message.timestamp
      prompts.push(message.text)
    } else {
      turns.push({ message, prompts, sentAt })
      prompts = []
      sentAt = undefined
    }
  }
  return turns
}

function sameTurn(stored: StoredTurn, native: NativeTurn): boolean {
  if (stored.sentAt !== undefined && native.startedAt !== undefined
    && (native.startedAt < stored.sentAt - 2_000 || native.startedAt > stored.sentAt + 120_000)) return false
  if (native.prompts.length && stored.prompts.length) {
    return native.prompts.some((prompt) => stored.prompts.includes(prompt))
  }
  if (stored.message.text) return native.text.startsWith(stored.message.text)
  const timestamp = stored.message.timestamp
  return timestamp !== undefined && native.startedAt !== undefined
    && timestamp >= native.startedAt - 2_000
    && timestamp <= (native.completedAt ?? native.startedAt) + 2_000
}

function applyRecoveredTurns(session: RecoverableNativeSession, turns: NativeTurn[]): boolean {
  const stored = storedTurns(session.messages)
  const claimed = new Set<number>()
  let changed = false
  // Complete local replies establish ownership first. This prevents one native
  // reply from being copied into another missing turn with the same prompt.
  for (let storedIndex = 0; storedIndex < stored.length; storedIndex++) {
    const item = stored[storedIndex]
    if (!item.message.text || item.message.timestamp === undefined) continue
    let candidates = turns.flatMap((turn, index) =>
      !claimed.has(index) && sameTurn(item, turn) && turn.text.startsWith(item.message.text) ? [index] : [])
    const exact = candidates.filter((index) => turns[index].text === item.message.text)
    if (exact.length) candidates = exact
    if (candidates.length > 1 && storedIndex + 1 < stored.length) {
      const next = stored[storedIndex + 1]
      let latestNext = -1
      for (let index = turns.length - 1; index >= 0; index--) {
        if (!claimed.has(index) && sameTurn(next, turns[index])) {
          latestNext = index
          break
        }
      }
      if (latestNext >= 0) candidates = candidates.filter((candidate) => candidate < latestNext)
    }
    if (candidates.length === 1) claimed.add(candidates[0])
  }
  const incomplete = stored.filter((item) => item.message.timestamp === undefined || !item.message.text)
  // Store only a unique candidate per gap. Repeated prompts can otherwise
  // allocate a quadratic number of indexes in a large transcript.
  const candidateOwners = new Uint32Array(turns.length)
  const candidates = incomplete.map((item) => {
    let candidate = -1
    turns.forEach((turn, index) => {
      if (claimed.has(index) || !sameTurn(item, turn)) return
      candidateOwners[index]++
      candidate = candidate === -1 ? index : -2
    })
    return candidate
  })
  for (let itemIndex = 0; itemIndex < incomplete.length; itemIndex++) {
    const item = incomplete[itemIndex]
    const match = candidates[itemIndex]
    // Repeated commands such as "continue" can refer to different answers.
    // Leave the gap visible when the native record cannot identify one turn.
    if (match < 0 || candidateOwners[match] !== 1) continue
    const recovered = turns[match].text
    if (!recovered || Buffer.byteLength(recovered) > MAX_RECOVERED_MESSAGE_BYTES) continue
    if (item.message.text !== recovered && recovered.startsWith(item.message.text)) {
      item.message.text = recovered
      changed = true
    }
  }
  return changed
}

export async function recoverNativeHistory(
  session: RecoverableNativeSession,
  options: NativeRecoveryOptions = {},
): Promise<boolean> {
  const nativeId = session.nativeId
  if ((session.provider !== 'codex' && session.provider !== 'claude')
    || !nativeId || !NATIVE_ID.test(nativeId) || !isAbsolute(session.cwd)) return false
  const root = session.provider === 'codex'
    ? options.codexRoot ?? join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions')
    : options.claudeRoot ?? join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
  const transcripts = await findTranscripts(root, `${nativeId}.jsonl`, session.provider === 'codex')
  for (const transcript of transcripts) {
    const values = await readJsonLines(transcript)
    if (!values) continue
    const turns = session.provider === 'codex'
      ? codexTurns(values, nativeId, session.cwd)
      : claudeTurns(values, nativeId, session.cwd)
    if (turns && applyRecoveredTurns(session, turns)) return true
  }
  return false
}
