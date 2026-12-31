import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { describe, expect, it } from 'vitest'
import type { HeadlessSession, HeadlessSessionSummary, TranscriptMessage } from '../../src/types/api'
import { buildAgentHandoffPrompt, buildBotHandoffPrompt, buildBotRecoveryPrompt } from '../../src/lib/bot-handoff'
import { predictionPrompt } from '../../src/lib/prediction-protocol'
import { ompHeadlessConversationId, ompHeadlessSummary, ompHeadlessTranscript, ompHeadlessTranscriptPage } from '../../research/tauri-spike/headless/headless-history'

function ompBucket(cwd: string, legacy = false): string {
  const encoded = cwd.replace(/[:\\/]/g, '-')
  return legacy ? encoded : `--${encoded.replace(/^-+|-+$/g, '')}--`
}

async function writeNativeSession(file: string, cwd: string, title: string, count = 1) {
  await mkdir(dirname(file), { recursive: true })
  const slot = JSON.stringify({ type: 'title', title })
  const entries = [
    { type: 'session', version: 3, id: 'native-id', cwd, timestamp: '2026-01-01T00:00:00.000Z' },
    ...(!title ? [{ type: 'custom', data: 'x'.repeat(38 * 1024) }] : []),
    ...Array.from({ length: count }, (_, index) => ({
      type: 'message', id: String(index), parentId: index ? String(index - 1) : null,
      message: { role: index % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `message-${index}` }] },
    })),
  ]
  await writeFile(file, `${slot.padEnd(255)}\n${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`)
}

async function writeUntitledSessionWithLargeMetadata(file: string, cwd: string, prompt: string) {
  await mkdir(dirname(file), { recursive: true })
  const slot = JSON.stringify({ type: 'title', title: '' }).padEnd(255)
  const header = JSON.stringify({ type: 'session', version: 3, id: 'native-id', cwd, timestamp: '2026-01-01T00:00:00.000Z' })
  const user = JSON.stringify({
    type: 'message', id: 'user', parentId: 'metadata',
    message: { role: 'user', content: [{ type: 'text', text: prompt }] },
  })
  const metadata = (context: string) => JSON.stringify({
    type: 'custom', id: 'metadata', parentId: null, customType: 'test-metadata', data: { context },
  })
  // Split the user record, and the multi-byte character that opens a prompt,
  // across the summary reader's 64 KiB prefix boundary.
  const head = `${slot}\n${header}\n`
  const textStart = user.indexOf('"text":"') + '"text":"'.length
  const filler = 64 * 1024 - 1 - Buffer.byteLength(head) - textStart - 1 - Buffer.byteLength(metadata(''))
  await writeFile(file, `${head}${metadata('x'.repeat(filler))}\n${user}\n`)
}

