import { execFile } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import type { ScheduledTaskAction, ScheduledTaskRecord, ScheduledTaskTrigger } from '../../src/types/scheduled-tasks'

const execFileAsync = promisify(execFile)

export interface WindowsScheduledTask extends ScheduledTaskAction {
  taskName: string
  taskPath: string
  state: string
  hidden?: boolean
  lastRunTime?: string
  nextRunTime?: string
  lastTaskResult?: number
  actions?: ScheduledTaskAction[]
  triggers?: ScheduledTaskTrigger[]
}

export interface WindowsScheduledTaskHost {
  list(): Promise<WindowsScheduledTask[]>
  listRegistered?(): Promise<WindowsScheduledTask[]>
  remove(tasks: WindowsScheduledTask[]): Promise<void>
  wrap(task: WindowsScheduledTask, launcher: string, argumentsLine: string): Promise<void>
  ensureLauncher(): Promise<string>
  pathExists(path: string): Promise<boolean>
  readTextFile(path: string): Promise<string | undefined>
}

export interface WindowsScheduledTasksOptions {
  enabled?: boolean
  platform?: NodeJS.Platform
  localAppData?: string
  log?: (message: string) => void
  host?: WindowsScheduledTaskHost
}

const LAUNCHER_SOURCE = String.raw`using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;

internal static class AioHiddenLaunch
{
    private static string Quote(string arg)
    {
        if (arg.Length == 0) return "\"\"";
        if (arg.IndexOfAny(new[] { ' ', '\t', '"', '\n', '\v' }) < 0) return arg;
        var sb = new StringBuilder();
        sb.Append('"');
        var backslashes = 0;
        foreach (var c in arg)
        {
            if (c == '\\')
            {
                backslashes++;
                continue;
            }
            if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
                continue;
            }
            sb.Append('\\', backslashes);
            backslashes = 0;
            sb.Append(c);
        }
        sb.Append('\\', backslashes * 2);
        sb.Append('"');
        return sb.ToString();
    }

    private static void LogError(string message)
    {
        try
        {
            var dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AIO", "hidden-launcher");
            Directory.CreateDirectory(dir);
            File.AppendAllText(Path.Combine(dir, "launcher-errors.log"),
                DateTimeOffset.Now.ToString("o") + " " + message + Environment.NewLine, Encoding.UTF8);
        }
        catch
        {
        }
    }

    private static int Main(string[] args)
    {
        if (args.Length == 0)
        {
            LogError("No target command supplied");
            return 2;
        }
        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = args[0],
                Arguments = string.Join(" ", args.Skip(1).Select(Quote)),
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
            };
            if (!string.IsNullOrEmpty(Environment.CurrentDirectory))
            {
                psi.WorkingDirectory = Environment.CurrentDirectory;
            }
            using (var child = Process.Start(psi))
            {
                if (child == null)
                {
                    LogError("Process.Start returned null for " + args[0]);
                    return 1;
                }
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch (Exception ex)
        {
            LogError("Failed to launch " + args[0] + ": " + ex);
            return 1;
        }
    }
}
`

