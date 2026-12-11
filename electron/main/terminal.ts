import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify, stripVTControlCharacters } from 'node:util'
import { randomUUID } from 'node:crypto'
import * as pty from 'node-pty'
import type { TerminalActiveContext, TerminalAgent, TerminalDataEvent, TerminalExitEvent } from '../../src/types/api'
import { summarizeCodingTask } from '../../src/lib/coding-task-summary'
import { executableChildEnvironment, killProcessTree, safeChildEnvironment } from './process-utils'
import { canonicalSessionPath } from './session-paths'
import { isPathWithin, rejectUnknownKeys, requireInteger, requireRecord, requireString } from './validation'

export interface TerminalOwner {
  id: number
  isDestroyed(): boolean
  send(channel: 'terminal:data' | 'terminal:exit', payload: TerminalDataEvent | TerminalExitEvent): void
}

export interface TerminalProgram {
  executable: string
  args: string[]
  label: string
  agent?: TerminalAgent
  env?: Record<string, string>
  interaction?: TerminalInteractionPolicy
  diagnoseCodexStartup?: boolean
  retryWithoutArgsOnExit?: string
  retryArgs?: string[]
}

export interface TerminalInteractionPolicy {
  bracketedPasteExpected: boolean
  readyTexts: readonly string[]
  busyTexts: readonly string[]
  formatSubmission(text: string, bracketedPasteMode: boolean): string
}

interface OwnedTerminal {
  terminal: pty.IPty
  owner: TerminalOwner
  ownerId: number
  cwd: string
  shell: string
  agent?: TerminalAgent
  taskSummary?: string
  taskSubmission?: Promise<void>
  bracketedPasteExpected: boolean
  bracketedPasteMode: boolean
  editorReadyTexts: string[]
  editorBusyTexts: string[]
  editorReady: boolean
  editorOutputWindow: string
  modeScanTail: string
  formatSubmission(text: string, bracketedPasteMode: boolean): string
  sessionPath?: string
  activeContext?: TerminalActiveContext
  outputWindowStartedAt: number
  outputWindowBytes: number
  pendingOutput: string
  pendingOutputBytes: number
  flushTimer?: NodeJS.Timeout
  terminating: boolean
  exited: boolean
}

