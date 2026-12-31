import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentWorktreeRecord, HeadlessSession, HeadlessSessionSummary } from '../../src/types/api'
import { BotConversationIndex } from '../../research/tauri-spike/bots/bot-conversation-index'
import { HeadlessWorktreeRecovery } from '../../research/tauri-spike/headless/headless-worktree-recovery'

const require = createRequire(import.meta.url)
const esbuild = require(require.resolve('esbuild', {
  paths: [dirname(require.resolve('vite/package.json'))],
})) as { build(options: Record<string, unknown>): Promise<void> }
const execFileAsync = promisify(execFile)

async function git(cwd: string, ...args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, {
    cwd, windowsHide: true, encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'AIO Test', GIT_AUTHOR_EMAIL: 'aio@example.invalid', GIT_COMMITTER_NAME: 'AIO Test', GIT_COMMITTER_EMAIL: 'aio@example.invalid' },
  })
}

const roots: string[] = []

afterEach(async () => {
  while (roots.length) {
    const root = roots.pop()
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

const record = (cwd: string): AgentWorktreeRecord => ({
  id: 'worktree-1', ownerProjectId: 'owner', projectId: 'grant', cwd,
  branch: 'aio/session/claude-12345678', baseCommit: '1'.repeat(40), targetBranch: 'main',
  kind: 'headless', agent: 'claude', status: 'ready',
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), dirty: false, changeCount: 0,
})

describe('HeadlessWorktreeRecovery', () => {
  it('preserves an interrupted Bot checkpoint through two restarts until an explicit matching follow-up', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-bot-offline-'))
    roots.push(root)
    const path = join(root, 'turn.json')
    const active = new HeadlessWorktreeRecovery(path)
    const options = { pluginId: 'claude', role: 'bot', projectId: 'grant', cwd: root, prompt: 'before disconnect', botConversationId: 'same' } as const
    await active.checkpoint(record(root), options)
    await active.pauseInterruptedBot('grant')
    for (const state of [active, new HeadlessWorktreeRecovery(path), new HeadlessWorktreeRecovery(path)]) {
      expect(await state.list()).toMatchObject([{ prompt: options.prompt, lastError: expect.stringContaining('interrupted') }])
      await expect(state.checkpoint(record(root), { ...options, botConversationId: 'other' })).rejects.toThrow('pending')
    }
    const reopened = new HeadlessWorktreeRecovery(path)
    await reopened.checkpoint(record(root), { ...options, prompt: 'continue' })
    expect(await reopened.list()).toMatchObject([{ prompt: 'continue' }])
  })

  it('persists one resumable turn per managed worktree across service instances', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-headless-recovery-'))
    roots.push(root)
    const statePath = join(root, 'profile', 'headless-worktree-recovery-v1.json')
    const first = new HeadlessWorktreeRecovery(statePath)
    await first.checkpoint(record(root), {
      pluginId: 'claude', projectId: 'grant', cwd: root, prompt: 'continue the task', role: 'bot', model: 'vision-model',
      botConversationId: 'bot-conversation-1',
      images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
    })
    await first.updateResume('grant', 'provider-session')

    await expect(first.checkpoint(record(root), {
      pluginId: 'claude', projectId: 'grant', cwd: root, prompt: 'overlap',
    })).rejects.toThrow(/already has a pending/)
    await expect(new HeadlessWorktreeRecovery(statePath).list()).resolves.toEqual([
      expect.objectContaining({
        worktreeId: 'worktree-1', projectId: 'grant', prompt: 'continue the task',
        resume: 'provider-session', role: 'bot', model: 'vision-model', botConversationId: 'bot-conversation-1',
        images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
      }),
    ])
  })

  it('retains restart failures and clears only an explicitly completed or cancelled project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-headless-recovery-'))
    roots.push(root)
    const recovery = new HeadlessWorktreeRecovery(join(root, 'state.json'))
    await recovery.checkpoint(record(root), { pluginId: 'claude', projectId: 'grant', cwd: root, prompt: 'task' })
    await recovery.recordRestartFailure('worktree-1', new Error('provider unavailable'))
    expect(await recovery.list()).toEqual([expect.objectContaining({ lastError: 'provider unavailable' })])

    await recovery.clearProject('other')
    expect(await recovery.list()).toHaveLength(1)
    await recovery.clearProject('grant')
    expect(await recovery.list()).toEqual([])
  })

  it('lets an explicit turn replace a checkpoint whose restart recovery failed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-failed-recovery-'))
    roots.push(root)
    const recovery = new HeadlessWorktreeRecovery(join(root, 'state.json'))
    const options = { pluginId: 'claude' as const, projectId: 'grant', cwd: root, prompt: 'stuck turn' }
    await recovery.checkpoint(record(root), options)
    await recovery.recordRestartFailure('worktree-1', new Error('provider unavailable'))

    await expect(recovery.checkpoint(record(root), { ...options, prompt: 'retry turn' }))
      .resolves.toMatchObject({ prompt: 'retry turn' })
    expect(await recovery.list()).toEqual([expect.objectContaining({ prompt: 'retry turn' })])
    expect((await recovery.list())[0]).not.toHaveProperty('lastError')
  })

  it('keeps an interrupted Bot turn visible and accepts an explicit follow-up in its original conversation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-interrupted-bot-'))
    roots.push(root)
    const path = join(root, 'recovery.json')
    const first = new HeadlessWorktreeRecovery(path)
    const options = { pluginId: 'omp' as const, projectId: 'grant', cwd: root, role: 'bot' as const,
      botConversationId: 'original-bot', prompt: 'Apply the change' }
    await first.checkpoint(record(root), options)
    const restarted = new HeadlessWorktreeRecovery(path)
    expect((await restarted.list())[0]?.lastError).toContain('before confirming')
    await expect(restarted.checkpoint(record(root), { ...options, botConversationId: 'other-bot' })).rejects.toThrow('pending')
    await restarted.checkpoint(record(root), { ...options, prompt: 'Inspect the work from the interrupted turn' })
    expect(await restarted.list()).toMatchObject([{ prompt: 'Inspect the work from the interrupted turn' }])
    await expect(restarted.checkpoint(record(root), options)).rejects.toThrow('pending')
  })

  it('lets a new turn replace a completed delivery checkpoint without losing the pinned delivery', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-completed-delivery-'))
    roots.push(root)
    const recovery = new HeadlessWorktreeRecovery(join(root, 'state.json'))
    const options = { pluginId: 'claude' as const, projectId: 'grant', cwd: root, prompt: 'finished turn' }
    await recovery.checkpoint(record(root), options)
    await recovery.markCompleted('grant', 'a'.repeat(40))
    expect(await recovery.list()).toMatchObject([{ completed: true, deliveryCommit: 'a'.repeat(40) }])

    await recovery.clearCompleted('grant', 'b'.repeat(40))
    expect(await recovery.list()).toHaveLength(1)

    await recovery.checkpoint(record(root), { ...options, prompt: 'next turn' })
    expect(await recovery.list()).toMatchObject([{ prompt: 'next turn' }])
    expect((await recovery.list())[0]).not.toHaveProperty('completed')
    expect((await recovery.list())[0]).not.toHaveProperty('deliveryCommit')

    await recovery.clearCompleted('grant', 'a'.repeat(40))
    expect(await recovery.list()).toHaveLength(1)
    await recovery.markCompleted('grant', 'c'.repeat(40))
    await recovery.clearCompleted('grant', 'c'.repeat(40))
    expect(await recovery.list()).toEqual([])
  })
})

