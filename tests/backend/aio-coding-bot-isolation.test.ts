import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import type { CodingDelta, CodingSession } from '../../src/types/coding'
import type { CodingHeadlessRunnerPool } from '../../research/tauri-spike/cli-plugins/adapter'
import { CodingCliService } from '../../research/tauri-spike/coding/service'
import { buildAgentHandoffPrompt, buildBotHandoffPrompt } from '../../src/lib/bot-handoff'

describe('coding Bot session isolation', () => {
  it('shares archive reads across projects and reloads changed pages without sharing permissions', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'aio-history-'))
    const file = join(cwd, 'coding.json')
    const service = new CodingCliService(file, async path => path, () => {})
    const page = join(file + '.archive', 'page-000001.jsonl')
    const record = (id: string) => JSON.stringify({
      id, provider: 'codex', cwd, status: 'idle', revision: 1, messages: [{ role: 'user', text: id }],
    }) + '\n'
    const read = vi.spyOn(service as unknown as { scanHistoryPage(path: string): Promise<unknown[]> }, 'scanHistoryPage')
    try {
      await mkdir(file + '.archive')
      await writeFile(page, record('first'))
      expect(await service.listHeadlessHistory('owner', async () => true, true)).toEqual([])
      expect(read).not.toHaveBeenCalled()
      const list = () => service.listHeadlessHistory('owner', async path => path === cwd)
      const [allowed, denied] = await Promise.all([list(), service.listHeadlessHistory('other', async () => false)])
      expect(denied).toEqual([])
      expect(allowed).toHaveLength(1)
      await list()
      expect(read).toHaveBeenCalledTimes(1)
      await writeFile(page, record('first') + record('second'))
      expect(await list()).toHaveLength(2)
      expect(read).toHaveBeenCalledTimes(2)
      await rm(page)
      expect(await list()).toEqual([])
    } finally {
      await service.stopAll()
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('does not retain an oversized page of summaries and keeps normal pages reusable', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'aio-history-bound-'))
    const file = join(cwd, 'coding.json')
    const service = new CodingCliService(file, async path => path, () => {})
    const read = vi.spyOn(service as unknown as { scanHistoryPage(path: string): Promise<unknown[]> }, 'scanHistoryPage')
    try {
      await mkdir(file + '.archive')
      const record = (id: number) => JSON.stringify({
        id: String(id), provider: 'codex', cwd, status: 'idle', revision: 1,
        messages: [{ role: 'user', text: 'X'.repeat(512) }],
      }) + '\n'
      await writeFile(join(file + '.archive', 'page-000001.jsonl'), record(0))
      await writeFile(join(file + '.archive', 'page-000002.jsonl'), Array.from({ length: 4096 }, (_, i) => record(i + 1)).join(''))
      for (let i = 0; i < 2; i++) expect(await service.listHeadlessHistory('owner', async () => true)).toHaveLength(4097)
      expect(read).toHaveBeenCalledTimes(3)
    } finally {
      await service.stopAll()
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('links only a unique matching Bot replay created in a new worktree', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'aio-replay-'))
    const file = join(cwd, 'coding.json')
    const tree = { cwd: join(cwd, 'tree'), createdAt: new Date(3000).toISOString() }
    const root = { id: 'old', cwd, nativeId: 'one', role: 'bot', status: 'idle', revision: 2, provider: 'codex',
      messages: [{ role: 'user', text: 'You are the AIO Bot for this workspace.\nAIO_REQUEST_WORKTREE\n\nUser task:\nedit', timestamp: 1000 }, { role: 'assistant', text: 'AIO_REQUEST_WORKTREE', timestamp: 2000 }] }
    const child = { ...root, id: 'new', nativeId: 'two', cwd: tree.cwd, messages: [{ role: 'user', text: 'You are the AIO Bot for this workspace.\nAIO_REPLACE_WORKTREE\n\nUser task:\nedit', timestamp: 4000 }] }
    try {
      for (const [rows, matches] of [
        [[root, child], true], [[root, child, { ...child, id: 'other' }], false],
        [[root, { ...child, provider: 'claude' }], false],
        [[root, { ...child, status: 'failed' }], false],
        [[root, { ...child, messages: [{ role: 'user', text: 'edit', timestamp: 4000 }] }], false],
        [[root, { ...child, messages: [{ ...child.messages[0], imageRefs: [
          { sha256: '1'.repeat(64), mimeType: 'image/png', byteLength: 12, bytes: 12 },
        ] }] }], false],
        [[root, { ...child, messages: [{ role: 'user', text: 'other', timestamp: 4000 }] }], false],
      ] as const) {
        await writeFile(file, JSON.stringify(rows))
        const service = new CodingCliService(file, async path => path, () => {})
        expect(await service.worktreeHistoryLinks([cwd], [tree])).toEqual(matches ? new Map([['old', 'new']]) : new Map())
        expect(await service.worktreeHistoryLinks([], [tree])).toEqual(new Map())
        await service.stopAll()
      }
    } finally { await rm(cwd, { recursive: true, force: true }) }
  })

  it('hides Bot sessions and deltas from ordinary history while using an isolated runner', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-coding-bot-'))
    const cwd = join(directory, 'project')
    const snapshots: CodingSession[] = []
    const deltas: CodingDelta[] = []
    const close = vi.fn(async () => undefined)
    const run = vi.fn(async (turn) => {
      expect(turn.environment).toEqual({ AIO_BOT_CAPABILITY: 'secret' })
      turn.onDelta('bot reply')
      return { nativeId: 'bot-native', text: 'bot reply', finalText: 'bot reply' }
    })
    const pool: CodingHeadlessRunnerPool = {
      run,
      close,
      closeProject: vi.fn(async () => undefined),
      taskSummaries: () => new Map(),
    }
    const createIsolatedRunner = vi.fn(async () => pool)
    const service = new CodingCliService(
      join(directory, 'coding.json'),
      async () => cwd,
      (session) => snapshots.push(session),
      async () => process.execPath,
      { claude: run, codex: run },
      (delta) => deltas.push(delta),
      undefined,
      createIsolatedRunner,
    )
    try {
      const started = await service.send(
        { cwd, provider: 'claude', prompt: 'bot task' },
        undefined,
        process.execPath,
        { role: 'bot', environment: { AIO_BOT_CAPABILITY: 'secret' } },
      )
      await vi.waitFor(() => expect(snapshots.at(-1)?.status).toBe('idle'))

      expect(started.role).toBe('bot')
      expect(createIsolatedRunner).toHaveBeenCalledWith('claude')
      expect(close).toHaveBeenCalledTimes(1)
      expect(deltas).toEqual([expect.objectContaining({ id: started.id, role: 'bot', chunk: 'bot reply' })])
      await expect(service.list(cwd)).resolves.toEqual([])
      await expect(service.listSummaries(cwd, 'claude')).resolves.toEqual([])
      await expect(service.read(cwd, started.id)).rejects.toThrow('not found')
      await expect(service.send({ cwd, provider: 'claude', sessionId: started.id, prompt: 'plain resume' }, undefined, process.execPath))
        .rejects.toThrow('different project or provider')
    } finally {
      await service.stopAll()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.each([{ history: [] }, { history: [{ role: 'user', text: 'Earlier goal'.repeat(100) }] }])('shows the current request in saved Codex Bot summaries while retaining handoff context (%#)', async ({ history }) => {
    const cwd = await mkdtemp(join(tmpdir(), 'aio-codex-title-'))
    const file = join(cwd, 'coding.json')
    const request = 'Fix login\nCheck cookies'
    const wrapped = buildBotHandoffPrompt(history, 'codex', request)
    const service = new CodingCliService(file, async (path) => path, () => {}, async () => process.execPath, { claude: vi.fn(), codex: vi.fn() })
    try {
      await writeFile(file, JSON.stringify([{
        id: 'saved', provider: 'codex', cwd, status: 'idle', revision: 1, role: 'bot',
        messages: [{ role: 'user', text: `You are the AIO Bot for this workspace.\n\nUser task:\n${wrapped}` }],
      }]))
      const expected = { title: 'Fix login Check cookies', lastUserInput: request }
      const owns = async () => true
      expect(await service.listHeadlessHistory('project', owns)).toMatchObject([expected])
      const detail = await service.readHeadlessHistory('project', 'saved', owns)
      expect(detail).toMatchObject({ ...expected, messages: [{ role: 'user', text: wrapped }] })
    } finally {
      await service.stopAll()
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('hides ordinary handoff history from titles without creating a Bot session', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'aio-ordinary-title-'))
    const file = join(cwd, 'coding.json')
    const wrapped = buildAgentHandoffPrompt([{ role: 'user', text: 'Original goal'.repeat(200) }], 'omp', 'Check cookies')
    const service = new CodingCliService(file, async path => path, () => {}, async () => process.execPath, { claude: vi.fn(), codex: vi.fn() })
    try {
      await writeFile(file, JSON.stringify([{ id: 'saved', provider: 'codex', cwd, status: 'idle', revision: 1, nativeId: 'native-session',
        messages: [{ role: 'user', text: wrapped }] }]))
      const owns = async () => true
      const [summary] = await service.listHeadlessHistory('project', owns)
      expect(summary).toMatchObject({ title: 'Check cookies', lastUserInput: 'Check cookies', resume: 'saved' })
      expect(summary.role).toBeUndefined()
      expect(summary.botConversationId).toBeUndefined()
      expect(await service.readHeadlessHistory('project', 'saved', owns)).toMatchObject({
        title: 'Check cookies', messages: [{ role: 'user', text: wrapped }],
      })
    } finally {
      await service.stopAll()
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('recovers ordinary and Bot conversations from prior profiles without crossing project grants', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-headless-history-'))
    const cwd = join(directory, 'project')
    const other = join(directory, 'other')
    const file = join(directory, 'coding.json')
    const run = vi.fn(async (turn) => ({ nativeId: turn.nativeId ?? 'native-history', text: 'Resumed', finalText: 'Resumed' }))
    const make = () => new CodingCliService(file, async (path) => path, () => {},
      async () => process.execPath, { claude: run, codex: run })
    try {
      await writeFile(file, JSON.stringify([
        { id: 'plain', provider: 'codex', cwd, status: 'idle', revision: 2, nativeId: 'native-private',
          messages: [{ role: 'user', text: 'Open history' }, { role: 'assistant', text: 'Older result' },
            { role: 'user', text: 'Next question', timestamp: 1700000000000 },
            { role: 'assistant', text: 'Prior result', timestamp: 1700000001000 }] },
        { id: 'bot', provider: 'claude', cwd, status: 'idle', revision: 2, role: 'bot',
          messages: [{ role: 'user', text: 'You are the AIO Bot for this workspace.\nInternal help\nAIO Bot conversation ID: conversation-1\n\nUser task:\nReview tests' }] },
        { id: 'other', provider: 'claude', cwd: other, status: 'idle', revision: 2,
          messages: [{ role: 'user', text: 'Other project' }] },
      ]))
      const reopened = make()
      const ownsCwd = async (path: string) => path === cwd
      const history = await reopened.listHeadlessHistory('project-1', ownsCwd)
      expect(history.map(({ id }) => id)).toEqual(['coding:bot', 'coding:plain'])
      expect(history[0]).toMatchObject({ pluginId: 'claude', role: 'bot', title: 'Review tests', botConversationId: 'conversation-1' })
      expect(history[0]).not.toHaveProperty('resume')
      expect(history[0]).toMatchObject({ lastUserInput: 'Review tests', updatedAt: '' })
      expect(history[1]).toMatchObject({ pluginId: 'codex', resume: 'plain', title: 'Open history',
        lastUserInput: 'Next question', updatedAt: new Date(1700000001000).toISOString() })
      await expect(reopened.readHeadlessHistory('project-1', 'other', ownsCwd)).resolves.toBeNull()
      const bot = await reopened.readHeadlessHistory('project-1', 'bot', ownsCwd)
      expect(bot?.messages).toEqual([{ role: 'user', text: 'Review tests' }])
      const restored = await reopened.readHeadlessHistory('project-1', 'plain', ownsCwd)
      expect(restored?.messages.at(-1)?.text).toBe('Prior result')
      expect(restored).not.toHaveProperty('nativeId')
      await reopened.send({ cwd, provider: 'codex', sessionId: restored?.resume, prompt: 'Continue' })
      await vi.waitFor(() => expect(run).toHaveBeenCalledWith(expect.objectContaining({ nativeId: 'native-private' })))
      await reopened.stopAll()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('compacts old sessions and messages instead of rejecting new long-running history', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-coding-retention-'))
    const cwd = join(directory, 'project')
    const file = join(directory, 'coding.json')
    const oldSessions = Array.from({ length: 201 }, (_, index) => ({
      id: `old-${index}`,
      provider: 'claude',
      cwd,
      status: 'idle',
      revision: 1,
      nativeId: `native-${index}`,
      messages: [{ role: 'user', text: `Prompt ${index}` }, { role: 'assistant', text: 'Done' }],
    }))
    oldSessions[200].messages = [
      { role: 'user', text: 'Original prompt' },
      ...Array.from({ length: 10_000 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text: `Message ${index}` })),
    ]
    const run = vi.fn(async (turn) => ({ nativeId: turn.nativeId ?? 'native-new', text: 'Resumed', finalText: 'Resumed' }))
    let service: CodingCliService | undefined
    try {
      await writeFile(file, JSON.stringify(oldSessions))
      let finish!: (session: CodingSession) => void
      const finished = new Promise<CodingSession>(resolve => { finish = resolve })
      const created = new CodingCliService(file, async () => cwd, session => {
        if (session.id === 'old-200' && session.status !== 'running') finish(session)
      }, async () => process.execPath, { claude: run, codex: run })
      service = created
      const restored = await created.list(cwd)
      expect(restored).toHaveLength(200)
      expect(restored.some(({ id }) => id === 'old-0')).toBe(false)
      expect(restored.find(({ id }) => id === 'old-200')?.messages).toHaveLength(10_000)
      const summaries = await created.listSummaries(cwd, 'claude')
      expect(summaries).toHaveLength(201)
      expect(summaries.at(-1)?.id).toBe('old-0')
      const latestPage = await created.readHeadlessHistory('project-1', 'old-200', async () => true)
      expect(latestPage?.messages).toHaveLength(200)
      expect(latestPage?.olderCursor).toBeTruthy()
      const olderPage = await created.readHeadlessHistory('project-1', 'old-200', async () => true, latestPage?.olderCursor)
      expect(olderPage?.messages).toHaveLength(200)
      await expect(created.read(cwd, 'old-0')).resolves.toMatchObject({ id: 'old-0' })

      await created.send({ cwd, provider: 'claude', sessionId: 'old-200', prompt: 'Continue' })
      expect((await finished).status).toBe('idle')
      expect((await created.read(cwd, 'old-200')).status).toBe('idle')
      const saved = JSON.parse(await readFile(file, 'utf8')) as CodingSession[]
      expect(saved).toHaveLength(200)
      expect(saved.find(({ id }) => id === 'old-200')?.messages).toHaveLength(10_000)
      expect(saved.find(({ id }) => id === 'old-200')?.messages[0]?.text).toBe('Original prompt')
    } finally {
      await service?.stopAll()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
