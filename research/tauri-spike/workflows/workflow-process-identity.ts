import { execFile, execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const windowsIdentity = /^win32:[1-9]\d{16,17}$/
const linuxIdentity = /^linux:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}:[1-9]\d*$/
let selfIdentity: string | undefined
const shell = process.platform === 'win32' && process.env.SystemRoot
  ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : undefined
const creationTimeArgs = (pid: number) => [
  '-NoProfile', '-NonInteractive', '-Command',
  '[System.Diagnostics.Process]::GetProcessById(' + pid + ').StartTime.ToFileTimeUtc()',
]

// Resolve the host before claiming a stage. PowerShell startup must not hold
// SQLite's writer lock or block the workbench event loop during dispatch.
export async function hostIdentity(): Promise<string | null> {
  if (!shell || selfIdentity) return processIdentity(process.pid)
  try {
    const { stdout } = await promisify(execFile)(shell, creationTimeArgs(process.pid), {
      encoding: 'utf8', windowsHide: true, timeout: 2000,
    })
    const identity = 'win32:' + stdout.trim()
    if (windowsIdentity.test(identity)) selfIdentity = identity
  } catch { /* A PID without a creation time remains fenced until it exits. */ }
  return selfIdentity ?? null
}

export function processIdentity(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return null
  if (pid === process.pid && selfIdentity) return selfIdentity
  try {
    let identity: string
    if (shell) {
      const created = execFileSync(shell, creationTimeArgs(pid),
        { encoding: 'utf8', windowsHide: true, timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] })
      identity = 'win32:' + created.trim()
      if (!windowsIdentity.test(identity)) return null
    } else if (process.platform === 'linux') {
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      const stat = readFileSync('/proc/' + pid + '/stat', 'utf8')
      // The command can contain spaces and parentheses. Field 3 starts after the last ')'.
      const end = stat.lastIndexOf(') ')
      if (end < 0 || !stat.startsWith(pid + ' (')) return null
      const startTicks = stat.slice(end + 2).split(' ')[19]
      identity = 'linux:' + boot + ':' + startTicks
      if (!linuxIdentity.test(identity)) return null
    } else {
      return null
    }
    if (pid === process.pid) selfIdentity = identity
    return identity
  } catch {
    return null
  }
}

export function executorStopped(pid: number, registered: unknown): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
  try {
    process.kill(pid, 0)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
  if (typeof registered !== 'string') return false
  const format = process.platform === 'win32' ? windowsIdentity : process.platform === 'linux' ? linuxIdentity : null
  if (!format?.test(registered)) return false
  const current = processIdentity(pid)
  return current !== null && current !== registered
}
