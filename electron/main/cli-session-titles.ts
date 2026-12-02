import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { TerminalAgent } from '../../shared/types/api'
import { summarizeCodingTask } from '../../shared/lib/coding-task-summary'

interface NativeProcessIdentity {
  agent: TerminalAgent
  pid: number
  startedAtMs?: number
}

const MAX_SESSION_METADATA_BYTES = 64 * 1024
const WINDOWS_FILETIME_UNIX_EPOCH_TICKS = 116_444_736_000_000_000n
const WINDOWS_FILETIME_TICKS_PER_MILLISECOND = 10_000n
const PROCESS_START_TOLERANCE_MS = 2

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function windowsFiletimeMilliseconds(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{17,20}$/.test(value)) return undefined
  try {
    const milliseconds = (BigInt(value) - WINDOWS_FILETIME_UNIX_EPOCH_TICKS) / WINDOWS_FILETIME_TICKS_PER_MILLISECOND
    const result = Number(milliseconds)
    return Number.isSafeInteger(result) && result > 0 ? result : undefined
  } catch {
    return undefined
  }
}

function trustedClaudeTitle(metadata: Record<string, unknown>): string | undefined {
  if (metadata.kind !== 'interactive' || metadata.entrypoint !== 'cli') return undefined
  // Claude's default "derived" name is a workspace slug such as "project-b9",
  // rather than a task description. Only user or model-generated names qualify.
  if (metadata.nameSource !== 'user' && metadata.nameSource !== 'auto') return undefined
  return typeof metadata.name === 'string' ? summarizeCodingTask(metadata.name) || undefined : undefined
}

export async function readClaudeTaskTitle(
  sessionsDirectory: string,
  pid: number,
  startedAtMs: number | undefined,
): Promise<string | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || startedAtMs === undefined || !Number.isFinite(startedAtMs)) return undefined
  const candidate = join(sessionsDirectory, `${pid}.json`)
  let root: string
  let resolved: string
  try {
    const [rootInfo, candidateInfo] = await Promise.all([lstat(sessionsDirectory), lstat(candidate)])
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || !candidateInfo.isFile() || candidateInfo.isSymbolicLink()) return undefined
    const paths = await Promise.all([realpath(sessionsDirectory), realpath(candidate)])
    root = paths[0]
    resolved = paths[1]
  } catch {
    return undefined
  }
  if (dirname(resolved) !== root) return undefined

  let handle: FileHandle | undefined
  try {
    handle = await open(resolved, 'r')
    const info = await handle.stat()
    if (!info.isFile() || info.size <= 0 || info.size > MAX_SESSION_METADATA_BYTES) return undefined
    const bytes = Buffer.alloc(info.size + 1)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== info.size) return undefined
    const metadata = record(JSON.parse(bytes.toString('utf8', 0, bytesRead)))
    if (!metadata || metadata.pid !== pid) return undefined
    const metadataStartedAt = windowsFiletimeMilliseconds(metadata.procStart)
    if (metadataStartedAt === undefined || Math.abs(metadataStartedAt - startedAtMs) > PROCESS_START_TOLERANCE_MS) return undefined
    return trustedClaudeTitle(metadata)
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

export async function discoverNativeTaskTitle(
  agent: TerminalAgent,
  pid: number,
  startedAtMs: number | undefined,
): Promise<string | undefined> {
  if (agent !== 'claude') return undefined
  return readClaudeTaskTitle(join(homedir(), '.claude', 'sessions'), pid, startedAtMs)
}

export async function discoverNativeTaskTitles(
  processes: readonly NativeProcessIdentity[],
): Promise<ReadonlyMap<number, string>> {
  const entries = await Promise.all(processes.map(async ({ agent, pid, startedAtMs }) => {
    const title = await discoverNativeTaskTitle(agent, pid, startedAtMs)
    return title ? [pid, title] as const : undefined
  }))
  return new Map(entries.filter((entry): entry is readonly [number, string] => entry !== undefined))
}
