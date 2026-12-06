import { execFile } from 'node:child_process'
import { readdir, realpath, stat } from 'node:fs/promises'
import { win32 } from 'node:path'
import { promisify } from 'node:util'
import { safeChildEnvironment } from '../../../electron/main/process-utils'

const execute = promisify(execFile)
const probeTimeoutMs = 1_200
const probeBudgetMs = 5_000
const retryDelayMs = 3_000
const winGetPackage = /^Anthropic\.ClaudeCode(?:_|$)/i

type Source = 'configured' | 'environment' | 'path' | 'windows-path' | 'native' | 'winget' | 'npm'
type Issue = 'not-found' | 'invalid-path' | 'cannot-run' | 'script-only' | 'override-invalid'
type Candidate = { path: string; source: Source }

export interface WindowsClaudeDetection {
  path?: string
  version?: string
  source?: Source
  issue?: Issue
}

interface DetectionOptions {
  refresh?: boolean
  explicitPath?: string
}

interface CachedDetection {
  result: WindowsClaudeDetection
  input?: string
  fingerprint?: string
  expiresAt: number
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return env[name] ?? Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1]
}

function absolutePath(value: string): string | undefined {
  const path = value.trim().replace(/^"([^"]*)"$/, '$1')
  return /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(path) && !/[\0\r\n]/.test(path)
    ? win32.normalize(path)
    : undefined
}

function pathDirectories(value: string | undefined): string[] {
  return (value ?? '').split(';').flatMap((entry) => absolutePath(entry) ?? []).slice(0, 128)
}

async function persistedPath(env: NodeJS.ProcessEnv): Promise<string[]> {
  const root = absolutePath(envValue(env, 'SYSTEMROOT') ?? 'C:\\Windows') ?? 'C:\\Windows'
  const shell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // Explicit UTF-8 preserves non-ASCII paths in redirected Windows PowerShell output.
  const script = [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    "[Console]::WriteLine([Environment]::GetEnvironmentVariable('Path', 'Machine'))",
    "[Console]::WriteLine([Environment]::GetEnvironmentVariable('Path', 'User'))",
  ].join('; ')
  try {
    const { stdout } = await execute(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 1_500, maxBuffer: 256 * 1024,
    })
    return stdout.replace(/^\uFEFF/, '').split(/\r?\n/).flatMap((value) =>
      pathDirectories(value.replace(/%([^%]+)%/g, (token, name: string) =>
        name.toUpperCase() === 'PATH' ? '' : envValue(env, name.toUpperCase()) ?? token)))
  } catch { return [] }
}

async function executableFile(input: string): Promise<{ path: string; fingerprint: string } | undefined> {
  const candidate = absolutePath(input)
  if (!candidate || win32.extname(candidate).toLowerCase() !== '.exe') return
  try {
    const path = await realpath(candidate)
    if (win32.extname(path).toLowerCase() !== '.exe') return
    const file = await stat(path, { bigint: true })
    if (file.isFile()) return { path, fingerprint: `${path}|${file.ino}|${file.size}|${file.mtimeNs}|${file.ctimeNs}` }
  } catch { /* The candidate may have been moved or removed. */ }
}

function versionIn(stdout: string, stderr: string): string | undefined {
  return /^[ \t]*(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)[ \t]+\(Claude Code\)[ \t]*\r?$/im.exec(`${stdout}\n${stderr}`)?.[1]
}

async function claudeVersion(path: string, timeout: number): Promise<{ version?: string; timedOut: boolean }> {
  try {
    const { stdout, stderr } = await execute(path, ['--version'], {
      env: safeChildEnvironment(), windowsHide: true, timeout, maxBuffer: 64 * 1024,
    })
    return { version: versionIn(stdout, stderr), timedOut: false }
  } catch (error) {
    const failure = error as { stdout?: unknown; stderr?: unknown; killed?: unknown; code?: unknown } | null
    return {
      version: versionIn(
        typeof failure?.stdout === 'string' ? failure.stdout : '',
        typeof failure?.stderr === 'string' ? failure.stderr : '',
      ),
      timedOut: failure?.killed === true || failure?.code === 'ETIMEDOUT',
    }
  }
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then((file) => file.isFile(), () => false)
}

function under(env: NodeJS.ProcessEnv, variable: string, ...parts: string[]): string | undefined {
  const root = absolutePath(envValue(env, variable) ?? '')
  return root && win32.join(root, ...parts)
}

