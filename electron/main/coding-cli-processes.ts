import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import type { CodingCliProcess, TerminalAgent } from '../../shared/types/api'
import { summarizeCodingTask } from '../../shared/lib/coding-task-summary'
import { discoverNativeTaskTitles } from './cli-session-titles'

interface ProcessEntry {
  pid: number
  parentPid?: number
  startedAtMs?: number
  name: string
  commandLine?: string
  executablePath?: string
  allowExplicitTask?: boolean
}

interface CachedCodingCliProcess extends CodingCliProcess {
  parentPid?: number
  startedAtMs?: number
  explicitTaskSummary?: string
  nativeTaskSummary?: string
}

export interface CodingTaskAssociation {
  agent: TerminalAgent
  summary: string
}

const execFileAsync = promisify(execFile)
const NATIVE_EXECUTABLES = new Map<string, TerminalAgent>([['omp', 'omp'], ['claude', 'claude'], ['codex', 'codex']])
const SCRIPT_ENTRYPOINTS: Array<[RegExp, TerminalAgent]> = [
  [/(?:^|\/)@anthropic-ai\/claude-code\/cli\.(?:js|mjs|cjs)$/i, 'claude'],
  [/(?:^|\/)@openai\/codex\/bin\/codex\.(?:js|mjs|cjs)$/i, 'codex'],
  [/(?:^|\/)@oh-my-pi\/pi-coding-agent\/dist\/cli\.(?:js|mjs|cjs)$/i, 'omp'],
  [/(?:^|\/)oh-my-pi\/dist\/cli\.(?:js|mjs|cjs)$/i, 'omp'],
]
const INTERPRETERS = new Set(['node', 'node.exe', 'bun', 'bun.exe'])
const CACHE_MS = 1_000

let cachedAt = 0
let cached: CachedCodingCliProcess[] = []
let activeScan: Promise<CachedCodingCliProcess[]> | undefined

function executableName(value: string): string {
  return basename(value.replaceAll('\\', '/')).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '')
}

function isDesktopExecutable(agent: TerminalAgent, value: string | undefined): boolean {
  if (!value) return false
  const path = value.replaceAll('\\', '/').toLowerCase()
  if (/\.app\/contents\/macos\/(?:claude|codex)$/.test(path)) return true
  if (agent === 'codex') {
    return /\/openai\/codex\/codex\.exe$/.test(path)
      || /\/openai\.codex_[^/]+\/app\/codex\.exe$/.test(path)
  }
  return agent === 'claude' && /\/anthropicclaude\/(?:app-[^/]+\/)?claude\.exe$/.test(path)
}

/** Splits the bounded prefix needed to identify an interpreter entrypoint. */
export function commandArguments(commandLine: string): string[] {
  const values: string[] = []
  let value = ''
  let quote = ''
  const source = commandLine.trim()
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]
    if (character === '\\' && quote === '"') {
      let count = 1
      while (source[index + count] === '\\') count += 1
      if (source[index + count] === '"') {
        value += '\\'.repeat(Math.floor(count / 2))
        if (count % 2) value += '"'
        else quote = ''
        index += count
      } else {
        value += '\\'.repeat(count)
        index += count - 1
      }
    } else if (quote) {
      if (character === quote) quote = ''
      else value += character
    } else if (character === '"' || character === "'") {
      quote = character
    } else if (/\s/.test(character)) {
      if (value) {
        values.push(value)
        value = ''
        if (values.length >= 8) break
      }
    } else {
      value += character
    }
  }
  if (value && values.length < 8) values.push(value)
  return values
}

export function classifyCodingCliProcess(entry: ProcessEntry): CodingCliProcess | undefined {
  if (!Number.isSafeInteger(entry.pid) || entry.pid <= 0) return undefined
  const processName = executableName(entry.name)
  const native = NATIVE_EXECUTABLES.get(processName)
  if (native && isDesktopExecutable(native, entry.executablePath ?? entry.name)) return undefined
  if (native) return { agent: native, pid: entry.pid }
  if (!entry.commandLine) return undefined
  if (!INTERPRETERS.has(basename(entry.name.replaceAll('\\', '/')).toLowerCase())) return undefined
  const argv = commandArguments(entry.commandLine)
  if (!argv.length) return undefined
  const command = basename(argv[0].replaceAll('\\', '/')).toLowerCase()
  if (!INTERPRETERS.has(command)) return undefined
  const script = interpreterEntrypoint(argv)
  if (!script) return undefined
  const normalized = script.replaceAll('\\', '/')
  for (const [pattern, agent] of SCRIPT_ENTRYPOINTS) {
    if (pattern.test(normalized)) return { agent, pid: entry.pid }
  }
  return undefined
}