describe('OMP headless history', () => {
  it('scopes catalog I/O and opens listed sessions directly while supporting cold reads', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'aio-omp-history-'))
    const root = await realpath(temp)
    const require = createRequire(import.meta.url)
    const esbuild = require(require.resolve('esbuild', {
      paths: [dirname(require.resolve('vite/package.json'))],
    })) as { build(options: Record<string, unknown>): Promise<void> }
    const service = join(root, 'workbench-service.cjs')
    const trace = join(root, 'trace.log')
    const preload = join(root, 'trace.cjs')
    const home = join(root, 'home')
    const sessions = join(home, '.omp', 'agent', 'sessions')
    const project = join(root, 'repo-a')
    const foreign = join(root, 'repo-b')
    const largeMetadataProject = join(root, 'repo-large-metadata')
    const profile = join(root, 'profile')
    const deletedWorktree = join(root, 'repo-a.worktrees', 'omp-12345678')
    const selected = join(sessions, ompBucket(project), '2026-01-01T00-00-00-000Z_aaaa.jsonl')
    const legacy = join(sessions, ompBucket(deletedWorktree, true), '2026-01-01T00-00-00-000Z_bbbb.jsonl')
    const other = join(sessions, ompBucket(foreign), '2026-01-01T00-00-00-000Z_cccc.jsonl')
    const collision = join(dirname(selected), '2026-01-01T00-00-00-000Z_dddd.jsonl')
    const normal = join(sessions, ompBucket(largeMetadataProject), '2026-01-01T00-00-00-000Z_1111.jsonl')
    const bot = join(dirname(normal), '2026-01-01T00-00-00-000Z_2222.jsonl')
    const normalPrompt = '✓ Inspect project history'
    const botTitle = 'Review the Tauri changes'
    const conversationId = 'indexed-omp-bot'
    const botPrompt = `You are the AIO Bot for this workspace.\n${'Private bootstrap'.repeat(4000)}\nAIO Bot conversation ID: ${conversationId}\n\nUser task:\n${botTitle}`
    const updated = new Date('2026-01-03T00:00:00.000Z')
    let child: ReturnType<typeof spawn> | undefined
    try {
      await Promise.all([
        mkdir(project), mkdir(foreign),
        mkdir(largeMetadataProject),
        writeNativeSession(selected, project, 'Selected title', 205),
        writeNativeSession(legacy, deletedWorktree, '', 1000),
        writeNativeSession(other, foreign, 'Foreign title'),
        writeNativeSession(join(dirname(other), '2026-01-01T00-00-00-000Z_eeee.jsonl'), foreign, 'Unopened'),
        writeNativeSession(collision, foreign, 'Foreign header in matching bucket'),
        writeUntitledSessionWithLargeMetadata(normal, largeMetadataProject, normalPrompt),
        writeUntitledSessionWithLargeMetadata(bot, largeMetadataProject, botPrompt),
        writeFile(trace, ''),
        writeFile(preload, `
          const fs = require('node:fs')
          const promises = require('node:fs/promises')
          const { isAbsolute, relative } = require('node:path')
          function record(kind, path) {
            if (typeof path !== 'string') return
            const entry = relative(process.env.AIO_OMP_TEST_ROOT, path)
            if (!entry.startsWith('..') && !isAbsolute(entry)) {
              fs.appendFileSync(process.env.AIO_OMP_TEST_TRACE, JSON.stringify([kind, entry]) + '\\n')
            }
          }
          const readdir = promises.readdir
          promises.readdir = (path, ...args) => { record('list', path); return readdir(path, ...args) }
          const stream = fs.createReadStream
          fs.createReadStream = (path, ...args) => {
            record(args[0]?.end < 65536 ? 'read' : 'unbounded', path)
            return stream(path, ...args)
          }
        `),
      ])
      await utimes(selected, updated, updated)
      await esbuild.build({
        entryPoints: [resolve('research/tauri-spike/workbench-service.ts')], outfile: service,
        bundle: true, external: ['node-pty', '@cursor/sdk', '@opentelemetry/api'],
        platform: 'node', target: 'node24', format: 'cjs', logLevel: 'silent',
        define: { AIO_BOT_SKILL_TEXT: JSON.stringify('Use named tasks for resumable child work.') },
      })
      const workbench = spawn(process.execPath, ['--require', preload, service, profile, root, '--live-cli-ui'], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        env: { ...process.env, HOME: home, USERPROFILE: home, AIO_OMP_TEST_ROOT: sessions, AIO_OMP_TEST_TRACE: trace },
      })
      child = workbench
      let stderr = ''
      workbench.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
      const lines = createInterface({ input: workbench.stdout, crlfDelay: Infinity, signal: AbortSignal.timeout(100_000) })[Symbol.asyncIterator]()
      let sequence = 0
      async function request<T>(channel: string, ...args: unknown[]): Promise<T> {
        const id = ++sequence
        workbench.stdin.write(`${JSON.stringify({ id, channel, args })}\n`)
        for (;;) {
          const line = await lines.next()
          if (line.done) throw new Error(`Workbench exited while handling ${channel}\n${stderr}`)
          const reply = JSON.parse(line.value) as { id?: number; result: T; error?: string }
          if (reply.id !== id) continue
          if (reply.error) throw new Error(reply.error)
          return reply.result
        }
      }
      const first = await request<{ id: string }>('projects:add-selected', project)
      const second = await request<{ id: string }>('projects:add-selected', foreign)
      const largeMetadata = await request<{ id: string }>('projects:add-selected', largeMetadataProject)
      await writeFile(join(profile, 'bot-conversations-v1.json'), JSON.stringify({
        version: 1,
        bindings: [{
          pluginId: 'omp', resume: bot, projectId: largeMetadata.id, cwd: largeMetadataProject,
          conversationId, updatedAt: updated.toISOString(),
        }],
      }))
      const history = await request<HeadlessSessionSummary[]>('headless:list-sessions', first.id)
      expect(history).toHaveLength(2)
      const listed = history.find(({ resume }) => resume === selected)!
      expect(listed).toMatchObject({ title: 'Selected title', updatedAt: updated.toISOString(), cwd: project })
      const deleted = history.find(({ resume }) => resume === legacy)!
      expect(deleted).toMatchObject({ cwd: deletedWorktree, title: 'message-0' })
      const listing = await readFile(trace, 'utf8')
      expect(listing).not.toContain(ompBucket(foreign))
      expect(listing).not.toContain('unbounded')

      const added = join(dirname(selected), '2026-01-04T00-00-00-000Z_ffff.jsonl')
      await writeNativeSession(added, project, 'Added after initial scan')
      const refreshDeadline = Date.now() + 5_000
      let refreshed: HeadlessSessionSummary[] = []
      do {
        await new Promise((resolveWait) => setTimeout(resolveWait, 50))
        refreshed = await request<HeadlessSessionSummary[]>('headless:list-sessions', first.id)
      } while (!refreshed.some(({ resume }) => resume === added) && Date.now() < refreshDeadline)
      expect(refreshed.find(({ resume }) => resume === added)).toMatchObject({
        title: 'Added after initial scan',
        cwd: project,
      })

      await writeFile(trace, '')
      const latest = await request<HeadlessSession>('headless:read-session', first.id, listed.id)
      expect(latest.messages).toHaveLength(200)
      expect(latest.olderCursor).toBe('5')
      expect(latest.lastUserInput).toBe('message-204')
      const older = await request<HeadlessSession>('headless:read-session', first.id, listed.id, latest.olderCursor)
      expect(older.messages.map(({ text }) => text)).toEqual(Array.from({ length: 5 }, (_, index) => `message-${index}`))
      const operations = (await readFile(trace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
      expect(operations.length).toBeGreaterThan(0)
      expect(operations.every(([kind, path]) => kind !== 'list' && join(sessions, path) === selected)).toBe(true)

      const deletedTranscript = await request<HeadlessSession>('headless:read-session', first.id, deleted.id)
      expect(deletedTranscript).toMatchObject({ id: deleted.id, cwd: deletedWorktree, resume: legacy })
      expect(deletedTranscript.messages.at(-1)).toMatchObject({ role: 'assistant', text: 'message-999' })

      const otherId = ompHeadlessSummary(second.id, {
        id: 'native-id', harness: 'omp', filePath: other, projectPath: foreign, title: 'Foreign title',
        createdAt: updated.toISOString(), updatedAt: updated.toISOString(), status: 'idle', depth: 0,
      }).id
      await writeFile(trace, '')
      await expect(request('headless:read-session', second.id, otherId))
        .resolves.toMatchObject({ projectId: second.id, resume: other, title: 'Foreign title', messages: [{ role: 'user', text: 'message-0' }] })
      const cold = await readFile(trace, 'utf8')
      expect(cold).not.toContain(ompBucket(project))
      expect(cold.trim().split('\n').map((line) => JSON.parse(line))
        .every(([kind, path]) => kind === 'list' || join(sessions, path) === other)).toBe(true)
      await expect(request('headless:read-session', second.id, listed.id)).resolves.toBeNull()
      await writeNativeSession(selected, foreign, 'Replaced with foreign session')
      await expect(request('headless:read-session', first.id, listed.id)).resolves.toBeNull()

      const largeMetadataHistory = await request<HeadlessSessionSummary[]>('headless:list-sessions', largeMetadata.id)
      expect(largeMetadataHistory).toHaveLength(2)
      const normalRow = largeMetadataHistory.find(({ resume }) => resume === normal)
      const botRow = largeMetadataHistory.find(({ resume }) => resume === bot)
      if (!normalRow || !botRow) throw new Error('Expected both OMP history entries')
      expect(normalRow).toMatchObject({ title: normalPrompt })
      expect(botRow).toMatchObject({ title: botTitle, role: 'bot', botConversationId: conversationId })
      await expect(request('headless:read-session', largeMetadata.id, normalRow.id))
        .resolves.toMatchObject({ title: normalPrompt, messages: [{ role: 'user', text: normalPrompt }] })
      await expect(request('headless:read-session', largeMetadata.id, botRow.id))
        .resolves.toMatchObject({
          title: botTitle, role: 'bot', botConversationId: conversationId,
          messages: [{ role: 'user', text: botTitle }],
        })
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit')
        child.kill()
        await exited
      }
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)

  it('maps a native session to a stable history ID and the original resume token', () => {
    const session = {
      id: 'native-id',
      harness: 'omp' as const,
      filePath: '/home/user/session.jsonl',
      projectPath: '/work/project',
      title: 'Inspect services',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      status: 'idle' as const,
      depth: 0,
    }
    const summary = ompHeadlessSummary('project-one', { ...session, lastUserInput: 'Latest input', preview: 'Assistant response' })
    expect(summary.lastUserInput).toBe('Latest input')
    expect(summary).toMatchObject({
      projectId: 'project-one',
      pluginId: 'omp',
      title: 'Inspect services',
      resume: session.filePath,
      updatedAt: session.updatedAt,
    })
    expect(summary.id).toMatch(/^omp:[0-9a-f]{64}$/)
    expect(ompHeadlessSummary('project-one', { ...session, title: 'Renamed' }).id).toBe(summary.id)
  })

  it('restores tool-only OMP replies without exposing arguments or private output', () => {
    const messages = ompHeadlessTranscript([{ id: 'a', role: 'assistant', parts: [
      { type: 'thinking', text: 'private' },
      { type: 'toolCall', name: 'bash', args: { command: 'private' } },
      { type: 'toolResult', text: 'private' },
    ] }])
    expect(messages).toMatchObject([{ text: '', activities: [{ kind: 'tool', name: 'bash', status: 'completed' }] }])
    expect(JSON.stringify(messages)).not.toContain('private')
  })

  it('hides Bot handoff and recovery history from OMP titles and latest input', () => {
    const history = [{ role: 'user', text: 'Private task' }]
    const prefix = 'You are the AIO Bot for this workspace.\n\nUser task:\n'
    const id = '70f5ba40-3994-4e25-aadd-0df6491255fe'
    const handoff = buildBotHandoffPrompt(history, 'pi', 'Check results')
    const title = predictionPrompt(prefix + handoff, id)
    const lastUserInput = predictionPrompt(prefix + buildBotRecoveryPrompt(history, 'Continue'), id)
    expect(ompHeadlessTranscript([{ id: '1', role: 'user', parts: [{ type: 'text', text: title }] }]))
      .toEqual([{ role: 'user', text: handoff }])
    expect(ompHeadlessSummary('project', {
      id: 'native', harness: 'omp', filePath: '/sessions/target.jsonl', projectPath: '/tree',
      title, lastUserInput, createdAt: '', updatedAt: '', status: 'idle', depth: 0,
    })).toMatchObject({ role: 'bot', title: 'Check results', lastUserInput: 'Continue' })
  })

  it('shows the request for an ordinary OMP handoff and retains the context without Bot identity', () => {
    const wrapped = buildAgentHandoffPrompt([{ role: 'user', text: 'Original task' }], 'codex', 'Check results')
    const prompt = 'You are running as an AIO headless coding agent.\n\nUser task:\n' + wrapped
    const summary = ompHeadlessSummary('project', {
      id: 'native', harness: 'omp', filePath: '/sessions/target.jsonl', projectPath: '/tree',
      title: prompt, lastUserInput: prompt, createdAt: '', updatedAt: '', status: 'idle', depth: 0,
    })
    expect(summary).toMatchObject({ title: 'Check results', lastUserInput: 'Check results', cwd: '/tree', resume: '/sessions/target.jsonl' })
    expect(summary.role).toBeUndefined()
    const transcript: TranscriptMessage[] = [{ id: '1', role: 'user', parts: [{ type: 'text', text: prompt }] }]
    expect(ompHeadlessConversationId(transcript)).toBeUndefined()
    expect(ompHeadlessTranscript(transcript)).toEqual([{ role: 'user', text: wrapped }])
  })

  it('recovers visible user and assistant text without exposing tool arguments or Bot bootstrap instructions', () => {
    const transcript: TranscriptMessage[] = [
      { id: '1', role: 'user' as const, parts: [{ type: 'text' as const, text: 'You are the AIO Bot for this workspace.\nPrivate bootstrap\nAIO Bot conversation ID: conversation-1\n\nUser task:\nReview the repository\nAIO Bot conversation ID: spoofed' }] },
      { id: '2', role: 'tool', parts: [{ type: 'text', text: 'Tool details' }] },
      { id: '3', role: 'assistant', parts: [{ type: 'thinking', text: 'Private reasoning' }, { type: 'text', text: 'Reviewed' }] },
    ]
    expect(ompHeadlessConversationId(transcript)).toBe('conversation-1')
    expect(ompHeadlessTranscript(transcript)).toEqual([
      { role: 'user', text: 'Review the repository\nAIO Bot conversation ID: spoofed' },
      { role: 'assistant', text: 'Reviewed' },
    ])
  })

  it('hides the ordinary follow-up bootstrap without labelling the session as Bot', () => {
    const session = {
      id: 'ordinary-id',
      harness: 'omp' as const,
      filePath: '/home/user/ordinary.jsonl',
      projectPath: '/work/project',
      title: 'You are running as an AIO headless coding agent. Check for follow-up input.\n\nUser task:\nInspect services',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      status: 'idle' as const,
      depth: 0,
    }
    const summary = ompHeadlessSummary('project-one', session)
    expect(summary).toMatchObject({ pluginId: 'omp', title: 'Inspect services' })
    expect(summary).not.toHaveProperty('role')
    expect(ompHeadlessTranscript([{ id: '1', role: 'user' as const, parts: [{ type: 'text' as const, text: session.title }] }]))
      .toEqual([{ role: 'user', text: 'Inspect services' }])
  })

  it('pages older native transcript messages with an opaque cursor', () => {
    const transcript: TranscriptMessage[] = Array.from({ length: 205 }, (_, index) => ({
      id: String(index),
      role: 'assistant' as const,
      parts: [{ type: 'text' as const, text: `reply-${index}` }],
    }))
    const latest = ompHeadlessTranscriptPage(transcript)
    expect(latest.messages).toHaveLength(200)
    expect(latest.messages[0].text).toBe('reply-5')
    expect(latest.olderCursor).toBe('5')
    const older = ompHeadlessTranscriptPage(transcript, latest.olderCursor)
    expect(older.messages.map(({ text }) => text)).toEqual(['reply-0', 'reply-1', 'reply-2', 'reply-3', 'reply-4'])
    expect(older.olderCursor).toBeUndefined()
  })

  it('continues within a single oversized native reply', () => {
    const text = 'a'.repeat(30 * 1024 * 1024 + 512)
    const transcript: TranscriptMessage[] = [{
      id: 'large', role: 'assistant', parts: [{ type: 'text', text }],
    }]
    const latest = ompHeadlessTranscriptPage(transcript)
    expect(latest.olderCursor).toMatch(/^0:\d+$/)
    const older = ompHeadlessTranscriptPage(transcript, latest.olderCursor)
    expect(older.olderCursor).toBeUndefined()
    expect(older.messages[0].text + latest.messages[0].text).toBe(text)
  })
})
