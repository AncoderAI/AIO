import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { initializeProject } from '../../research/tauri-spike/project-bot/onboarding'
import { projectMemory } from '../../research/tauri-spike/project-memory/project-memory'
import { manageProjectMemory } from '../../research/tauri-spike/project-memory/project-memory-module'

it('PB09 preserves a deletion after the last history read and allows manual recreation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aio-onboarding-'))
  try {
    const db = join(root, 'project-memory.sqlite3')
    const stamp = join(root, 'stamp')
    const path = 'onboarding/overview'
    const request = (input: Record<string, unknown>) => projectMemory(db, 'project', { path, ...input })
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true })
    git('init')
    await writeFile(join(root, 'README.md'), 'example')
    git('add', 'README.md')
    vi.stubGlobal('AIO_PROJECT_TOOLS', {
      draftScript: await readFile('research/tauri-spike/project-bot/skills/project-init/scripts/draft.mjs', 'utf8'),
    })
    const memory = {
      enabled: () => true,
      authorize: async () => {},
      request: async (input: Record<string, unknown>) => {
        if (input.action !== 'put') return projectMemory(db, 'project', input)
        request({ action: 'put', content: 'manual', expectedVersion: 0 })
        request({ action: 'delete', expectedVersion: 1 })
        return manageProjectMemory(db, 'project', input)
      },
    }
    await expect(initializeProject(root, stamp, memory, new AbortController().signal, 'scan'))
      .rejects.toThrow('Project memory conflict')
    await expect(readFile(stamp)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(request({ action: 'history' })).toMatchObject({
      currentVersion: 2, items: [{ content: null }, { content: 'manual' }],
    })
    request({ action: 'put', content: 'recreated', expectedVersion: 0 })
    expect(request({ action: 'read' })).toMatchObject({ version: 3, content: 'recreated' })
  } finally {
    vi.unstubAllGlobals()
    await rm(root, { recursive: true, force: true })
  }
})
