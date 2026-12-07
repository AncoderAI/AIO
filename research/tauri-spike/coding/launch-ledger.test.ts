import { execFile } from 'node:child_process'
import { access, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { CodingCliLaunchLedger } from './launch-ledger'

const temporaryDirectories: string[] = []
const execFileAsync = promisify(execFile)

async function createLedger(): Promise<{ ledger: CodingCliLaunchLedger; directory: string; file: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'aio-coding-launch-ledger-'))
  temporaryDirectories.push(directory)
  const file = join(directory, 'launches.sqlite3')
  return { ledger: new CodingCliLaunchLedger(file), directory, file }
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe('CodingCliLaunchLedger', () => {
  it('does not touch SQLite until the first record or read', async () => {
    const { ledger, file } = await createLedger()
    await expect(access(file)).rejects.toMatchObject({ code: 'ENOENT' })
    await ledger.close()
    await expect(access(file)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('serializes concurrent launches into one path summary', async () => {
    const { ledger } = await createLedger()
    const cwd = join(tmpdir(), 'project')

    const results = await Promise.all(Array.from({ length: 100 }, (_, index) => ledger.record({
      agent: 'omp', cwd, startedAt: 1_000 + index,
    })))

    expect(new Set(results.map(({ launchId }) => launchId)).size).toBe(100)
    expect(await ledger.listPaths()).toEqual([{
      pathId: 1,
      agent: 'omp',
      cwd,
      launchCount: 100,
      firstStartedAt: 1_000,
      lastStartedAt: 1_099,
      diskBytes: null,
      sizeUpdatedAt: null,
    }])
    await ledger.close()
  })

  it('records every successful launch', async () => {
    const { ledger } = await createLedger()
    const input = {
      agent: 'codex' as const,
      cwd: join(tmpdir(), 'project'),
      startedAt: 2_000,
    }
    const first = await ledger.record(input)
    const second = await ledger.record(input)

    expect(second.launchId).not.toBe(first.launchId)
    expect((await ledger.listPaths())[0]?.launchCount).toBe(2)
    await ledger.close()
  })

  it('adds PI to an existing launch database without losing old launches', async () => {
    const { ledger, file } = await createLedger()
    const cwd = join(tmpdir(), 'project')
    await ledger.record({ agent: 'omp', cwd })
    await ledger.close()
    const oldDatabase = new DatabaseSync(file, { defensive: false })
    try {
      oldDatabase.exec('PRAGMA writable_schema = ON')
      oldDatabase.prepare("UPDATE sqlite_schema SET sql = replace(sql, ?, '') WHERE name = 'launch_groups'").run(", 'pi'")
    } finally { oldDatabase.close() }
    const upgraded = new CodingCliLaunchLedger(file)
    await upgraded.record({ agent: 'pi', cwd })
    expect(await upgraded.listPaths()).toEqual(expect.arrayContaining([
      expect.objectContaining({ agent: 'omp', launchCount: 1 }),
      expect.objectContaining({ agent: 'pi', launchCount: 1 }),
    ]))
    await upgraded.close()
    const database = new DatabaseSync(file)
    expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(database.prepare('SELECT id FROM launches').all()).toHaveLength(2)
    database.close()
  })

  it('shares one workspace-size snapshot across agents in the same cwd', async () => {
    const { ledger } = await createLedger()
    const cwd = join(tmpdir(), 'project')
    await ledger.record({ agent: 'claude', cwd, startedAt: 3_000 })
    await ledger.record({ agent: 'codex', cwd, startedAt: 3_001 })
    expect(await ledger.updateCwdDiskBytes(cwd, 42_000, 4_000)).toBe(true)
    expect(await ledger.updateCwdDiskBytes(join(tmpdir(), 'missing'), null, 4_001)).toBe(false)
    expect(await ledger.listPaths()).toMatchObject([{
      diskBytes: 42_000,
      sizeUpdatedAt: 4_000,
    }, {
      diskBytes: 42_000,
      sizeUpdatedAt: 4_000,
    }])
    await ledger.close()
  })

  it('keeps 10,000 launches compact and reads summaries without scanning launches', async () => {
    const { ledger, file } = await createLedger()
    const cwd = join(tmpdir(), 'large-project')
    await Promise.all(Array.from({ length: 10_000 }, (_, index) => ledger.record({
      agent: index % 2 === 0 ? 'codex' : 'claude',
      cwd,
      startedAt: 10_000 + index,
    })))

    const summaries = await ledger.listPaths()
    expect(summaries).toHaveLength(2)
    expect(summaries.map(({ launchCount }) => launchCount)).toEqual([5_000, 5_000])
    await ledger.close()
    const fileBytes = (await stat(file)).size
    expect(fileBytes).toBeLessThan(2 * 1024 * 1024)

    const ledgerUrl = pathToFileURL(join(fileURLToPath(new URL('.', import.meta.url)), 'launch-ledger.ts')).href
    const benchmark = `
      import { performance } from 'node:perf_hooks';
      import { CodingCliLaunchLedger } from ${JSON.stringify(ledgerUrl)};
      const ledger = new CodingCliLaunchLedger(${JSON.stringify(file)});
      const startedAt = performance.now();
      const paths = await ledger.listPaths();
      const elapsedMs = performance.now() - startedAt;
      await ledger.close();
      process.stdout.write(JSON.stringify({ elapsedMs, paths: paths.length }));
    `
    const { stdout } = await execFileAsync(process.execPath, [
      '--experimental-transform-types', '--input-type=module', '--eval', benchmark,
    ], { windowsHide: true })
    const coldRead = JSON.parse(stdout) as { elapsedMs: number; paths: number }
    expect(coldRead.paths).toBe(2)
    expect(coldRead.elapsedMs).toBeLessThan(500)
  }, 30_000)
})
