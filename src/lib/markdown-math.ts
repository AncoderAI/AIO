/// <reference types="remark-math" />
/// <reference types="remark-parse" />
/// <reference types="micromark-extension-math" />

import type { Root, RootContent } from 'mdast'
import { markdownLineEnding, markdownSpace } from 'micromark-util-character'
import type { State, Token, Tokenizer } from 'micromark-util-types'
import remarkMath from 'remark-math'
import type { Plugin, Pluggable } from 'unified'

// Chat display math has no fence metadata. Treat everything between equal
// dollar runs as TeX, regardless of which lines the delimiters occupy.
const tokenizeDisplayMath: Tokenizer = function (effects, ok, nok) {
  const dollar = 36
  let width = 0
  let escaped = false
  let inValue = false

  const endValue = () => {
    if (inValue) effects.exit('mathFlowValue')
    inValue = false
  }
  const finish: State = (code) => {
    effects.exit('mathFlow')
    return ok(code)
  }
  let candidate: Token
  let count = 0
  const close: State = (code) => {
    if (code === dollar) {
      effects.consume(code)
      count++
      return close
    }
    effects.exit('mathFlowValue')
    if (count !== width) return body(code)
    candidate.type = 'mathFlowFence'
    return afterFence(code)
  }
  const body: State = (code) => {
    if (code === null || markdownLineEnding(code)) {
      endValue()
      if (code === null) return nok(code)
      if (this.interrupt) return finish(code)
      escaped = false
      effects.enter('lineEnding')
      effects.consume(code)
      effects.exit('lineEnding')
      return body
    }
    if (code === dollar && !escaped) {
      endValue()
      count = 0
      candidate = effects.enter('mathFlowValue')
      return close(code)
    }
    if (!inValue) effects.enter('mathFlowValue')
    inValue = true
    escaped = !escaped && code === 92
    effects.consume(code)
    return body
  }
  const afterFence: State = (code) => {
    if (code !== null && markdownSpace(code)) {
      effects.enter('whitespace')
      effects.consume(code)
      effects.exit('whitespace')
      return afterFence
    }
    return code === null || markdownLineEnding(code) ? finish(code) : nok(code)
  }
  const open: State = (code) => {
    if (code === dollar) {
      effects.consume(code)
      width++
      return open
    }
    if (width < 2) return nok(code)
    effects.exit('mathFlowFence')
    return body(code)
  }
  return (code) => {
    effects.enter('mathFlow')
    effects.enter('mathFlowFence')
    return open(code)
  }
}

const remarkDisplayMath: Plugin<[], Root> = function () {
  this.data().micromarkExtensions?.push({
    disable: { null: ['mathFlow'] },
    flow: { 36: { name: 'chatDisplayMath', concrete: true, tokenize: tokenizeDisplayMath } },
  })
}

type MathNode = RootContent & {
  type: 'math' | 'inlineMath'
  value: string
}

function isMathNode(node: RootContent): node is MathNode {
  return node.type === 'math' || node.type === 'inlineMath'
}

function walk(node: Root | RootContent, visit: (node: RootContent) => void): void {
  if (node.type !== 'root') visit(node)
  if ('children' in node) {
    for (const child of node.children) walk(child, visit)
  }
}

function citationText(authored: string): string | undefined {
  return /^\\\[\d+(?:\s*,\s*\d+)*\\\]$/.test(authored)
    ? authored.replaceAll('\\', '')
    : undefined
}

function isClosedMath(authored: string): boolean {
  if (authored.startsWith('$$')) return authored.length >= 4 && authored.endsWith('$$')
  if (authored.startsWith('\\[')) return authored.endsWith('\\]')
  if (authored.startsWith('\\(')) return authored.endsWith('\\)')
  return authored.length >= 2 && authored.startsWith('$') && authored.endsWith('$')
}

/** Reject common prose which the upstream dollar tokenizer can mistake for TeX. */
function isDollarProse(authored: string): boolean {
  if (!/^\$(?!\$)[\s\S]*\$$/.test(authored)) return false
  const value = authored.slice(1, -1)
  if (/\s$/.test(value)) return true
  if (/^\d[\d,]*[-/,]$/.test(value)) return true
  return /^[A-Z_][A-Z0-9_]*[,;:]$/.test(value)
}

function replaceWithText(node: MathNode, value: string): void {
  const mutable = node as unknown as { type: string; value: string; data?: unknown }
  mutable.type = 'text'
  mutable.value = value
  delete mutable.data
}

/**
 * Preserve the exact model-authored source on math nodes while exposing the raw
 * TeX as their text child. The renderer can typeset from `dataMathSource` and
 * still fall back to readable source when KaTeX rejects a formula.
 */
export const remarkChatMathSource: Plugin<[], Root> = () => (tree, file) => {
  const source = String(file.value)
  walk(tree, (node) => {
    if (!isMathNode(node)) return
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    const authored = start === undefined || end === undefined
      ? node.value
      : source.slice(start, end).trimEnd()
    const citation = citationText(authored)
    if (citation !== undefined || !isClosedMath(authored) || isDollarProse(authored)) {
      replaceWithText(node, citation ?? authored)
      return
    }
    const display = node.type === 'math' || /^(?:\$\$|\\\[)/.test(authored)

    node.data = {
      ...node.data,
      hName: 'span',
      hProperties: {
        dataMathSource: authored,
        dataMathDisplay: String(display),
      },
      hChildren: [{ type: 'text', value: node.value }],
    }
  })
}

/**
 * Chat-oriented math support. The installed LLM math tokenizer extends
 * remark-math with `\\(...\\)` and `\\[...\\]`; the source pass rejects common
 * prices, shell variables, citations, and unfinished streaming formulas.
 */
export const chatMathRemarkPlugins: Pluggable[] = [
  [remarkMath, { singleDollarTextMath: true }],
  remarkDisplayMath,
  remarkChatMathSource,
]