class WorkbenchProcess {
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>()
  private sequence = 0
  private stderr = ''
  private readonly ready: Promise<void>

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => { this.stderr = (this.stderr + chunk).slice(-32 * 1024) })
    this.ready = new Promise((resolveReady, reject) => {
      const timer = setTimeout(() => reject(this.failure('ready timed out')), 30_000)
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
        const message = JSON.parse(line) as { id?: number; event?: string; result?: unknown; error?: string }
        if (message.event === 'workbench:ready') {
          clearTimeout(timer)
          resolveReady()
          return
        }
        if (message.id === undefined) return
        const request = this.pending.get(message.id)
        if (!request) return
        clearTimeout(request.timer)
        this.pending.delete(message.id)
        if (message.error) request.reject(new Error(message.error))
        else request.resolve(message.result)
      })
      child.once('error', reject)
      child.once('exit', (code) => reject(this.failure(`exited before ready (${code})`)))
    })
  }

  async request<T>(channel: string, ...args: unknown[]): Promise<T> {
    await this.ready
    const id = ++this.sequence
    return new Promise<T>((resolveRequest, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(this.failure(`${channel} timed out`))
      }, 30_000)
      this.pending.set(id, { resolve: resolveRequest as (value: unknown) => void, reject, timer })
      this.child.stdin.write(`${JSON.stringify({ id, channel, args })}\n`)
    })
  }

  async crash(): Promise<void> {
    const exited = once(this.child, 'exit')
    expect(this.child.kill('SIGKILL')).toBe(true)
    await exited
  }

  async close(): Promise<void> {
    const exited = new Promise<number | null>((resolveExit, reject) => {
      this.child.once('error', reject)
      this.child.once('exit', resolveExit)
    })
    this.child.stdin.end()
    const timeout = new Promise<never>((_resolve, reject) => setTimeout(() => reject(this.failure('shutdown timed out')), 30_000))
    expect(await Promise.race([exited, timeout])).toBe(0)
  }

  private failure(message: string): Error {
    return new Error(`${message}${this.stderr ? `\n${this.stderr}` : ''}`)
  }
}

async function buildService(directory: string): Promise<string> {
  const output = join(directory, 'sidecar')
  await mkdir(output)
  await esbuild.build({
    entryPoints: { 'workbench-service': resolve('research/tauri-spike/workbench-service.ts') },
    outdir: output,
    outExtension: { '.js': '.cjs' },
    bundle: true,
    external: ['node-pty', '@cursor/sdk', '@opentelemetry/api'],
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    define: { AIO_BOT_SKILL_TEXT: JSON.stringify('Use named tasks for resumable child work.') },
    logLevel: 'silent',
  })
  return join(output, 'workbench-service.cjs')
}

async function configureCodex(profile: string): Promise<void> {
  const packageDirectory = join(profile, 'coding-cli-plugins', 'codex')
  await mkdir(packageDirectory, { recursive: true })
  await writeFile(join(packageDirectory, 'manifest.json'), await readFile(resolve('research/tauri-spike/cli-plugins/codex/manifest.json'), 'utf8'))
  await writeFile(join(profile, 'coding-cli-plugins.json'), JSON.stringify({
    version: 1,
    plugins: { codex: { installed: true, enabled: true, executablePath: process.execPath } },
  }))
}

