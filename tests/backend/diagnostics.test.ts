import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const electronMocks = vi.hoisted(() => ({
  dialog: { showSaveDialog: vi.fn() },
  shell: { openPath: vi.fn() },
}))
vi.mock('electron', () => electronMocks)

import { buildDiagnosticsExport, CRASH_LOG_FILENAME, DiagnosticsService, type DiagnosticsEnvironment } from '../../electron/main/diagnostics'
import { openLogger, type AppLogger } from '../../electron/main/logging'

const dirs: string[] = []
const loggers: AppLogger[] = []

afterEach(() => {
  electronMocks.dialog.showSaveDialog.mockReset()
  electronMocks.shell.openPath.mockReset()
  for (const logger of loggers.splice(0)) logger.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ancoderwork-diagnostics-'))
  dirs.push(dir)
  return dir
}

function makeLogger(directory: string): AppLogger {
  const logger = openLogger({ directory })
  loggers.push(logger)
  return logger
}

const environment: DiagnosticsEnvironment = {
  appVersion: '0.4.6',
  platform: 'darwin',
  arch: 'arm64',
  electronVersion: '38.0.0',
  nodeVersion: '22.0.0',
  chromeVersion: '128.0.0',
  isPackaged: true,
  locale: 'zh-CN',
  ompExecutablePath: '/usr/local/bin/omp',
}

describe('buildDiagnosticsExport', () => {
  it('always includes the environment header, crash.log, then rotated logs oldest to newest', async () => {
    const directory = temp()
    writeFileSync(join(directory, CRASH_LOG_FILENAME), 'crash happened\n', 'utf8')
    const logger = makeLogger(directory)
    logger.info('first entry')
    await logger.flush()

    const text = await buildDiagnosticsExport({ logger, logsDirectory: directory, environment })
    expect(text).toContain('AncoderWork diagnostics export')
    expect(text).toContain('version: 0.4.6')
    expect(text).toContain('omp executable: /usr/local/bin/omp')
    const crashIndex = text.indexOf('--- crash.log ---')
    const liveIndex = text.indexOf('--- ancoderwork.log ---')
    expect(crashIndex).toBeGreaterThan(-1)
    expect(liveIndex).toBeGreaterThan(crashIndex)
    expect(text).toContain('first entry')
  })

  it('reports no omp executable cleanly', async () => {
    const directory = temp()
    const logger = makeLogger(directory)
    const text = await buildDiagnosticsExport({ logger, logsDirectory: directory, environment: { ...environment, ompExecutablePath: '' } })
    expect(text).toContain('omp executable: (not detected)')
  })

  it('keeps the header intact and marks truncation while dropping the oldest body content', async () => {
    const directory = temp()
    const logger = makeLogger(directory)
    // Enough rotated log content (well past the 8 MiB export budget) to force
    // truncation; space-separated so the redactor does not collapse it.
    const chunk = 'x '.repeat(1_000)
    for (let round = 0; round < 10; round += 1) {
      for (let i = 0; i < 1_100; i += 1) logger.info(chunk)
      await logger.flush()
    }
    logger.info('newest-marker-line')
    await logger.flush()

    const text = await buildDiagnosticsExport({ logger, logsDirectory: directory, environment })
    expect(text).toContain('version: 0.4.6')
    expect(text).toContain('[older entries truncated]')
    expect(text).toContain('newest-marker-line')
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(8 * 1024 * 1024)
  }, 20_000)

  it('falls back to the in-memory tail when no log file can be read', async () => {
    const directory = temp()
    const logger = makeLogger(directory)
    logger.info('only in memory now')
    await logger.flush()
    // The ring buffer keeps the record independently of the file; deleting
    // the flushed file simulates it being unreadable (permissions, removed).
    rmSync(logger.files()[0].path, { force: true })

    const text = await buildDiagnosticsExport({ logger, logsDirectory: directory, environment })
    expect(text).toContain('in-memory tail')
    expect(text).toContain('only in memory now')
  })
})

describe('DiagnosticsService', () => {
  it('summary reports the log directory, files, and total size including crash.log', async () => {
    const directory = temp()
    writeFileSync(join(directory, CRASH_LOG_FILENAME), 'oops', 'utf8')
    const logger = makeLogger(directory)
    logger.info('hello')
    await logger.flush()

    const service = new DiagnosticsService(logger, directory, () => environment, () => null, () => directory)
    const summary = service.summary()
    expect(summary.directory).toBe(directory)
    expect(summary.files.some((file) => file.name === CRASH_LOG_FILENAME)).toBe(true)
    expect(summary.files.some((file) => file.name === 'ancoderwork.log')).toBe(true)
    expect(summary.totalBytes).toBeGreaterThan(0)
  })

  it('export returns canceled when the save dialog is dismissed', async () => {
    const directory = temp()
    const logger = makeLogger(directory)
    electronMocks.dialog.showSaveDialog.mockResolvedValue({ canceled: true })
    const service = new DiagnosticsService(logger, directory, () => environment, () => null, () => directory)

    const result = await service.export()
    expect(result).toEqual({ ok: false, canceled: true })
  })

  it('export writes the assembled log text to the chosen path', async () => {
    const directory = temp()
    const logger = makeLogger(directory)
    logger.info('exported entry')
    await logger.flush()
    const target = join(directory, 'out.log')
    electronMocks.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: target })
    const service = new DiagnosticsService(logger, directory, () => environment, () => null, () => directory)

    const result = await service.export()
    expect(result).toEqual({ ok: true, path: target })
    expect(readFileSync(target, 'utf8')).toContain('exported entry')
  })

  it('export surfaces a write failure without throwing', async () => {
    const directory = temp()
    const logger = makeLogger(directory)
    // A directory as the "file" target guarantees writeFile fails.
    electronMocks.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: directory })
    const service = new DiagnosticsService(logger, directory, () => environment, () => null, () => directory)

    const result = await service.export()
    expect(result.ok).toBe(false)
    expect((result as { reason: string }).reason).toBeTruthy()
  })

  it('reveal opens the log directory and reports success from shell.openPath', async () => {
    const directory = temp()
    const logger = makeLogger(directory)
    electronMocks.shell.openPath.mockResolvedValue('')
    const service = new DiagnosticsService(logger, directory, () => environment, () => null, () => directory)

    expect(await service.reveal()).toBe(true)
    expect(electronMocks.shell.openPath).toHaveBeenCalledWith(directory)
  })

  it('reveal reports failure when shell.openPath returns an error string', async () => {
    const directory = temp()
    const logger = makeLogger(directory)
    electronMocks.shell.openPath.mockResolvedValue('no such directory')
    const service = new DiagnosticsService(logger, directory, () => environment, () => null, () => directory)

    expect(await service.reveal()).toBe(false)
  })
})
