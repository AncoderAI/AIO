import { open, readdir, realpath, stat } from 'node:fs/promises'
import { relative, resolve } from 'node:path'

import { codeFileKind } from '../../src/lib/code-file-kind'
import type { ProjectCodeSearchResult, ProjectFileSearchResult } from '../../src/types/api'
import { isPathWithin } from './validation'
import { requireId, requireString } from './validation'

const MAX_QUERY_CHARS = 512
const MAX_FILES = 20_000
const MAX_RESULTS = 500
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_PREVIEW_CHARS = 240
const MAX_LINE_CHARS = 256 * 1024
const MAX_SEARCH_MS = 5_000
const MAX_CONCURRENT_SEARCHES = 2
const READ_BUFFER_BYTES = 64 * 1024
const IGNORED_DIRECTORIES = new Set([
  '.git', '.next', '.venv', 'build', 'coverage', 'dist', 'node_modules', 'out', 'release', 'target', 'vendor',
])

type ProjectRootAuthorizer = (root: string) => Promise<string>
interface SearchControl { controller: AbortController; deadline: number }
class SearchTimeoutError extends Error {}

function relativePath(root: string, absolute: string): string {
  return relative(root, absolute).split('\\').join('/')
}

function literalPattern(query: string): RegExp {
  const special = new Set(['\\', '.', '*', '+', '?', '^', '$', '{', '}', '(', ')', '|', '[', ']'])
  return new RegExp([...query].map((character) => special.has(character) ? '\\' + character : character).join(''), 'giu')
}

function matchPreview(line: string, column: number, queryLength: number): string {
  const start = Math.max(0, column - 1 - Math.floor((MAX_PREVIEW_CHARS - queryLength) / 2))
  return line.slice(start, start + MAX_PREVIEW_CHARS).replaceAll('\t', '  ')
}

/** Bounded, cancellable, read-only project path and content search. */
export class ProjectSearchService {
  private readonly active = new Map<string, SearchControl>()

  constructor(private readonly authorizeRoot: ProjectRootAuthorizer) {}

  async searchFiles(rootValue: unknown, queryValue: unknown, requestIdValue: unknown): Promise<ProjectFileSearchResult> {
    const control = this.begin(requestIdValue)
    const paths: string[] = []
    let truncated = false
    try {
      const root = await this.authorizeRoot(requireString(rootValue, 'project root', { min: 1, max: 4_096 }))
      this.guard(control)
      const query = requireString(queryValue, 'file search query', { min: 1, max: MAX_QUERY_CHARS }).trim().toLocaleLowerCase()
      if (!query) throw new TypeError('File search query is empty')
      await this.walk(root, control, async (_absolute, path) => {
        if (codeFileKind(path) !== undefined && path.toLocaleLowerCase().includes(query)) paths.push(path)
        if (paths.length >= MAX_RESULTS) {
          truncated = true
          return false
        }
        return true
      }, () => { truncated = true })
      return { paths, truncated }
    } catch (error) {
      if (error instanceof SearchTimeoutError) return { paths, truncated: true }
      throw error
    } finally {
      this.finish(requestIdValue, control)
    }
  }

  async searchCode(rootValue: unknown, queryValue: unknown, requestIdValue: unknown): Promise<ProjectCodeSearchResult> {
    const control = this.begin(requestIdValue)
    const matches: ProjectCodeSearchResult['matches'] = []
    let truncated = false
    try {
      const root = await this.authorizeRoot(requireString(rootValue, 'project root', { min: 1, max: 4_096 }))
      this.guard(control)
      const query = requireString(queryValue, 'code search query', { min: 1, max: MAX_QUERY_CHARS }).trim()
      if (!query) throw new TypeError('Code search query is empty')
      const pattern = literalPattern(query)
      await this.walk(root, control, async (absolute, path) => {
        const canonical = await realpath(absolute).catch(() => undefined)
        if (!canonical || (!isPathWithin(root, canonical) && canonical !== root)) return true
        const info = await stat(canonical).catch(() => undefined)
        if (!info?.isFile() || codeFileKind(path) === undefined) return true
        if (info.size > MAX_FILE_BYTES) { truncated = true; return true }
        return this.scanFile(canonical, path, pattern, query.length, control, matches, () => { truncated = true })
      }, () => { truncated = true })
      return { matches, truncated }
    } catch (error) {
      if (error instanceof SearchTimeoutError) return { matches, truncated: true }
      throw error
    } finally {
      this.finish(requestIdValue, control)
    }
  }

  cancel(requestIdValue: unknown): boolean {
    const requestId = requireId(requestIdValue, 'project search request id')
    const running = this.active.get(requestId)
    if (!running) return false
    running.controller.abort()
    return true
  }

  cancelAll(): void {
    for (const { controller } of this.active.values()) controller.abort()
    this.active.clear()
  }

  private begin(requestIdValue: unknown): SearchControl {
    const requestId = requireId(requestIdValue, 'project search request id')
    this.active.get(requestId)?.controller.abort()
    if (this.active.size >= MAX_CONCURRENT_SEARCHES) {
      this.active.values().next().value?.controller.abort()
    }
    const control = { controller: new AbortController(), deadline: Date.now() + MAX_SEARCH_MS }
    this.active.set(requestId, control)
    return control
  }

