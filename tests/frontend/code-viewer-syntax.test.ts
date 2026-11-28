import { describe, expect, it } from 'vitest'

import {
  highlightVisibleCode,
  MAX_CODE_HIGHLIGHT_CHARS,
  MAX_CODE_HIGHLIGHT_SPANS,
  type CodeHighlightLine,
} from '../../src/lib/code-viewer-syntax'

const source = (lines: CodeHighlightLine[]) => lines.map((line) => line.map(({ text }) => text).join(''))
const kinds = (line: CodeHighlightLine) => line.filter(({ kind }) => kind !== 'plain').map(({ kind }) => kind)

describe('visible code syntax highlighting', () => {
  it('preserves source text and classifies common code tokens', () => {
    const input = ['const count: number = readValue("item", 42) // note']
    const highlighted = highlightVisibleCode('reader.ts', input)
    expect(source(highlighted)).toEqual(input)
    expect(kinds(highlighted[0])).toEqual(expect.arrayContaining(['keyword', 'type', 'function', 'string', 'number', 'comment']))
  })

  it('carries block comments and Python triple strings within the visible page', () => {
    const comment = ['value /* open', 'still comment */ const done = true']
    expect(highlightVisibleCode('main.cpp', comment)[1][0]).toEqual({ text: 'still comment */', kind: 'comment' })
    const python = ['message = """open', 'continued', 'close"""', 'return message']
    const result = highlightVisibleCode('main.py', python)
    expect(result[1]).toEqual([{ text: 'continued', kind: 'string' }])
    expect(kinds(result[3])).toContain('keyword')
    expect(source(result)).toEqual(python)
  })

  it('handles JSON, YAML, SQL, shell, and Markdown without changing source', () => {
    const cases = [
      ['data.json', ['{"enabled": true, "count": 3}']],
      ['config.yaml', ['server:', '  enabled: true']],
      ['query.sql', ['SELECT name FROM users WHERE enabled = true;']],
      ['build.sh', ['if test -f "$path"; then # note']],
      ['README.md', ['# Heading', '', '**strong** and code', '~~~ts', 'const value = 1', '~~~']],
    ] as const
    for (const [path, input] of cases) {
      const highlighted = highlightVisibleCode(path, input)
      expect(source(highlighted)).toEqual(input)
      expect(highlighted.some((line) => kinds(line).length)).toBe(true)
    }
  })

  it('bounds highlighted characters and styled spans', () => {
    const noisy = Array.from({ length: 20_000 }, () => 'const x = "value" + 42; // comment')
    const highlighted = highlightVisibleCode('large.ts', noisy)
    const styled = highlighted.flat().filter(({ kind }) => kind !== 'plain')
    expect(styled.length).toBeLessThanOrEqual(MAX_CODE_HIGHLIGHT_SPANS)
    expect(source(highlighted)).toEqual(noisy)
    expect(noisy.join('').length).toBeGreaterThan(MAX_CODE_HIGHLIGHT_CHARS)
    expect(highlighted.at(-1)).toEqual([{ text: noisy.at(-1), kind: 'plain' }])
  })

  it('resets cross-page lexer state on every call', () => {
    expect(highlightVisibleCode('main.ts', ['/* open'])[0][0].kind).toBe('comment')
    expect(highlightVisibleCode('main.ts', ['ordinary next page'])[0]).toEqual([{ text: 'ordinary next page', kind: 'plain' }])
  })
})
