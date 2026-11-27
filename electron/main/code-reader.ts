import { randomUUID } from 'node:crypto'
import { open, stat, type FileHandle } from 'node:fs/promises'
import { basename } from 'node:path'

import { codeFileKind } from '../../src/lib/code-file-kind'
import type { CodeFileHandle, CodeFileKind, CodeLinePage } from '../../src/types/api'
import { requireId, requireInteger, requireString } from './validation'

const MAX_OPEN_FILES = 8
const MAX_FILE_BYTES = 256 * 1024 * 1024
const MAX_TEXT_BYTES = 512 * 1024
const MAX_LINES_PER_READ = 2_000
const MAX_PAGE_BYTES = 256 * 1024
const MAX_LINE_BYTES = 256 * 1024
const INDEX_INTERVAL_LINES = 4_096
const BUFFER_BYTES = 64 * 1024
const SNIFF_BYTES = 8 * 1024
const UTF8 = new TextDecoder('utf-8', { fatal: true })

interface FileIdentity {
  size: number
  mtimeMs: number
  device: string
  inode: string
}

interface OpenCodeFile {
  id: string
  root: string
  path: string
  fileName: string
  kind: CodeFileKind
  file: FileHandle
  identity: FileIdentity
  totalLines: number
  checkpoints: number[]
  touchedAt: number
}

export type CodePathAuthorizer = (root: string, path: string) => Promise<{ root: string; path: string }>

function fileIdentity(stat: Awaited<ReturnType<FileHandle['stat']>>): FileIdentity {
  return {
    size: Number(stat.size),
    mtimeMs: Number(stat.mtimeMs),
    device: String(stat.dev),
    inode: String(stat.ino),
  }
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.size === right.size && left.mtimeMs === right.mtimeMs
    && left.device === right.device && left.inode === right.inode
}

function containsNul(bytes: Uint8Array): boolean {
  return bytes.includes(0)
}

/** Owns bounded read-only handles and sparse line indexes for project files. */
export class CodeReaderService {
  private readonly files = new Map<string, OpenCodeFile>()

  constructor(private readonly authorize: CodePathAuthorizer) {}

  async openCodeFile(rootValue: unknown, pathValue: unknown): Promise<CodeFileHandle> {
    const rootInput = requireString(rootValue, 'project root', { min: 1, max: 4_096 })
    const pathInput = requireString(pathValue, 'code file path', { min: 1, max: 4_096 })
    const authorized = await this.authorize(rootInput, pathInput)
    const kind = codeFileKind(authorized.path)
    if (!kind) throw new TypeError('Only source code, Markdown, and JSON files can be viewed')

    const file = await open(authorized.path, 'r')
    try {
      const stat = await file.stat()
      if (!stat.isFile()) throw new TypeError('Code viewer path must be a regular file')
      if (stat.size > MAX_FILE_BYTES) throw new TypeError('Code viewer files are limited to 256 MiB')
      const prefix = Buffer.alloc(Math.min(SNIFF_BYTES, stat.size))
      if (prefix.length) await file.read(prefix, 0, prefix.length, 0)
      if (containsNul(prefix)) throw new TypeError('Binary files cannot be viewed as code')
      new TextDecoder('utf-8', { fatal: true }).decode(prefix, { stream: stat.size > prefix.length })

      const index = await this.indexLines(file, stat.size)
      const id = randomUUID()
      const opened: OpenCodeFile = {
        id,
        root: authorized.root,
        path: authorized.path,
        fileName: basename(authorized.path),
        kind,
        file,
        identity: fileIdentity(stat),
        totalLines: index.totalLines,
        checkpoints: index.checkpoints,
        touchedAt: Date.now(),
      }
      await this.makeRoom()
      this.files.set(id, opened)
      return {
        id,
        fileName: opened.fileName,
        byteLength: stat.size,
        totalLines: opened.totalLines,
        kind,
      }
    } catch (error) {
      await file.close().catch(() => undefined)
      throw error
    }
  }

  async readCodeLines(idValue: unknown, startValue: unknown, countValue: unknown): Promise<CodeLinePage> {
    const opened = await this.getOpenFile(idValue)
    const start = requireInteger(startValue, 'start line', 0, Math.max(opened.totalLines, 0))
    const count = requireInteger(countValue, 'line count', 1, MAX_LINES_PER_READ)
    if (start >= opened.totalLines) return { start, lines: [] }

    const checkpointIndex = Math.floor(start / INDEX_INTERVAL_LINES)
    const checkpointLine = checkpointIndex * INDEX_INTERVAL_LINES
    const position = opened.checkpoints[checkpointIndex] ?? 0
    const lines = await this.readLines(opened.file, position, start - checkpointLine, count)
    opened.touchedAt = Date.now()
    return { start, lines }
  }

  async readCodeText(idValue: unknown): Promise<string> {
    const opened = await this.getOpenFile(idValue)
    if (opened.identity.size > MAX_TEXT_BYTES) {
      throw new TypeError('Formatted Markdown and JSON previews are limited to 512 KiB')
    }
    const bytes = await this.readBytes(opened.file, 0, opened.identity.size)
    opened.touchedAt = Date.now()
    return UTF8.decode(bytes)
  }

