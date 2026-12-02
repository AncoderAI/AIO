import { dialog, shell, type BrowserWindow } from 'electron'
import { statSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { DiagnosticsExportResult, DiagnosticsSummary } from '../../shared/types/api'
import { errorMessage } from './validation'
import type { AppLogger, LogRecord } from './logging'

/** Everything a maintainer needs at the top of an exported log before reading a single line of the timeline. */
export interface DiagnosticsEnvironment {
  appVersion: string
  platform: NodeJS.Platform
  arch: string
  electronVersion: string
  nodeVersion: string
  chromeVersion: string
  isPackaged: boolean
  locale: string
  /** Empty when no omp executable was detected. */
  ompExecutablePath: string
}

export type { DiagnosticsExportResult, DiagnosticsSummary }

export const CRASH_LOG_FILENAME = 'crash.log'
const MAX_EXPORT_BYTES = 8 * 1024 * 1024
const TRUNCATION_NOTICE = '[older entries truncated]'

function environmentBlock(environment: DiagnosticsEnvironment): string {
  return [
    'AncoderWork diagnostics export',
    `generated: ${new Date().toISOString()}`,
    `version: ${environment.appVersion}`,
    `packaged: ${environment.isPackaged}`,
    `platform: ${environment.platform} (${environment.arch})`,
    `electron: ${environment.electronVersion}`,
    `node: ${environment.nodeVersion}`,
    `chrome: ${environment.chromeVersion}`,
    `locale: ${environment.locale}`,
    `omp executable: ${environment.ompExecutablePath || '(not detected)'}`,
  ].join('\n')
}

function formatRecordForExport(record: LogRecord): string {
  const base = `[${record.ts}] ${record.level.toUpperCase()} ${record.scope}: ${record.message}`
  return record.detail ? `${base} ${record.detail}` : base
}

async function readFileIfExists(path: string): Promise<string | null> {
  try { return await readFile(path, 'utf8') } catch { return null }
}

/** Keeps the most recent `maxBytes` of `value` without splitting a multi-byte UTF-8 sequence. */
function takeTailUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const buf = Buffer.from(value, 'utf8')
  if (buf.length <= maxBytes) return value
  let start = buf.length - maxBytes
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1
  return buf.subarray(start).toString('utf8')
}

/**
 * Assembles the exported log text: an always-intact environment header,
 * followed by crash.log (if any) and rotated logs oldest-to-newest. Falls
 * back to the in-memory tail only when every on-disk file was unreadable, so
 * the export is never empty just because a file happened to be missing.
 */
export async function buildDiagnosticsExport(options: {
  logger: AppLogger
  logsDirectory: string
  environment: DiagnosticsEnvironment
}): Promise<string> {
  await options.logger.flush()
  const header = environmentBlock(options.environment)
  const bodyParts: string[] = []
  const crashLog = await readFileIfExists(join(options.logsDirectory, CRASH_LOG_FILENAME))
  if (crashLog) bodyParts.push(`--- ${CRASH_LOG_FILENAME} ---\n${crashLog.trimEnd()}`)
  let readAnyLogFile = false
  for (const file of options.logger.files()) {
    const content = await readFileIfExists(file.path)
    if (content === null) continue
    readAnyLogFile = true
    bodyParts.push(`--- ${basename(file.path)} ---\n${content.trimEnd()}`)
  }
  if (!readAnyLogFile) {
    const fallback = options.logger.recentRecords().map(formatRecordForExport).join('\n')
    if (fallback) bodyParts.push(`--- in-memory tail (log files were unreadable) ---\n${fallback}`)
  }
  let body = bodyParts.join('\n\n')
  const headerBytes = Buffer.byteLength(header, 'utf8') + 2
  const noticeBytes = Buffer.byteLength(TRUNCATION_NOTICE, 'utf8') + 2
  const bodyBudget = MAX_EXPORT_BYTES - headerBytes - noticeBytes
  const bodyBytes = Buffer.byteLength(body, 'utf8')
  const truncated = bodyBytes > Math.max(bodyBudget, 0)
  if (truncated) body = takeTailUtf8(body, Math.max(bodyBudget, 0))
  return [header, truncated ? TRUNCATION_NOTICE : null, body].filter((part): part is string => Boolean(part)).join('\n\n')
}

function timestampForFilename(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** Save-dialog-gated export plus a "reveal in file manager" affordance. Never throws across IPC; every outcome is a return value. */
export class DiagnosticsService {
  constructor(
    private readonly logger: AppLogger,
    private readonly directory: string,
    private readonly environment: () => DiagnosticsEnvironment,
    private readonly windowProvider: () => BrowserWindow | null,
    private readonly defaultExportDirectory: () => string,
  ) {}

  summary(): DiagnosticsSummary {
    const files = this.logger.files().map(({ path, bytes }) => ({ name: basename(path), bytes }))
    let crashBytes = 0
    try { crashBytes = statSync(join(this.directory, CRASH_LOG_FILENAME)).size } catch { crashBytes = 0 }
    if (crashBytes > 0) files.unshift({ name: CRASH_LOG_FILENAME, bytes: crashBytes })
    return { directory: this.directory, files, totalBytes: files.reduce((total, file) => total + file.bytes, 0) }
  }

  /** Opens the log directory itself; never accepts a renderer-supplied path. */
  async reveal(): Promise<boolean> {
    try { return (await shell.openPath(this.directory)) === '' } catch { return false }
  }

  async export(): Promise<DiagnosticsExportResult> {
    const environment = this.environment()
    const defaultPath = join(this.defaultExportDirectory(), `AncoderWork-diagnostics-${environment.appVersion}-${timestampForFilename()}.log`)
    const dialogOptions = { title: 'Export AncoderWork diagnostics log', defaultPath, filters: [{ name: 'Log', extensions: ['log', 'txt'] }] }
    const parent = this.windowProvider()
    const result = parent
      ? await dialog.showSaveDialog(parent, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions)
    if (result.canceled || !result.filePath) return { ok: false, canceled: true }
    try {
      const content = await buildDiagnosticsExport({ logger: this.logger, logsDirectory: this.directory, environment })
      await writeFile(result.filePath, content, 'utf8')
      return { ok: true, path: result.filePath }
    } catch (error) {
      return { ok: false, reason: errorMessage(error) }
    }
  }
}
