import './MarkdownSvg.css'

export const MAX_INLINE_SVG_LENGTH = 200_000

export function isSvgCodeClassName(className?: string): boolean {
  return className?.split(/\s+/).includes('language-svg') ?? false
}

export function isRenderableSvg(source: string): boolean {
  const trimmed = source.trim()
  return trimmed.length <= MAX_INLINE_SVG_LENGTH && /^<svg(?:\s|>)/i.test(trimmed) && /<\/svg>\s*$/i.test(trimmed) && !/<!doctype\b/i.test(trimmed)
}

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'

function isEmbeddedReference(value: string): boolean {
  return value.startsWith('#') || /^data:image\//i.test(value)
}

function removeNetworkCss(css: string): string {
  return css.replace(/@import\s+[^;]+;?/gi, '').replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (_match, _quote: string, url: string) => (isEmbeddedReference(url.trim()) ? `url(${url.trim()})` : 'none'))
}

/** Validates SVG as XML and removes references that could request network resources. */
export function sanitizeSvgForImage(source: string): string | null {
  if (!isRenderableSvg(source) || typeof DOMParser === 'undefined' || typeof XMLSerializer === 'undefined') return null
  const document = new DOMParser().parseFromString(source.trim(), 'image/svg+xml')
  if (document.querySelector('parsererror') || document.documentElement.localName.toLowerCase() !== 'svg') return null
  const root = document.documentElement
  if (!root.getAttribute('xmlns')) root.setAttribute('xmlns', SVG_NAMESPACE)
  root.querySelectorAll('script').forEach((node) => {
    node.remove()
  })
  for (const element of [root, ...root.querySelectorAll('*')]) {
    for (const attribute of [...element.attributes]) {
      const name = attribute.localName.toLowerCase()
      const value = attribute.value.trim()
      if ((name === 'href' || name === 'src') && !isEmbeddedReference(value)) element.removeAttributeNode(attribute)
      if (name === 'style') element.setAttribute(attribute.name, removeNetworkCss(value))
      if (name.startsWith('on')) element.removeAttributeNode(attribute)
    }
  }
  root.querySelectorAll('style').forEach((style) => {
    style.textContent = removeNetworkCss(style.textContent ?? '')
  })
  return new XMLSerializer().serializeToString(root)
}

function longestBacktickRun(value: string): number {
  let longest = 0
  for (const match of value.matchAll(/`+/g)) longest = Math.max(longest, match[0].length)
  return longest
}

/**
 * Converts standalone raw SVG blocks into fenced SVG blocks. Markdown keeps raw
 * HTML disabled, so this small normalization lets the code renderer recognize
 * model-authored diagrams without enabling arbitrary HTML.
 */
export function fenceStandaloneSvg(markdown: string): string {
  if (!/<svg(?:\s|>)/i.test(markdown)) return markdown
  const lines = markdown.match(/.*(?:\r\n|\n|\r|$)/g)?.filter(Boolean) ?? []
  let activeFence: { marker: '`' | '~'; length: number } | undefined
  const output: string[] = []

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) {
      const marker = fence[1][0] as '`' | '~'
      if (!activeFence) activeFence = { marker, length: fence[1].length }
      else if (activeFence.marker === marker && fence[1].length >= activeFence.length) activeFence = undefined
      output.push(line)
      continue
    }
    if (activeFence || !/^\s*<svg(?:\s|>)/i.test(line)) {
      output.push(line)
      continue
    }

    const block = [line]
    while (!/<\/svg>\s*(?:\r\n|\n|\r)?$/i.test(block.at(-1) ?? '') && index + 1 < lines.length) {
      block.push(lines[++index])
    }
    const source = block.join('').replace(/(?:\r\n|\n|\r)$/, '')
    if (!isRenderableSvg(source)) {
      output.push(...block)
      continue
    }
    const delimiter = '`'.repeat(Math.max(3, longestBacktickRun(source) + 1))
    const trailingNewline = /(?:\r\n|\n|\r)$/.test(block.at(-1) ?? '') ? '\n' : ''
    output.push(`${delimiter}svg\n${source}\n${delimiter}${trailingNewline}`)
  }
  return output.join('')
}

interface MarkdownSvgProps {
  source: string
  title?: string
}

/**
 * Displays validated SVG as an image. SVG image documents cannot run scripts,
 * and sanitization removes network references before creating the data URL.
 */
export function MarkdownSvg({ source, title = 'SVG diagram' }: MarkdownSvgProps) {
  const svg = sanitizeSvgForImage(source)
  if (!svg)
    return (
      <pre>
        <code className="language-svg">{source}</code>
      </pre>
    )
  const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  return (
    <div className="markdown-svg">
      <img className="markdown-svg__image" src={src} alt={title} referrerPolicy="no-referrer" />
    </div>
  )
}
