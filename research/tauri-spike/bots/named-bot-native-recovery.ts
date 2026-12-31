import { open, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import type { HeadlessProvider } from '../../../src/types/api'
import { isRecord } from '../../../electron/main/validation'
import { isBucketedSessionPath } from '../../../electron/main/sessions/bucketed'
import { ompSessionRoot } from '../../../electron/main/sessions/omp'

interface RecoveryInput {
  agent: HeadlessProvider
  cwd: string
  resume: string
  prompt: string
  startedAt: string
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const TURN_MARKER = /\[AIO task turn [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\]/i
const MAX_FILE_BYTES = 32 * 1024 * 1024

async function piSessionPath(root: string, sessionId: string): Promise<string | undefined> {
  if (!UUID.test(sessionId)) return
  let match: string | undefined
  for (const bucket of await readdir(root, { withFileTypes: true })) {
    if (!bucket.isDirectory()) continue
    const directory = join(root, bucket.name)
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(`_${sessionId}.jsonl`)) continue
      if (match) return
      match = join(directory, entry.name)
    }
  }
  return match
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((part) => isRecord(part) && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text).join('')
}

export function supportsNamedBotNativeHistory(agent: HeadlessProvider): boolean {
  return agent === 'omp' || agent === 'pi'
}

/** Recover only a completed, unambiguous generation. Reading history never starts an Agent. */
export async function reconcileNamedBotNativeHistory(
  input: RecoveryInput,
  options: { ompSessionsRoot?: string; piSessionsRoot?: string } = {},
): Promise<{ result?: string; error?: string }> {
  if (!supportsNamedBotNativeHistory(input.agent)) return { error: 'This Agent has no verified per-turn history recovery adapter.' }
  if (!TURN_MARKER.test(input.prompt) || !Number.isFinite(Date.parse(input.startedAt))) {
    return { error: 'No recorded generation marker is available to identify this turn.' }
  }
  try {
    const root = await realpath(input.agent === 'omp' ? options.ompSessionsRoot ?? ompSessionRoot()
      : options.piSessionsRoot ?? join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'sessions'))
    const candidate = input.agent === 'omp' ? input.resume : await piSessionPath(root, input.resume)
    if (!candidate || !isAbsolute(candidate)) return { error: 'Native session history was not uniquely located.' }
    const file = await realpath(candidate)
    const name = basename(file, '.jsonl')
    const sessionId = name.slice(name.lastIndexOf('_') + 1)
    if (!isBucketedSessionPath(root, file) || !UUID.test(sessionId) || (input.agent === 'pi' && input.resume !== sessionId)) {
      return { error: 'The native history path does not match the saved session.' }
    }
    const handle = await open(file, 'r')
    let text: string
    try {
      const before = await handle.stat()
      if (!before.isFile() || before.size > MAX_FILE_BYTES) return { error: 'Native history exceeds the bounded recovery scan.' }
      const buffer = Buffer.alloc(before.size)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (!bytesRead) return { error: 'Native history changed during recovery.' }
        offset += bytesRead
      }
      const after = await handle.stat()
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) return { error: 'Native history changed during recovery.' }
      text = buffer.toString('utf8')
    } finally { await handle.close() }

    if (!text.endsWith('\n')) return { error: 'Native history ends with an incomplete record.' }
    let header = false
    let tail: string | undefined
    let result: string | undefined
    const turnIds = new Set<string>()
    for (const line of text.split(/\r?\n/u)) {
      if (!line.trim()) continue
      const row: unknown = JSON.parse(line)
      if (!isRecord(row)) return { error: 'Invalid native history record.' }
      if (row.type === 'session') {
        if (header || row.id !== sessionId || typeof row.cwd !== 'string' || !isAbsolute(row.cwd)
          || relative(resolve(input.cwd), resolve(row.cwd)) !== '') return { error: 'Native session identity or workspace changed.' }
        header = true
        continue
      }
      const msg = row.type === 'message' && isRecord(row.message) ? row.message : undefined
      const match = msg?.role === 'user' && messageText(msg.content) === input.prompt
      if (!tail && !match) continue
      if (!header || typeof row.id !== 'string' || !row.id || turnIds.has(row.id) || (tail && row.parentId !== tail)) {
        return { error: 'Native history contains an unverifiable branch.' }
      }
      turnIds.add(row.id)
      if (match) {
        if (tail || typeof row.timestamp !== 'string' || !(Date.parse(row.timestamp) >= Date.parse(input.startedAt))) {
          return { error: 'The native turn cannot be matched uniquely to this generation.' }
        }
      } else if (msg?.role === 'user' || (result !== undefined && msg)) {
        return { error: 'Native history advanced beyond the expected turn.' }
      } else if (msg?.role === 'assistant' && msg.stopReason === 'stop') {
        result = messageText(msg.content)
      }
      tail = row.id
    }
    return result?.trim() ? { result } : { error: 'The matching native turn has no confirmed final answer.' }
  } catch {
    return { error: 'Native session history is missing, unreadable, or incomplete.' }
  }
}