const LIST_REGISTERED_TASKS_SCRIPT = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$rows = @()
foreach ($task in @(Get-ScheduledTask)) {
  $info = $null
  try { $info = Get-ScheduledTaskInfo -TaskName ([string]$task.TaskName) -TaskPath ([string]$task.TaskPath) -ErrorAction Stop } catch {}
  $actions = @($task.Actions | Where-Object { $null -ne $_ } | ForEach-Object {
    [pscustomobject]@{
      Execute = [string]$_.Execute
      Arguments = [string]$_.Arguments
      WorkingDirectory = [string]$_.WorkingDirectory
    }
  })
  $triggers = @($task.Triggers | Where-Object { $null -ne $_ } | ForEach-Object {
    $typeName = [string]($_.PSObject.TypeNames | Where-Object { $_ -like '*MSFT_Task*Trigger' } | Select-Object -First 1)
    $kind = ''
    if ($typeName) { $kind = $typeName -replace '^.*MSFT_Task', '' -replace 'Trigger$', '' }
    $interval = ''
    if ($null -ne $_.Repetition) { $interval = [string]$_.Repetition.Interval }
    [pscustomobject]@{
      Kind = $kind
      Enabled = [bool]$_.Enabled
      StartBoundary = [string]$_.StartBoundary
      Interval = $interval
      DaysInterval = if ($_.DaysInterval) { [int]$_.DaysInterval } else { 0 }
      WeeksInterval = if ($_.WeeksInterval) { [int]$_.WeeksInterval } else { 0 }
    }
  })
  $last = ''
  $next = ''
  $result = [long]0
  if ($info) {
    if ($info.LastRunTime -and $info.LastRunTime.Year -gt 2000) { $last = $info.LastRunTime.ToString('o') }
    if ($info.NextRunTime -and $info.NextRunTime.Year -gt 2000 -and $info.NextRunTime.Year -lt 9000) { $next = $info.NextRunTime.ToString('o') }
    try { $result = [long]$info.LastTaskResult } catch {}
  }
  $first = if ($actions.Count -gt 0) { $actions[0] } else { $null }
  $rows += [pscustomobject]@{
    TaskName = [string]$task.TaskName
    TaskPath = [string]$task.TaskPath
    State = [string]$task.State
    Hidden = [bool]$task.Settings.Hidden
    Execute = if ($first) { $first.Execute } else { '' }
    Arguments = if ($first) { $first.Arguments } else { '' }
    WorkingDirectory = if ($first) { $first.WorkingDirectory } else { '' }
    LastRunTime = $last
    NextRunTime = $next
    LastTaskResult = $result
    Actions = @($actions)
    Triggers = @($triggers)
  }
}
ConvertTo-Json -InputObject @($rows) -Depth 6 -Compress`

const REMOVE_TASKS_SCRIPT = `$ErrorActionPreference = 'Stop'
$items = ConvertFrom-Json -InputObject $env:AIO_SCHEDULED_TASKS_JSON
$failed = 0
foreach ($item in @($items)) {
  try {
    Unregister-ScheduledTask -TaskName ([string]$item.TaskName) -TaskPath ([string]$item.TaskPath) -Confirm:$false -ErrorAction Stop
  } catch {
    $message = $_.Exception.Message
    if ($message -notmatch 'not exist|does not exist|not found|cannot find|找不到|不存在') {
      $failed++
      [Console]::Error.WriteLine(([string]$item.TaskName) + ': ' + $message)
    }
  }
}
if ($failed -gt 0) { exit 1 }`

const WRAP_TASK_SCRIPT = `$ErrorActionPreference = 'Stop'
$item = ConvertFrom-Json -InputObject $env:AIO_SCHEDULED_TASK_WRAP_JSON
$params = @{
  Execute = [string]$item.Execute
  Argument = [string]$item.Arguments
}
if (-not [string]::IsNullOrEmpty([string]$item.WorkingDirectory)) {
  $params.WorkingDirectory = [string]$item.WorkingDirectory
}
$action = New-ScheduledTaskAction @params
Set-ScheduledTask -TaskName ([string]$item.TaskName) -TaskPath ([string]$item.TaskPath) -Action $action | Out-Null`

function normalizeWindowsPath(value: string): string {
  return value
    .trim()
    .replace(/^\\\\\?\\/, '')
    .replaceAll('\\', '/')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
    .toLowerCase()
}

function expandEnvironmentPath(value: string): string {
  return value.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (match, name: string) => process.env[name] ?? match)
}

function isAbsoluteWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim()
  return trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) ? trimmed.slice(1, -1) : trimmed
}

function extractPathCandidates(text: string): string[] {
  const candidates = new Set<string>()
  const quoted = /"([^"]+)"|'([^']+)'/g
  for (const match of text.matchAll(quoted)) {
    candidates.add(match[1] ?? match[2])
  }
  const bare = /(?:[A-Za-z]:[\\/]|%[A-Za-z_][A-Za-z0-9_]*%[\\/])[^\s"'<>|]+/g
  for (const match of text.matchAll(bare)) candidates.add(match[0])
  return [...candidates]
}

export function scheduledTaskScriptPaths(task: WindowsScheduledTask): string[] {
  const paths = new Set<string>()
  for (const candidate of [task.execute, ...extractPathCandidates(task.arguments)]) {
    const expanded = expandEnvironmentPath(stripWrappingQuotes(candidate))
    if (!isAbsoluteWindowsPath(expanded) || !/\.(?:ps1|psm1|cmd|bat|vbs|js|mjs|cjs|py|rb|sh)$/i.test(expanded)) continue
    paths.add(expanded)
  }
  return [...paths]
}

export function extractWorktreePaths(text: string): string[] {
  const pattern = /[A-Za-z]:[^:"'\r\n<>|;]*?(?:\.worktrees|session-worktrees)[\\/][^\\/\s"'\r\n<>|]+/gi
  const paths = new Set<string>()
  for (const match of text.matchAll(pattern)) {
    const path = match[0].replace(/[),.;]+$/, '')
    if (path) paths.add(path)
  }
  return [...paths]
}

function taskOwnershipText(task: WindowsScheduledTask): string {
  return [task.execute, task.arguments, task.workingDirectory].join(' ')
}

export function isManagedScheduledTask(task: WindowsScheduledTask): boolean {
  const taskPath = normalizeWindowsPath(task.taskPath)
  if (taskPath && taskPath !== '' && taskPath !== '/' && taskPath.startsWith('/microsoft/')) return false
  const name = task.taskName.trim()
  if (!name) return false
  const text = normalizeWindowsPath(taskOwnershipText(task))
  const hasAioLocation = /(?:\/appdata\/local\/aio(?:\/|-)|\.worktrees\/|session-worktrees\/)/.test(text)
  if (/^(?:aio|atf)-/i.test(name)) return true
  return hasAioLocation && /aio/i.test(text)
}

export function isScheduledTaskDisabled(task: WindowsScheduledTask): boolean {
  return /^disabled$/i.test(task.state.trim())
}

export function isScheduledTaskHidden(task: WindowsScheduledTask): boolean {
  const execute = normalizeWindowsPath(task.execute)
  return basename(execute) === 'aio-hidden-launch.exe' || execute.endsWith('/aio/hidden-launcher/aio-hidden-launch.exe')
}

export function quoteWindowsArgument(value: string): string {
  if (value.length === 0) return '""'
  if (!/[\s"]/.test(value)) return value
  let result = '"'
  let backslashes = 0
  for (const character of value) {
    if (character === '\\') {
      backslashes++
      continue
    }
    if (character === '"') {
      result += `${'\\'.repeat(backslashes * 2 + 1)}"`
      backslashes = 0
      continue
    }
    result += '\\'.repeat(backslashes)
    backslashes = 0
    result += character
  }
  result += '\\'.repeat(backslashes * 2)
  result += '"'
  return result
}

