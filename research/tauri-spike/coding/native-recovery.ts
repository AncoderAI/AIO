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
  onChecked?(stamp: TranscriptStamp): void
}

export interface TranscriptStamp {
  path: string
  version: string
}

async function transcriptVersion(path: string): Promise<string | undefined> {
  const info = await stat(path, { bigint: true }).catch(() => undefined)
  return info?.isFile() ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':') : undefined
}

export async function transcriptUnchanged(stamp: TranscriptStamp): Promise<boolean> {
  return await transcriptVersion(stamp.path) === stamp.version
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
  let pendingPrompts: string[] = []
  let current: { output: string[]; prompts: string[]; startedAt?: number; completedAt?: number } | undefined
  for (const raw of values) {
    const entry = record(raw)
    const item = record(entry?.payload)
    if (entry?.type === 'response_item' && item?.type === 'message' && item.role === 'user') {
      const prompt = contentText(item, 'input_text')
      if (prompt) pendingPrompts.push(prompt)
    }
    if (entry?.type === 'event_msg' && item?.type === 'task_started') {
      if (current) turns.push({
        text: current.output.join('\n\n'), prompts: current.prompts,
        startedAt: current.startedAt, completedAt: time(entry.timestamp),
      })
      current = { output: [], prompts: pendingPrompts, startedAt: time(entry.timestamp) }
      pendingPrompts = []
      continue
    }
    if (entry?.type === 'event_msg' && (item?.type === 'task_complete' || item?.type === 'turn_aborted')) {
      if (current) turns.push({
        text: current.output.join('\n\n'), prompts: [...current.prompts, ...pendingPrompts],
        startedAt: current.startedAt, completedAt: time(entry.timestamp),
      })
      current = undefined
      pendingPrompts = []
      continue
    }
    if (!current || entry?.type !== 'response_item' || item?.type !== 'message' || item.role !== 'assistant') continue
    // A reply before another task_started confirms these are inputs to this turn.
    if (pendingPrompts.length) {
      current.prompts = current.prompts.concat(pendingPrompts)
      pendingPrompts = []
    }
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
  // A provider log may cover only part of the local history. A missing prompt
  // rules out a turn only if every native turn actually supplies its prompts.
  const prompts = turns.every(turn => turn.prompts.length)
    ? new Set(turns.flatMap(turn => turn.prompts))
    : undefined
  const stored = storedTurns(session.messages).filter(turn =>
    !prompts || !turn.prompts.length || turn.prompts.some(prompt => prompts.has(prompt)))
  let changed = false
  const compatible = (storedIndex: number, nativeIndex: number) => {
    const item = stored[storedIndex]
    const turn = turns[nativeIndex]
    if (!sameTurn(item, turn)) return false
    return !item.message.text || turn.text.startsWith(item.message.text)
  }
  // Earliest and latest monotonic alignments bound every valid assignment.
  // A gap is safe to repair only when both bounds select the same native turn.
  const earliest = new Int32Array(stored.length).fill(-1)
  let nextNative = 0
  for (let index = 0; index < stored.length; index++) {
    while (nextNative < turns.length && !compatible(index, nextNative)) nextNative++
    if (nextNative >= turns.length) return false
    earliest[index] = nextNative++
  }
  const latest = new Int32Array(stored.length).fill(-1)
  nextNative = turns.length - 1
  for (let index = stored.length - 1; index >= 0; index--) {
    while (nextNative >= 0 && !compatible(index, nextNative)) nextNative--
    if (nextNative < 0) return false
    latest[index] = nextNative--
  }
  for (let itemIndex = 0; itemIndex < stored.length; itemIndex++) {
    const item = stored[itemIndex]
    if (item.message.timestamp !== undefined && item.message.text) continue
    const match = earliest[itemIndex]
    if (match !== latest[itemIndex]) continue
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
    const version = transcripts.length === 1 && options.onChecked ? await transcriptVersion(transcript) : undefined
    const values = await readJsonLines(transcript)
    if (!values) continue
    const turns = session.provider === 'codex'
      ? codexTurns(values, nativeId, session.cwd)
      : claudeTurns(values, nativeId, session.cwd)
    if (!turns) continue
    const changed = applyRecoveredTurns(session, turns)
    if (version && version === await transcriptVersion(transcript)) options.onChecked?.({ path: transcript, version })
    if (changed) return true
  }
  return false
}
