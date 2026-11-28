export type CodeHighlightKind =
  | 'plain'
  | 'comment'
  | 'string'
  | 'keyword'
  | 'control'
  | 'number'
  | 'type'
  | 'property'
  | 'function'
  | 'operator'
  | 'punctuation'
  | 'heading'
  | 'emphasis'

export interface CodeHighlightToken {
  text: string
  kind: CodeHighlightKind
}

export type CodeHighlightLine = CodeHighlightToken[]

export const MAX_CODE_HIGHLIGHT_CHARS = 128 * 1024
export const MAX_CODE_HIGHLIGHT_SPANS = 4_000

type LanguageFamily = 'generic' | 'javascript' | 'python' | 'shell' | 'sql' | 'json' | 'yaml' | 'markup' | 'css' | 'markdown'

interface LexerState {
  blockEnd?: string
  blockKind?: 'comment' | 'string'
  markdownFence?: string
}

interface Budget {
  chars: number
  spans: number
}

const commonKeywords = new Set([
  'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete', 'do',
  'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'import', 'in',
  'instanceof', 'interface', 'let', 'match', 'new', 'null', 'of', 'package', 'private', 'protected', 'public',
  'return', 'static', 'struct', 'super', 'switch', 'this', 'throw', 'trait', 'true', 'try', 'type', 'typeof',
  'undefined', 'using', 'var', 'void', 'while', 'with', 'yield',
])
const pythonKeywords = new Set([
  'and', 'as', 'assert', 'async', 'await', 'break', 'case', 'class', 'continue', 'def', 'del', 'elif',
  'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda',
  'match', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'True', 'try', 'while', 'with', 'yield',
])
const controlKeywords = new Set([
  'break', 'case', 'catch', 'continue', 'default', 'do', 'elif', 'else', 'except', 'finally', 'for',
  'if', 'match', 'raise', 'return', 'switch', 'throw', 'try', 'while', 'yield',
])
const shellKeywords = new Set([
  'case', 'do', 'done', 'elif', 'else', 'esac', 'export', 'fi', 'for', 'function', 'if', 'in', 'local',
  'readonly', 'select', 'then', 'until', 'while',
])
const sqlKeywords = new Set([
  'ADD', 'ALTER', 'AND', 'AS', 'ASC', 'BEGIN', 'BY', 'CASE', 'CREATE', 'DELETE', 'DESC', 'DISTINCT',
  'DROP', 'ELSE', 'END', 'EXISTS', 'FALSE', 'FROM', 'GROUP', 'HAVING', 'IN', 'INDEX', 'INSERT', 'INTO',
  'IS', 'JOIN', 'KEY', 'LEFT', 'LIKE', 'LIMIT', 'NOT', 'NULL', 'ON', 'OR', 'ORDER', 'OUTER', 'PRIMARY',
  'REFERENCES', 'RIGHT', 'SELECT', 'SET', 'TABLE', 'THEN', 'TRUE', 'UNION', 'UNIQUE', 'UPDATE', 'VALUES',
  'WHEN', 'WHERE', 'WITH',
])
const typeWords = new Set([
  'any', 'bool', 'boolean', 'byte', 'char', 'double', 'float', 'i8', 'i16', 'i32', 'i64', 'int', 'long',
  'never', 'number', 'object', 'short', 'string', 'str', 'u8', 'u16', 'u32', 'u64', 'unknown', 'usize',
])
const specialCharacters = new Set('{}[](),;:.=+-*/%<>!&|^~?@$\'"'.split('').concat(String.fromCharCode(0x60)))

function languageFamily(path: string): LanguageFamily {
  const name = (path.split(/[\\/]/).at(-1) ?? '').toLowerCase()
  if (/\.(?:md|markdown)$/.test(name)) return 'markdown'
  if (/\.json$/.test(name)) return 'json'
  if (/\.(?:ya?ml)$/.test(name)) return 'yaml'
  if (/\.(?:html?|xml|svg|vue|svelte)$/.test(name)) return 'markup'
  if (/\.(?:css|scss|sass|less)$/.test(name)) return 'css'
  if (/\.(?:py|pyi|pyw)$/.test(name)) return 'python'
  if (/\.(?:sh|bash|zsh|fish|ps1)$/.test(name)) return 'shell'
  if (/\.sql$/.test(name)) return 'sql'
  if (/\.(?:js|jsx|mjs|cjs|ts|tsx|java|kt|kts|c|cc|cpp|cxx|h|hh|hpp|hxx|cs|go|rs|swift|php|rb)$/.test(name)) return 'javascript'
  return 'generic'
}