export function buildHiddenLauncherArguments(execute: string, originalArguments: string): string {
  const args = originalArguments.trim()
  return args.length ? `${quoteWindowsArgument(execute)} ${args}` : quoteWindowsArgument(execute)
}

function containsPath(text: string, target: string): boolean {
  const haystack = normalizeWindowsPath(text)
  const needle = normalizeWindowsPath(target)
  if (!needle) return false
  let index = haystack.indexOf(needle)
  while (index !== -1) {
    const next = haystack[index + needle.length]
    if (next === undefined || /[\\/"'\s,;]/.test(next)) return true
    index = haystack.indexOf(needle, index + 1)
  }
  return false
}

function pathIsWithin(candidate: string, target: string): boolean {
  const normalizedCandidate = normalizeWindowsPath(candidate)
  const normalizedTarget = normalizeWindowsPath(target)
  return normalizedCandidate === normalizedTarget || normalizedCandidate.startsWith(`${normalizedTarget}/`)
}

export function scheduledTaskReferencesWorktree(task: WindowsScheduledTask, worktreePath: string, fileContents: readonly string[] = []): boolean {
  if (pathIsWithin(task.workingDirectory, worktreePath)) return true
  if (containsPath(task.execute, worktreePath) || containsPath(task.arguments, worktreePath)) return true
  for (const file of scheduledTaskScriptPaths(task)) {
    if (pathIsWithin(file, worktreePath) || containsPath(file, worktreePath)) return true
  }
  return fileContents.some((content) => containsPath(content, worktreePath))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function taskKey(task: WindowsScheduledTask): string {
  return `${task.taskPath}${task.taskName}`
}

function powershellPath(): string {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
  return join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

function recordArray(value: unknown): Record<string, unknown>[] {
  const rows = Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : []
  return rows.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null)
}

function parseTaskAction(value: Record<string, unknown>): ScheduledTaskAction {
  return {
    execute: typeof value.Execute === 'string' ? value.Execute : '',
    arguments: typeof value.Arguments === 'string' ? value.Arguments : '',
    workingDirectory: typeof value.WorkingDirectory === 'string' ? value.WorkingDirectory : '',
  }
}

function parseTaskTrigger(value: Record<string, unknown>): ScheduledTaskTrigger {
  return {
    kind: typeof value.Kind === 'string' ? value.Kind : '',
    enabled: value.Enabled === true,
    startBoundary: typeof value.StartBoundary === 'string' ? value.StartBoundary : '',
    interval: typeof value.Interval === 'string' ? value.Interval : '',
    daysInterval: typeof value.DaysInterval === 'number' && value.DaysInterval > 0 ? value.DaysInterval : 0,
    weeksInterval: typeof value.WeeksInterval === 'number' && value.WeeksInterval > 0 ? value.WeeksInterval : 0,
  }
}

function parseTaskList(stdout: string): WindowsScheduledTask[] {
  const trimmed = stdout.trim()
  if (!trimmed) return []
  const parsed: unknown = JSON.parse(trimmed)
  const tasks: WindowsScheduledTask[] = []
  for (const value of recordArray(parsed)) {
    const taskName = typeof value.TaskName === 'string' ? value.TaskName : ''
    if (!taskName) continue
    const task: WindowsScheduledTask = {
      taskName,
      taskPath: typeof value.TaskPath === 'string' && value.TaskPath ? value.TaskPath : '\\',
      state: typeof value.State === 'string' ? value.State : '',
      execute: typeof value.Execute === 'string' ? value.Execute : '',
      arguments: typeof value.Arguments === 'string' ? value.Arguments : '',
      workingDirectory: typeof value.WorkingDirectory === 'string' ? value.WorkingDirectory : '',
    }
    if (typeof value.Hidden === 'boolean') task.hidden = value.Hidden
    if (typeof value.LastRunTime === 'string') task.lastRunTime = value.LastRunTime
    if (typeof value.NextRunTime === 'string') task.nextRunTime = value.NextRunTime
    if (typeof value.LastTaskResult === 'number') task.lastTaskResult = value.LastTaskResult
    if ('Actions' in value) task.actions = recordArray(value.Actions).map(parseTaskAction)
    if ('Triggers' in value) task.triggers = recordArray(value.Triggers).map(parseTaskTrigger)
    tasks.push(task)
  }
  return tasks
}

function decodeXmlText(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    switch (entity) {
      case 'amp': return '&'
      case 'lt': return '<'
      case 'gt': return '>'
      case 'quot': return '"'
      case 'apos': return "'"
      default: return match
    }
  })
}

function xmlElementText(scope: string, name: string): string | undefined {
  const match = new RegExp(`<${name}(?:\\s[^>]*)?\\s*(?:\\/>|>([\\s\\S]*?)<\\/${name}>)`).exec(scope)
  if (!match) return undefined
  return decodeXmlText(match[1] ?? '')
}

function xmlDirectChildText(scope: string, name: string): string | undefined {
  const tag = /<(\/?)([A-Za-z_][\w:.-]*)([^>]*?)(\/?)>/g
  let depth = 0
  for (let match = tag.exec(scope); match; match = tag.exec(scope)) {
    const closing = match[1] === '/'
    const tagName = match[2]
    const selfClosing = match[4] === '/'
    if (closing) {
      if (depth > 0) depth--
      continue
    }
    if (depth === 0 && tagName === name) {
      if (selfClosing) return ''
      const closeIndex = scope.indexOf(`</${name}>`, tag.lastIndex)
      return closeIndex === -1 ? undefined : decodeXmlText(scope.slice(tag.lastIndex, closeIndex))
    }
    if (!selfClosing) depth++
  }
  return undefined
}

export function parseTaskXmlList(stdout: string): WindowsScheduledTask[] {
  const cleaned = stdout.replace(/<!--[\s\S]*?-->/g, '')
  const tasks: WindowsScheduledTask[] = []
  const block = /<Task(?:\s[^>]*)?>([\s\S]*?)<\/Task>/g
  for (const match of cleaned.matchAll(block)) {
    const body = match[1]
    const uriMatch = /<URI>([\s\S]*?)<\/URI>/.exec(body)
    if (!uriMatch) continue
    const rawUri = decodeXmlText(uriMatch[1]).trim()
    if (!rawUri) continue
    const uri = rawUri.startsWith('\\') ? rawUri : `\\${rawUri}`
    const lastSlash = uri.lastIndexOf('\\')
    const taskName = uri.slice(lastSlash + 1)
    if (!taskName) continue
    const taskPath = lastSlash <= 0 ? '\\' : uri.slice(0, lastSlash + 1)
    const execMatch = /<Exec(?:\s[^>]*)?>([\s\S]*?)<\/Exec>/.exec(body)
    const execBody = execMatch?.[1] ?? ''
    const settingsMatch = /<Settings(?:\s[^>]*)?>([\s\S]*?)<\/Settings>/.exec(body)
    const settingsBody = settingsMatch?.[1] ?? ''
    const enabled = xmlDirectChildText(settingsBody, 'Enabled')
    const state = enabled !== undefined && /^false$/i.test(enabled.trim()) ? 'Disabled' : 'Ready'
    const task: WindowsScheduledTask = {
      taskName,
      taskPath,
      state,
      execute: xmlElementText(execBody, 'Command') ?? '',
      arguments: xmlElementText(execBody, 'Arguments') ?? '',
      workingDirectory: xmlElementText(execBody, 'WorkingDirectory') ?? '',
    }
    const hidden = xmlDirectChildText(settingsBody, 'Hidden')
    if (hidden !== undefined) task.hidden = /^true$/i.test(hidden.trim())
    tasks.push(task)
  }
  return tasks
}

export function createWindowsScheduledTaskHost(localAppData = process.env.LOCALAPPDATA ?? ''): WindowsScheduledTaskHost {
  if (!localAppData) throw new Error('LOCALAPPDATA is unavailable')
  const launcherDirectory = join(localAppData, 'AIO', 'hidden-launcher')
  const launcherPath = join(launcherDirectory, 'aio-hidden-launch.exe')
  const runPowerShell = async (script: string, env: Record<string, string> = {}, timeout = 15_000): Promise<string> => {
    const { stdout } = await execFileAsync(powershellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      encoding: 'utf8',
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, ...env },
    })
    return stdout
  }
  return {
    async list() {
      const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows'
      const schtasks = join(systemRoot, 'System32', 'schtasks.exe')
      const { stdout } = await execFileAsync(schtasks, ['/query', '/xml'], {
        encoding: 'utf8',
        timeout: 15_000,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      })
      return parseTaskXmlList(stdout)
    },
    async listRegistered() {
      return parseTaskList(await runPowerShell(LIST_REGISTERED_TASKS_SCRIPT, {}, 30_000))
    },
    async remove(tasks) {
      if (!tasks.length) return
      const payload = JSON.stringify(tasks.map((task) => ({ TaskName: task.taskName, TaskPath: task.taskPath })))
      await runPowerShell(REMOVE_TASKS_SCRIPT, { AIO_SCHEDULED_TASKS_JSON: payload })
    },
    async wrap(task, launcher, argumentsLine) {
      const payload = JSON.stringify({
        TaskName: task.taskName,
        TaskPath: task.taskPath,
        Execute: launcher,
        Arguments: argumentsLine,
        WorkingDirectory: task.workingDirectory,
      })
      await runPowerShell(WRAP_TASK_SCRIPT, { AIO_SCHEDULED_TASK_WRAP_JSON: payload })
    },
    async ensureLauncher() {
      if (await this.pathExists(launcherPath)) return launcherPath
      await mkdir(launcherDirectory, { recursive: true })
      const sourcePath = join(launcherDirectory, 'aio-hidden-launch.cs')
      await writeFile(sourcePath, LAUNCHER_SOURCE, 'utf8')
      const candidates = [
        join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
        join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
      ]
      let compiler: string | undefined
      for (const candidate of candidates) {
        if (await this.pathExists(candidate)) {
          compiler = candidate
          break
        }
      }
      if (!compiler) throw new Error('C# compiler (csc.exe) is unavailable to build the hidden launcher')
      await execFileAsync(compiler, ['/nologo', '/target:winexe', `/out:${launcherPath}`, sourcePath], {
        timeout: 30_000,
        windowsHide: true,
      })
      return launcherPath
    },
    async pathExists(path) {
      try {
        await stat(path)
        return true
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ENOENT'
      }
    },
    async readTextFile(path) {
      try {
        return await readFile(path, 'utf8')
      } catch {
        return undefined
      }
    },
  }
}

