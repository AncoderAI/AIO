import { createReadStream, type Stats } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { BOT_INTRO, isAioBotPrompt, visibleHeadlessPrompt } from '../../../src/lib/headlessPrompt'
import { isRecord } from '../validation'
import type { SessionServiceOptions } from '../sessions'
import type { SessionCatalogIo } from './catalog'
import {
  createBranchSummaryTranscriptReader,
  createBucketedCatalogIo,
  createBucketedMetadataParser,
  isBucketedSessionPath,
  timestampFromBucketedSessionName,
} from './bucketed'
import {
  createIncrementalMetadataReader,
  nodeMetadataReaderIo,
  type SessionMetadataReader,
  type SessionMetadataReaderIo,
} from './metadata'
import { compactText, textFromContent, type TranscriptFileReader } from './transcript'

/**
 * OMP session JSONL v3 layout under `~/.omp/agent/sessions/<bucket>/`:
 * - Line 1 is a fixed-width 256-byte title slot (`{"type":"title",...,"pad":"..."}`)
 *   that OMP REWRITES IN PLACE, keeping the byte length constant.
 * - Line 2 is the `{"type":"session","version":3,...}` header; everything after
 *   it is append-only entries with `id`/`parentId` forming a branch tree.
 * - File names are `<ISO timestamp with dashes>_<uuid>.jsonl`; ordering derives
 *   from the name prefix, not UUIDv7 bits.
 *
 * Everything except the title slot and the display-name and `model_change`
 * record shapes is shared with pi through `./bucketed`.
 */
export const OMP_TITLE_SLOT_BYTES = 256

export function ompSessionRoot(): string {
  return join(homedir(), '.omp', 'agent', 'sessions')
}

export const ompTimestampFromSessionName = timestampFromBucketedSessionName

export function createOmpCatalogIo(): SessionCatalogIo {
  return createBucketedCatalogIo()
}

export const isOmpSessionPath = isBucketedSessionPath

const ompMetadataParser = createBucketedMetadataParser((state, value) => {
  if (value.type === 'model_change' && typeof value.model === 'string') {
    // OMP records `model` as a single `provider/id` string; a `role` other
    // than the default selects a task-specific model, not the session model.
    if (value.role === undefined || value.role === 'default') {
      const separator = value.model.indexOf('/')
      state.provider = separator > 0 ? value.model.slice(0, separator) : undefined
      state.model = separator > 0 ? value.model.slice(separator + 1) : value.model
    }
  } else if ((value.type === 'title_change' || value.type === 'title') && typeof value.title === 'string') {
    state.displayName = value.title
  }
})

async function readOmpTitleSlot(io: SessionMetadataReaderIo, filePath: string): Promise<string | undefined> {
  const stream = io.openStream(filePath, 0, OMP_TITLE_SLOT_BYTES - 1)
  const chunks: Buffer[] = []
  try {
    for await (const chunk of stream) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk as Buffer)
  } finally {
    stream.destroy()
  }
  const slot = Buffer.concat(chunks)
  const newline = slot.indexOf(0x0a)
  if (newline < 0) return undefined
  let value: unknown
  try { value = JSON.parse(slot.toString('utf8', 0, newline)) } catch { return undefined }
  if (!isRecord(value) || value.type !== 'title' || typeof value.title !== 'string' || !value.title.trim()) return undefined
  return value.title
}

/**
 * OMP metadata reader: the append-only tail (everything after the 256-byte
 * title slot) reuses the shared incremental machinery, while the slot itself
 * is re-read on every snapshot because OMP rewrites it in place without
 * changing the file size of the parsed range.
 */
export function createOmpSessionMetadataReader(io: SessionMetadataReaderIo = nodeMetadataReaderIo): SessionMetadataReader {
  const readTail = createIncrementalMetadataReader(ompMetadataParser, io, OMP_TITLE_SLOT_BYTES)
  return async (filePath, knownStat) => {
    const [metadata, title] = await Promise.all([readTail(filePath, knownStat), readOmpTitleSlot(io, filePath)])
    if (title !== undefined) metadata.title = compactText(title, 100)
    return metadata
  }
}

function ompProjectCatalogIo(projectPath: string): SessionCatalogIo {
  const key = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
  const project = key(projectPath)
  const encoded = project.replace(/[:\\/]/g, '-')
  const current = `--${encoded.replace(/^-+|-+$/g, '')}--`
  // Older buckets replace separators without wrapping the result.
  return createBucketedCatalogIo((name) => {
    const bucket = key(name)
    return bucket === current || bucket === encoded
      || (bucket.length === 112 && current.startsWith(bucket.slice(0, -2)))
  })
}

async function readOmpHeaderSummary(filePath: string, fileStat: Stats) {
  const stream = createReadStream(filePath, { end: 32 * 1024 - 1, highWaterMark: 512 })
  const chunks: Buffer[] = []
  let newlineCount = 0
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    chunks.push(buffer)
    for (const byte of buffer) if (byte === 0x0a) newlineCount += 1
    if (newlineCount >= 2) break
  }
  const [first, second] = Buffer.concat(chunks).toString('utf8').split('\n', 3)
  const state = ompMetadataParser.createAccumulator(filePath, fileStat)
  ompMetadataParser.ingestLine(state, first)
  if (!state.projectPath && second) ompMetadataParser.ingestLine(state, second)
  const summary = ompMetadataParser.snapshot(state, filePath, fileStat.mtime.toISOString())
  const { preview: _preview, ...record } = summary
  const { lastUserMessageAt: _lastUserMessageAt, ...summaryFields } = record
  return {
    summary: { ...summaryFields, status: 'idle' as const, updatedAt: fileStat.mtime.toISOString() },
    explicitTitle: Boolean(state.displayName?.trim()),
  }
}

