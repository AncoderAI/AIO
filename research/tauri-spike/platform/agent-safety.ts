import { lstat, realpath } from 'node:fs/promises'
import { dirname, join, isAbsolute, relative, resolve, sep } from 'node:path'

export const safetyMessage = 'AIO blocked an unsafe Agent operation. Use AIO cancellation for owned tasks. Never terminate existing apps or clean other workspaces.'

// Guard common accidental cleanup commands before the tool starts, including
// compound scripts. This is not a sandbox for arbitrary programs or scripts.
export function agentCommandRisk(command: string): string | undefined {
  const text = command.normalize('NFKC').replace(/[\x60^'"]/g, '').replace(/[–—]/g, '-')
  if (/\b(?:stop-process|taskkill|tskill|pskill|kill|pkill|killall|killprocess|terminateprocess|closemainwindow|stop-computer|restart-computer|shutdown|reboot|logoff|clear-recyclebin|format-volume|clear-disk|remove-partition)\b/i.test(text)
    || /\b(?:spps|kill-process|stop-service|restart-service|remove-service|stop-job|killall5)\b|\.\s*(?:terminate|kill|closemainwindow)\s*\(/i.test(text)
    || /\b(?:wmic|invoke-(?:cim|wmi)method)\b[\s\S]{0,2048}\b(?:terminate|delete)\b/i.test(text)) return 'process-control'
  if (/\b(?:powershell|pwsh)(?:\.exe)?\b[^\r\n;|]*\s-(?:e|en|enc|encodedcommand)\b/i.test(text)) return 'encoded-shell'
  if (/\bgit(?:\.exe)?\s+[^\r\n;|&]*(?:\breset\s+--hard\b|\bclean\s+-\w*f\w*|\bworktree\s+remove\b[^\r\n;|&]*\s-(?:-force|f)\b|\bpush\b[^\r\n;|&]*\s-(?:-force|f)\b)/i.test(text)) return 'git-destructive'
  if (/\b(?:remove-item|rmdir|rd|rm|del|erase|move-item)\b[^\r\n;|&]*(?:[a-z]:[\\/]|\\\\[^\\]|\.\.[\\/]|(?:\$env:|%)(?:userprofile|appdata|localappdata|systemroot|programfiles)|~[\\/])/i.test(text)) return 'unsafe-delete'
  if (/\b(?:remove-item|rmdir|rd|rm|del|erase)\b[^\r\n;|&]*(?:ai\.ancoder\.work\.spike|probe-sidecar|ancoder-tauri-spike|[\\/]\.git\b|[\\/]\.\.[\\/]|[a-z]:[\\/](?:\s|$|\*))/i.test(text)) return 'unsafe-delete'
}

export function agentEnvironment(parent: NodeJS.ProcessEnv, scoped: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(parent).filter(([name]) => !/^AIO_BOT_/i.test(name)))
  Object.assign(env, scoped)
  for (const name of Object.keys(env)) {
    if (/^(?:NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE|LD_PRELOAD|DYLD_INSERT_LIBRARIES)$/i.test(name)) delete env[name]
  }
  return env
}

export async function insideWorkspace(root: string, target: string): Promise<boolean> {
  if (!target || target.includes('\0')) return false
  const base = await realpath(root)
  const path = resolve(root, target)
  const rel = relative(resolve(root), path)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) || /(^|[\\/])\.git([\\/]|$)/i.test(rel)) return false
  let existing = path
  for (;;) {
    try {
      const info = await lstat(existing)
      if (info.isSymbolicLink() || (info.isFile() && info.nlink > 1)) return false
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(existing) === existing) return false
      existing = dirname(existing)
    }
  }
  const actual = await realpath(existing)
  return relative(resolve(base, relative(resolve(root), existing)), actual) === ''
}

type ShellInput = { command: string; workingDirectory?: string }
type ShellCore = { execute(context: unknown, input: ShellInput): AsyncIterable<unknown>; getCwd(...args: unknown[]): unknown }

export function createAgentGuard(cwd: string, onBlock: (reason: string) => void, review?: (command: string) => Promise<boolean>) {
  function block(reason: string): never {
    onBlock(reason)
    throw new Error(safetyMessage)
  }
  return {
    // The installed SDK registers this wrapper before its managed shell. The
    // packaging check pins the SDK contract. Child Tasks need their own hooks.
    shellCoreWrapper(inner: ShellCore) {
      return new Proxy(inner, {
        get(target, key) {
          if (key === 'execute') return async function* (context: unknown, input: ShellInput) {
            if (!input || typeof input.command !== 'string') block('invalid-shell')
            const reason = agentCommandRisk(input.command)
            if (reason) block(reason)
            if (input.workingDirectory && !await insideWorkspace(cwd, input.workingDirectory)) block('outside-cwd')
            if (review && !await review(input.command)) block('review-denied')
            yield* target.execute(context, input)
          }
          const value = Reflect.get(target, key, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
    writeFileMutationGuard: {
      async runExclusive<T>(path: string, write: () => Promise<T>) {
        if (!await insideWorkspace(cwd, path)) block('outside-write')
        return write()
      },
    },
  }
}


declare const AIO_AGENT_SAFETY_ENTRY: string

/** The Tauri build injects an absolute, packaged hook path. */
export function agentSafetyEntry(): string | undefined {
  return typeof AIO_AGENT_SAFETY_ENTRY === 'string' ? join(__dirname, AIO_AGENT_SAFETY_ENTRY) : undefined
}

export function agentSafetyArgs(): string[] {
  const entry = agentSafetyEntry()
  return entry ? ['--extension', entry] : []
}