function add(tokens: CodeHighlightToken[], text: string, kind: CodeHighlightKind, budget: Budget): boolean {
  if (!text) return true
  if (kind !== 'plain') {
    if (budget.spans >= MAX_CODE_HIGHLIGHT_SPANS) {
      const previous = tokens.at(-1)
      if (previous?.kind === 'plain') previous.text += text
      else tokens.push({ text, kind: 'plain' })
      return false
    }
    budget.spans += 1
  }
  const previous = tokens.at(-1)
  if (previous?.kind === kind) previous.text += text
  else tokens.push({ text, kind })
  return true
}

function quoteEnd(line: string, start: number, quote: string): number {
  for (let index = start + quote.length; index < line.length; index += 1) {
    if (line.charCodeAt(index) === 0x5c) {
      index += 1
      continue
    }
    if (line.startsWith(quote, index)) return index + quote.length
  }
  return -1
}

function keywordKind(word: string, family: LanguageFamily, line: string, end: number): CodeHighlightKind | undefined {
  if ((family === 'javascript' || family === 'python') && controlKeywords.has(word)) return 'control'
  if (family === 'python' && pythonKeywords.has(word)) return 'keyword'
  if (family === 'shell' && shellKeywords.has(word)) return 'keyword'
  if (family === 'sql' && sqlKeywords.has(word.toUpperCase())) return 'keyword'
  if (commonKeywords.has(word)) return 'keyword'
  if (typeWords.has(word)) return 'type'
  if (/^\s*\(/.test(line.slice(end))) return 'function'
  return undefined
}

function lineCommentAt(line: string, index: number, family: LanguageFamily): boolean {
  if (family === 'python' || family === 'shell' || family === 'yaml') return line[index] === '#'
  if (family === 'sql') return line.startsWith('--', index)
  return (family === 'javascript' || family === 'generic' || family === 'css') && line.startsWith('//', index)
}

function blockComment(line: string, index: number, family: LanguageFamily): { start: string; end: string } | undefined {
  if (family === 'markup' && line.startsWith('<!--', index)) return { start: '<!--', end: '-->' }
  if ((family === 'javascript' || family === 'generic' || family === 'css') && line.startsWith('/*', index)) {
    return { start: '/*', end: '*/' }
  }
  return undefined
}

function markdownLine(line: string, state: LexerState, budget: Budget): CodeHighlightLine {
  const tokens: CodeHighlightToken[] = []
  const fenceMatch = /^\s*((?:\x60){3,}|~~~+)/.exec(line)
  if (fenceMatch) {
    const marker = fenceMatch[1][0]
    state.markdownFence = state.markdownFence === marker ? undefined : marker
    add(tokens, line, 'punctuation', budget)
    return tokens
  }
  if (state.markdownFence) {
    add(tokens, line, 'string', budget)
    return tokens
  }
  if (/^\s{0,3}#{1,6}\s/.test(line)) {
    add(tokens, line, 'heading', budget)
    return tokens
  }
  const pattern = /(\x60+[^\x60]*\x60+)|(\*\*[^*]+\*\*|__[^_]+__|\*[^*]+\*|_[^_]+_)|(\[[^\]]+\]\([^)]+\))/g
  let cursor = 0
  for (let match = pattern.exec(line); match; match = pattern.exec(line)) {
    add(tokens, line.slice(cursor, match.index), 'plain', budget)
    if (!add(tokens, match[0], match[1] ? 'string' : 'emphasis', budget)) {
      add(tokens, line.slice(pattern.lastIndex), 'plain', budget)
      return tokens
    }
    cursor = pattern.lastIndex
  }
  add(tokens, line.slice(cursor), 'plain', budget)
  return tokens
}