export class WindowsScheduledTasksService {
  private readonly enabled: boolean
  private readonly host?: WindowsScheduledTaskHost
  private readonly log: (message: string) => void
  private queue: Promise<unknown> = Promise.resolve()
  private started = false
  private stopped = false
  private shutdownPromise?: Promise<void>
  private cleanupCompleted = false

  constructor(options: WindowsScheduledTasksOptions = {}) {
    this.enabled = options.enabled ?? (options.platform ?? process.platform) === 'win32'
    this.log = options.log ?? (() => undefined)
    this.host = options.host ?? (this.enabled ? createWindowsScheduledTaskHost(options.localAppData) : undefined)
  }

  start(): void {
    if (!this.enabled || !this.host || this.started) return
    this.started = true
    void this.reconcile().catch((error) => this.log(`reconcile failed: ${errorMessage(error)}`))
  }

  reconcile(): Promise<void> {
    if (!this.enabled || !this.host || this.stopped) return Promise.resolve()
    return this.enqueue(() => this.reconcileNow())
  }

  /** Lists every registered Task Scheduler entry with details for user inspection. */
  async listRegistered(): Promise<ScheduledTaskRecord[]> {
    if (!this.enabled || !this.host || this.stopped) return []
    const tasks = this.host.listRegistered ? await this.host.listRegistered() : await this.host.list()
    return Promise.all(tasks.map(async (task) => {
      const managed = isManagedScheduledTask(task)
      const actions = task.actions?.length
        ? task.actions
        : [{ execute: task.execute, arguments: task.arguments, workingDirectory: task.workingDirectory }]
      return {
        taskName: task.taskName,
        taskPath: task.taskPath,
        state: task.state,
        execute: task.execute,
        arguments: task.arguments,
        workingDirectory: task.workingDirectory,
        hidden: task.hidden === true,
        lastRunTime: task.lastRunTime ?? '',
        nextRunTime: task.nextRunTime ?? '',
        lastTaskResult: task.lastTaskResult ?? 0,
        actions: actions.map((action) => ({ ...action })),
        triggers: (task.triggers ?? []).map((trigger) => ({ ...trigger })),
        managed,
        hiddenLauncher: isScheduledTaskHidden(task),
        missingWorktree: managed ? await this.referencesMissingWorktree(task) : false,
      }
    }))
  }

