import { lstat, realpath } from 'node:fs/promises'
import { dirname, join, isAbsolute, relative, resolve, sep } from 'node:path'

export const safetyMessage = 'AIO blocked an unsafe Agent operation. Use AIO cancellation for owned tasks. Never terminate existing apps or clean other workspaces.'

// Guard common accidental cleanup commands before the tool starts, including
// compound scripts. This is not a sandbox for arbitrary programs or scripts.
export function agentCommandRisk(command: string): string | undefined {
  // Exempt only complete literal forms. Do not strip quoted subcommands from scripts.
  const literal = command.trim()
  if (/^(?:rg|grep) +(?:-[inF]+ +)?(?:"[\w .:/-]+"|'[\w .:/-]+'|[\w./-]+)(?: +[\w./-]+)*$/i.test(literal)
    || /^git +log +--grep=(?:"[\w .:/-]+"|'[\w .:/-]+'|[\w./-]+)$/i.test(literal)
    || /^git +commit +(?:-m|--message) +(?:"[\w .:/-]+"|'[\w .:/-]+')$/i.test(literal)
    || /^npm +test +-- +[\w./-]+$/i.test(literal)) return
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

// Reconsider only a single local file. Never relax the rule for scripts or recursive deletes.
export async function scopedCommand(root: string, command: string, directory = root) {
  const reason = agentCommandRisk(command)
  if (reason !== 'unsafe-delete') return { reason, command }
  const match = /^(?:remove-item|rm|del) +(?:-literalpath +)?(?:"([a-z]:[\\/][\w .\\/-]+)"|'([a-z]:[\\/][\w .\\/-]+)'|([a-z]:[\\/][\w.\\/-]+))$/i.exec(command.trim())
  const path = match && (match[1] || match[2] || match[3])
  if (!path || !await insideWorkspace(root, path) || relative(root, directory)) return { reason, command }
  const rel = relative(root, path)
  const info = await lstat(path).catch(() => undefined)
  if (!rel || (info && !info.isFile()) || /(?:ai\.ancoder\.work\.spike|probe-sidecar|ancoder-tauri-spike)/i.test(rel)) return { reason, command }
  return { reason: undefined, command: 'Remove-Item -LiteralPath "' + rel + '"' }
}

type ShellInput = { command: string; workingDirectory?: string }
type ShellCore = { execute(context: unknown, input: ShellInput): AsyncIterable<unknown>; getCwd(...args: unknown[]): unknown }

export function createAgentGuard(cwd: string, onBlock: (reason: string, operation: string) => void, review?: (command: string) => Promise<boolean>, onOutput?: () => void) {
  function block(reason: string, operation = reason): never {
    onBlock(reason, operation)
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
            if (input.workingDirectory && !await insideWorkspace(cwd, input.workingDirectory)) block('outside-cwd', input.workingDirectory)
            const check = await scopedCommand(cwd, input.command, input.workingDirectory)
            if (check.reason) block(check.reason, input.command)
            if (review && !await review(check.command)) block('review-denied', input.command)
            if (check.command !== input.command && (!review || (await scopedCommand(cwd, input.command, input.workingDirectory)).reason)) {
              block('unsafe-delete', input.command)
            }
            for await (const event of target.execute(context, input)) {
              if (event && typeof event === 'object' && 'type' in event && (event.type === 'stdout' || event.type === 'stderr')
                && 'data' in event && event.data) onOutput?.()
              yield event
            }
          }
          const value = Reflect.get(target, key, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
    writeFileMutationGuard: {
      async runExclusive<T>(path: string, write: () => Promise<T>) {
        if (!await insideWorkspace(cwd, path)) block('outside-write', path)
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
