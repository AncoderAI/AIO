// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fenceStandaloneSvg, isRenderableSvg, isSvgCodeClassName, MAX_INLINE_SVG_LENGTH, MarkdownSvg, sanitizeSvgForImage } from '../../src/components/MarkdownSvg'

describe('MarkdownSvg', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('renders validated SVG as a data image', () => {
    const source = '<svg viewBox="0 0 10 10"><circle r="4" /></svg>'
    act(() => root.render(<MarkdownSvg source={source} />))

    const image = container.querySelector('img')
    expect(image?.src).toMatch(/^data:image\/svg\+xml/)
    expect(decodeURIComponent(image?.src ?? '')).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(image?.getAttribute('referrerpolicy')).toBe('no-referrer')
  })

  it('removes scripts, event handlers, and network references', () => {
    const source = '<svg onload="alert(0)"><script>alert(1)</script><image href="relative.png" onload="alert(2)"/><style>@import "theme.css";circle{fill:url(icons.svg)}</style></svg>'
    const clean = sanitizeSvgForImage(source)
    expect(clean).not.toContain('<script')
    expect(clean).not.toContain('relative.png')
    expect(clean).not.toContain('theme.css')
    expect(clean).not.toContain('icons.svg')
    expect(clean).not.toContain('onload')
  })

  it('rejects non-SVG, doctypes, and oversized input', () => {
    expect(isRenderableSvg('<div>hello</div>')).toBe(false)
    expect(isRenderableSvg('<!doctype svg><svg></svg>')).toBe(false)
    expect(isRenderableSvg(`<svg>${'x'.repeat(MAX_INLINE_SVG_LENGTH)}</svg>`)).toBe(false)
  })

  it('falls back to code for invalid XML', () => {
    const source = '<svg><path></svg>'
    act(() => root.render(<MarkdownSvg source={source} />))
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('code')?.textContent).toBe(source)
  })

  it('recognizes fenced SVG language classes', () => {
    expect(isSvgCodeClassName('language-svg')).toBe(true)
    expect(isSvgCodeClassName('token language-svg highlighted')).toBe(true)
    expect(isSvgCodeClassName('language-xml')).toBe(false)
  })
})

describe('fenceStandaloneSvg', () => {
  it('converts standalone SVG while preserving surrounding Markdown', () => {
    expect(fenceStandaloneSvg('Before\n<svg viewBox="0 0 1 1">\n<path d="M0 0" />\n</svg>\nAfter')).toBe('Before\n```svg\n<svg viewBox="0 0 1 1">\n<path d="M0 0" />\n</svg>\n```\nAfter')
  })

  it('leaves SVG-like content inside existing code fences unchanged', () => {
    const markdown = '```html\n<svg><circle /></svg>\n```\n'
    expect(fenceStandaloneSvg(markdown)).toBe(markdown)
  })

  it('leaves incomplete SVG as raw text', () => {
    const markdown = '<svg>\n<circle />\n'
    expect(fenceStandaloneSvg(markdown)).toBe(markdown)
  })
})