const fakeCodex = String.raw`
const fs = require('node:fs')
const readline = require('node:readline')
let threadId = ''
let resumed = false
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const remember = () => {
  const file = process.env.AIO_TEST_CWD_FILE
  if (file) fs.appendFileSync(file, process.cwd() + '\n')
}
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') return send({ id: message.id, result: {} })
  if (message.method === 'thread/start') {
    threadId = 'thread-1'
    remember()
    return send({ id: message.id, result: { thread: { id: threadId } } })
  }
  if (message.method === 'thread/resume') {
    threadId = message.params.threadId
    resumed = true
    remember()
    return send({ id: message.id, result: { thread: { id: threadId } } })
  }
  if (message.method !== 'turn/start') return
  const turnId = resumed ? 'turn-2' : 'turn-1'
  send({ id: message.id, result: { turn: { id: turnId } } })
  send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'answer', type: 'agentMessage', text: resumed ? 'RESUMED:' + threadId : 'STARTED' } } })
  send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
})
`

const fakeGrokWorker = String.raw`
const { appendFileSync, existsSync } = require('node:fs')
process.on('message', ({ id, method, turn }) => {
  if (method === 'status') return process.send({ id, event: 'result', value: { status: 'logged-in' } })
  if (method === 'close') return process.send({ id, event: 'result', value: true }, () => process.disconnect())
  if (method !== 'run') return
  appendFileSync(process.env.AIO_TEST_CWD_FILE, turn.cwd + '\n')
  const nativeId = turn.nativeId ?? 'thread-1'
  const text = turn.nativeId ? 'RESUMED:' + nativeId : 'STARTED'
  process.send({ id, event: 'native', value: nativeId })
  const finish = () => process.send({ id, event: 'result', value: { nativeId, text, finalText: text } })
  const releaseFile = process.env.AIO_TEST_GROK_RELEASE_FILE
  if (!releaseFile) return finish()
  const timer = setInterval(() => {
    if (!existsSync(releaseFile)) return
    clearInterval(timer)
    finish()
  }, 25)
})
`

async function waitForJob(service: WorkbenchProcess, id: string): Promise<{ cwd?: string; status: string; text: string; error?: string; resume?: string }> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const job = await service.request<{ cwd?: string; status: string; text: string; error?: string; resume?: string }>('headless:get', id)
    if (job.status !== 'running') return job
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
  }
  throw new Error('Headless job timed out')
}