function systemShells(): Set<string> {
  if (process.platform === 'win32') {
    const shells = new Set<string>()
    if (process.env.ComSpec && isAbsolute(process.env.ComSpec)) shells.add(process.env.ComSpec)
    if (process.env.SystemRoot && isAbsolute(process.env.SystemRoot)) {
      shells.add(join(process.env.SystemRoot, 'System32', 'cmd.exe'))
      shells.add(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
    }
    return shells
  }
  const shells = new Set<string>(['/bin/zsh', '/bin/bash', '/bin/sh'])
  try {
    for (const line of readFileSync('/etc/shells', 'utf8').split(/\r?\n/)) {
      const candidate = line.trim()
      if (candidate.startsWith('/')) shells.add(candidate)
    }
  } catch { /* use conservative defaults */ }
  if (process.env.SHELL?.startsWith('/')) shells.add(process.env.SHELL)
  return shells
}

const MAX_TERMINAL_OUTPUT_BYTES_PER_SECOND = 16 * 1024 * 1024
const MAX_TOTAL_TERMINAL_OUTPUT_BYTES_PER_SECOND = 32 * 1024 * 1024
const MAX_TERMINAL_IPC_CHUNK_BYTES = 1024 * 1024
const MAX_TERMINAL_CONTEXT_CHARS = 48 * 1024
const BRACKETED_PASTE_ON = `${String.fromCharCode(27)}[?2004h`
const BRACKETED_PASTE_OFF = `${String.fromCharCode(27)}[?2004l`
const WINDOWS_COMMAND_LINE_LIMIT = 32_767
const TERMINAL_READY_TIMEOUT_MS = 8_000

function windowsArgumentLength(value: string): number {
  if (value && !/[\s"]/.test(value)) return value.length
  let length = 2
  let backslashes = 0
  for (const character of value) {
    if (character === '\\') { backslashes++; continue }
    if (character === '"') {
      length += backslashes * 2 + 2
      backslashes = 0
      continue
    }
    length += backslashes + character.length
    backslashes = 0
  }
  return length + backslashes * 2
}

export function windowsCommandLineLength(executable: string, args: readonly string[]): number {
  return windowsArgumentLength(executable) + args.reduce((length, argument) => length + 1 + windowsArgumentLength(argument), 0) + 1
}

const execFileAsync = promisify(execFile)

async function processTree(rootPid: number): Promise<number[]> {
  if (process.platform === 'win32') return []
  let output = ''
  try {
    const result = await execFileAsync('/bin/ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 2_000, maxBuffer: 4 * 1024 * 1024 })
    output = result.stdout
  } catch { return [] }
  const children = new Map<number, number[]>()
  for (const line of output.split('\n')) {
    const [pidValue, parentValue] = line.trim().split(/\s+/).map(Number)
    if (!Number.isSafeInteger(pidValue) || !Number.isSafeInteger(parentValue)) continue
    const entries = children.get(parentValue) ?? []; entries.push(pidValue); children.set(parentValue, entries)
  }
  const descendants: number[] = []
  const visit = (pid: number) => { for (const child of children.get(pid) ?? []) { visit(child); descendants.push(child) } }
  visit(rootPid)
  return descendants
}

function shellArguments(shell: string): string[] {
  if (process.platform !== 'win32') return ['-l']
  const name = basename(shell).toLowerCase()
  if (name === 'cmd.exe') return ['/K']
  if (name === 'powershell.exe' || name === 'pwsh.exe') return ['-NoLogo']
  return []
}

function taskInputText(data: string): string {
  const bracketedStart = '\x1b[200~'
  const bracketedEnd = '\x1b[201~\r'
  if (data.startsWith(bracketedStart) && data.endsWith(bracketedEnd)) {
    return data.slice(bracketedStart.length, -bracketedEnd.length).replaceAll('\r', '\n')
  }
  if (data.endsWith('\r') && !data.startsWith('\x1b')) return data.slice(0, -1).replaceAll('\r', '\n')
  throw new TypeError('terminal task input must be one submitted prompt')
}

export class TerminalService {
  private readonly terminals = new Map<string, OwnedTerminal>()
  private readonly activeBySession = new Map<string, string>()
  private readonly terminationPromises = new Map<OwnedTerminal, Promise<void>>()
  private readonly allowedShells = systemShells()
  private totalOutputWindowStartedAt = Date.now()
  private totalOutputWindowBytes = 0

  constructor(
    private readonly authorizeCwd: (cwd: string) => Promise<string>,
    private readonly configuredShell: () => string,
    private readonly authorizeSessionPath: (path: string) => Promise<string> = async (path) => canonicalSessionPath(path),
    private readonly terminalHost?: string,
  ) {}

  validateShell(value: unknown): string {
    const requested = requireString(value, 'shell', { min: 1, max: 4096 })
    if (!isAbsolute(requested)) throw new TypeError('shell must be an absolute path')
    let canonical: string
    try {
      canonical = realpathSync(requested)
      accessSync(canonical, constants.X_OK)
      if (!statSync(canonical).isFile()) throw new Error('not a file')
    } catch { throw new TypeError('shell is not executable') }
    const allowedCanonical = new Set<string>()
    for (const shell of this.allowedShells) {
      if (!shell || !isAbsolute(shell) || !existsSync(shell)) continue
      try { allowedCanonical.add(realpathSync(shell)) } catch { /* ignore */ }
    }
    if (!allowedCanonical.has(canonical)) throw new TypeError(process.platform === 'win32' ? 'shell is not an approved Windows shell' : 'shell is not listed in /etc/shells')
    return canonical
  }

  async create(owner: TerminalOwner, raw: unknown, program?: TerminalProgram): Promise<{ terminalId: string; shell: string }> {
    const options = requireRecord(raw, 'terminal options')
    rejectUnknownKeys(options, ['cwd', 'sessionPath', 'shell', 'cols', 'rows'], 'terminal options')
    const cwd = await this.authorizeCwd(requireString(options.cwd, 'cwd', { min: 1, max: 4096 }))
    const sessionPath = options.sessionPath === undefined
      ? undefined
      : canonicalSessionPath(await this.authorizeSessionPath(requireString(options.sessionPath, 'sessionPath', { min: 1, max: 4096 })))
    if (owner.isDestroyed()) throw new Error('Terminal owner was closed')
    const shell = program?.executable ?? this.validateShell(options.shell ?? this.configuredShell())
    const cols = options.cols === undefined ? 100 : requireInteger(options.cols, 'cols', 2, 1_000)
    const rows = options.rows === undefined ? 30 : requireInteger(options.rows, 'rows', 1, 1_000)
    const childEnv = safeChildEnvironment({
      TERM: 'xterm-256color', COLORTERM: 'truecolor',
      // Also keep Claude attached when the user launches it from a plain shell.
      ...(process.platform === 'win32' ? { CLAUDE_CODE_DISABLE_AGENT_VIEW: '1' } : {}),
    }, { interactive: true })
    const environment = program ? executableChildEnvironment(shell, { ...childEnv, ...program.env }) : childEnv
    const env = Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    // The bundled ConPTY closes its handles without a separate console attachment probe.
    const spawnTerminal = (args: string[], currentCols: number, currentRows: number) => {
      const executable = this.terminalHost ?? shell
      const spawnArgs = this.terminalHost ? [shell, ...args] : args
      if (process.platform === 'win32' && windowsCommandLineLength(executable, spawnArgs) > WINDOWS_COMMAND_LINE_LIMIT) {
        throw new TypeError(`terminal command line exceeds the Windows ${WINDOWS_COMMAND_LINE_LIMIT.toLocaleString('en-US')} UTF-16 code-unit limit`)
      }
      return pty.spawn(executable, spawnArgs, {
      cwd, cols: currentCols, rows: currentRows, name: 'xterm-256color', env,
      ...(process.platform === 'win32' ? { useConptyDll: true } : {}),
      })
    }
    const terminal = spawnTerminal(program?.args ?? shellArguments(shell), cols, rows)
    if (owner.isDestroyed()) { try { terminal.kill() } catch { /* owner closed during spawn */ }; throw new Error('Terminal owner was closed') }
    const terminalId = randomUUID()
    const interaction = program?.interaction
    const editorReadyTexts = [...(interaction?.readyTexts ?? [])]
    const formatSubmission = interaction?.formatSubmission ?? ((text: string) => `${text}\r`)
    const owned: OwnedTerminal = { terminal, owner, ownerId: owner.id, cwd, shell, agent: program?.agent, sessionPath, outputWindowStartedAt: Date.now(), outputWindowBytes: 0, pendingOutput: '', pendingOutputBytes: 0, bracketedPasteExpected: interaction?.bracketedPasteExpected === true, bracketedPasteMode: false, editorReadyTexts, editorBusyTexts: [...(interaction?.busyTexts ?? [])], editorReady: editorReadyTexts.length === 0, editorOutputWindow: '', modeScanTail: '', formatSubmission, terminating: false, exited: false }
    this.terminals.set(terminalId, owned)
    const finish = ({ exitCode, signal }: { exitCode: number; signal?: number }, diagnostic?: TerminalExitEvent['diagnostic']) => {
      owned.exited = true
      owned.taskSummary = undefined
      this.terminals.delete(terminalId)
      this.removeActive(terminalId, owned)
      if (owned.flushTimer) clearTimeout(owned.flushTimer)
      this.flushOutput(terminalId, owned)
      if (!owner.isDestroyed()) {
        try { owner.send('terminal:exit', { terminalId, exitCode, signal, ...(diagnostic ? { diagnostic } : {}) }) } catch { /* renderer exited */ }
      }
    }
    const watch = (child: pty.IPty, retryMessage?: string) => {
      let recentOutput = ''
      const scanCodexStartup = program?.diagnoseCodexStartup === true
      let codexStateDbUnavailable = false
      const dataListener = child.onData((data) => {
        if (retryMessage || (scanCodexStartup && !codexStateDbUnavailable)) {
          recentOutput = (recentOutput + data).slice(scanCodexStartup ? -8192 : -4096)
          if (scanCodexStartup) {
            codexStateDbUnavailable = /failed to open state DB\b|failed to initialize sqlite local db\b|Codex couldn't start because its local database appears to be damaged/i
              .test(stripVTControlCharacters(recentOutput))
          }
        }
        const modeScan = owned.modeScanTail + data
        const enabledAt = modeScan.lastIndexOf(BRACKETED_PASTE_ON)
        const disabledAt = modeScan.lastIndexOf(BRACKETED_PASTE_OFF)
        if (enabledAt >= 0 || disabledAt >= 0) owned.bracketedPasteMode = enabledAt > disabledAt
        owned.modeScanTail = modeScan.slice(-16)
        if (owned.editorReadyTexts.length) {
          owned.editorOutputWindow = (owned.editorOutputWindow + data).slice(-16 * 1024)
          const output = stripVTControlCharacters(owned.editorOutputWindow)
          const readyAt = Math.max(...owned.editorReadyTexts.map((marker) => output.lastIndexOf(marker)))
          const busyAt = Math.max(-1, ...owned.editorBusyTexts.map((marker) => output.lastIndexOf(marker)))
          if (readyAt >= 0 || busyAt >= 0) owned.editorReady = readyAt > busyAt
        }
        this.forwardOutput(terminalId, owned, data)
      })
      child.onExit((event) => {
        dataListener.dispose()
        if (retryMessage && event.exitCode === 1 && !owned.terminating && !owner.isDestroyed()
          && stripVTControlCharacters(recentOutput).split(/[\r\n]+/).some((line) => line.trim() === retryMessage)) {
          try {
            owned.taskSummary = undefined
            owned.bracketedPasteMode = false
            owned.editorReady = owned.editorReadyTexts.length === 0
            owned.editorOutputWindow = ''
            owned.modeScanTail = ''
            owned.terminal = spawnTerminal(program?.retryArgs ?? [], child.cols, child.rows)
            this.forwardOutput(terminalId, owned, '\x1bc')
            watch(owned.terminal)
            return
          } catch (error) {
            this.forwardOutput(terminalId, owned, `\r\n${error instanceof Error ? error.message : String(error)}\r\n`)
          }
        }
        const diagnostic = codexStateDbUnavailable && event.exitCode === 1 && !owned.terminating
          ? 'codex-state-db-unavailable' : undefined
        finish(event, diagnostic)
      })
    }
    watch(terminal, program?.retryWithoutArgsOnExit)
    return { terminalId, shell: program?.label ?? shell }
  }

  input(owner: TerminalOwner, idValue: unknown, dataValue: unknown, isTaskValue?: unknown): void {
    const terminal = this.owned(owner, idValue)
    const data = requireString(dataValue, 'terminal data', { max: 64 * 1024 })
    if (isTaskValue !== undefined && typeof isTaskValue !== 'boolean') throw new TypeError('terminal task marker must be a boolean')
    const taskSummary = isTaskValue && terminal.agent ? summarizeCodingTask(taskInputText(data)) : undefined
    terminal.terminal.write(data)
    if (isTaskValue && terminal.agent) terminal.taskSummary = taskSummary || undefined
  }

  submitTask(owner: TerminalOwner, idValue: unknown, textValue: unknown, signal?: AbortSignal): Promise<void> {
    const terminalId = requireString(idValue, 'terminalId', { min: 1, max: 128 })
    const terminal = this.owned(owner, terminalId)
    const text = requireString(textValue, 'terminal task', { min: 1, max: 64 * 1024 })
    const normalized = text.replace(/\r\n?|\n/g, '\r')
    for (const character of normalized) {
      const code = character.charCodeAt(0)
      if ((code < 32 && code !== 9 && code !== 13) || (code >= 127 && code <= 159)) {
        throw new TypeError('terminal task contains control characters')
      }
    }
    const summary = summarizeCodingTask(normalized.replaceAll('\r', '\n'))
    const queuedAt = Date.now()
    const previous = terminal.taskSubmission ?? Promise.resolve()
    const submission = previous.catch(() => undefined).then(async () => {
      if (signal?.aborted) throw new Error('Terminal submission cancelled before input')
      if (terminal.terminating || terminal.exited) throw new Error('Terminal is not running')
      const readyWaitStartedAt = Date.now()
      await this.waitForTerminalReady(terminal, {
        terminalId,
        queueWaitMs: readyWaitStartedAt - queuedAt,
        readyWaitStartedAt,
        deadline: readyWaitStartedAt + TERMINAL_READY_TIMEOUT_MS,
      }, signal)
      if (signal?.aborted) throw new Error('Terminal submission cancelled before input')
      if (!terminal.bracketedPasteMode && /[\r\t]/.test(normalized)) {
        throw new TypeError('terminal task requires bracketed paste mode for multiline input')
      }
      if (terminal.terminating || terminal.exited) throw new Error('Terminal is not running')
      const formatted = terminal.formatSubmission(normalized, terminal.bracketedPasteMode)
      // The CLI must finish handling the paste before it receives Enter.
      // Sending both in one PTY write can leave the request as an editor draft.
      try {
        terminal.terminal.write(formatted.slice(0, -1))
        await new Promise<void>((resolve) => setTimeout(resolve, 100))
        if (terminal.terminating || terminal.exited) throw new Error('Terminal is not running')
        terminal.terminal.write(formatted.slice(-1))
        terminal.taskSummary = summary || undefined
        await new Promise<void>((resolve) => setTimeout(resolve, 100))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`Terminal submission status unknown: ${message}`)
      }
    })
    const queued = submission.finally(() => {
      if (terminal.taskSubmission === queued) terminal.taskSubmission = undefined
    })
    terminal.taskSubmission = queued
    return queued
  }

  private async waitForTerminalReady(
    terminal: OwnedTerminal,
    timing: { terminalId: string; queueWaitMs: number; readyWaitStartedAt: number; deadline: number },
    signal?: AbortSignal,
  ): Promise<void> {
    if (terminal.bracketedPasteExpected) {
      while ((!terminal.bracketedPasteMode || !terminal.editorReady) && !terminal.terminating && !terminal.exited && !signal?.aborted && Date.now() < timing.deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 20))
      }
      if (signal?.aborted) throw new Error('Terminal submission cancelled before input')
      if (!terminal.bracketedPasteMode || !terminal.editorReady) {
        if (terminal.terminating || terminal.exited) throw new Error('Terminal is not running')
        const missing = [
          !terminal.bracketedPasteMode ? 'bracketed paste mode is off' : undefined,
          !terminal.editorReady ? 'editor prompt was not detected' : undefined,
        ].filter(Boolean).join(' and ')
        throw new Error(`Coding CLI did not become ready for terminal input: ${missing} (terminalId=${timing.terminalId}, agent=${terminal.agent ?? 'unknown'}, queueWaitMs=${timing.queueWaitMs}, readyWaitMs=${Date.now() - timing.readyWaitStartedAt}, bracketedPasteMode=${terminal.bracketedPasteMode}, editorReady=${terminal.editorReady})`)
      }
    }
  }

  runningTerminalIds(): Set<string> {
    return new Set([...this.terminals].filter(([, terminal]) => !terminal.terminating && !terminal.exited).map(([id]) => id))
  }

  taskSummaries(): Map<number, { agent: TerminalAgent; summary: string }> {
    const summaries = new Map<number, { agent: TerminalAgent; summary: string }>()
    for (const terminal of this.terminals.values()) {
      if (terminal.terminating || terminal.exited || !terminal.agent || !terminal.taskSummary) continue
      summaries.set(terminal.terminal.pid, { agent: terminal.agent, summary: terminal.taskSummary })
    }
    return summaries
  }

  async bindSession(owner: TerminalOwner, idValue: unknown, sessionPathValue: unknown): Promise<boolean> {
    const id = requireString(idValue, 'terminalId', { min: 1, max: 128 })
    this.owned(owner, id)
    const sessionPath = canonicalSessionPath(await this.authorizeSessionPath(requireString(sessionPathValue, 'sessionPath', { min: 1, max: 4096 })))
    const terminal = this.owned(owner, id)
    if (terminal.sessionPath && terminal.sessionPath !== sessionPath) throw new Error('Terminal already belongs to another task')
    terminal.sessionPath = sessionPath
    return true
  }

  resize(owner: TerminalOwner, idValue: unknown, colsValue: unknown, rowsValue: unknown): void {
    const terminal = this.owned(owner, idValue)
    terminal.terminal.resize(requireInteger(colsValue, 'cols', 2, 1_000), requireInteger(rowsValue, 'rows', 1, 1_000))
  }

  setActiveContext(owner: TerminalOwner, idValue: unknown, raw: unknown): void {
    const terminal = this.owned(owner, idValue)
    if (!terminal.sessionPath) return
    const context = requireRecord(raw, 'terminal context')
    rejectUnknownKeys(context, ['label', 'content', 'truncated'], 'terminal context')
    const label = requireString(context.label, 'terminal label', { min: 1, max: 128, trim: true })
    const content = requireString(context.content, 'terminal content', { max: MAX_TERMINAL_CONTEXT_CHARS })
    if (typeof context.truncated !== 'boolean') throw new TypeError('terminal context truncated must be a boolean')
    terminal.activeContext = { label, content, truncated: context.truncated }
    this.activeBySession.set(terminal.sessionPath, requireString(idValue, 'terminalId', { min: 1, max: 128 }))
  }

  clearActiveContext(owner: TerminalOwner, idValue: unknown): void {
    const id = requireString(idValue, 'terminalId', { min: 1, max: 128 })
    const terminal = this.owned(owner, id)
    terminal.activeContext = undefined
    this.removeActive(id, terminal)
  }

  readActive(sessionPathValue: string): (TerminalActiveContext & { cwd: string }) | undefined {
    const sessionPath = canonicalSessionPath(sessionPathValue)
    const id = this.activeBySession.get(sessionPath)
    const terminal = id ? this.terminals.get(id) : undefined
    if (!terminal || terminal.sessionPath !== sessionPath || !terminal.activeContext || terminal.terminating) return undefined
    return { ...terminal.activeContext, cwd: terminal.cwd }
  }

  async kill(owner: TerminalOwner, idValue: unknown): Promise<boolean> {
    const id = requireString(idValue, 'terminalId', { min: 1, max: 128 })
    const owned = this.terminals.get(id)
    if (!owned || owned.ownerId !== owner.id) return false
    await this.terminate(id, owned)
    return true
  }

  async killOwner(ownerId: number): Promise<void> {
    await Promise.all([...this.terminals].filter(([, terminal]) => terminal.ownerId === ownerId).map(([id, terminal]) => this.terminate(id, terminal)))
  }

  async killAll(): Promise<void> {
    const starting = [...this.terminals].map(([id, terminal]) => this.terminate(id, terminal))
    await Promise.all([...new Set([...this.terminationPromises.values(), ...starting])])
  }

  /** Terminates every PTY and descendant process tree bound to one session. */
  async killForSession(sessionPathValue: unknown): Promise<void> {
    const sessionPath = canonicalSessionPath(requireString(sessionPathValue, 'sessionPath', { min: 1, max: 4096 }))
    const matches = [...this.terminals].filter(([, terminal]) => terminal.sessionPath === sessionPath)
    await Promise.all(matches.map(([id, terminal]) => this.terminate(id, terminal)))
  }

  async killForProjectRoots(roots: string[]): Promise<void> {
    const matches = [...this.terminals].filter(([, terminal]) => roots.some((root) => isPathWithin(root, terminal.cwd)))
    await Promise.all(matches.map(([id, terminal]) => this.terminate(id, terminal)))
  }

  private forwardOutput(id: string, owned: OwnedTerminal, data: string): void {
    if (owned.terminating || owned.owner.isDestroyed()) return
    const now = Date.now()
    if (now - owned.outputWindowStartedAt >= 1_000) { owned.outputWindowStartedAt = now; owned.outputWindowBytes = 0 }
    const bytes = Buffer.byteLength(data)
    owned.outputWindowBytes += bytes
    if (now - this.totalOutputWindowStartedAt >= 1_000) { this.totalOutputWindowStartedAt = now; this.totalOutputWindowBytes = 0 }
    this.totalOutputWindowBytes += bytes
    if (bytes > MAX_TERMINAL_IPC_CHUNK_BYTES || owned.outputWindowBytes > MAX_TERMINAL_OUTPUT_BYTES_PER_SECOND || this.totalOutputWindowBytes > MAX_TOTAL_TERMINAL_OUTPUT_BYTES_PER_SECOND) {
      owned.pendingOutput += '\r\n[AncoderWork stopped this terminal because output exceeded 16 MiB/s.]\r\n'
      owned.pendingOutputBytes = Buffer.byteLength(owned.pendingOutput)
      this.flushOutput(id, owned)
      void this.terminate(id, owned)
      return
    }
    if (owned.pendingOutputBytes + bytes > MAX_TERMINAL_IPC_CHUNK_BYTES) this.flushOutput(id, owned)
    owned.pendingOutput += data; owned.pendingOutputBytes += bytes
    if (!owned.flushTimer) owned.flushTimer = setTimeout(() => { owned.flushTimer = undefined; this.flushOutput(id, owned) }, 16)
  }

  private flushOutput(id: string, owned: OwnedTerminal): void {
    if (!owned.pendingOutput || owned.owner.isDestroyed()) { owned.pendingOutput = ''; owned.pendingOutputBytes = 0; return }
    const data = owned.pendingOutput; owned.pendingOutput = ''; owned.pendingOutputBytes = 0
    try { owned.owner.send('terminal:data', { terminalId: id, data } satisfies TerminalDataEvent) } catch { /* renderer exited */ }
  }

  private terminate(id: string, owned: OwnedTerminal): Promise<void> {
    const active = this.terminationPromises.get(owned)
    if (active) return active
    owned.terminating = true
    owned.taskSummary = undefined
    this.terminals.delete(id)
    this.removeActive(id, owned)
    const operation = this.terminateProcess(id, owned)
    this.terminationPromises.set(owned, operation)
    void operation.finally(() => { if (this.terminationPromises.get(owned) === operation) this.terminationPromises.delete(owned) })
    return operation
  }

  private async terminateProcess(id: string, owned: OwnedTerminal): Promise<void> {
    if (owned.flushTimer) { clearTimeout(owned.flushTimer); owned.flushTimer = undefined }
    this.flushOutput(id, owned)
    if (owned.exited) return
    if (this.terminalHost && process.platform === 'win32') {
      // The bundled ConPTY terminates the host by handle. Windows then closes
      // its private job, including children whose original parent has exited.
      const exited = new Promise<boolean>((resolve) => {
        const listener = owned.terminal.onExit(() => finish(true))
        const timer = setTimeout(() => finish(false), 2_000)
        function finish(result: boolean) {
          clearTimeout(timer)
          listener.dispose()
          resolve(result)
        }
        try { owned.terminal.kill() } catch { finish(false) }
      })
      if (await exited || owned.exited) return
    }
    // Shell children can detach from the process group, so signal a snapshot of
    // the descendant tree alongside the group at every rung.
    const descendants = await processTree(owned.terminal.pid)
    const graceful = await killProcessTree(owned.terminal.pid, {
      ladder: [
        { signal: 'SIGHUP', waitMs: 150 },
        { signal: 'SIGTERM', waitMs: 350 },
      ],
      hasExited: () => owned.exited,
      descendants,
      signalDirect: (signal) => owned.terminal.kill(process.platform === 'win32' ? undefined : signal),
    })
    if (process.platform === 'win32') return
    // Re-snapshot before the SIGKILL rung: only descendants still parented
    // under this pty may be force-killed, which narrows the window in which a
    // recycled PID could be hit with the stale snapshot.
    const survivors = new Set(await processTree(owned.terminal.pid))
    const remaining = descendants.filter((pid) => survivors.has(pid))
    if (graceful || owned.exited) {
      for (const pid of remaining) { try { process.kill(pid, 'SIGKILL') } catch { /* already exited */ } }
      return
    }
    await killProcessTree(owned.terminal.pid, {
      ladder: [{ signal: 'SIGKILL', waitMs: 0 }],
      descendants: remaining,
      signalDirect: (signal) => owned.terminal.kill(signal),
    })
  }

  private owned(owner: TerminalOwner, idValue: unknown): OwnedTerminal {
    const id = requireString(idValue, 'terminalId', { min: 1, max: 128 })
    const terminal = this.terminals.get(id)
    if (!terminal || terminal.ownerId !== owner.id) throw new Error('Terminal was not found')
    return terminal
  }

  private removeActive(id: string, terminal: OwnedTerminal): void {
    if (terminal.sessionPath && this.activeBySession.get(terminal.sessionPath) === id) this.activeBySession.delete(terminal.sessionPath)
  }
}
