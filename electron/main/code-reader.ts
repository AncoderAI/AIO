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
type TextEncodingName = 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030' | 'windows-1252'

interface TextEncoding {
  name: TextEncodingName
  bomBytes: number
  unitBytes: 1 | 2
}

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
  encoding: TextEncoding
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

class InvalidTextEncodingError extends Error {}

function textEncoding(prefix: Uint8Array): TextEncoding | undefined {
  if (prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf) {
    return { name: 'utf-8', bomBytes: 3, unitBytes: 1 }
  }
  if (prefix[0] === 0xff && prefix[1] === 0xfe) {
    return { name: 'utf-16le', bomBytes: 2, unitBytes: 2 }
  }
  if (prefix[0] === 0xfe && prefix[1] === 0xff) {
    return { name: 'utf-16be', bomBytes: 2, unitBytes: 2 }
  }
  if (prefix.includes(0)) throw new TypeError('Binary files cannot be viewed as code')
  return undefined
}

function decoder(encoding: TextEncoding): TextDecoder {
  return new TextDecoder(encoding.name, { fatal: true, ignoreBOM: true })
}

function decode(
  textDecoder: TextDecoder,
  bytes?: AllowSharedBufferSource,
  options?: TextDecodeOptions,
): string {
  try {
    return textDecoder.decode(bytes, options)
  } catch (error) {
    throw new InvalidTextEncodingError(error instanceof Error ? error.message : String(error))
  }
}

function validateText(text: string): void {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if ((code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0c && code !== 0x0d)
      || (code >= 0x7f && code <= 0x9f)) {
      throw new TypeError('Binary files with control characters cannot be viewed as code')
    }
  }
}

