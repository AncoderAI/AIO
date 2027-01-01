import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { MAX_TRACE_BYTES, MAX_TRACE_LINES, MAX_TRACE_LINE_LENGTH, summarizeTrace, validateTraceFiles, type TraceFileSelectionError, type TraceSummary } from '@/lib/trace-summary'
import {
  buildWikiSnapshot,
  validateWikiFiles,
  WIKI_MAX_FILES,
  WIKI_MAX_FILE_BYTES,
  WIKI_MAX_QUERY_LENGTH,
  WIKI_MAX_TOTAL_BYTES,
  type WikiFileSelectionError,
  type WikiSnapshot,
} from '@/lib/wiki-search'

type ReadError = 'read'
type WikiError = WikiFileSelectionError | ReadError
type TraceError = TraceFileSelectionError | ReadError

async function readUtf8File(file: File) {
  const buffer = await file.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  return { text, size: bytes.byteLength }
}

function wikiErrorText(error: WikiError, zh: boolean) {
  if (zh) {
    if (error === 'read') return '无法读取所选 Markdown 快照（请检查 UTF-8 编码与文件限制）。内容不会上传、保存或写入日志。'
    if (error === 'type') return '仅支持 .md 与 .markdown 文件。'
    if (error === 'size') return `单个 Markdown 文件不能超过 ${WIKI_MAX_FILE_BYTES / 1024} KiB。`
    if (error === 'total') return `所选 Markdown 文件总计不能超过 ${WIKI_MAX_TOTAL_BYTES / 1024 / 1024} MiB。`
    return `请选择 1 到 ${WIKI_MAX_FILES} 个 Markdown 文件（.md 或 .markdown）。`
  }
  if (error === 'read') return 'Could not read the selected Markdown snapshot (check UTF-8 encoding and file limits). Nothing was uploaded, saved or logged.'
  if (error === 'type') return 'Only .md and .markdown files are supported.'
  if (error === 'size') return `Each Markdown file must be ${WIKI_MAX_FILE_BYTES / 1024} KiB or smaller.`
  if (error === 'total') return `Selected Markdown files must total ${WIKI_MAX_TOTAL_BYTES / 1024 / 1024} MiB or less.`
  return `Choose 1 to ${WIKI_MAX_FILES} Markdown files (.md or .markdown).`
}

function traceErrorText(error: TraceError, zh: boolean) {
  if (zh) {
    if (error === 'read') return '无法解析所选 JSONL 文件（请检查 UTF-8 编码、行数与行长限制）。原始行不会显示、上传、保存或写入日志。'
    if (error === 'type') return '仅支持 .jsonl 文件。'
    if (error === 'size') return `JSONL 文件不能超过 ${MAX_TRACE_BYTES / 1024} KiB。`
    return '请选择一个 .jsonl 文件。'
  }
  if (error === 'read') return 'Could not parse the selected JSONL file (check UTF-8 encoding, line count and line length limits). Raw lines were not displayed, uploaded, saved or logged.'
  if (error === 'type') return 'Only .jsonl files are supported.'
  if (error === 'size') return `The JSONL file must be ${MAX_TRACE_BYTES / 1024} KiB or smaller.`
  return 'Choose exactly one .jsonl file.'
}

