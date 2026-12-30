import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { promisify } from 'node:util'
import { writeProjectState } from './state'
import { metadata, runSkill } from './tools'

const page = 'onboarding/overview'
const digest = (content: string) => createHash('sha256').update(content).digest('hex')
const entries = ['README.md', 'AGENTS.md', 'package.json', 'Cargo.toml', 'Makefile', 'src', 'tests', 'docs']
const scans = new Map<string, AbortController | null>()

async function localGit(cwd: string, signal: AbortSignal, args: string[]) {
  const git = await lstat(join(cwd, '.git'))
  if (!git.isDirectory() || git.isSymbolicLink()) throw new Error('Expected a local Git repository')
  const { stdout } = await promisify(execFile)('git', [
    '--git-dir=.git', '--work-tree=.', '--no-optional-locks', '-c', 'core.fsmonitor=false', ...args,
  ], { cwd, signal, windowsHide: true, timeout: 10000, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
  } })
  return stdout
}

async function scanRevision(cwd: string, signal: AbortSignal) {
  const root = await lstat(cwd, { bigint: true })
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('Expected a local project directory')
  const branch = await localGit(cwd, signal, ['symbolic-ref', '-q', 'HEAD']).catch(error => {
    if (error.code !== 1) throw error
    return '' // Detached HEAD.
  })
  const head = await localGit(cwd, signal, ['rev-parse', '--revs-only', 'HEAD'])
  return [root.dev, root.ino, branch, head].join('\0')
}

export async function scanFacts(cwd: string, signal: AbortSignal) {
  const root = await realpath(cwd)
  const stdout = await localGit(root, signal, ['ls-files', '--cached', '--directory', '-z', '--', ...entries])
  // Tracked files can become ignored after they were added to the index.
  const ignored = await localGit(root, signal, ['ls-files', '--cached', '--ignored', '--exclude-standard', '-z', '--', ...entries])
  const excluded = new Set(ignored.split('\0'))
  const tracked = new Set(stdout.split('\0').filter(path => !excluded.has(path)).map(path => path.split('/')[0]))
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
      let scripts
      try {
        scripts = JSON.parse(buffer.toString('utf8')).scripts
      } catch {
        throw new SyntaxError('Invalid package.json')
      }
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
    const revisionBefore = await scanRevision(cwd, signal)
    const facts = await scanFacts(cwd, signal)
    const enabled = memory.enabled()
    let current
    let baseline
    if (enabled && facts.length) {
      const history = await memory.request({ action: 'versions', path: page })
      if (history.currentVersion === 0) current = null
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
    if (draft.expectedVersion === 0) {
      const latest = await memory.request({ action: 'versions', path: page })
      if (latest.currentVersion !== 0) throw new Error('Draft changed during save')
    }
    if (JSON.stringify(await scanFacts(cwd, signal)) !== JSON.stringify(facts)) throw new Error('Scan inputs changed')
    if (await scanRevision(cwd, signal) !== revisionBefore) throw new Error('Branch changed during scan')
    signal.throwIfAborted()
    if (!memory.enabled()) return { action: 'preview', content: draft.content }
    // From put through stamp persistence the scan is busy but no longer cancellable.
    scans.set(stamp, null)
    await memory.request({ action: 'put', path: page, content: draft.content, expectedVersion: draft.expectedVersion,
      ...(draft.expectedVersion === 0 ? { requireNoHistory: true } : {}) })
    const saved = await memory.request({ action: 'read', path: page })
    if (saved.content !== draft.content || saved.version !== draft.expectedVersion + 1) throw new Error('Draft changed during save')
    await writeProjectState(stamp, { version: saved.version, hash: digest(saved.content) })
    return { ...draft, version: saved.version }
  } finally {
    scans.delete(stamp)
  }
}