function codeUnit(bytes: Uint8Array, index: number, encoding: TextEncoding): number {
  if (encoding.unitBytes === 1) return bytes[index]
  return encoding.name === 'utf-16le'
    ? bytes[index] | bytes[index + 1] << 8
    : bytes[index] << 8 | bytes[index + 1]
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
    if (!kind) throw new TypeError('Only repository text files can be viewed')

    const file = await open(authorized.path, 'r')
    try {
      const stat = await file.stat()
      if (!stat.isFile()) throw new TypeError('Code viewer path must be a regular file')
      if (stat.size > MAX_FILE_BYTES) throw new TypeError('Code viewer files are limited to 256 MiB')
      const prefix = await this.readBytes(file, 0, Math.min(SNIFF_BYTES, stat.size))
      const declaredEncoding = textEncoding(prefix)
      const candidates: TextEncoding[] = declaredEncoding ? [declaredEncoding] : [
        { name: 'utf-8', bomBytes: 0, unitBytes: 1 },
        { name: 'gb18030', bomBytes: 0, unitBytes: 1 },
        { name: 'windows-1252', bomBytes: 0, unitBytes: 1 },
      ]
      let selected: { encoding: TextEncoding; index: { totalLines: number; checkpoints: number[] } } | undefined
      for (const encoding of candidates) {
        try {
          selected = { encoding, index: await this.indexLines(file, stat.size, encoding) }
          break
        } catch (error) {
          if (!(error instanceof InvalidTextEncodingError) || declaredEncoding) throw error
        }
      }
      if (!selected) throw new TypeError('The file encoding is not supported')
      const { encoding, index } = selected
      const id = randomUUID()
      const opened: OpenCodeFile = {
        id,
        root: authorized.root,
        path: authorized.path,
        fileName: basename(authorized.path),
        kind,
        file,
        identity: fileIdentity(stat),
        encoding,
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
    const lines = await this.readLines(opened.file, position, start - checkpointLine, count, opened.encoding)
    opened.touchedAt = Date.now()
    return { start, lines }
  }

  async readCodeText(idValue: unknown): Promise<string> {
    const opened = await this.getOpenFile(idValue)
    if (opened.identity.size > MAX_TEXT_BYTES) {
      throw new TypeError('Formatted Markdown and JSON previews are limited to 512 KiB')
    }
    const bytes = await this.readBytes(
      opened.file,
      opened.encoding.bomBytes,
      opened.identity.size - opened.encoding.bomBytes,
    )
    opened.touchedAt = Date.now()
    return decode(decoder(opened.encoding), bytes)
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

  private async indexLines(file: FileHandle, size: number, encoding: TextEncoding): Promise<{ totalLines: number; checkpoints: number[] }> {
    const checkpoints = [encoding.bomBytes]
    const buffer = Buffer.alloc(BUFFER_BYTES)
    const textDecoder = decoder(encoding)
    let position = encoding.bomBytes
    let line = 0
    let pendingCr = false
    while (position < size) {
      const bytesRead = await this.fillBuffer(file, buffer, position, Math.min(buffer.length, size - position))
      if (!bytesRead) break
      validateText(decode(textDecoder, buffer.subarray(0, bytesRead), { stream: position + bytesRead < size }))
      const completeBytes = bytesRead - bytesRead % encoding.unitBytes
      for (let index = 0; index < completeBytes; index += encoding.unitBytes) {
        const unit = codeUnit(buffer, index, encoding)
        const absolute = position + index
        if (pendingCr) {
          if (unit === 0x0a) {
            if (line % INDEX_INTERVAL_LINES === 0) checkpoints[checkpoints.length - 1] = absolute + encoding.unitBytes
            pendingCr = false
            continue
          }
          pendingCr = false
        }
        if (unit === 0x0d || unit === 0x0a) {
          line += 1
          if (line % INDEX_INTERVAL_LINES === 0) checkpoints.push(absolute + encoding.unitBytes)
          pendingCr = unit === 0x0d
        }
      }
      position += bytesRead
    }
    if (position === encoding.bomBytes) validateText(decode(textDecoder))
    const totalLines = size === encoding.bomBytes ? 0 : line + 1
    return { totalLines, checkpoints }
  }

  private async readLines(file: FileHandle, position: number, skip: number, count: number, encoding: TextEncoding): Promise<string[]> {
    const lines: string[] = []
    const bytes: number[] = []
    const buffer = Buffer.alloc(BUFFER_BYTES)
    const lineDecoder = decoder(encoding)
    let cursor = position
    let line = 0
    let pendingCr = false
    let endedWithNewline = false
    let outputBytes = 0
    const finish = (): boolean => {
      if (line >= skip && lines.length < count) {
        if (outputBytes + bytes.length > MAX_PAGE_BYTES && lines.length) return false
        lines.push(decode(lineDecoder, Uint8Array.from(bytes)))
        outputBytes += bytes.length
      }
      bytes.length = 0
      line += 1
      return lines.length < count && outputBytes < MAX_PAGE_BYTES
    }
    for (;;) {
      const bytesRead = await this.fillBuffer(file, buffer, cursor, buffer.length)
      if (!bytesRead) {
        if (bytes.length || line === 0 || endedWithNewline) finish()
        break
      }
      const completeBytes = bytesRead - bytesRead % encoding.unitBytes
      for (let index = 0; index < completeBytes; index += encoding.unitBytes) {
        const unit = codeUnit(buffer, index, encoding)
        if (pendingCr) {
          if (unit === 0x0a) {
            pendingCr = false
            if (lines.length >= count) return lines
            continue
          }
          pendingCr = false
          if (lines.length >= count) return lines
        }
        if (unit === 0x0d || unit === 0x0a) {
          if (!finish()) return lines
          endedWithNewline = true
          pendingCr = unit === 0x0d
          if (unit === 0x0a && lines.length >= count) return lines
        } else {
          for (let offset = 0; offset < encoding.unitBytes; offset += 1) bytes.push(buffer[index + offset])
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
    const bytesRead = await this.fillBuffer(file, bytes, position, length)
    return bytes.subarray(0, bytesRead)
  }

  private async fillBuffer(file: FileHandle, buffer: Buffer, position: number, length: number): Promise<number> {
    let offset = 0
    while (offset < length) {
      const result = await file.read(buffer, offset, length - offset, position + offset)
      if (!result.bytesRead) break
      offset += result.bytesRead
    }
    return offset
  }
}
