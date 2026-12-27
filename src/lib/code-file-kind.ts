import type { CodeFileKind } from '../types/api'

const binaryExtensions = new Set([
  '7z', 'a', 'apk', 'avif', 'bin', 'bmp', 'bz2', 'class', 'db', 'dll', 'dmg',
  'doc', 'docx', 'dylib', 'eot', 'exe', 'flac', 'gif', 'gz', 'heic', 'ico',
  'iso', 'jar', 'jpeg', 'jpg', 'lib', 'mp3', 'mp4', 'mov', 'o', 'obj', 'otf',
  'pdf', 'png', 'ppt', 'pptx', 'rar', 'so', 'sqlite', 'sqlite3', 'svg', 'tar',
  'tgz', 'tif', 'tiff', 'ttf', 'wasm', 'wav', 'webm', 'webp', 'woff', 'woff2',
  'xls', 'xlsx', 'xz', 'zip', 'zst',
])

export function codeFileKind(path: string): CodeFileKind | undefined {
  const name = (path.split(/[\\/]/).at(-1) ?? '').toLowerCase()
  if (!name || name === '.' || name === '..') return undefined
  if (/\.(?:md|markdown)$/.test(name)) return 'markdown'
  if (name.endsWith('.json')) return 'json'
  const dot = name.lastIndexOf('.')
  if (dot > 0 && binaryExtensions.has(name.slice(dot + 1))) return undefined
  // Unfamiliar names and extensions are candidates. The reader verifies text.
  return 'source'
}

export function canPreviewExternalFile(path: string): boolean {
  const local = path.replace(/\\/g, '/')
  if (!/^(?:[a-z]:\/|\/(?!\/))/i.test(local) || !codeFileKind(local)) return false
  if (/^\/(?:dev|proc|sys)(?:\/|$)/.test(local)) return false
  const parts = local.slice(local.indexOf('/') + 1).split('/')
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject controls, device names and alternate streams.
  return parts.every((part) => part && !/[:\x00-\x1f\x7f]|[. ]$/.test(part)
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]) *(?:\.|$)/i.test(part))
}
