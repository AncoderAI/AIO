import { canPreviewExternalFile, codeFileKind } from './code-file-kind'
import { resolveProjectPath } from './long-run-intent'

export interface FilePreviewLink {
  path: string
  absolute: boolean
  line?: number
  column?: number
}

export interface FilePreviewRequest {
  projectId: string
  root: string
  relativePath: string
  line?: number
  column?: number
}

export function parseFilePreviewLink(href: string): FilePreviewLink | undefined {
  const fragment = /#L(\d+)(?:C(\d+))?$/i.exec(href)
  let path = href.split(/[?#]/, 1)[0]
  if (/^file:\/\//i.test(path)) {
    const local = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(path)
    if (!local) return undefined
    path = local[1]
  }
  // Markdown destinations can contain both literal Windows separators and URL escapes.
  try { path = decodeURIComponent(path) } catch { return undefined }
  path = path.replace(/\\/g, '/').replace(/^\/(?=[a-z]:\/)/i, '')
  const location = /^(.*?):(\d+)(?::(\d+))?$/.exec(path)
  if (location) path = location[1]
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject decoded control characters before passing a path to the desktop bridge.
  if (!path || path.startsWith('//') || path.endsWith('/') || /[\x00-\x1f\x7f]/.test(path)
    || path.split('/').includes('..') || (/^[a-z][a-z0-9+.-]*:/i.test(path) && !/^[a-z]:\//i.test(path))
    || !codeFileKind(path)) return undefined
  path = path.split('/').filter((part, index) => part !== '.' && (part !== '' || index === 0)).join('/')
  const line = Number(fragment?.[1] ?? location?.[2])
  const column = Number(fragment?.[2] ?? location?.[3])
  return {
    path,
    absolute: /^(?:[a-z]:\/|\/)/i.test(path),
    ...(Number.isSafeInteger(line) && line > 0 ? { line } : {}),
    ...(Number.isSafeInteger(line) && line > 0 && Number.isSafeInteger(column) && column > 0 ? { column } : {}),
  }
}

export function transcriptFileTarget(file: FilePreviewLink, cwd: string, folders: readonly string[]) {
  const path = file.absolute ? file.path : absoluteProjectPath(cwd, file.path)
  for (const root of [...folders, cwd]) {
    const relativePath = resolveProjectPath(path, root).path
    if (!relativePath) continue
    if (/\.html?$/i.test(path)) return { kind: 'html', path } as const
    return { kind: 'project', root, relativePath } as const
  }
  if (file.absolute && canPreviewExternalFile(path)) return { kind: 'external', path } as const
  return undefined
}

export function absoluteProjectPath(root: string, path: string): string {
  const separator = root.includes('\\') ? '\\' : '/'
  return `${root.replace(/[\\/]$/, '')}${separator}${path.split('/').join(separator)}`
}