export function WikiSearchPanel({ zh }: { zh: boolean }) {
  const [snapshot, setSnapshot] = useState<WikiSnapshot | null>(null)
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<'idle' | 'reading' | 'ready' | 'error'>('idle')
  const [error, setError] = useState<WikiError | null>(null)
  const token = useRef(0)

  useEffect(() => () => { token.current++ }, [])

  const results = useMemo(() => {
    if (!snapshot || !query.trim()) return []
    try {
      return snapshot.search(query)
    } catch {
      return []
    }
  }, [snapshot, query])

  async function chooseFiles(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget
    const files = Array.from(input.files ?? [])
    input.value = ''
    const current = ++token.current
    setSnapshot(null)
    setQuery('')
    setError(null)
    if (!files.length) {
      setStatus('idle')
      return
    }
    const invalid = validateWikiFiles(files)
    if (invalid) {
      setStatus('error')
      setError(invalid)
      return
    }
    setStatus('reading')
    try {
      const loaded = await Promise.all(files.map(async file => {
        const result = await readUtf8File(file)
        if (result.size > WIKI_MAX_FILE_BYTES) throw new RangeError('Wiki file too large')
        return { name: file.name, content: result.text, size: result.size }
      }))
      if (current !== token.current) return
      const total = loaded.reduce((sum, file) => sum + file.size, 0)
      if (total > WIKI_MAX_TOTAL_BYTES) {
        setStatus('error')
        setError('total')
        return
      }
      const next = buildWikiSnapshot(loaded.map(({ name, content }) => ({ name, content })))
      setSnapshot(next)
      setStatus('ready')
    } catch {
      if (current !== token.current) return
      setSnapshot(null)
      setStatus('error')
      setError('read')
    }
  }

  return (
    <section className="wiki-snapshot" aria-label={zh ? 'Wiki 本次导入快照检索' : 'Wiki imported snapshot search'}>
      <h4>{zh ? 'Wiki 检索（本次导入快照）' : 'Wiki search (imported snapshot)'}</h4>
      <p>{zh
        ? `仅处理手动选择的本地 Markdown 文件（最多 ${WIKI_MAX_FILES} 个，单个 ${WIKI_MAX_FILE_BYTES / 1024} KiB，总计 ${WIKI_MAX_TOTAL_BYTES / 1024 / 1024} MiB），只在当前面板内存中检索，不读取项目磁盘，不上传、不持久化、不传递文件路径或执行命令。`
        : `Reads only manually chosen local Markdown files (up to ${WIKI_MAX_FILES} files, ${WIKI_MAX_FILE_BYTES / 1024} KiB each, ${WIKI_MAX_TOTAL_BYTES / 1024 / 1024} MiB total) in this panel's memory only. No project disk access, upload, persistence, file paths or command execution.`}</p>
      <label>
        {zh ? '选择 Markdown 文件' : 'Choose Markdown files'}
        <input type="file" accept=".md,.markdown,text/markdown" multiple onChange={event => void chooseFiles(event)}/>
      </label>
      {status === 'reading' && <p role="status">{zh ? '正在读取本次导入快照…' : 'Reading this imported snapshot…'}</p>}
      {status === 'error' && error && <p role="alert">{wikiErrorText(error, zh)}</p>}
      {snapshot && (
        <div>
          <p role="status">{zh
            ? `本次导入快照：${snapshot.fileCount} 个 Markdown 文件。仅搜索当前面板内存中的本次快照，不读取项目磁盘，不上传也不持久化。`
            : `Imported snapshot for this session: ${snapshot.fileCount} Markdown files. Searches only this in-memory snapshot for the current panel; no project disk reads, uploads or persistence.`}</p>
          <label>
            {zh ? '搜索标题与正文（中英文）' : 'Search titles and text (Chinese/English)'}
            <input className="wiki-search-input" type="search" value={query} maxLength={WIKI_MAX_QUERY_LENGTH}
              onChange={event => setQuery(event.target.value)}/>
          </label>
          {query.trim() && results.length === 0 && <p>{zh ? '没有匹配结果' : 'No matching results'}</p>}
          <ul className="wiki-results">
            {results.map(result => (
              <li key={result.id}>
                <strong>{result.title}</strong>
                <p>{result.snippet}</p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

export function TraceSummaryPanel({ zh }: { zh: boolean }) {
  const [summary, setSummary] = useState<TraceSummary | null>(null)
  const [status, setStatus] = useState<'idle' | 'reading' | 'ready' | 'error'>('idle')
  const [error, setError] = useState<TraceError | null>(null)
  const token = useRef(0)

  useEffect(() => () => { token.current++ }, [])

  async function chooseFile(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget
    const files = Array.from(input.files ?? [])
    input.value = ''
    const current = ++token.current
    setSummary(null)
    setError(null)
    if (!files.length) {
      setStatus('idle')
      return
    }
    const invalid = validateTraceFiles(files)
    if (invalid) {
      setStatus('error')
      setError(invalid)
      return
    }
    setStatus('reading')
    try {
      const buffer = await files[0].arrayBuffer()
      if (current !== token.current) return
      const bytes = new Uint8Array(buffer)
      if (bytes.byteLength > MAX_TRACE_BYTES) {
        setStatus('error')
        setError('size')
        return
      }
      const next = summarizeTrace(bytes)
      setSummary(next)
      setStatus('ready')
    } catch {
      if (current !== token.current) return
      setSummary(null)
      setStatus('error')
      setError('read')
    }
  }

  return (
    <section className="trace-summary" aria-label={zh ? 'Trace JSONL 摘要' : 'Trace JSONL summary'}>
      <h4>{zh ? 'Trace 摘要（本地 JSONL）' : 'Trace summary (local JSONL)'}</h4>
      <p>{zh
        ? `仅处理手动选择的单个 .jsonl 文件（最多 ${MAX_TRACE_BYTES / 1024} KiB、${MAX_TRACE_LINES} 行、每行 ${MAX_TRACE_LINE_LENGTH} 字符），只在当前面板内存中解析，不上传、不持久化、不读取项目磁盘、不传递文件路径或执行命令。仅显示统计计数，不显示或记录日志原文。`
        : `Reads only one manually chosen .jsonl file (up to ${MAX_TRACE_BYTES / 1024} KiB, ${MAX_TRACE_LINES} lines, ${MAX_TRACE_LINE_LENGTH} characters per line) in this panel's memory only. No upload, persistence, project disk access, file paths or command execution. Shows counts only and never displays or logs raw line text.`}</p>
      <p>{zh
        ? '支持边界：向导 step/error 事件，以及 Claude Code assistant 的 message.usage（输入、输出与缓存令牌）。重复的 Claude Code 消息 ID 只计一次。其他 JSON 对象类型计入不支持；损坏或超长行计入损坏。'
        : 'Supported boundary: guide step/error events plus Claude Code assistant message.usage (input, output and cache tokens). Duplicate Claude Code message IDs are counted once. Other JSON object types count as unsupported; damaged or oversized lines count as malformed.'}</p>
      <label>
        {zh ? '选择 JSONL 文件' : 'Choose a JSONL file'}
        <input type="file" accept=".jsonl,application/x-ndjson" onChange={event => void chooseFile(event)}/>
      </label>
      {status === 'reading' && <p role="status">{zh ? '正在解析本地 JSONL…' : 'Parsing the local JSONL file…'}</p>}
      {status === 'error' && error && <p role="alert">{traceErrorText(error, zh)}</p>}
      {summary && (
        <ul className="trace-summary__stats">
          {([
            ['steps', zh ? '步骤' : 'Steps', summary.steps],
            ['errors', zh ? '错误' : 'Errors', summary.errors],
            ['known-tokens', zh ? '已知用量（令牌）' : 'Known usage (tokens)', summary.knownTokens],
            ['unknown-usage', zh ? '未知用量' : 'Unknown usage', summary.unknownUsage],
            ['malformed', zh ? '损坏行' : 'Malformed lines', summary.malformedLines],
            ['unsupported', zh ? '不支持行' : 'Unsupported lines', summary.unsupportedLines],
          ] as const).map(([id, label, value]) => (
            <li key={id} data-metric={id}><span>{label}</span> <strong>{value}</strong></li>
          ))}
        </ul>
      )}
    </section>
  )
}
