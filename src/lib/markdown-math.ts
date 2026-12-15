/// <reference types="remark-math" />

import type { Root, RootContent } from 'mdast'
import remarkMath from 'remark-math'
import type { Plugin, Pluggable } from 'unified'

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
      : source.slice(start, end)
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
  remarkChatMathSource,
]
