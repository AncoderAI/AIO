import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createVerificationScratch, recoverVerificationScratch } from '../../research/tauri-spike/worktrees/verification-scratch'

it('reclaims interrupted verification only with a matching marker and a dead owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aio-scratch-test-'))
  try {
    const pid = execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).trim()
    const dead = join(root, `${pid}-${randomUUID()}`)
    const live = await createVerificationScratch(root)
    const unknown = join(root, `${pid}-${randomUUID()}`)
    await mkdir(unknown)
    await mkdir(dead)
    await writeFile(join(dead, '.aio-owner'), dead)
    await writeFile(join(dead, 'cache'), 'generated')
    await recoverVerificationScratch(root)
    expect(existsSync(dead)).toBe(false)
    expect(existsSync(unknown)).toBe(true)
    expect(existsSync(live)).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