  private finish(requestIdValue: unknown, control: SearchControl): void {
    const requestId = requireId(requestIdValue, 'project search request id')
    if (this.active.get(requestId) === control) this.active.delete(requestId)
  }

  private guard(control: SearchControl): void {
    if (control.controller.signal.aborted) throw new Error('Project search was cancelled')
    if (Date.now() >= control.deadline) throw new SearchTimeoutError('Project search exceeded its time limit')
  }

  private async scanFile(
    absolute: string,
    path: string,
    pattern: RegExp,
    queryLength: number,
    control: SearchControl,
    matches: ProjectCodeSearchResult['matches'],
    truncate: () => void,
  ): Promise<boolean> {
    const file = await open(absolute, 'r')
    try {
      const prefix = Buffer.alloc(3)
      const { bytesRead: prefixLength } = await file.read(prefix, 0, prefix.length, 0)
      let encoding: 'utf-8' | 'utf-16le' | 'utf-16be' = 'utf-8'
      let position = 0
      if (prefix[0] === 0xff && prefix[1] === 0xfe) { encoding = 'utf-16le'; position = 2 }
      else if (prefix[0] === 0xfe && prefix[1] === 0xff) { encoding = 'utf-16be'; position = 2 }
      else if (prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf) position = 3
      else if (prefix.subarray(0, prefixLength).includes(0)) return true

      const decoder = new TextDecoder(encoding, { fatal: true })
      const buffer = Buffer.alloc(READ_BUFFER_BYTES)
      let carry = ''
      let lineNumber = 1
      let skippingLongLine = false
      let pendingCr = false
      const inspect = (line: string): boolean => {
        this.guard(control)
        pattern.lastIndex = 0
        for (;;) {
          const match = pattern.exec(line)
          if (!match) return true
          matches.push({
            path,
            line: lineNumber,
            column: match.index + 1,
            preview: matchPreview(line, match.index + 1, queryLength),
          })
          if (matches.length >= MAX_RESULTS) { truncate(); return false }
          if (match[0].length === 0) pattern.lastIndex += 1
        }
      }

      for (;;) {
        this.guard(control)
        const readLength = encoding === 'utf-8' ? buffer.length : buffer.length - buffer.length % 2
        let bytesRead = 0
        while (bytesRead < readLength) {
          const result = await file.read(buffer, bytesRead, readLength - bytesRead, position + bytesRead)
          if (!result.bytesRead) break
          bytesRead += result.bytesRead
        }
        if (!bytesRead) break
        position += bytesRead
        if (encoding === 'utf-8' && buffer.subarray(0, bytesRead).includes(0)) return true
        const text = decoder.decode(buffer.subarray(0, bytesRead), { stream: true })
        let start = 0
        if (pendingCr) {
          if (!skippingLongLine && !inspect(carry)) return false
          carry = ''
          skippingLongLine = false
          lineNumber += 1
          pendingCr = false
          if (text.charCodeAt(0) === 0x0a) start = 1
        }
        for (let index = 0; index < text.length; index += 1) {
          const character = text.charCodeAt(index)
          if (character !== 0x0a && character !== 0x0d) continue
          const linePart = text.slice(start, index)
          if (!skippingLongLine) carry += linePart
          if (carry.length > MAX_LINE_CHARS) { carry = ''; skippingLongLine = true }
          if (character === 0x0d && index + 1 === text.length) {
            pendingCr = true
            start = text.length
            break
          }
          if (!skippingLongLine && !inspect(carry)) return false
          carry = ''
          skippingLongLine = false
          lineNumber += 1
          if (character === 0x0d && text.charCodeAt(index + 1) === 0x0a) index += 1
          start = index + 1
        }
        if (!skippingLongLine) carry += text.slice(start)
        if (carry.length > MAX_LINE_CHARS) { carry = ''; skippingLongLine = true }
      }
      const tail = decoder.decode()
      if (!skippingLongLine) carry += tail
      if (pendingCr) {
        if (!skippingLongLine && !inspect(carry)) return false
        return true
      }
      if (!skippingLongLine && carry.length <= MAX_LINE_CHARS && !inspect(carry)) return false
      return true
    } catch (error) {
      if (error instanceof TypeError) return true
      throw error
    } finally {
      await file.close().catch(() => undefined)
    }
  }

  private async walk(
    root: string,
    control: SearchControl,
    visit: (absolute: string, relative: string) => Promise<boolean>,
    truncate: () => void,
  ): Promise<void> {
    const directories = [root]
    let files = 0
    while (directories.length) {
      this.guard(control)
      const directory = directories.pop()!
      const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
      entries.sort((left, right) => left.name.localeCompare(right.name))
      for (const entry of entries) {
        this.guard(control)
        if (entry.isSymbolicLink()) continue
        const absolute = resolve(directory, entry.name)
        if (entry.isDirectory()) {
          if (!IGNORED_DIRECTORIES.has(entry.name)) directories.push(absolute)
          continue
        }
        if (!entry.isFile()) continue
        files += 1
        if (files > MAX_FILES) {
          truncate()
          return
        }
        if (!await visit(absolute, relativePath(root, absolute))) return
      }
    }
  }
}