const OMP_SUMMARY_PREFIX_BYTES = 64 * 1024
// A Bot bootstrap or a custom metadata record can push the first prompt past
// the prefix. Extend past it only when the prefix holds neither a title nor a
// prompt, and never read past this cap: a catalog row must stay bounded.
const OMP_SUMMARY_LIMIT_BYTES = 1024 * 1024
const OMP_SUMMARY_CHUNK_BYTES = 32 * 1024

interface OmpSummaryFields {
  title: string
  firstPrompt: string
  lastUserInput: string
  bot: boolean
}

function ompSummaryIngest(fields: OmpSummaryFields) {
  return (line: string, max: number) => {
    if (!line) return
    let entry: unknown
    try {
      entry = JSON.parse(line)
    } catch {
      return
    }
    if (!isRecord(entry)) return
    if (entry.type === 'title_change' && typeof entry.title === 'string')
      fields.title = entry.title.trim()
    if (
      entry.type !== 'message' ||
      !isRecord(entry.message) ||
      entry.message.role !== 'user'
    )
      return
    // The bundled Bot instructions can exceed the normal 4096-character message limit.
    const raw = textFromContent(entry.message.content, max)
    const prompt = visibleHeadlessPrompt(raw).trim()
    if (!prompt) return
    if (!fields.firstPrompt) {
      fields.firstPrompt = prompt
      fields.bot = isAioBotPrompt(raw)
    }
    fields.lastUserInput = prompt.slice(0, 4096)
  }
}

// A custom metadata record can precede the first prompt. Parse complete lines
// from a capped prefix so catalog rows never scan the entire transcript.
async function readOmpSummary(
  filePath: string,
  fileStat: Stats | undefined,
  history: boolean,
) {
  if (!fileStat) throw new Error('Session summary requires a file stat')
  const { summary: header, explicitTitle } = await readOmpHeaderSummary(
    filePath,
    fileStat,
  )
  if (explicitTitle) return header

  const fields: OmpSummaryFields = {
    title: '',
    firstPrompt: '',
    lastUserInput: '',
    bot: false,
  }
  const ingest = ompSummaryIngest(fields)

  const chunks: Buffer[] = []
  for await (const chunk of createReadStream(filePath, {
    end: OMP_SUMMARY_PREFIX_BYTES - 1,
  }))
    chunks.push(chunk)
  const bytes = Buffer.concat(chunks)
  const ended = fileStat.size <= bytes.length
  // Keep the bytes after the last newline: a JSONL line and the multi-byte
  // characters inside it can straddle the prefix boundary, and re-decoding the
  // raw tail with the continuation chunk preserves the exact character.
  const complete = ended ? bytes.length : bytes.lastIndexOf(0x0a) + 1
  for (const line of bytes.toString('utf8', 0, complete).split('\n'))
    ingest(line, OMP_SUMMARY_PREFIX_BYTES)

  const limit = Math.min(fileStat.size, OMP_SUMMARY_LIMIT_BYTES)
  if (!ended && !fields.title && !fields.firstPrompt) {
    const decoder = new StringDecoder('utf8')
    let pending = decoder.write(bytes.subarray(complete))
    const chunk = Buffer.allocUnsafe(OMP_SUMMARY_CHUNK_BYTES)
    const file = await open(filePath, 'r')
    try {
      let offset = bytes.length
      while (offset < limit && !fields.title && !fields.firstPrompt) {
        const { bytesRead } = await file.read(
          chunk,
          0,
          Math.min(chunk.length, limit - offset),
          offset,
        )
        if (!bytesRead) break
        offset += bytesRead
        const lines = (
          pending + decoder.write(chunk.subarray(0, bytesRead))
        ).split('\n')
        pending = offset >= fileStat.size ? '' : lines.pop() ?? ''
        for (const line of lines) ingest(line, OMP_SUMMARY_LIMIT_BYTES)
      }
    } finally {
      await file.close()
    }
  }
  return {
    ...header,
    title: compactText(fields.title || fields.firstPrompt, 100) || header.title,
    ...(history && fields.lastUserInput
      ? { lastUserInput: fields.lastUserInput }
      : {}),
    ...(history && fields.bot ? { preview: BOT_INTRO } : {}),
  }
}

const readOmpSessionSummary: SessionMetadataReader = (path, stat) =>
  readOmpSummary(path, stat, false)
export const readOmpHistorySummary: SessionMetadataReader = (path, stat) =>
  readOmpSummary(path, stat, true)

export const readOmpTranscript: TranscriptFileReader = createBranchSummaryTranscriptReader()

/**
 * Fully wired SessionService options for an OMP session root. Construct the
 * service with a null CLI path: OMP has no `prime-agent list` live overlay.
 */
export function ompSessionServiceOptions(sessionRoot = ompSessionRoot()): SessionServiceOptions {
  return {
    harness: 'omp',
    sessionRoot,
    catalogIo: createOmpCatalogIo(),
    catalogNameTimestamp: ompTimestampFromSessionName,
    metadataReader: createOmpSessionMetadataReader(),
    projectCatalogIo: ompProjectCatalogIo,
    summaryReader: readOmpSessionSummary,
    transcriptReader: readOmpTranscript,
    isSessionPathAuthorized: isOmpSessionPath,
    // Session files sit one bucket directory below the root; bounded one-level
    // watchers keep catalog refresh behavior identical across platforms.
    recursiveWatch: true,
  }
}
