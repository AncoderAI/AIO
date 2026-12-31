import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { SessionMetadata } from '../../electron/main/sessions/metadata'
import { createOmpMetadataCache } from '../../research/tauri-spike/cli-plugins/omp/omp-metadata-cache'

it('reuses persisted metadata and reparses a changed session or corrupt cache', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aio-omp-cache-'))
  const session = join(directory, 'session.jsonl')
  const cacheFile = join(directory, 'metadata.json')
  const reader = vi.fn(async (filePath: string): Promise<SessionMetadata> => ({
    id: 's', filePath, projectPath: directory, title: await readFile(filePath, 'utf8'),
    createdAt: '2026-01-01', updatedAt: '2026-01-01', status: 'idle', depth: 0,
  }))
  try {
    await writeFile(session, 'first')
    const cold = createOmpMetadataCache(cacheFile, reader)
    expect((await cold.read(session)).title).toBe('first')
    await cold.flush()

    const warm = createOmpMetadataCache(cacheFile, reader)
    expect((await warm.read(session)).title).toBe('first')
    expect(reader).toHaveBeenCalledTimes(1)
    await writeFile(session, 'changed')
    expect((await warm.read(session)).title).toBe('changed')
    expect(reader).toHaveBeenCalledTimes(2)
    await warm.flush()

    await writeFile(cacheFile, 'invalid-json')
    const recovery = createOmpMetadataCache(cacheFile, reader)
    expect((await recovery.read(session)).title).toBe('changed')
    expect(reader).toHaveBeenCalledTimes(3)
    await recovery.flush()
  } finally {
    await unlink(cacheFile).catch(() => undefined)
    await unlink(session).catch(() => undefined)
    await rmdir(directory)
  }
})
