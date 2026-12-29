import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { BotDispatchAgent, BotDispatchModel, HeadlessProvider } from '../../../src/types/api'
import { validProvider, writeProjectState } from './lifecycle'

declare const AIO_PROJECT_TOOLS: Record<string, string>

export function instructions(name: unknown) {
  if (typeof name !== 'string' || !['init', 'policy', 'approvals', 'git', 'usage', 'automation', 'repos', 'routing',
    'handoff', 'review', 'messaging', 'resources', 'limits', 'dependencies'].includes(name)
    || typeof AIO_PROJECT_TOOLS === 'undefined' || !AIO_PROJECT_TOOLS[name]?.trim()) {
    throw new Error('Project Skill unavailable')
  }
  return AIO_PROJECT_TOOLS[name]
}

export function runSkill(name: 'draft' | 'policy' | 'pending' | 'status' | 'track' | 'automation' | 'plan' | 'repository' | 'routing'
  | 'handoff' | 'review' | 'messaging' | 'resources' | 'limits',
  input: unknown, cwd: string, signal: AbortSignal): Promise<Record<string, any>> {
  const script = AIO_PROJECT_TOOLS[name + 'Script']
  if (!script) throw new Error('Missing bundled project script')
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ['--input-type=module', '-e',
      script.replace('if (import.meta.main)', 'if (true)'), 'project-skill'], {
      cwd, signal, timeout: 15000, windowsHide: true, encoding: 'utf8',
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE },
    }, (error, stdout) => {
      try {
        const result = JSON.parse(stdout)
        if (error || result.error) reject(new Error(result.error || 'Project script failed'))
        else resolve(result)
      } catch { reject(error ?? new Error('Invalid project script response')) }
    })
    child.stdin?.on('error', reject)
    child.stdin?.end(JSON.stringify(input))
  })
}

export function metadataPath(root: string, project: string, kind: string) {
  return join(root, 'project-bot', createHash('sha256').update(project).digest('hex'), kind + '.json')
}

export async function metadata(path: string) {
  try { return JSON.parse(await readFile(path, 'utf8')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

// A separate SQLite lock releases on service exit, including a crash during I/O.
export async function withRegistryLock<T>(path: string, operation: () => Promise<T>) {
  await mkdir(dirname(path), { recursive: true })
  const lock = new DatabaseSync(path + '.lock.sqlite')
  try {
    lock.exec('PRAGMA busy_timeout=0')
    lock.exec('BEGIN IMMEDIATE')
    return await operation()
  } finally { lock.close() }
}

type Catalog = {
  agents(): Promise<BotDispatchAgent[]>
  models(agent: HeadlessProvider): Promise<BotDispatchModel[]>
}
const writing = new Set<string>()

export async function projectPolicy(path: string, cwd: string, data: Record<string, unknown>,
  catalog: Catalog, signal: AbortSignal, authorize: () => Promise<void>) {
  const { action, role, changes = {}, version } = data
  const current = await metadata(path) ?? { version: 0, policy: {} }
  if (action === 'read') return current
  if (role !== 'executor' && role !== 'coordinator') throw new TypeError('Invalid policy role')
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new TypeError('Invalid changes')
  const agent = 'agent' in changes ? changes.agent : current.policy[role]?.agent
  const clearing = action === 'update' && Object.values(changes).every(value => value === null)
  const agents = clearing ? [] : await catalog.agents()
  const models = validProvider(agent) && agents.some(row => row.id === agent && row.ready)
    ? await catalog.models(agent) : []
  const result = await runSkill('policy', {
    action, role, changes, policy: current.policy, agents, catalog: { agent, models },
  }, cwd, signal)
  if (action !== 'update') return result
  if (writing.has(path)) throw new Error('Project policy conflict')
  writing.add(path)
  try {
    await authorize()
    const latest = await metadata(path)
    if (version !== current.version || version !== (latest?.version ?? 0)) throw new Error('Project policy conflict')
    signal.throwIfAborted()
    await writeProjectState(path, { version: current.version + 1, policy: result.policy })
    return await metadata(path)
  } finally { writing.delete(path) }
}