describe('headless worktree process recovery', () => {
  it('restores managed worktree Bot history only under its grant for both list and read', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'aio-history-grant-')))
    roots.push(root)
    const source = join(root, 'source')
    const profile = join(root, 'profile')
    await mkdir(source)
    await git(source, 'init', '-q')
    await git(source, 'commit', '--allow-empty', '-qm', 'initial')
    const servicePath = await buildService(root)
    const start = () => new WorkbenchProcess(spawn(process.execPath, [servicePath, profile, root], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, HOME: root, USERPROFILE: root },
    }))
    const setup = start()
    let tree: AgentWorktreeRecord
    try {
      const owner = await setup.request<{ id: string }>('projects:add-selected', source)
      tree = await setup.request<AgentWorktreeRecord>('projects:create-agent-worktree', source, {
        kind: 'headless', agent: 'codex', role: 'bot',
      })
      expect(tree.ownerProjectId).toBe(owner.id)
      expect(tree.projectId).not.toBe(owner.id)
    } finally {
      await setup.close()
    }
    const { cwd, projectId, ownerProjectId } = tree
    const index = new BotConversationIndex(join(profile, 'bot-conversations-v1.json'))
    const bucket = join(root, '.omp', 'agent', 'sessions', `--${cwd.replace(/[:\\/]/g, '-').replace(/^-+|-+$/g, '')}--`)
    await mkdir(bucket, { recursive: true })
    const omp = join(bucket, '2026-01-01T00-00-00-000Z_aaaa.jsonl')
    await writeFile(omp, [
      { type: 'session', version: 3, id: 'native', cwd, timestamp: '2026-01-01T00:00:00.000Z' },
      { type: 'message', id: '1', parentId: null, message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n')
    await writeFile(join(profile, 'coding-sessions.json'), JSON.stringify(['valid', 'wrong-owner'].map((id) => ({
      id, nativeId: id, provider: 'codex', cwd, revision: 1, status: 'idle', messages: [],
    }))))
    await index.bind('omp', omp, projectId, cwd, 'omp-bot')
    await index.bind('codex', 'valid', projectId, cwd, 'codex-bot')
    await index.bind('codex', 'wrong-owner', ownerProjectId, cwd, 'wrong-bot')
    const service = start()
    try {
      const list = await service.request<HeadlessSessionSummary[]>('headless:list-sessions', ownerProjectId)
      for (const [resume, expected] of [[omp, 'omp-bot'], ['valid', 'codex-bot'], ['wrong-owner', undefined]] as const) {
        const summary = list.find((item) => item.resume === resume)!
        expect(summary).toMatchObject({ cwd, projectId: ownerProjectId })
        const page = await service.request<HeadlessSessionSummary>('headless:read-session', ownerProjectId, summary.id)
        for (const item of [summary, page]) {
          expect(item.projectId).toBe(ownerProjectId)
          expect(item.botConversationId).toBe(expected)
          expect(item.role).toBe(expected ? 'bot' : undefined)
        }
      }
    } finally {
      await service.close()
    }
  }, 120_000)

  it('restores closed tabs across restart and force clears only recycled worktrees', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-headless-trash-'))
    roots.push(root)
    const source = join(root, 'source')
    const other = join(root, 'other')
    const profile = join(root, 'profile')
    await Promise.all([mkdir(source), mkdir(other)])
    await git(source, 'init', '-q')
    await writeFile(join(source, '.gitignore'), 'local-secrets/\n')
    await git(source, 'add', '.gitignore')
    await git(source, 'commit', '-qm', 'initial')
    const servicePath = await buildService(root)
    const start = () => new WorkbenchProcess(spawn(process.execPath, [servicePath, profile, root], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    }))
    let service = start()
    try {
      const owner = await service.request<{ id: string; primaryFolder: string }>('projects:add-selected', source)
      const otherOwner = await service.request<{ id: string; primaryFolder: string }>('projects:add-selected', other)
      const create = () => service.request<AgentWorktreeRecord>('projects:create-agent-worktree', owner.primaryFolder, {
        kind: 'headless', agent: 'claude', role: 'bot',
      })
      const tabFor = (record: AgentWorktreeRecord) => ({
        id: `tab-${record.id}`, ordinal: 3, projectId: record.projectId, cwd: record.cwd,
        ownerProjectId: owner.id, sourceCwd: owner.primaryFolder, provider: 'claude', role: 'bot',
        worktreeId: record.id, resume: 'existing-session', submitted: true,
      })
      const archive = async (record: AgentWorktreeRecord) => {
        const tab = tabFor(record)
        expect(await service.request('projects:trash-agent-worktree', owner.primaryFolder, record.id, tab)).toBe(true)
        return tab
      }
      const clean = await create()
      const dirty = await create()
      const ignored = await create()
      const unmerged = await create()
      const active = await create()
      expect(await service.request('projects:clear-agent-worktree-trash')).toEqual({ removed: [], retained: [] })
      expect(await service.request('projects:trash-agent-worktree', otherOwner.primaryFolder, clean.id, tabFor(clean))).toBe(false)
      await expect(service.request('projects:trash-agent-worktree', owner.primaryFolder, clean.id, {
        ...tabFor(clean), sourceCwd: otherOwner.primaryFolder,
      })).rejects.toThrow('tab source project does not own this worktree')
      await writeFile(join(dirty.cwd, 'untracked.txt'), 'keep')
      await mkdir(join(ignored.cwd, 'local-secrets'))
      await writeFile(join(ignored.cwd, 'local-secrets', 'settings.txt'), 'keep ignored')
      await git(unmerged.cwd, 'commit', '--allow-empty', '-qm', 'unmerged')
      const unmergedHead = (await git(unmerged.cwd, 'rev-parse', 'HEAD')).stdout.trim()
      await archive(clean)
      const tab = await archive(dirty)
      await archive(ignored)
      await archive(unmerged)
      expect(await service.request('projects:discard-agent-worktree', owner.primaryFolder, clean.id)).toBe(false)
      await expect(service.request('headless:start', {
        pluginId: 'claude', projectId: dirty.projectId, cwd: dirty.cwd, prompt: 'invalid while archived', role: 'bot',
      })).rejects.toThrow('recycle bin')
      await expect(service.request('headless:start', {
        pluginId: 'claude', projectId: 'archived-path-alias', cwd: dirty.cwd, prompt: 'invalid alias while archived', role: 'bot',
      })).rejects.toThrow('recycle bin')
      await service.close()
      service = start()
      const entries = await service.request<{ id: string }[]>('projects:list-trashed-agent-worktrees')
      expect(entries.map(({ id }) => id).sort()).toEqual([clean.id, dirty.id, ignored.id, unmerged.id].sort())
      expect(await service.request('projects:list-agent-worktrees', source, false)).toMatchObject([{ id: active.id }])
      expect(await service.request('projects:restore-trashed-agent-worktree', dirty.id)).toMatchObject({ id: dirty.id, tab })
      expect(await service.request('projects:list-trashed-agent-worktrees')).toHaveLength(3)
      expect(await readFile(join(dirty.cwd, 'untracked.txt'), 'utf8')).toBe('keep')
      expect(await readFile(join(ignored.cwd, 'local-secrets', 'settings.txt'), 'utf8')).toBe('keep ignored')
      expect((await git(unmerged.cwd, 'rev-parse', 'HEAD')).stdout.trim()).toBe(unmergedHead)
      const recover = (ownerId: string) => service.request('projects:recover-session-agent-worktree', ownerId, unmerged.cwd)
      await expect(recover(otherOwner.id)).rejects.toThrow()
      await git(unmerged.cwd, 'switch', '-c', 'unexpected-branch')
      await expect(recover(owner.id)).rejects.toThrow('different branch')
      expect(await service.request('projects:list-trashed-agent-worktrees')).toHaveLength(3)
      await git(unmerged.cwd, 'switch', unmerged.branch)
      await expect(recover(owner.id)).resolves.toMatchObject({
        id: unmerged.id, ownerProjectId: owner.id, projectId: unmerged.projectId, cwd: unmerged.cwd,
        branch: unmerged.branch, kind: 'headless', role: 'bot', agent: unmerged.agent, status: 'ready',
      })
      expect(await service.request('projects:list-trashed-agent-worktrees')).toHaveLength(2)
      expect((await git(unmerged.cwd, 'rev-parse', 'HEAD')).stdout.trim()).toBe(unmergedHead)
      expect(await service.request('projects:list-agent-worktrees', source, false)).toHaveLength(3)
      await archive(dirty)
      await archive(unmerged)
      const recycled = [clean, dirty, ignored, unmerged]
      const summary = await service.request<{ removed: string[]; retained: unknown[] }>('projects:clear-agent-worktree-trash')
      expect(summary.retained).toEqual([])
      expect(summary.removed.sort()).toEqual(recycled.map(record => record.id).sort())
      const registered = await service.request<{ id: string }[]>('projects:list')
      for (const record of recycled) {
        await expect(stat(record.cwd)).rejects.toMatchObject({ code: 'ENOENT' })
        expect((await git(source, 'branch', '--list', record.branch)).stdout.trim()).toBe('')
        expect(registered.map(project => project.id)).not.toContain(record.projectId)
      }
      expect(await service.request('projects:list-trashed-agent-worktrees')).toEqual([])
      await expect(stat(active.cwd)).resolves.toBeDefined()
    } finally {
      await service.close().catch(() => undefined)
    }
  }, 60_000)

  it('retains a running archived worktree and keeps its completed history after bulk cleanup and restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-headless-busy-trash-'))
    roots.push(root)
    const source = join(root, 'source')
    await mkdir(source)
    await git(source, 'init', '-q')
    await git(source, 'commit', '--allow-empty', '-qm', 'initial')
    const servicePath = await buildService(root)
    const runtime = join(dirname(servicePath), 'grok-build-runtime')
    await mkdir(runtime)
    await writeFile(join(runtime, 'grok-build-worker.cjs'), fakeGrokWorker)
    const releaseFile = join(root, 'release-worker')
    const start = () => new WorkbenchProcess(spawn(process.execPath, [servicePath, join(root, 'profile'), root], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, AIO_TEST_CWD_FILE: join(root, 'cwd.log'), AIO_TEST_GROK_RELEASE_FILE: releaseFile },
    }))
    let service = start()
    try {
      const owner = await service.request<{ id: string; primaryFolder: string }>('projects:add-selected', source)
      const worktree = await service.request<AgentWorktreeRecord>('projects:create-agent-worktree', owner.primaryFolder, {
        kind: 'headless', agent: 'grok-build',
      })
      const job = await service.request<{ id: string }>('headless:start', {
        pluginId: 'grok-build', projectId: worktree.projectId, cwd: worktree.cwd, prompt: 'FINISH AFTER CLEANUP',
      })
      expect(await service.request('projects:trash-agent-worktree', owner.primaryFolder, worktree.id, {
        id: 'busy-tab', ordinal: 1, projectId: worktree.projectId, cwd: worktree.cwd,
        ownerProjectId: owner.id, sourceCwd: owner.primaryFolder, provider: 'grok-build', worktreeId: worktree.id,
      })).toBe(true)
      await expect(service.request('projects:recover-session-agent-worktree', owner.id, worktree.cwd)).rejects.toThrow()
      expect(await service.request('projects:clear-agent-worktree-trash')).toEqual({
        removed: [], retained: [{ id: worktree.id, reason: 'busy' }],
      })
      await writeFile(releaseFile, '')
      const completed = await waitForJob(service, job.id)
      expect(completed).toMatchObject({ status: 'completed', resume: expect.any(String) })
      await vi.waitFor(async () => {
        expect(await service.request('headless:active', worktree.projectId)).toEqual([])
      }, { timeout: 5_000 })
      await expect(stat(worktree.cwd)).resolves.toBeDefined()
      const sessionId = `coding:${completed.resume}`
      const expectHistory = async () => {
        const summary = { id: sessionId, projectId: owner.id, cwd: worktree.cwd, pluginId: 'grok-build', resume: completed.resume }
        expect(await service.request<HeadlessSessionSummary[]>('headless:list-sessions', owner.id)).toMatchObject([summary])
        expect(await service.request<HeadlessSession>('headless:read-session', owner.id, sessionId)).toMatchObject({
          ...summary,
          messages: [{ role: 'user', text: 'FINISH AFTER CLEANUP' }, { role: 'assistant', text: 'STARTED' }],
        })
      }
      await expectHistory()
      expect(await service.request('projects:clear-agent-worktree-trash')).toEqual({ removed: [worktree.id], retained: [] })
      await expect(stat(worktree.cwd)).rejects.toMatchObject({ code: 'ENOENT' })
      await expectHistory()
      await service.close()
      service = start()
      await expectHistory()
    } finally {
      await writeFile(releaseFile, '')
      await service.close().catch(() => undefined)
    }
  }, 90_000)

  it('finishes an admitted trash write before exiting even when persistence takes over 500 ms', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-close-write-'))
    roots.push(root)
    const source = join(root, 'source')
    const profile = join(root, 'profile')
    await mkdir(source)
    await git(source, 'init', '-q')
    await git(source, 'commit', '--allow-empty', '-qm', 'initial')
    const servicePath = await buildService(root)
    const delay = join(root, 'delay.cjs')
    const started = join(root, 'writing')
    await writeFile(delay, `
      const fs = require('node:fs/promises')
      const rename = fs.rename
      fs.rename = async (from, to) => {
        if (String(to).endsWith('agent-worktrees-v1.json') && (await fs.readFile(from, 'utf8')).includes('"trashedAt"')) {
          await fs.writeFile(process.env.AIO_TEST_WRITING, 'started')
          await new Promise(resolve => setTimeout(resolve, 1500))
        }
        return rename(from, to)
      }
    `)
    const child = spawn(process.execPath, ['--require', delay, servicePath, profile, root], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, AIO_TEST_WRITING: started },
    })
    const service = new WorkbenchProcess(child)
    try {
      const owner = await service.request<{ id: string; primaryFolder: string }>('projects:add-selected', source)
      const record = await service.request<AgentWorktreeRecord>('projects:create-agent-worktree', owner.primaryFolder, {
        kind: 'headless', agent: 'codex',
      })
      const write = service.request('projects:trash-agent-worktree', owner.primaryFolder, record.id, {
        id: 'closing', ordinal: 1, projectId: record.projectId, cwd: record.cwd, ownerProjectId: owner.id,
        sourceCwd: owner.primaryFolder, provider: record.agent, worktreeId: record.id,
      })
      await vi.waitFor(async () => expect(await readFile(started, 'utf8')).toBe('started'), { timeout: 10_000 })
      await service.close()
      const state = JSON.parse(await readFile(join(profile, 'agent-worktrees-v1.json'), 'utf8'))
      expect(state.worktrees[0].trash?.tab.id).toBe('closing')
      expect(await write).toBe(true)
    } finally {
      if (child.exitCode === null) child.kill()
    }
  }, 60_000)

  it('keeps historical integrations separate from trash across service restarts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-history-'))
    roots.push(root)
    const source = join(root, 'source')
    const id = '11111111-1111-4111-8111-111111111111'
    const branch = `aio/integration/${id}`
    const path = join(root, 'source.worktrees', id)
    await mkdir(source)
    await git(source, 'init', '-q')
    await git(source, 'commit', '--allow-empty', '-qm', 'initial')
    await git(source, 'worktree', 'add', '-b', branch, path)
    const servicePath = await buildService(root)
    const start = () => new WorkbenchProcess(spawn(process.execPath, [servicePath, join(root, 'profile'), root], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    }))
    let service = start()
    try {
      const owner = await service.request<{ id: string }>('projects:add-selected', source)
      await service.close()
      service = start()
      const rows = await service.request<{ head: string }[]>('projects:list-unassigned-integrations')
      expect(rows).toMatchObject([{ ownerProjectId: owner.id, branch }])
      await service.request('projects:clear-agent-worktree-trash')
      await expect(stat(path)).resolves.toBeDefined()
      await writeFile(join(path, 'dirty.txt'), 'discard only on explicit clear')
      expect(await service.request('projects:release-unassigned-integration', rows[0])).toEqual({ status: 'refused' })
      expect(await service.request('projects:release-unassigned-integration', { ...rows[0], force: true })).toEqual({ status: 'released' })
      expect(await service.request('projects:list-unassigned-integrations')).toEqual([])
      expect((await git(source, 'rev-parse', branch)).stdout.trim()).toBe(rows[0].head)
      await git(source, 'worktree', 'add', path, branch)
      const [reopened] = await service.request<{ head: string }[]>('projects:list-unassigned-integrations')
      await service.request('projects:add-selected', path)
      expect(await service.request('projects:release-unassigned-integration', reopened)).toEqual({ status: 'refused' })
      expect(await service.request('projects:release-unassigned-integration', { ...reopened, force: true })).toEqual({ status: 'refused' })
      await expect(stat(path)).resolves.toBeDefined()
    } finally {
      await service.close()
    }
  }, 60_000)

  it.skipIf(process.platform !== 'win32')('finishes a closed Bot worktree after Windows releases its directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-headless-close-'))
    roots.push(root)
    const source = join(root, 'source')
    const profile = join(root, 'profile')
    await mkdir(source)
    await git(source, 'init', '-q')
    await git(source, 'commit', '--allow-empty', '-qm', 'initial')
    const servicePath = await buildService(root)
    const service = new WorkbenchProcess(spawn(process.execPath, [servicePath, profile, root], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    }))
    let holder: ChildProcessWithoutNullStreams | undefined
    async function stopHolder() {
      if (!holder || holder.exitCode !== null || holder.signalCode !== null) return
      const exited = once(holder, 'exit')
      holder.kill()
      await exited
    }
    try {
      const project = await service.request<{ id: string; primaryFolder: string }>('projects:add-selected', source)
      const worktree = await service.request<AgentWorktreeRecord>('projects:create-agent-worktree', project.primaryFolder, {
        kind: 'headless', agent: 'claude', role: 'bot',
      })
      holder = spawn(process.execPath, ['-e', "process.stdout.write('ready');setInterval(() => {}, 1000)"], {
        cwd: worktree.cwd, windowsHide: true,
      })
      await once(holder.stdout, 'data')
      expect(await service.request<boolean>('projects:discard-agent-worktree', project.primaryFolder, worktree.id)).toBe(false)
      await expect(stat(worktree.cwd)).resolves.toBeDefined()
      expect(await service.request<AgentWorktreeRecord[]>('projects:list-agent-worktrees', source, false)).toMatchObject([
        { id: worktree.id, disposeRequestedAt: expect.any(String) },
      ])

      await stopHolder()
      await vi.waitFor(async () => {
        expect(await service.request<AgentWorktreeRecord[]>('projects:list-agent-worktrees', source, false)).toEqual([])
        expect((await service.request<{ id: string }[]>('projects:list')).map((entry) => entry.id)).toEqual([project.id])
      }, { timeout: 15_000, interval: 200 })
      await expect(stat(worktree.cwd)).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await git(source, 'rev-parse', worktree.branch)).stdout.trim()).toBe(worktree.baseCommit)
    } finally {
      await stopHolder()
      await service.close().catch(() => undefined)
    }
  }, 45_000)

  it('rebuilds a released Bot checkout through the history bridge without a CLI token', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-history-bridge-'))
    roots.push(root)
    const source = join(root, 'source')
    const profile = join(root, 'profile')
    await Promise.all([mkdir(source), mkdir(profile)])
    await git(source, 'init', '-q')
    await writeFile(join(source, 'README.md'), 'source\n')
    await git(source, 'add', '.')
    await git(source, 'commit', '-qm', 'initial')
    const service = new WorkbenchProcess(spawn(process.execPath, [await buildService(root), profile, root], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    }))
    try {
      const owner = await service.request<{ id: string }>('projects:add-selected', source)
      const tree = await service.request<AgentWorktreeRecord>('projects:create-agent-worktree', source, {
        kind: 'headless', agent: 'codex', role: 'bot',
      })
      expect(await service.request('projects:discard-agent-worktree', source, tree.id)).toBe(true)
      await expect(stat(tree.cwd)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await service.request('projects:recover-session-agent-worktree', owner.id, tree.cwd)).toMatchObject({
        id: tree.id, projectId: tree.projectId, cwd: tree.cwd, status: 'ready',
      })
      expect(await readFile(join(tree.cwd, 'README.md'), 'utf8')).toContain('source')
      await writeFile(join(tree.cwd, 'in-progress.txt'), 'unfinished')
      expect(await service.request('projects:recover-session-agent-worktree', owner.id, tree.cwd)).toMatchObject({
        id: tree.id, projectId: tree.projectId, cwd: tree.cwd, branch: tree.branch,
      })
      expect(await readFile(join(tree.cwd, 'in-progress.txt'), 'utf8')).toBe('unfinished')
      const lost = join(dirname(tree.cwd), 'codex-bot-abcdef12')
      const fallback = await service.request<AgentWorktreeRecord>('projects:recover-session-agent-worktree', owner.id, lost)
      expect(fallback.recoveryWarning).toContain(tree.baseCommit.slice(0, 12))
      expect(fallback.cwd).toBe(lost)
      expect((await git(lost, 'branch', '--show-current')).stdout.trim()).toBe(fallback.branch)
    } finally {
      await service.close().catch(() => undefined)
    }
  }, 60_000)

  it('preserves interrupted turns on shutdown and only restarts an authorized ordinary checkout', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'aio-interrupted-turns-')))
    roots.push(root)
    const source = join(root, 'source')
    const profile = join(root, 'profile')
    const cwdLog = join(root, 'cwd.log')
    const checkpoint = join(profile, 'headless-worktree-recovery-v1.json')
    const pending = () => new HeadlessWorktreeRecovery(checkpoint).list()
    await mkdir(source)
    await git(source, 'init', '-q')
    await git(source, 'commit', '--allow-empty', '-qm', 'initial')
    const servicePath = await buildService(root)
    const runtime = join(dirname(servicePath), 'grok-build-runtime')
    await mkdir(runtime)
    await writeFile(join(runtime, 'grok-build-worker.cjs'), fakeGrokWorker)
    const start = () => new WorkbenchProcess(spawn(process.execPath, [servicePath, profile, root], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, AIO_TEST_CWD_FILE: cwdLog, AIO_TEST_GROK_RELEASE_FILE: join(root, 'hold') },
    }))
    let service = start()
    try {
      await service.request('projects:add-selected', source)
      const bot = await service.request<AgentWorktreeRecord>('projects:create-agent-worktree', source, {
        kind: 'headless', agent: 'grok-build', role: 'bot',
      })
      const ordinary = await service.request<AgentWorktreeRecord>('projects:create-agent-worktree', source, {
        kind: 'headless', agent: 'grok-build',
      })
      await service.request('headless:start', {
        pluginId: 'grok-build', projectId: bot.projectId, cwd: bot.cwd, role: 'bot',
        botConversationId: 'interrupted-bot', prompt: 'DO NOT REPLAY',
      })
      await vi.waitFor(async () => expect(await readFile(cwdLog, 'utf8')).toBe(`${bot.cwd}\n`), { timeout: 10_000 })
      await service.close()
      expect(await pending()).toMatchObject([{ worktreeId: bot.id, prompt: 'DO NOT REPLAY' }])

      // A missing Bot checkout must not erase the conversation's interruption guard.
      await git(source, 'worktree', 'remove', bot.cwd)
      await new HeadlessWorktreeRecovery(checkpoint).checkpoint(ordinary, {
        pluginId: 'grok-build', projectId: ordinary.projectId, cwd: ordinary.cwd, prompt: 'RESUME ON ORIGINAL BRANCH',
      })
      await git(ordinary.cwd, 'switch', '-c', 'unrelated')
      service = start()
      await vi.waitFor(async () => {
        expect(await pending()).toMatchObject([
          { worktreeId: bot.id, role: 'bot' },
          { worktreeId: ordinary.id, lastError: expect.stringContaining('different branch') },
        ])
      }, { timeout: 15_000, interval: 100 })
      expect(await readFile(cwdLog, 'utf8')).toBe(`${bot.cwd}\n`)
      await expect(service.request('headless:start', {
        pluginId: 'grok-build', projectId: bot.projectId, cwd: bot.cwd, role: 'bot',
        botConversationId: 'different-bot', prompt: 'UNRELATED TURN',
      })).rejects.toThrow('pending background turn')
      // Simulate a hard service exit with a blocked ordinary task and an interrupted Bot.
      await service.crash()
      expect(await pending()).toHaveLength(2)

      await git(ordinary.cwd, 'switch', ordinary.branch)
      service = start()
      await vi.waitFor(async () => {
        expect(await readFile(cwdLog, 'utf8')).toBe(`${bot.cwd}\n${ordinary.cwd}\n`)
      }, { timeout: 15_000, interval: 100 })
    } finally {
      await service.close()
    }
    expect(await pending()).toMatchObject([
      { worktreeId: expect.any(String), prompt: 'DO NOT REPLAY' },
      { worktreeId: expect.any(String), prompt: 'RESUME ON ORIGINAL BRANCH' },
    ])
  }, 90_000)

  it.each(['codex', 'grok-build'] as const)('recreates a discarded %s worktree in place when its tab resumes', async (agent) => {
    const root = await mkdtemp(join(tmpdir(), 'aio-headless-worktree-process-'))
    roots.push(root)
    const source = join(root, 'source')
    const profile = join(root, 'profile')
    await Promise.all([mkdir(source), mkdir(profile)])
    await git(source, 'init', '-q')
    await writeFile(join(source, 'app-server'), fakeCodex)
    await writeFile(join(source, 'README.md'), 'source\n')
    await git(source, 'add', '.')
    await git(source, 'commit', '-qm', 'initial')
    const servicePath = await buildService(root)
    if (agent === 'codex') {
      await configureCodex(profile)
    } else {
      const runtime = join(dirname(servicePath), 'grok-build-runtime')
      await mkdir(runtime)
      await writeFile(join(runtime, 'grok-build-worker.cjs'), fakeGrokWorker)
    }
    const cwdLog = join(root, 'cwd.log')
    const startService = () => new WorkbenchProcess(spawn(process.execPath, [servicePath, profile, root], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, AIO_TEST_CWD_FILE: cwdLog },
    }))
    let service = startService()
    try {
      const project = await service.request<{ id: string; primaryFolder: string }>('projects:add-selected', source)
      const worktree = await service.request<AgentWorktreeRecord>('projects:create-agent-worktree', project.primaryFolder, {
        kind: 'headless', agent, role: 'bot',
      })
      expect(dirname(await realpath(worktree.cwd))).toBe(await realpath(join(root, 'source.worktrees')))
      const first = await service.request<{ id: string }>('headless:start', {
        pluginId: agent, projectId: worktree.projectId, cwd: worktree.cwd,
        prompt: 'FIRST TURN', role: 'bot', botConversationId: 'recovery-conversation',
      })
      const firstResult = await waitForJob(service, first.id)
      expect(firstResult, firstResult.error).toMatchObject({ status: 'idle', cwd: worktree.cwd })
      expect(firstResult.text).toContain('STARTED')
      expect(firstResult.resume).toBeTruthy()

      // Closing releases the checkout while preserving its private branch and recovery metadata.
      expect(await service.request<boolean>('projects:discard-agent-worktree', project.primaryFolder, worktree.id)).toBe(true)
      await expect(stat(worktree.cwd)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await service.request<AgentWorktreeRecord[]>('projects:list-agent-worktrees', source, false)).toEqual([])

      await service.close()
      await git(source, 'switch', '-c', 'different-target')
      service = startService()

      const summary = {
        id: `coding:${firstResult.resume}`, projectId: project.id, cwd: worktree.cwd, pluginId: agent,
        role: 'bot', resume: firstResult.resume,
      }
      expect(await service.request<HeadlessSessionSummary[]>('headless:list-sessions', project.id)).toMatchObject([summary])
      expect(await service.request<HeadlessSession>('headless:read-session', project.id, summary.id)).toMatchObject({
        ...summary,
        messages: [{ role: 'user', text: 'FIRST TURN' }, { role: 'assistant', text: 'STARTED' }],
      })

      // A history entry for a disposed worktree is stamped with the source
      // project id. Recovering under that id would duplicate the source
      // project's identity, hide it from the project list and delete its record
      // when the worktree is later discarded.
      await expect(service.request('headless:start', {
        pluginId: agent, projectId: project.id, cwd: worktree.cwd,
        prompt: 'STOLEN IDENTITY', role: 'bot',
      })).rejects.toThrow('identity is already in use')
      expect((await service.request<{ id: string }[]>('projects:list')).map((entry) => entry.id)).toEqual([project.id])

      const resumed = await service.request<{ id: string }>('headless:start', {
        pluginId: agent, projectId: worktree.projectId, cwd: worktree.cwd,
        prompt: 'SECOND TURN', resume: firstResult.resume, role: 'bot', botConversationId: 'recovery-conversation',
        worktreeId: worktree.id,
      })
      const result = await waitForJob(service, resumed.id)
      expect(result).toMatchObject({ status: 'idle', cwd: worktree.cwd })
      expect(result.text).toContain('RESUMED:thread-1')
      expect(await readFile(cwdLog, 'utf8')).toBe(`${worktree.cwd}\n${worktree.cwd}\n`)
      expect((await git(source, 'rev-parse', '--verify', `refs/heads/${worktree.branch}`)).stdout.trim()).toBeTruthy()
      expect((await git(source, 'worktree', 'list', '--porcelain')).stdout.replaceAll('\\', '/')).toContain(worktree.cwd.replaceAll('\\', '/'))
      expect(await service.request<AgentWorktreeRecord[]>('projects:list-agent-worktrees', source, false)).toEqual([
        expect.objectContaining({
          id: worktree.id,
          projectId: worktree.projectId, ownerProjectId: project.id, cwd: worktree.cwd,
          branch: worktree.branch, targetBranch: worktree.targetBranch, kind: 'headless', agent, role: 'bot', status: 'ready',
        }),
      ])
    } finally {
      await service.close().catch(() => undefined)
    }
  }, 120_000)
})
