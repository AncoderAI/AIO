import type { ProjectFileListing } from '@/types/api'
import { codeFileKind } from './code-file-kind'
import { absoluteProjectPath } from './file-preview-link'
import { resolveProjectPath } from './long-run-intent'
import type { Prediction } from './prediction'

export async function resolveFilePrediction(
  action: Prediction,
  root: string,
  list: (directory: string) => Promise<ProjectFileListing>,
  current: () => boolean,
) {
  if (action.type !== 'directory' && action.type !== 'file') return
  if (!root || typeof action.path !== 'string' || action.path.length > 4096) return
  const input = action.path.trim().replace(/\\/g, '/')
  if (input.startsWith('//') || Array.from(input).some((char) => char.charCodeAt(0) < 32)) return
  const path = resolveProjectPath(input, root).path
  if (!path || path.includes(':')) return
  const parts = path.split('/')
  if (parts.length > 64 || parts.some((part) => /[. ]$/.test(part))) return
  if (action.type === 'file') {
    if (!codeFileKind(path) || input.endsWith('/')) return
    if (action.line !== undefined && (!Number.isSafeInteger(action.line) || action.line < 1)) return
  }

  // Only descend through entries returned by the bridge, which excludes symlinks.
  const directories = []
  let parent = ''
  for (const part of parts) {
    if (!current()) return
    const listing = await list(parent ? absoluteProjectPath(root, parent) : root)
    if (!current() || listing.skipped) return
    const child = parent ? `${parent}/${part}` : part
    const type = child === path ? action.type : 'directory'
    if (!listing.entries.some((entry) => entry.path === child && entry.type === type)) return
    directories.push({ parent, entries: listing.entries })
    parent = child
  }
  if (action.type === 'directory') {
    const listing = await list(absoluteProjectPath(root, path))
    if (!current() || listing.skipped) return
    directories.push({ parent: path, entries: listing.entries })
  }
  return { path, directories }
}
