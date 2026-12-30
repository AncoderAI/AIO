import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { writeProjectState } from '../../research/tauri-spike/project-bot/lifecycle'

it('preserves the versioned state format and the last good snapshot on serialization failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aio-project-state-'))
  try {
    const path = join(root, 'nested', 'state.json')
    await writeProjectState(path, { version: 1, bots: [] })
    const next = { version: 1, bots: [{ name: '测试', agent: 'codex' }] }
    await writeProjectState(path, next)
    await expect(writeProjectState(path, { invalid: BigInt(1) })).rejects.toThrow(TypeError)
    expect(await readFile(path, 'utf8')).toBe(JSON.stringify(next) + '\n')
    expect(await readdir(join(root, 'nested'))).toEqual(['state.json'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('removes the temporary file when replacement fails and leaves the target intact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aio-project-replace-'))
  try {
    const target = join(root, 'state.json')
    await mkdir(target)
    await writeFile(join(target, 'keep'), 'original')
    await expect(writeProjectState(target, { version: 1 })).rejects.toThrow()
    expect(await readdir(root)).toEqual(['state.json'])
    expect(await readFile(join(target, 'keep'), 'utf8')).toBe('original')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
