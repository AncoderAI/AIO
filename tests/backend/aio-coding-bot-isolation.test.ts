import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import type { CodingDelta, CodingSession } from '../../src/types/coding'
import type { CodingHeadlessRunnerPool } from '../../research/tauri-spike/cli-plugins/adapter'
import { CodingCliService } from '../../research/tauri-spike/coding/service'

describe('coding Bot session isolation', () => {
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
          messages: [{ role: 'user', text: 'Open history' }, { role: 'assistant', text: 'Prior result' }] },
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
      expect(history[1]).toMatchObject({ pluginId: 'codex', resume: 'plain' })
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
})
