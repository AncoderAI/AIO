import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { promisify } from 'node:util'
import { writeProjectState } from './lifecycle'
import { metadata, runSkill } from './tools'

const page = 'onboarding/overview'
const digest = (content: string) => createHash('sha256').update(content).digest('hex')
const entries = ['README.md', 'AGENTS.md', 'package.json', 'Cargo.toml', 'Makefile', 'src', 'tests', 'docs']
const scans = new Map<string, AbortController>()

export async function scanFacts(cwd: string, signal: AbortSignal) {
  const root = await realpath(cwd)
  const git = await lstat(join(root, '.git'))
  if (!git.isDirectory() || git.isSymbolicLink()) throw new Error('Expected a local Git repository')
  const { stdout } = await promisify(execFile)('git', [
    '--git-dir=.git', '--work-tree=.', '--no-optional-locks', '-c', 'core.fsmonitor=false',
    'ls-files', '--cached', '--directory', '-z', '--', ...entries,
  ], { cwd: root, signal, windowsHide: true, timeout: 10000, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
  } })
  const tracked = new Set(stdout.split('\0').map(path => path.split('/')[0]))
  const facts = []
  for (const path of entries) {
    signal.throwIfAborted()
    if (!tracked.has(path)) continue
    const file = join(root, path)
    // A tracked entry can be absent in a sparse checkout or deleted locally.
    const stat = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!stat) continue
    if (stat.isSymbolicLink() || relative(root, await realpath(file)) !== path) continue
    if (stat.isDirectory()) {
      if (['src', 'tests', 'docs'].includes(path)) facts.push({ path, kind: 'structure', summary: path })
      continue
    }
    if (!stat.isFile() || stat.nlink !== 1) continue
    if (path === 'AGENTS.md') facts.push({ path, kind: 'rule', summary: '仓库指令入口，执行前核对适用范围' })
    if (path === 'README.md') facts.push({ path, kind: 'unknown', summary: '项目用途见说明文档' })
    if (path === 'Makefile' || path === 'Cargo.toml') facts.push({ path, kind: 'build', summary: path })
    if (path !== 'package.json' || stat.size > 131072) continue
    const handle = await open(file, 'r')
    try {
      const actual = await handle.stat()
      if (actual.ino !== stat.ino || actual.dev !== stat.dev || actual.size !== stat.size) throw new Error('Manifest changed')
      const buffer = Buffer.alloc(stat.size)
      await handle.read(buffer)
      const { scripts } = JSON.parse(buffer.toString('utf8'))
      for (const kind of ['build', 'test']) {
        if (typeof scripts?.[kind] === 'string') facts.push({ path, kind, summary: 'npm run ' + kind })
      }
    } finally { await handle.close() }
  }
  return facts
}

type Memory = {
  enabled(): boolean
  request(input: Record<string, unknown>): Promise<any>
  authorize(): Promise<void>
}

export async function initializeProject(cwd: string, stamp: string, memory: Memory, outer: AbortSignal, action: string) {
  if (action === 'cancel') {
    const active = scans.get(stamp)
    active?.abort()
    return { cancelled: !!active }
  }
  if (scans.has(stamp)) throw new Error('Project scan already active')
  const controller = new AbortController()
  const signal = AbortSignal.any([outer, controller.signal])
  scans.set(stamp, controller)
  try {
    await memory.authorize()
    const facts = await scanFacts(cwd, signal)
    const enabled = memory.enabled()
    let current
    let baseline
    if (enabled && facts.length) {
      const history = await memory.request({ action: 'versions', path: page })
      if (!history.currentVersion) current = null
      else {
        const prior = await metadata(stamp)
        const latest = history.items[0]
        if (latest && latest.content !== null) {
          current = await memory.request({ action: 'read', path: page })
          if (prior && prior.version <= current.version) {
            const revision = await memory.request({ action: 'revision', path: page, version: prior.version })
            if (typeof revision.content === 'string' && digest(revision.content) === prior.hash) {
              baseline = { path: page, content: revision.content, version: prior.version }
            }
          }
        }
      }
    }
    const draft = await runSkill('draft', { facts, cancelled: false, complete: true,
      memoryEnabled: enabled, canSave: action !== 'preview', current, baseline }, cwd, signal)
    if (!['create', 'update'].includes(draft.action)) return draft
    await memory.authorize()
    signal.throwIfAborted()
    if (!memory.enabled()) return { action: 'preview', content: draft.content }
    scans.delete(stamp)
    await memory.request({ action: 'put', path: page, content: draft.content, expectedVersion: draft.expectedVersion })
    const saved = await memory.request({ action: 'read', path: page })
    if (saved.content !== draft.content || saved.version !== draft.expectedVersion + 1) throw new Error('Draft changed during save')
    await writeProjectState(stamp, { version: saved.version, hash: digest(saved.content) })
    return { ...draft, version: saved.version }
  } finally {
    if (scans.get(stamp) === controller) scans.delete(stamp)
  }
}
