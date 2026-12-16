import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'

async function ensureRoot(root: string) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (!(await lstat(root)).isDirectory() || relative(root, await realpath(root))) {
    throw new Error('Verification directory is redirected')
  }
}

export async function createVerificationScratch(root: string) {
  await ensureRoot(root)
  const directory = join(root, `${process.pid}-${randomUUID()}`)
  await mkdir(directory, { mode: 0o700 })
  await writeFile(join(directory, '.aio-owner'), directory, { flag: 'wx', mode: 0o600 })
  return directory
}

export async function recoverVerificationScratch(root: string) {
  await ensureRoot(root)
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const match = /^([1-9]\d*)-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.exec(entry.name)
    if (!entry.isDirectory() || !match) continue
    try {
      process.kill(Number(match[1]), 0)
      continue
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue
    }
    const directory = join(root, entry.name)
    const marker = join(directory, '.aio-owner')
    try {
      if (relative(directory, await realpath(directory)) || !(await lstat(marker)).isFile()) continue
      if (await readFile(marker, 'utf8') !== directory) continue
      await rm(directory, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      // Another instance may have reclaimed it, or a verifier may still hold files.
    }
  }
}
