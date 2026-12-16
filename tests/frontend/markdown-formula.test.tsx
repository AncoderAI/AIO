// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MarkdownText } from '../../src/components/MarkdownText'
import { setMathRenderingEnabled } from '../../src/hooks/useMathRenderingEnabled'

const equation = String.raw`\[ |L(j\omega)|=1,\qquad \angle L(j\omega)=-360^\circ \]`

it('keeps Markdown after a wrapped display formula and copies its original delimiters', async () => {
  const source = String.raw`$$s=\frac{2}{T}\frac{z-1}{z+1},\qquad
H(e^{j2\pi fT})=H\!\left(j\frac{2}{T}\tan\frac{\pi f}{f_s}\right)$$`
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  act(() => root.render(<MarkdownText text={`${source}\n\n- $f_N$\n\n## Next\n\n**Text**`} />))
  expect(container.querySelector('h2')?.textContent).toBe('Next')
  expect(container.querySelector('strong')?.textContent).toBe('Text')
  await vi.waitFor(() => expect(container.querySelector('li .katex')).toBeTruthy())
  expect(container.querySelector('.katex-display annotation')?.textContent).toBe(source.slice(2, -2))
  await act(async () => container.querySelector('button')?.click())
  expect(writeText).toHaveBeenCalledWith(source)
})
let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  localStorage.clear()
  vi.unstubAllGlobals()
  delete globalThis.IS_REACT_ACT_ENVIRONMENT
})

it('typesets the control loop equation and copies the original delimited source', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  act(() => root.render(<MarkdownText text={equation} />))
  await vi.waitFor(() => expect(container.querySelector('.katex-display')).toBeTruthy())
  expect(container.querySelector('.katex-html')?.textContent).toContain('ω')
  await act(async () => container.querySelector('button')?.click())
  expect(writeText).toHaveBeenCalledWith(equation)
  act(() => setMathRenderingEnabled(false))
  expect(container.querySelector('.markdown-formula')).toBeNull()
  expect(container.textContent).toBe(equation)
  act(() => setMathRenderingEnabled(true))
  await vi.waitFor(() => expect(container.querySelector('.katex')).toBeTruthy())
})

it('renders completed formulas only and preserves a failed formula and literal code', async () => {
  act(() => root.render(<MarkdownText streaming text={String.raw`\[x^2`} />))
  expect(container.querySelector('.markdown-formula')).toBeNull()
  act(() => root.render(<MarkdownText text={'$x$ and $\\unknownCommand{x}$ and `$y$`'} />))
  await vi.waitFor(() => expect(container.querySelectorAll('.katex')).toHaveLength(1))
  expect(container.textContent).toContain('$\\unknownCommand{x}$')
  expect(container.querySelector('code')?.textContent).toBe('$y$')
})

it('shows raw and fenced SVG while leaving other code alone with math disabled', () => {
  setMathRenderingEnabled(false)
  const svg = '<svg viewBox="0 0 10 10"><circle r="4"/></svg>'
  act(() => root.render(<MarkdownText text={[`\`\`\`svg\n${svg}\n\`\`\``, svg, '```js\nx\n```'].join('\n\n')} />))
  expect(container.querySelectorAll('img')).toHaveLength(2)
  expect(container.querySelector('pre code')?.textContent).toContain('x')
})

it('renders large standalone SVG without sending oversized messages through Markdown', () => {
  const svg = `<svg><desc>${'x'.repeat(9000)}</desc><circle r="4"/></svg>`
  for (const text of [svg, ['```svg', svg, '```'].join('\n')]) {
    act(() => root.render(<MarkdownText text={text} />))
    expect(container.querySelector('img')?.src).toMatch(/^data:image\/svg\+xml/)
  }
})

it('typesets multiline equations between Chinese paragraphs', async () => {
  const text = String.raw`临界条件：
\[
|L(j\omega)|=1,\qquad \angle L(j\omega)=-360^\circ
\]

下文 $K$。`
  act(() => root.render(<MarkdownText text={text} />))
  await vi.waitFor(() => expect(container.querySelectorAll('.katex')).toHaveLength(2))
  expect(container.querySelectorAll('.katex-display')).toHaveLength(1)
  expect(container.textContent).toContain('下文')
})
