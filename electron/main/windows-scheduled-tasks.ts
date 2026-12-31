import { execFile } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface WindowsScheduledTask {
  taskName: string
  taskPath: string
  state: string
  execute: string
  arguments: string
  workingDirectory: string
}

export interface WindowsScheduledTaskHost {
  list(): Promise<WindowsScheduledTask[]>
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

const LIST_TASKS_SCRIPT = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$rows = @(Get-ScheduledTask | ForEach-Object {
  $task = $_
  $action = @($task.Actions) | Select-Object -First 1
  [pscustomobject]@{
    TaskName = [string]$task.TaskName
    TaskPath = [string]$task.TaskPath
    State = [string]$task.State
    Execute = if ($action) { [string]$action.Execute } else { '' }
    Arguments = if ($action) { [string]$action.Arguments } else { '' }
    WorkingDirectory = if ($action) { [string]$action.WorkingDirectory } else { '' }
  }
})
ConvertTo-Json -InputObject @($rows) -Depth 4 -Compress`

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

function parseTaskList(stdout: string): WindowsScheduledTask[] {
  const trimmed = stdout.trim()
  if (!trimmed) return []
  const parsed: unknown = JSON.parse(trimmed)
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  const tasks: WindowsScheduledTask[] = []
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue
    const value = row as Record<string, unknown>
    const taskName = typeof value.TaskName === 'string' ? value.TaskName : ''
    if (!taskName) continue
    tasks.push({
      taskName,
      taskPath: typeof value.TaskPath === 'string' && value.TaskPath ? value.TaskPath : '\\',
      state: typeof value.State === 'string' ? value.State : '',
      execute: typeof value.Execute === 'string' ? value.Execute : '',
      arguments: typeof value.Arguments === 'string' ? value.Arguments : '',
      workingDirectory: typeof value.WorkingDirectory === 'string' ? value.WorkingDirectory : '',
    })
  }
  return tasks
}

export function createWindowsScheduledTaskHost(localAppData = process.env.LOCALAPPDATA ?? ''): WindowsScheduledTaskHost {
  if (!localAppData) throw new Error('LOCALAPPDATA is unavailable')
  const launcherDirectory = join(localAppData, 'AIO', 'hidden-launcher')
  const launcherPath = join(launcherDirectory, 'aio-hidden-launch.exe')
  const runPowerShell = async (script: string, env: Record<string, string> = {}): Promise<string> => {
    const { stdout } = await execFileAsync(powershellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, ...env },
    })
    return stdout
  }
  return {
    async list() {
      return parseTaskList(await runPowerShell(LIST_TASKS_SCRIPT))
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

  removeForWorktree(worktreePath: string): Promise<void> {
    if (!this.enabled || !this.host || this.stopped) return Promise.resolve()
    return this.enqueue(() => this.removeForWorktreeNow(worktreePath))
  }

  shutdown(): Promise<void> {
    if (!this.enabled || !this.host) return Promise.resolve()
    if (this.stopped) return this.queue.then(() => undefined)
    this.stopped = true
    return this.enqueue(() => this.removeAllManagedTasks())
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
    if (!host) return
    const tasks = await host.list()
    const managed = tasks.filter(isManagedScheduledTask)
    const removals: WindowsScheduledTask[] = []
    const wraps: WindowsScheduledTask[] = []
    for (const task of managed) {
      if (isScheduledTaskDisabled(task) || (await this.referencesMissingWorktree(task))) {
        removals.push(task)
        continue
      }
      if (!isScheduledTaskHidden(task)) wraps.push(task)
    }
    if (removals.length) await this.removeTasks(removals)
    if (!wraps.length) return
    let launcher: string
    try {
      launcher = await host.ensureLauncher()
    } catch (error) {
      this.log(`hidden launcher unavailable: ${errorMessage(error)}`)
      return
    }
    for (const task of wraps) {
      try {
        const argumentsLine = buildHiddenLauncherArguments(task.execute, task.arguments)
        await host.wrap(task, launcher, argumentsLine)
        this.log(`wrapped ${taskKey(task)}`)
      } catch (error) {
        this.log(`wrap failed for ${taskKey(task)}: ${errorMessage(error)}`)
      }
    }
  }

  private async removeForWorktreeNow(worktreePath: string): Promise<void> {
    const host = this.host
    if (!host) return
    const tasks = (await host.list()).filter(isManagedScheduledTask)
    const removals: WindowsScheduledTask[] = []
    for (const task of tasks) {
      const fileContents = await this.readTaskFileContents(task)
      if (scheduledTaskReferencesWorktree(task, worktreePath, fileContents)) removals.push(task)
    }
    if (removals.length) await this.removeTasks(removals)
  }

  private async removeAllManagedTasks(): Promise<void> {
    const host = this.host
    if (!host) return
    const tasks = (await host.list()).filter(isManagedScheduledTask)
    if (tasks.length) await this.removeTasks(tasks)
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