function explicitTaskArgument(agent: TerminalAgent, argv: string[], entrypointIndex: number): string | undefined {
  const args = argv.slice(entrypointIndex + 1)
  const [first, second, third] = args
  let candidate: string | undefined
  if (args.length === 1) {
    if (agent === 'omp' && first.startsWith('--goal=')) candidate = first.slice('--goal='.length)
    else if (/\s/.test(first)) candidate = first
  } else if (agent === 'codex' && first === 'exec') {
    if (args.length === 2) candidate = second
    else if (args.length === 3 && second === '--') candidate = third
  } else if (agent !== 'codex' && args.length === 2 && (first === '-p' || first === '--print')) {
    candidate = second
  }
  if (!candidate || candidate.startsWith('-') || candidate.startsWith('@')) return undefined
  if (agent === 'codex' && (candidate === 'resume' || candidate === 'review')) return undefined
  return candidate
}

export function classifyCodingCliProcessSnapshot(entry: ProcessEntry): CachedCodingCliProcess | undefined {
  const process = classifyCodingCliProcess(entry)
  if (!process) return undefined
  const argv = entry.commandLine ? commandArguments(entry.commandLine) : []
  let entrypointIndex = 0
  if (INTERPRETERS.has(basename(entry.name.replaceAll('\\', '/')).toLowerCase())) {
    const script = interpreterEntrypoint(argv)
    entrypointIndex = script ? argv.indexOf(script) : -1
  }
  const explicit = entry.allowExplicitTask !== false && entrypointIndex >= 0
    ? explicitTaskArgument(process.agent, argv, entrypointIndex)
    : undefined
  const explicitTaskSummary = explicit === undefined ? undefined : summarizeCodingTask(explicit)
  return {
    ...process,
    parentPid: entry.parentPid,
    startedAtMs: entry.startedAtMs,
    ...(explicitTaskSummary ? { explicitTaskSummary } : {}),
  }
}

function interpreterEntrypoint(argv: string[]): string | undefined {
  const command = basename(argv[0].replaceAll('\\', '/')).toLowerCase()
  const args = argv.slice(1)
  if (command === 'bun' || command === 'bun.exe') {
    if (args[0] === 'run') return args[1]
    return args[0]?.startsWith('-') ? undefined : args[0]
  }
  const optionsWithValues = new Set(['-r', '--require', '--import', '--loader', '--conditions', '--experimental-loader'])
  const codeOptions = new Set(['-e', '--eval', '-p', '--print', '-c', '--check'])
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === '--') return args[index + 1]
    if (codeOptions.has(argument) || [...codeOptions].some((option) => argument.startsWith(`${option}=`))) return undefined
    if (optionsWithValues.has(argument)) {
      index += 1
      continue
    }
    if (argument.startsWith('-')) continue
    return argument
  }
  return undefined
}

export function classifyCodingCliProcesses(entries: ProcessEntry[]): CodingCliProcess[] {
  return entries
    .map(classifyCodingCliProcess)
    .filter((entry): entry is CodingCliProcess => Boolean(entry))
    .sort((left, right) => left.agent.localeCompare(right.agent) || left.pid - right.pid)
}

export function associateCodingTasks(
  processes: readonly CachedCodingCliProcess[],
  tasks: ReadonlyMap<number, CodingTaskAssociation> = new Map(),
): CodingCliProcess[] {
  return processes.map((process) => {
    const exact = tasks.get(process.pid)
    const parent = process.parentPid === undefined ? undefined : tasks.get(process.parentPid)
    const owned = exact?.agent === process.agent ? exact : parent?.agent === process.agent ? parent : undefined
    const taskSummary = summarizeCodingTask(owned?.summary ?? process.explicitTaskSummary ?? process.nativeTaskSummary ?? '')
    return { agent: process.agent, pid: process.pid, ...(taskSummary ? { taskSummary } : {}) }
  })
}

