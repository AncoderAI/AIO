import type { Root, RootContent } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { describe, expect, it } from 'vitest'
import { chatMathRemarkPlugins } from '../../src/lib/markdown-math'

interface MathResult {
  source: string
  tex: string
  display: boolean
}

function formulas(source: string): MathResult[] {
  const processor = unified().use(remarkParse).use(remarkGfm)
  processor.use({ plugins: chatMathRemarkPlugins })
  const tree = processor.runSync(processor.parse(source), { value: source }) as Root
  const results: MathResult[] = []

  const visit = (node: Root | RootContent): void => {
    if (node.type === 'math' || node.type === 'inlineMath') {
      results.push({
        source: String(node.data?.hProperties?.dataMathSource),
        tex: node.value,
        display: node.data?.hProperties?.dataMathDisplay === 'true',
      })
    }
    if ('children' in node) node.children.forEach(visit)
  }
  visit(tree)
  return results
}

describe('chat Markdown math parsing', () => {
  it('reads the four delimiters emitted by models and preserves their source', () => {
    expect(formulas('Inline $x^2$ and \\(y_1\\), display $$a+b$$ and \\[c\\].')).toEqual([
      { source: '$x^2$', tex: 'x^2', display: false },
      { source: '\\(y_1\\)', tex: 'y_1', display: false },
      { source: '$$a+b$$', tex: 'a+b', display: true },
      { source: '\\[c\\]', tex: 'c', display: true },
    ])
  })

  it('keeps prices, shell variables, citations, code, and escaped syntax as prose', () => {
    for (const prose of [
      'It costs $5 and $10.',
      'Budget $5-$10 per seat.',
      'Plans are $5/$10 monthly.',
      'Pay $5,$10 now.',
      'Set $HOME before running.',
      'Run $browser then $deploy.',
      'Set $HOME,$PATH before running.',
      'As shown in \\[1\\] and \\[2, 3\\].',
      'Use `$x$` and `\\(y\\)` in code.',
      'Escaped \\$x\\$ stays.',
      '```\n$x$ \\(y\\)\n```',
    ]) {
      expect(formulas(prose), prose).toEqual([])
    }
  })

  it('leaves unfinished formulas as text while streaming', () => {
    const message = 'Energy \\(E = mc^2\\) and $$\\sum_i x_i$$ done.'
    for (let end = 0; end <= message.length; end += 1) {
      expect(() => formulas(message.slice(0, end))).not.toThrow()
    }
    expect(formulas('Energy \\(E = mc')).toEqual([])
    expect(formulas('\\[x^2')).toEqual([])
    expect(formulas('$$\nx^2')).toEqual([])
    expect(formulas('\\[\nx^2\n- y')).toEqual([])
    expect(formulas(message)).toEqual([
      { source: '\\(E = mc^2\\)', tex: 'E = mc^2', display: false },
      { source: '$$\\sum_i x_i$$', tex: '\\sum_i x_i', display: true },
    ])
  })
})