async function* automaticCandidates(env: NodeJS.ProcessEnv): AsyncGenerator<Candidate> {
  const path = pathDirectories(envValue(env, 'PATH'))
  for (const directory of path) yield { path: win32.join(directory, 'claude.exe'), source: 'path' }
  const registered = await persistedPath(env)
  for (const directory of registered) yield { path: win32.join(directory, 'claude.exe'), source: 'windows-path' }
  const native = under(env, 'USERPROFILE', '.local', 'bin', 'claude.exe')
  if (native) yield { path: native, source: 'native' }
  const links = under(env, 'LOCALAPPDATA', 'Microsoft', 'WinGet', 'Links', 'claude.exe')
  if (links) yield { path: links, source: 'winget' }
  const packages = under(env, 'LOCALAPPDATA', 'Microsoft', 'WinGet', 'Packages')
  if (packages) {
    const entries = await readdir(packages, { withFileTypes: true }).catch(() => [])
    const folders = entries.filter((entry) => entry.isDirectory() && winGetPackage.test(entry.name))
    for (const entry of folders.sort((a, b) => a.name.localeCompare(b.name)).slice(0, 16)) {
      yield { path: win32.join(packages, entry.name, 'claude.exe'), source: 'winget' }
    }
  }
  const npm = under(env, 'APPDATA', 'npm')
  const npmPrefix = under(env, 'NPM_CONFIG_PREFIX')
  const npmDirectories = new Set([...path, ...registered, ...[npm, npmPrefix].filter((directory) => directory !== undefined)])
  for (const directory of npmDirectories) {
    yield { path: win32.join(directory, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), source: 'npm' }
  }
  for (const directory of npmDirectories) {
    for (const relative of ['claude.cmd', 'claude.ps1', 'node_modules\\@anthropic-ai\\claude-code\\cli.js']) {
      yield { path: win32.join(directory, relative), source: 'npm' }
    }
  }
}

export class WindowsClaudeDiscovery {
  private readonly cache = new Map<string | undefined, CachedDetection>()
  private readonly pending = new Map<string | undefined, Promise<CachedDetection>>()

  async detect({ refresh, explicitPath }: DetectionOptions = {}): Promise<WindowsClaudeDetection> {
    let pending = this.pending.get(explicitPath)
    if (refresh && pending) {
      await pending
      pending = this.pending.get(explicitPath)
    }
    if (pending) return (await pending).result
    const cached = this.cache.get(explicitPath)
    if (!refresh && cached) {
      if (cached.input && cached.fingerprint) {
        if ((await executableFile(cached.input))?.fingerprint === cached.fingerprint) return cached.result
      } else if (cached.expiresAt > Date.now()) return cached.result
    }
    pending = this.pending.get(explicitPath)
    if (pending) return (await pending).result
    const operation = this.scan(explicitPath).then((result) => {
      // Keep automatic discovery and the last explicit path validation.
      if (explicitPath !== undefined) {
        for (const key of this.cache.keys()) if (key !== undefined) this.cache.delete(key)
      }
      this.cache.set(explicitPath, result)
      return result
    })
    this.pending.set(explicitPath, operation)
    try { return (await operation).result }
    finally { this.pending.delete(explicitPath) }
  }

  private async scan(explicitPath: string | undefined): Promise<CachedDetection> {
    const env = process.env
    const override = envValue(env, 'AIO_CLAUDE_BINARY')?.trim()
    const deadline = Date.now() + probeBudgetMs
    const seen = new Set<string>()
    let failed = false
    let scriptOnly = false
    const result = (issue: Issue): CachedDetection => ({ result: { issue }, expiresAt: Date.now() + retryDelayMs })
    const check = async ({ path: input, source }: Candidate): Promise<CachedDetection | undefined> => {
      const executable = await executableFile(input)
      if (!executable || seen.has(executable.path.toLowerCase())) return
      seen.add(executable.path.toLowerCase())
      const timeout = Math.min(probeTimeoutMs, deadline - Date.now())
      if (timeout <= 0) {
        failed = true
        return
      }
      const probe = await claudeVersion(executable.path, timeout)
      if (probe.timedOut) {
        // A cold 290 MB binary can exceed the probe timeout while antivirus
        // scans it. The version is diagnostic; it must not hide a real CLI.
        return { result: { path: executable.path, ...(probe.version ? { version: probe.version } : {}), source }, input, fingerprint: executable.fingerprint, expiresAt: 0 }
      }
      if (!probe.version) {
        failed = true
        return
      }
      return { result: { path: executable.path, version: probe.version, source }, input, fingerprint: executable.fingerprint, expiresAt: 0 }
    }
    if (explicitPath !== undefined) {
      return await check({ path: explicitPath, source: 'configured' }) ?? result(failed ? 'cannot-run' : 'invalid-path')
    }
    if (override) {
      const configured = await check({ path: override, source: 'environment' })
      if (configured) return configured
    }
    for await (const candidate of automaticCandidates(env)) {
      if (Date.now() >= deadline) { failed = true; break }
      if (win32.extname(candidate.path) !== '.exe') {
        if (await isFile(candidate.path)) { scriptOnly = true; break }
        continue
      }
      const found = await check(candidate)
      if (found) return found
    }
    if (failed) return result('cannot-run')
    if (scriptOnly) return result('script-only')
    return result(override ? 'override-invalid' : 'not-found')
  }
}
