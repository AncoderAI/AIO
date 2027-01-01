export const WIKI_MAX_FILES = 32
export const WIKI_MAX_FILE_BYTES = 262_144
export const WIKI_MAX_TOTAL_BYTES = 1_048_576
export const WIKI_MAX_QUERY_LENGTH = 1024

export type WikiFileSelectionError = 'count' | 'type' | 'size' | 'total'

export interface WikiFileLike {
  name: string
  size: number
}

export interface WikiSourceFile {
  name: string
  content: string
}

export interface WikiSearchResult {
  id: string
  title: string
  snippet: string
  score: number
}

export interface WikiSnapshot {
  fileCount: number
  search(query: string): WikiSearchResult[]
}

interface IndexedDocument {
  id: string
  order: number
  title: string
  titleNormalized: string
  plainText: string
  plainNormalized: string
  haystack: string
}

export function validateWikiFiles(files: readonly WikiFileLike[]): WikiFileSelectionError | null {
  if (files.length < 1 || files.length > WIKI_MAX_FILES) return 'count'
  let total = 0
  for (const file of files) {
    const name = file.name.toLowerCase()
    if (!name.endsWith('.md') && !name.endsWith('.markdown')) return 'type'
    if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > WIKI_MAX_FILE_BYTES) return 'size'
    total += file.size
    if (total > WIKI_MAX_TOTAL_BYTES) return 'total'
  }
  return null
}

function normalize(value: string) {
  return value.normalize('NFKC').toLowerCase()
}

function termsOf(query: string) {
  return [...new Set(normalize(query).match(/[a-z0-9_]+|[\u3400-\u9fff]+/gu) ?? [])]
}

function stripInlineMarkdown(value: string) {
  return value
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/`+/g, '')
    .replace(/[*~]+/g, '')
    .replace(/(^|\s)_+|_+(?=\s|$)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function markdownToPlainText(markdown: string) {
  return markdown
    .replace(/\r\n?/g, '\n')
    .replace(/^\s*(```|~~~).*$/gm, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/^\s{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^\s{0,3}>[ \t]?/gm, '')
    .replace(/^\s{0,3}(?:[-+*]|\d+[.)])[ \t]+/gm, '')
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gm, ' ')
    .replace(/`+/g, '')
    .replace(/[*~]+/g, '')
    .replace(/(^|\s)_+|_+(?=\s|$)/g, '$1')
    .replace(/\|/g, ' ')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n+/g, ' ')
    .trim()
}

function frontMatterTitle(content: string) {
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return { title: '', body: text }
  const titleLine = match[1].match(/^\s*title\s*:\s*(.+?)\s*$/mi)
  let title = ''
  if (titleLine) {
    const raw = titleLine[1].trim()
    title = stripInlineMarkdown(raw.replace(/^(['"])(.*)\1$/, '$2'))
  }
  return { title, body: text.slice(match[0].length) }
}

function firstHeading(body: string) {
  let fenced = false
  for (const raw of body.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const match = raw.match(/^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/)
    if (match?.[1]) return stripInlineMarkdown(match[1])
  }
  return ''
}

function fallbackTitle(name: string) {
  const base = name.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '').trim()
  return stripInlineMarkdown(base) || 'Untitled'
}

function indexDocument(file: WikiSourceFile, order: number): IndexedDocument {
  if (!file || typeof file.name !== 'string' || typeof file.content !== 'string') {
    throw new TypeError('Invalid wiki source file')
  }
  const { title: frontTitle, body } = frontMatterTitle(file.content)
  const title = frontTitle || firstHeading(body) || fallbackTitle(file.name)
  const plainText = markdownToPlainText(body)
  const titleNormalized = normalize(title)
  const plainNormalized = normalize(plainText)
  return {
    id: `wiki-${order}`,
    order,
    title,
    titleNormalized,
    plainText,
    plainNormalized,
    haystack: `${titleNormalized}\n${plainNormalized}`,
  }
}

function snippetFor(document: IndexedDocument, terms: readonly string[]) {
  const source = document.plainNormalized.length === document.plainText.length
    ? document.plainText
    : document.plainNormalized
  let index = -1
  for (const term of terms) {
    const at = document.plainNormalized.indexOf(term)
    if (at >= 0 && (index < 0 || at < index)) index = at
  }
  const anchor = index < 0 ? 0 : index
  const start = Math.max(0, anchor - 60)
  const end = Math.min(source.length, start + 180)
  const text = source.slice(start, end).trim()
  return `${start > 0 ? '…' : ''}${text}${end < source.length ? '…' : ''}`
}

export function buildWikiSnapshot(files: readonly WikiSourceFile[]): WikiSnapshot {
  const documents = files.map(indexDocument)
  return {
    fileCount: documents.length,
    search(query: string) {
      if (typeof query !== 'string' || query.length > WIKI_MAX_QUERY_LENGTH) {
        throw new TypeError('Invalid wiki query')
      }
      const terms = termsOf(query)
      if (!terms.length) return []
      const hits: Array<WikiSearchResult & { order: number }> = []
      for (const document of documents) {
        if (!terms.every(term => document.haystack.includes(term))) continue
        let score = 0
        for (const term of terms) score += document.titleNormalized.includes(term) ? 3 : 1
        hits.push({
          id: document.id,
          title: document.title,
          snippet: snippetFor(document, terms),
          score,
          order: document.order,
        })
      }
      return hits
        .sort((left, right) => right.score - left.score || left.order - right.order)
        .map(({ order: _order, ...hit }) => hit)
    },
  }
}
