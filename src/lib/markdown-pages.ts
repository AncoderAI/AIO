import { MAX_MARKDOWN_RENDER_UNITS, messageDisplayOffset } from './message-display-budget'

export interface MarkdownPage {
  start: number
  end: number
  formatted: boolean
}

/** Group paragraphs without restarting the Markdown parser inside a fence or display formula. */
export function markdownPages(text: string): MarkdownPage[] {
  const pages: MarkdownPage[] = []
  let start = 0
  let boundary = 0
  let blankBoundary = 0
  let fence = ''
  let fenceQuoteDepth = 0
  let fenceListIndent = 0
  let math = ''
  let ticks = ''

  const flush = (end: number) => {
    if (end - start <= MAX_MARKDOWN_RENDER_UNITS) {
      pages.push({ start, end, formatted: true })
    } else {
      // A block larger than the hard parse budget stays literal on every slice,
      // including slices whose first line happens to look like Markdown.
      for (let offset = start; offset < end;) {
        const next = messageDisplayOffset(text, Math.min(offset + MAX_MARKDOWN_RENDER_UNITS, end))
        pages.push({ start: offset, end: next, formatted: false })
        offset = next
      }
    }
    start = end
  }

  const addBoundary = (end: number) => {
    if (end - start > MAX_MARKDOWN_RENDER_UNITS && boundary > start) flush(boundary)
    if (end - start >= MAX_MARKDOWN_RENDER_UNITS) flush(end)
    boundary = end
  }

  for (const match of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    const line = match[0]
    const content = line.replace(/(?:\r\n?|\n)$/, '')
    // Recognize fences in quotes and list items too. Favor keeping a block
    // together when its container indentation makes the closing fence uncertain.
    const container = /^(?:[ \t]{0,3}(?:>[ \t]?|(?:[-+*]|\d{1,9}[.)])[ \t]+))+/.exec(content)?.[0] ?? ''
    const marker = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(content.slice(container.length))
    const quoteDepth = container.split('>').length - 1
    const inList = /[^> \t]/.test(container)
    if (fence) {
      if (marker && !inList && quoteDepth === fenceQuoteDepth && marker[2][0] === fence[0]
        && marker[2].length >= fence.length && !marker[3].trim()
        && marker[1].length >= fenceListIndent) fence = ''
      continue
    }
    if (!content.trim()) {
      ticks = ''
      if (!math) blankBoundary = match.index + line.length
      continue
    }
    // An indented line can continue a list or code block across the blank line.
    if (blankBoundary && !/^[ \t>]/.test(content)) addBoundary(blankBoundary)
    blankBoundary = 0

    if (marker && !math) {
      fence = marker[2]
      fenceQuoteDepth = quoteDepth
      fenceListIndent = inList ? container.length : 0
      ticks = ''
      continue
    }
    if (!math && !ticks && /^(?: {4}|\t)/.test(content)) continue
    for (const { 0: token } of content.matchAll(/\\[^\r\n]|`+|\${2,}/g)) {
      if (math) {
        if (token === math) math = ''
      } else if (ticks) {
        if (token === ticks) ticks = ''
      } else if (token[0] === '`') {
        ticks = token
      } else if (token[0] === '$') {
        math = token
      } else if (token === '\\[' || token === '\\(') {
        math = token === '\\[' ? '\\]' : '\\)'
      }
    }
  }
  if (start < text.length) addBoundary(text.length)
  if (start < text.length) flush(text.length)
  return pages
}