function windowsPowerShell(): string {
  const root = process.env.SystemRoot
  return root ? `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : 'powershell.exe'
}

async function runPowerShell(script: string, maxBuffer: number): Promise<unknown[]> {
  const utf8Script = `[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); ${script}`
  const { stdout } = await execFileAsync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', utf8Script], {
    encoding: 'utf8', timeout: 3_000, windowsHide: true, maxBuffer,
  })
  const raw: unknown = JSON.parse(stdout || '[]')
  return Array.isArray(raw) ? raw : [raw]
}

async function windowsProcesses(): Promise<ProcessEntry[]> {
  try {
    const query = "SELECT ProcessId,ParentProcessId,CreationDate,Name,CommandLine,ExecutablePath FROM Win32_Process WHERE Name='omp.exe' OR Name='claude.exe' OR Name='codex.exe' OR Name='node.exe' OR Name='bun.exe'"
    const rows = await runPowerShell(`$ErrorActionPreference="Stop"; Get-CimInstance -Query "${query}" | Select-Object ProcessId,ParentProcessId,@{Name="StartedAtMs";Expression={([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}},Name,CommandLine,ExecutablePath | ConvertTo-Json -Compress`, 8 * 1024 * 1024)
    return rows.flatMap((value): ProcessEntry[] => {
      if (!value || typeof value !== 'object') return []
      const row = value as Record<string, unknown>
      return typeof row.ProcessId === 'number' && typeof row.Name === 'string'
        ? [{
            pid: row.ProcessId,
            parentPid: typeof row.ParentProcessId === 'number' ? row.ParentProcessId : undefined,
            startedAtMs: typeof row.StartedAtMs === 'number' ? row.StartedAtMs : undefined,
            name: row.Name,
            commandLine: typeof row.CommandLine === 'string' ? row.CommandLine : undefined,
            executablePath: typeof row.ExecutablePath === 'string' ? row.ExecutablePath : undefined,
          }]
        : []
    })
  } catch {
    try {
      const rows = await runPowerShell('$ErrorActionPreference="Stop"; Get-Process -Name omp,claude,codex,node,bun -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,Path,@{Name="StartedAtMs";Expression={([DateTimeOffset]$_.StartTime).ToUnixTimeMilliseconds()}} | ConvertTo-Json -Compress', 4 * 1024 * 1024)
      return rows.flatMap((value): ProcessEntry[] => {
        if (!value || typeof value !== 'object') return []
        const row = value as Record<string, unknown>
        return typeof row.Id === 'number' && typeof row.ProcessName === 'string'
          ? [{
              pid: row.Id,
              startedAtMs: typeof row.StartedAtMs === 'number' ? row.StartedAtMs : undefined,
              name: row.ProcessName,
              executablePath: typeof row.Path === 'string' ? row.Path : undefined,
            }]
          : []
      })
    } catch {
      throw new Error('Could not inspect running coding CLI processes')
    }
  }
}

async function posixProcesses(): Promise<ProcessEntry[]> {
  try {
    const elapsedSupported = process.platform !== 'darwin'
    const columns = elapsedSupported ? 'pid=,ppid=,etimes=,comm=,args=' : 'pid=,ppid=,comm=,args='
    const { stdout } = await execFileAsync('/bin/ps', ['-axo', columns], {
      encoding: 'utf8', timeout: 3_000, maxBuffer: 8 * 1024 * 1024,
    })
    return stdout.split(/\r?\n/).flatMap((line): ProcessEntry[] => {
      const match = (elapsedSupported
        ? /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/
        : /^\s*(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/).exec(line)
      const nameIndex = elapsedSupported ? 4 : 3
      const commandIndex = elapsedSupported ? 5 : 4
      return match ? [{
        pid: Number(match[1]),
        parentPid: Number(match[2]),
        startedAtMs: elapsedSupported ? Date.now() - Number(match[3]) * 1_000 : undefined,
        name: match[nameIndex],
        commandLine: match[commandIndex],
        executablePath: match[nameIndex].includes('/') ? match[nameIndex] : undefined,
        allowExplicitTask: false,
      }] : []
    })
  } catch {
    throw new Error('Could not inspect running coding CLI processes')
  }
}

async function scan(): Promise<CachedCodingCliProcess[]> {
  const processes = (process.platform === 'win32' ? await windowsProcesses() : await posixProcesses())
    .map(classifyCodingCliProcessSnapshot)
    .filter((entry): entry is CachedCodingCliProcess => Boolean(entry))
    .sort((left, right) => left.agent.localeCompare(right.agent) || left.pid - right.pid)
  const nativeTitles = await discoverNativeTaskTitles(processes)
  return processes.map((entry) => {
    const nativeTaskSummary = nativeTitles.get(entry.pid)
    return nativeTaskSummary ? { ...entry, nativeTaskSummary } : entry
  })
}

export async function listCodingCliProcesses(
  tasks: ReadonlyMap<number, CodingTaskAssociation> = new Map(),
): Promise<CodingCliProcess[]> {
  const now = Date.now()
  if (now - cachedAt < CACHE_MS) return associateCodingTasks(cached, tasks)
  activeScan ??= scan().then((result) => {
    cached = result
    cachedAt = Date.now()
    return result
  }).finally(() => { activeScan = undefined })
  return associateCodingTasks(await activeScan, tasks)
}
