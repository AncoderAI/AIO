import { agentEnvironment, agentSafetyArgs } from '../../platform/agent-safety'
import { spawn } from 'node:child_process'
import { access, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path'
import { isRecord } from '../../../../electron/main/validation'
import type { CodingReceipt, CodingTurn } from '../../coding/types'
import { bracketedSubmission, type CodingCliAdapter } from '../adapter'

const MAX_RECORD = 32 * 1024 * 1024
const HANDSHAKE_TIMEOUT = 15_000
const STOP_TIMEOUT = 3_000
const TURN_TIMEOUT = 30 * 60_000

const PACKAGE = '@earendil-works/pi-coding-agent'

async function packageEntry(directory: string): Promise<string | undefined> {
  try {
    const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
    const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.pi
    if (pkg.name !== PACKAGE || typeof bin !== 'string') return
    const path = resolve(directory, bin)
    const local = relative(directory, path)
    if (!local || local.startsWith('..') || isAbsolute(local)) return
    if (/\.[cm]?js$/i.test(path) && (await stat(path)).isFile()) return path
  } catch { /* Installation is missing or incomplete. */ }
}

export async function detectPi(): Promise<string | undefined> {
  const agent = join(homedir(), '.pi', 'agent')
  const install = join(agent, 'install')
  const version = await readFile(join(install, 'current-version'), 'utf8').catch(() => '')
  if (/^[a-z0-9][a-z0-9._+-]*$/i.test(version.trim())) {
    const entry = await packageEntry(join(install, 'releases', version.trim(), 'node_modules', PACKAGE))
    if (entry) return entry
  }
  const directories = [join(agent, 'bin'), ...(process.env.PATH ?? '').split(delimiter)]
  const name = process.platform === 'win32' ? 'pi.exe' : 'pi'
  for (const directory of directories.filter(isAbsolute)) {
    const candidate = join(directory, name)
    try {
      await access(candidate)
      if ((await stat(candidate)).isFile()) return candidate
    } catch { /* Try npm's package entry beside the shim. */ }
    const entry = await packageEntry(join(directory, 'node_modules', PACKAGE))
    if (entry) return entry
  }
}

export const piAdapter: CodingCliAdapter = {
  native: {
    guide: 'Use /pi think high <work> for complex reasoning. Existing /pi operations: get_session_stats, get_commands, get_tree, get_fork_messages, get_entries [sinceEntryId], get_last_assistant_text, get_available_thinking_levels, get_available_models, compact [instructions], set_session_name <name>.',
    queries: ['get_session_stats', 'get_commands', 'get_tree', 'get_last_assistant_text', 'get_available_thinking_levels', 'get_available_models'],
    describe(command) {
      const think = /^think\s+(off|minimal|low|medium|high|xhigh|max)\s/.exec(command)
      if (think) return [`Thinking · ${think[1]}`]
      const [name] = command.split(/\s/, 1)
      return this.queries.includes(name) || ['get_entries', 'get_fork_messages', 'compact', 'set_session_name'].includes(name) ? [name] : []
    },
    run: runPi,
  },
  id: 'pi', label: 'PI', headless: { transport: 'pi-rpc' },
  executable: { configurable: false, preferCached: true },
  sessionDirectoryRequired: true, supportsInitialPrompt: false,
  interaction: { bracketedPasteExpected: true, readyTexts: ['─'], busyTexts: [], formatSubmission: bracketedSubmission },
  createSessionIdentity: () => ({}),
  restoreSelectionRequired: () => false,
  detectExecutable: detectPi,
  launch: ({ sessionDirectory, restoring, model }) => ({ args: [
    ...(model ? ['--model', model] : []),
    ...(sessionDirectory ? ['--session-dir', sessionDirectory, ...(restoring ? ['--continue'] : [])] : []),
  ] }),
  systemPromptArgs: (prompt) => ['--append-system-prompt', prompt],
  workerArgs: () => [],
}

const sessionCommands = new Set([
  'get_session_stats', 'get_commands', 'get_tree', 'get_fork_messages',
  'get_last_assistant_text', 'get_available_thinking_levels', 'get_available_models', 'compact',
])

function modelIds(data: unknown) {
  const models = isRecord(data) && Array.isArray(data.models) ? data.models : []
  return models.flatMap((model) => {
    if (!isRecord(model) || typeof model.provider !== 'string' || typeof model.id !== 'string'
      || !/^[\w.-]+$/.test(model.provider) || !/^[\w./:+-]+$/.test(model.id) || model.id.includes('://')) return []
    return [`${model.provider}/${model.id}`]
  })
}

function sessionMetadata(data: unknown, key: 'tree' | 'entries') {
  if (!isRecord(data) || !Array.isArray(data[key])) throw new Error('Invalid PI session metadata')
  const pending = [...data[key]].reverse()
  const entries = []
  while (pending.length) {
    const item = pending.pop()
    if (!isRecord(item)) throw new Error('Invalid PI session entry')
    const entry = key === 'tree' ? item.entry : item
    if (!isRecord(entry) || typeof entry.id !== 'string') throw new Error('Invalid PI session entry')
    entries.push({
      id: entry.id, parentId: typeof entry.parentId === 'string' ? entry.parentId : null,
      type: typeof entry.type === 'string' ? entry.type : undefined,
      timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : undefined,
    })
    if (key === 'tree' && Array.isArray(item.children)) {
      for (let i = item.children.length - 1; i >= 0; i--) pending.push(item.children[i])
    }
  }
  return { [key]: entries, leafId: typeof data.leafId === 'string' ? data.leafId : null }
}

export async function runPi(turn: CodingTurn, command?: string, decorate?: (prompt: string) => string): Promise<CodingReceipt> {
  turn.signal.throwIfAborted()
  const input = command?.trim() ?? ''
  const think = /^think\s+(off|minimal|low|medium|high|xhigh|max)\s+([\s\S]+)$/.exec(input)
  const compact = /^compact(?:\s+([\s\S]+))?$/.exec(input)
  const rename = /^set_session_name[ \t]+([^\r\n]+)$/.exec(input)
  const entries = /^get_entries(?:\s+([\w-]+))?$/.exec(input)
  const operation = rename ? 'set_session_name' : entries ? 'get_entries' : compact ? 'compact' : input
  if (command !== undefined && !think && (!turn.nativeId || (!rename && !entries && !sessionCommands.has(operation)))) {
    throw new Error(`Use /pi with an existing session and one of: ${[...sessionCommands, 'set_session_name <name>', 'get_entries [sinceEntryId]', 'think <level> <prompt>'].join(', ')}`)
  }
  const prompt = think ? decorate?.(think[2]) ?? think[2] : turn.prompt
  const args = ['--mode', 'rpc', ...agentSafetyArgs()]
  if (turn.nativeId) args.push('--session', turn.nativeId)
  if (turn.model) args.push('--model', turn.model)
  // Run the package entry directly so cancellation owns the actual Pi process.
  const launcher = /\.[cm]?js$/i.test(turn.executable)
  const child = spawn(launcher ? process.execPath : turn.executable, launcher ? [turn.executable, ...args] : args, {
    cwd: turn.cwd,
    env: agentEnvironment(process.env, turn.environment),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  return new Promise((resolve, reject) => {
    let nativeId = ''
    let expected = 'state'
    let text = ''
    let finalText = ''
    let runError: string | undefined
    let stderr = ''
    let pending = ''
    let outcome: { error?: Error } | undefined
    let killTimer: NodeJS.Timeout | undefined
    let timeout = setTimeout(() => finish(new Error('PI RPC handshake timed out')), HANDSHAKE_TIMEOUT)

    function finish(error?: Error) {
      if (outcome) return
      outcome = { error }
      clearTimeout(timeout)
      turn.signal.removeEventListener('abort', abort)
      child.stdin.end()
      killTimer = setTimeout(() => child.kill(), STOP_TIMEOUT)
      killTimer.unref()
    }

    function send(id: string, type: string, payload: Record<string, unknown> = {}) {
      child.stdin.write(JSON.stringify({ id, type, ...payload }) + '\n')
    }

    function sendPrompt() {
      expected = 'prompt'
      send('prompt', 'prompt', { message: prompt, images: turn.images?.map((image) => ({ ...image, type: 'image' })) })
    }

    function abort() {
      if (outcome) return
      clearTimeout(timeout)
      timeout = setTimeout(() => finish(new Error('PI run cancelled')), STOP_TIMEOUT)
      send('clear', 'clear_queue')
    }

    function receive(record: unknown) {
      if (!isRecord(record) || outcome) return
      if (turn.signal.aborted) {
        if (record.type === 'response' && record.id === 'clear') send('abort', 'abort')
        if (record.type === 'agent_settled') finish(new Error('PI run cancelled'))
        return
      }
      if (record.type === 'response') {
        if (record.id !== expected) return
        if (record.success !== true) {
          finish(new Error(typeof record.error === 'string' ? record.error : 'PI rejected an RPC command'))
          return
        }
        if (record.id === 'thinking') return sendPrompt()
        if (record.id === 'operation') {
          const data = operation === 'get_tree' ? sessionMetadata(record.data, 'tree')
            : operation === 'get_entries' ? sessionMetadata(record.data, 'entries')
            : operation === 'get_available_models' ? { models: modelIds(record.data) } : record.data ?? null
          finalText = JSON.stringify(data)
          finish()
          return
        }
        if (record.id === 'prompt') {
          if (isRecord(record.data) && record.data.disposition === 'handled') finish()
          return
        }
        if (!isRecord(record.data) || typeof record.data.sessionId !== 'string' || !record.data.sessionId
          || (turn.nativeId && record.data.sessionId !== turn.nativeId)) {
          finish(new Error('PI returned an unexpected session identity'))
          return
        }
        nativeId = record.data.sessionId
        clearTimeout(timeout)
        timeout = setTimeout(() => finish(new Error('PI run timed out')), TURN_TIMEOUT)
        if (think) {
          expected = 'thinking'
          send(expected, 'set_thinking_level', { level: think[1] })
        } else if (operation) {
          expected = 'operation'
          send(expected, operation, rename ? { name: rename[1] }
            : entries?.[1] ? { since: entries[1] }
            : compact?.[1] ? { customInstructions: compact[1] } : {})
        } else sendPrompt()
      } else if (expected === 'prompt' && (record.type === 'tool_execution_start' || record.type === 'tool_execution_end')
        && typeof record.toolCallId === 'string' && record.toolCallId && typeof record.toolName === 'string' && record.toolName) {
        turn.onActivity?.({ type: 'upsert', activity: {
          kind: 'tool', id: record.toolCallId, name: record.toolName.slice(0, 100),
          status: record.type === 'tool_execution_start' ? 'running' : record.isError === true ? 'failed' : 'completed',
        } })
      } else if (expected === 'prompt' && record.type === 'message_update' && isRecord(record.assistantMessageEvent)) {
        const event = record.assistantMessageEvent
        if (event.type === 'text_delta' && typeof event.delta === 'string') {
          turn.onDelta(event.delta)
          text += event.delta
        }
      } else if (expected === 'prompt' && record.type === 'message_end' && isRecord(record.message) && record.message.role === 'assistant') {
        const message = record.message
        runError = message.stopReason === 'error' || message.stopReason === 'aborted'
          ? typeof message.errorMessage === 'string' ? message.errorMessage : 'PI could not complete the turn'
          : undefined
        finalText = Array.isArray(message.content) ? message.content
          .filter((part) => isRecord(part) && part.type === 'text' && typeof part.text === 'string')
          .map((part) => part.text).join('') : ''
      } else if (record.type === 'agent_settled' && expected === 'prompt') {
        // Pi creates the session file lazily on the first assistant message.
        if (text || finalText) turn.onNativeSession?.(nativeId)
        finish(runError || record.aborted ? new Error(runError ?? 'PI run aborted') : undefined)
      } else if (record.type === 'extension_ui_request'
        && (record.method === 'select' || record.method === 'confirm' || record.method === 'input' || record.method === 'editor')) {
        finish(new Error('A PI extension requested interactive input'))
      }
    }

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (outcome) return
      try {
        pending += chunk
        const records = pending.split('\n')
        pending = records.pop()!
        if (pending.length > MAX_RECORD) throw new Error('PI RPC record exceeds the size limit')
        for (const line of records) {
          if (line.length > MAX_RECORD) throw new Error('PI RPC record exceeds the size limit')
          if (line.trim()) receive(JSON.parse(line))
        }
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-400) })
    child.stdin.on('error', (error) => finish(error))
    child.on('error', (error) => finish(error))
    child.on('close', (code) => {
      const result = outcome
      finish()
      clearTimeout(killTimer)
      if ((!result || result.error) && operation === 'get_available_models' && !turn.signal.aborted) reject(new Error('PI could not list models'))
      else if (!result || result.error) reject(result?.error ?? new Error(stderr.trim() || `PI exited before completing the request (${code})`))
      else resolve({ nativeId, text: text || finalText, finalText })
    })
    turn.signal.addEventListener('abort', abort, { once: true })
    if (turn.signal.aborted) abort()
    else send('state', 'get_state')
  })
}