  removeForWorktree(worktreePath: string): Promise<void> {
    if (!this.enabled || !this.host || this.stopped) return Promise.resolve()
    return this.enqueue(() => this.removeForWorktreeNow(worktreePath))
  }

  shutdown(): Promise<void> {
    if (!this.enabled || !this.host) return Promise.resolve()
    this.stopped = true
    if (!this.shutdownPromise) this.shutdownPromise = this.enqueue(() => this.removeAllManagedTasks())
    return this.shutdownPromise
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => undefined).then(operation)
    this.queue = next.catch(() => undefined)
    return next
  }

  private async readTaskFileContents(task: WindowsScheduledTask): Promise<string[]> {
    const contents: string[] = []
    for (const path of scheduledTaskScriptPaths(task)) {
      const content = await this.host?.readTextFile(path)
      if (content !== undefined) contents.push(content)
    }
    return contents
  }

  private async referencesMissingWorktree(task: WindowsScheduledTask): Promise<boolean> {
    const fileContents = await this.readTaskFileContents(task)
    const paths = extractWorktreePaths([taskOwnershipText(task), ...fileContents].join('\n'))
    if (!paths.length) return false
    for (const path of paths) {
      if (await this.host?.pathExists(path)) return false
    }
    return true
  }

  private async reconcileNow(): Promise<void> {
    const host = this.host
    if (!host || this.stopped) return
    const tasks = await host.list()
    if (this.stopped) {
      await this.cleanupFromList(tasks)
      return
    }
    const managed = tasks.filter(isManagedScheduledTask)
    const removals: WindowsScheduledTask[] = []
    const wraps: WindowsScheduledTask[] = []
    for (const task of managed) {
      if (this.stopped) {
        await this.cleanupFromList(tasks)
        return
      }
      if (isScheduledTaskDisabled(task) || (await this.referencesMissingWorktree(task))) {
        if (this.stopped) {
          await this.cleanupFromList(tasks)
          return
        }
        removals.push(task)
        continue
      }
      if (!isScheduledTaskHidden(task)) wraps.push(task)
    }
    if (this.stopped) {
      await this.cleanupFromList(tasks)
      return
    }
    if (removals.length) await this.removeTasks(removals)
    if (this.stopped) {
      await this.cleanupFromList(tasks)
      return
    }
    if (!wraps.length) return
    let launcher: string
    try {
      launcher = await host.ensureLauncher()
    } catch (error) {
      this.log(`hidden launcher unavailable: ${errorMessage(error)}`)
      return
    }
    if (this.stopped) {
      await this.cleanupFromList(tasks)
      return
    }
    for (const task of wraps) {
      if (this.stopped) {
        await this.cleanupFromList(tasks)
        return
      }
      try {
        const argumentsLine = buildHiddenLauncherArguments(task.execute, task.arguments)
        await host.wrap(task, launcher, argumentsLine)
        this.log(`wrapped ${taskKey(task)}`)
      } catch (error) {
        this.log(`wrap failed for ${taskKey(task)}: ${errorMessage(error)}`)
      }
    }
    if (this.stopped) await this.cleanupFromList(tasks)
  }

  private async removeForWorktreeNow(worktreePath: string): Promise<void> {
    const host = this.host
    if (!host || this.stopped) return
    const allTasks = await host.list()
    if (this.stopped) {
      await this.cleanupFromList(allTasks)
      return
    }
    const tasks = allTasks.filter(isManagedScheduledTask)
    const removals: WindowsScheduledTask[] = []
    for (const task of tasks) {
      if (this.stopped) {
        await this.cleanupFromList(allTasks)
        return
      }
      const fileContents = await this.readTaskFileContents(task)
      if (this.stopped) {
        await this.cleanupFromList(allTasks)
        return
      }
      if (scheduledTaskReferencesWorktree(task, worktreePath, fileContents)) removals.push(task)
    }
    if (this.stopped) {
      await this.cleanupFromList(allTasks)
      return
    }
    if (removals.length) await this.removeTasks(removals)
    if (this.stopped) await this.cleanupFromList(allTasks)
  }

  private async removeAllManagedTasks(): Promise<void> {
    if (this.cleanupCompleted) return
    const host = this.host
    if (!host) return
    await this.cleanupFromList(await host.list())
  }

  private async cleanupFromList(tasks: WindowsScheduledTask[]): Promise<void> {
    if (this.cleanupCompleted) return
    const managed = tasks.filter(isManagedScheduledTask)
    if (managed.length) await this.removeTasks(managed)
    this.cleanupCompleted = true
  }

  private async removeTasks(tasks: WindowsScheduledTask[]): Promise<void> {
    try {
      await this.host?.remove(tasks)
      this.log(`removed ${tasks.map(taskKey).join(', ')}`)
    } catch (error) {
      this.log(`remove failed: ${errorMessage(error)}`)
      throw error
    }
  }
}
