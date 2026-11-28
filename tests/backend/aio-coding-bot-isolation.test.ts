import { mkdtemp, rm } from 'node:fs/promises'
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
      return { nativeId: 'bot-native', text: 'bot reply' }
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
})