function tokenizeLine(line: string, family: LanguageFamily, state: LexerState, budget: Budget): CodeHighlightLine {
  if (family === 'markdown') return markdownLine(line, state, budget)
  const tokens: CodeHighlightToken[] = []
  let cursor = 0
  while (cursor < line.length) {
    if (state.blockEnd) {
      const endAt = line.indexOf(state.blockEnd, cursor)
      const end = endAt < 0 ? line.length : endAt + state.blockEnd.length
      add(tokens, line.slice(cursor, end), state.blockKind ?? 'comment', budget)
      cursor = end
      if (endAt < 0) return tokens
      state.blockEnd = undefined
      state.blockKind = undefined
      continue
    }
    if (lineCommentAt(line, cursor, family)) {
      add(tokens, line.slice(cursor), 'comment', budget)
      return tokens
    }
    const block = blockComment(line, cursor, family)
    if (block) {
      const endAt = line.indexOf(block.end, cursor + block.start.length)
      const end = endAt < 0 ? line.length : endAt + block.end.length
      add(tokens, line.slice(cursor, end), 'comment', budget)
      cursor = end
      if (endAt < 0) {
        state.blockEnd = block.end
        state.blockKind = 'comment'
        return tokens
      }
      continue
    }
    const triple = family === 'python' && (line.startsWith('"""', cursor) || line.startsWith("'''", cursor))
    if (triple) {
      const quote = line.slice(cursor, cursor + 3)
      const end = line.indexOf(quote, cursor + 3)
      if (end < 0) {
        add(tokens, line.slice(cursor), 'string', budget)
        state.blockEnd = quote
        state.blockKind = 'string'
        return tokens
      }
      add(tokens, line.slice(cursor, end + 3), 'string', budget)
      cursor = end + 3
      continue
    }
    const char = line[cursor]
    if (char === '"' || char === "'" || char.charCodeAt(0) === 0x60) {
      const endAt = quoteEnd(line, cursor, char)
      const end = endAt < 0 ? line.length : endAt
      const kind = (family === 'json' || family === 'yaml') && /^\s*:/.test(line.slice(end)) ? 'property' : 'string'
      add(tokens, line.slice(cursor, end), kind, budget)
      cursor = end
      continue
    }
    const number = /^-?(?:0x[\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i.exec(line.slice(cursor))
    if (number) {
      add(tokens, number[0], 'number', budget)
      cursor += number[0].length
      continue
    }
    const word = /^[A-Za-z_$][\w$-]*/.exec(line.slice(cursor))
    if (word) {
      const kind = keywordKind(word[0], family, line, cursor + word[0].length)
      add(tokens, word[0], kind ?? 'plain', budget)
      cursor += word[0].length
      continue
    }
    if ((family === 'yaml' || family === 'json') && char === ':' && tokens.some((token) => token.kind !== 'plain')) {
      add(tokens, char, 'punctuation', budget)
      cursor += 1
      continue
    }
    if ('{}[](),;:.'.includes(char)) {
      add(tokens, char, 'punctuation', budget)
      cursor += 1
      continue
    }
    if ('=+-*/%<>!&|^~?@'.includes(char)) {
      let end = cursor + 1
      while (end < line.length && '=+-*/%<>!&|^~?'.includes(line[end]) && end - cursor < 3) end += 1
      add(tokens, line.slice(cursor, end), 'operator', budget)
      cursor = end
      continue
    }
    let end = cursor + 1
    while (end < line.length && !/[A-Za-z0-9_]/.test(line[end]) && !specialCharacters.has(line[end])) end += 1
    add(tokens, line.slice(cursor, end), 'plain', budget)
    cursor = end
  }
  return tokens
}

/**
 * Highlights only one admitted visible page. Multi-line lexical state is
 * carried between lines in this call and deliberately resets at page edges.
 */
export function highlightVisibleCode(path: string, lines: readonly string[]): CodeHighlightLine[] {
  const family = languageFamily(path)
  const state: LexerState = {}
  const budget: Budget = { chars: 0, spans: 0 }
  return lines.map((line) => {
    if (budget.chars >= MAX_CODE_HIGHLIGHT_CHARS) return [{ text: line, kind: 'plain' }]
    const remaining = MAX_CODE_HIGHLIGHT_CHARS - budget.chars
    if (line.length > remaining) {
      budget.chars += line.length
      return [{ text: line, kind: 'plain' }]
    }
    budget.chars += line.length
    return tokenizeLine(line, family, state, budget)
  })
}