  async closeCodeFile(idValue: unknown): Promise<void> {
    const id = requireId(idValue, 'code file id')
    const opened = this.files.get(id)
    if (!opened) return
    this.files.delete(id)
    await opened.file.close().catch(() => undefined)
  }

  async closeAll(): Promise<void> {
    const opened = [...this.files.values()]
    this.files.clear()
    await Promise.all(opened.map(({ file }) => file.close().catch(() => undefined)))
  }

  async closeForRoots(roots: readonly string[]): Promise<void> {
    const ids = [...this.files.values()]
      .filter((opened) => roots.includes(opened.root))
      .map(({ id }) => id)
    await Promise.all(ids.map((id) => this.closeCodeFile(id)))
  }

  private async getOpenFile(idValue: unknown): Promise<OpenCodeFile> {
    const id = requireId(idValue, 'code file id')
    const opened = this.files.get(id)
    if (!opened) throw new Error('Code file is not open')
    const [identity, pathIdentity] = await Promise.all([
      opened.file.stat().then(fileIdentity),
      stat(opened.path).then(fileIdentity).catch(() => undefined),
    ])
    if (!sameIdentity(opened.identity, identity) || !pathIdentity || !sameIdentity(opened.identity, pathIdentity)) {
      await this.closeCodeFile(id)
      throw new Error('Code file changed on disk; reopen it to continue')
    }
    return opened
  }

  private async makeRoom(): Promise<void> {
    if (this.files.size < MAX_OPEN_FILES) return
    const oldest = [...this.files.values()].sort((left, right) => left.touchedAt - right.touchedAt)[0]
    if (oldest) await this.closeCodeFile(oldest.id)
  }

  private async indexLines(file: FileHandle, size: number): Promise<{ totalLines: number; checkpoints: number[] }> {
    const checkpoints = [0]
    const buffer = Buffer.alloc(BUFFER_BYTES)
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let position = 0
    let line = 0
    let pendingCr = false
    while (position < size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - position), position)
      if (!bytesRead) break
      decoder.decode(buffer.subarray(0, bytesRead), { stream: position + bytesRead < size })
      for (let index = 0; index < bytesRead; index += 1) {
        const byte = buffer[index]
        const absolute = position + index
        if (pendingCr) {
          if (byte === 0x0a) {
            if (line % INDEX_INTERVAL_LINES === 0) checkpoints[checkpoints.length - 1] = absolute + 1
            pendingCr = false
            continue
          }
          pendingCr = false
        }
        if (byte === 0x0d || byte === 0x0a) {
          line += 1
          if (line % INDEX_INTERVAL_LINES === 0) checkpoints.push(absolute + 1)
          pendingCr = byte === 0x0d
        }
      }
      position += bytesRead
    }
    const totalLines = size === 0 ? 0 : line + 1
    return { totalLines, checkpoints }
  }

  private async readLines(file: FileHandle, position: number, skip: number, count: number): Promise<string[]> {
    const lines: string[] = []
    const bytes: number[] = []
    const buffer = Buffer.alloc(BUFFER_BYTES)
    let cursor = position
    let line = 0
    let pendingCr = false
    let endedWithNewline = false
    let outputBytes = 0
    const finish = (): boolean => {
      if (line >= skip && lines.length < count) {
        if (outputBytes + bytes.length > MAX_PAGE_BYTES && lines.length) return false
        lines.push(UTF8.decode(Uint8Array.from(bytes)))
        outputBytes += bytes.length
      }
      bytes.length = 0
      line += 1
      return lines.length < count && outputBytes < MAX_PAGE_BYTES
    }
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, cursor)
      if (!bytesRead) {
        if (bytes.length || line === 0 || endedWithNewline) finish()
        break
      }
      for (let index = 0; index < bytesRead; index += 1) {
        const byte = buffer[index]
        if (pendingCr) {
          if (byte === 0x0a) {
            pendingCr = false
            if (lines.length >= count) return lines
            continue
          }
          pendingCr = false
          if (lines.length >= count) return lines
        }
        if (byte === 0x0d || byte === 0x0a) {
          if (!finish()) return lines
          endedWithNewline = true
          pendingCr = byte === 0x0d
          if (byte === 0x0a && lines.length >= count) return lines
        } else {
          bytes.push(byte)
          endedWithNewline = false
          if (bytes.length > MAX_LINE_BYTES) throw new TypeError('Individual code lines are limited to 256 KiB')
        }
      }
      cursor += bytesRead
    }
    return lines.slice(0, count)
  }

  private async readBytes(file: FileHandle, position: number, length: number): Promise<Buffer> {
    const bytes = Buffer.alloc(length)
    let offset = 0
    while (offset < length) {
      const result = await file.read(bytes, offset, length - offset, position + offset)
      if (!result.bytesRead) break
      offset += result.bytesRead
    }
    return bytes.subarray(0, offset)
  }
}
